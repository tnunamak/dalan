import assert from 'node:assert/strict';
import {test} from 'node:test';
import {assertHeldRetryContent} from './held-followups.mjs';

const assignment={schema_version:1,request_id:'fictional-held-1',brief:'Choose a shade.',inputs:[],expected_output:'One word.',execution_scope:'read-only'};
const envelope={assignment,worker:'dot',delivery:'none'};

// Model only the waiting row's stored JSON. Neither an actual request nor
// any admission, credential, route, worker, or capability operation is run.
function compare(stored,incoming,controls=null) {
  const row={state:'held',submit_body:JSON.stringify(stored),pass_result:0,on_failure:'run'};
  const store={db:{prepare:()=>({get:()=>row})},subscriptionCodec:{open:value=>value}};
  return assertHeldRetryContent(store,incoming,controls);
}
test('held duplicate compares an unknown field in both directions, including nested content',()=>{
  const original={...envelope,future_job_material:{value:1,labels:['a','b']}};
  assert.doesNotThrow(()=>compare(original,structuredClone(original)));
  assert.throws(()=>compare(original,{...original,future_job_material:{value:2,labels:['a','b']}}),/request_id conflict/);
  assert.throws(()=>compare(original,envelope),/request_id conflict/);
  assert.throws(()=>compare(envelope,original),/request_id conflict/);
});

import {readFileSync} from 'node:fs';
import {parse} from 'acorn';
import {heldIntentFields} from './held-followups.mjs';

const fieldGroups = Object.values(heldIntentFields);
const classified = new Set(fieldGroups.flat());

// Collect direct body reads (plain, optional, literal bracket), and the named
// keys of a destructuring read or presence check. A dynamic key at this
// boundary has no auditable field name and must be classified explicitly.
function readBodyFields(source,{from=0,to=source.length}={}) {
  const fields=new Set();
  const ast=parse(source,{ecmaVersion:'latest',sourceType:'module'});
  const aliases=new Set(['body']);
  const isBody=node=>node?.type==='Identifier'&&aliases.has(node.name);
  const literal=node=>node?.type==='Literal'&&typeof node.value==='string'?node.value:null;
  const keyName=(node,computed)=>computed?literal(node):node?.name??literal(node);
  function add(key){assert.equal(typeof key,'string','body field read must have a statically auditable name');fields.add(key);}
  function visit(node) {
    if(!node||typeof node!=='object') return;
    if(node.end>=from&&node.start<=to) {
      if(node.start>=from&&node.end<=to) {
        if(node.type==='MemberExpression'&&isBody(node.object)) add(keyName(node.property,node.computed));
        const pattern=node.type==='VariableDeclarator'&&isBody(node.init)?node.id:
          node.type==='AssignmentExpression'&&node.operator==='='&&isBody(node.right)?node.left:null;
        if(pattern?.type==='Identifier') aliases.add(pattern.name);
        if(pattern?.type==='ObjectPattern') for(const prop of pattern.properties) {
          if(prop.type==='Property') add(keyName(prop.key,prop.computed));
          else if(prop.type==='RestElement'&&prop.argument.type==='Identifier') aliases.add(prop.argument.name);
        }
        if(node.type==='CallExpression'&&node.callee.type==='MemberExpression'&&node.callee.object.name==='Object'&&
          ['hasOwn','getOwnPropertyDescriptor'].includes(node.callee.property.name)&&isBody(node.arguments[0])) add(literal(node.arguments[1]));
        if(node.type==='CallExpression'&&node.callee.type==='MemberExpression'&&node.callee.object.name==='Reflect'&&
          node.callee.property.name==='get'&&isBody(node.arguments[0])) add(literal(node.arguments[1]));
        if(node.type==='BinaryExpression'&&node.operator==='in'&&isBody(node.right)) add(literal(node.left));
      }
      for(const value of Object.values(node)){
        if(Array.isArray(value)) for(const item of value) visit(item);
        else if(value&&typeof value==='object'&&typeof value.type==='string') visit(value);
      }
    }
  }
  visit(ast);
  return fields;
}

function submitReads(source) {
  const from=source.indexOf("dryRequested=url.pathname==='/submit-preview'");
  const to=source.indexOf("if(url.pathname==='/admission'",from);
  assert.ok(from>=0&&to>from,'locate the complete submit handler');
  const policyFrom=source.indexOf('async function submitPolicy(body,');
  const policyTo=source.indexOf('function ownsCommittedSubmission(body)',policyFrom);
  assert.ok(policyFrom>=0&&policyTo>policyFrom,'locate delegated policy submit');
  return new Set([...readBodyFields(source,{from,to}),...readBodyFields(source,{from:policyFrom,to:policyTo})]);
}
test('every body field consumed by the submit route and policy helper has one deliberate group',()=>{
  assert.equal(classified.size,fieldGroups.reduce((n,fields)=>n+fields.length,0),'a field cannot be in two groups');
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const unclassified=source=>[...submitReads(source)].filter(field=>!classified.has(field));
  assert.deepEqual(unclassified(source),[]);
  // Actual parser against a planted new submit-field read: would fail this
  // exact check, independent of the runtime comparator's safe default.
  const marker="dryRequested=url.pathname==='/submit-preview'";
  for(const read of ['body.future_field;','body?.["future_field"];','const {future_field}=body;','Object.hasOwn(body,"future_field");','"future_field" in body;','const future_alias=body; future_alias.future_field;','const {...future_rest}=body; future_rest.future_field;','Reflect.get(body,"future_field");']){
    assert.deepEqual(unclassified(source.replace(marker,marker+'; '+read)),['future_field']);
  }
});

test('same envelope is accepted and exact fields reject differing content',()=>{
  for(const key of heldIntentFields.exact) {
    // Opaque inert values: only equality is exercised, never their consumers.
    const before={...envelope,[key]:{fictional:1}};
    assert.doesNotThrow(()=>compare(before,structuredClone(before)),key);
    assert.throws(()=>compare(before,{...before,[key]:{fictional:2}}),/request_id conflict/,key);
    assert.throws(()=>compare(before,envelope),/request_id conflict/,key+' removed');
    assert.throws(()=>compare(envelope,before),/request_id conflict/,key+' added');
  }
});

test('response and admission metadata can differ without changing the retained job',()=>{
  const examples={
    consumer_waits:[false,true],requester_thread:['fixture-a','fixture-b'],
    return_binding_reason:['fixture-a','fixture-b'],producer:['fixture-a','fixture-b'],
    minutes:[1,2],queue_anyway:[false,true],refuse_defer:[false,true],
    max_queued:[1,2],defer_queued:[1,2],dry_run:[undefined,false],
    facade_submit_until:[1,2],
  };
  assert.deepEqual(Object.keys(examples).sort(),[...heldIntentFields.mayDiffer].sort());
  for(const [key,[before,after]] of Object.entries(examples)){
    assert.doesNotThrow(()=>compare({...envelope,[key]:before},{...envelope,[key]:after}),key);
    assert.doesNotThrow(()=>compare(envelope,{...envelope,[key]:after}),key+' added');
  }
});

test('existing individual intent rules stay unchanged',()=>{
  const examples={
    assignment:[assignment,{...assignment,brief:'Choose another shade.'}],
    worker:['dot','other-fixture-worker'],delivery:['fixture-route-a','fixture-route-b'],
    review:[false,true],background:[false,true],execution:['none','worker'],
    required_capabilities:[[],['private_loopback']],caller_waiting:[false,true],
    consumer:['fixture-a','fixture-b'],action:['Choose blue.','Choose green.'],
    meta:[{revision:'a'},{revision:'b'}],
    // Only opaque equality or the existing boolean comparison is exercised.
    tools:[['fixture-a'],['fixture-b']],tool_names:[['fixture-a'],['fixture-b']],
    command_key:['fixture-a','fixture-b'],destination_revision:['fixture-a','fixture-b'],
    relationship_id:['fixture-a','fixture-b'],return_mode:['fixture-a','fixture-b'],
    return_route:['fixture-a','fixture-b'],environment_id:['fixture-a','fixture-b'],
    sensitive_scope_override:['fixture-a','fixture-b'],allow_main:[false,true],exclude_sensitive:[false,true],
  };
  const delegated=['owner_token','after','follows'];
  assert.deepEqual(Object.keys(examples).concat(delegated).sort(),[...heldIntentFields.byRule].sort());
  for(const [key,[before,after]] of Object.entries(examples)){
    const original={...envelope,[key]:before};
    assert.doesNotThrow(()=>compare(original,structuredClone(original)),key);
    assert.throws(()=>compare(original,{...original,[key]:after}),/request_id conflict/,key);
  }
  // Existing default and normalization rules, not a new strict comparison.
  assert.doesNotThrow(()=>compare(envelope,{...envelope,review:false,background:false}));
  assert.doesNotThrow(()=>compare({...envelope,delivery:'fixture-route'},envelope));
  assert.doesNotThrow(()=>compare({...envelope,action:' Choose blue. '},{...envelope,action:'Choose blue.'}));
  assert.doesNotThrow(()=>compare({...envelope,consumer:'fixture-a'},envelope));
  assert.doesNotThrow(()=>compare({...envelope,meta:{revision:'a'}},envelope));
  // after/follows are deliberately represented differently in retained JSON;
  // owner authentication is outside the comparator, not simulated here.
  const saved={...envelope,follows:{prior_id:'fictional-prior'}};
  const sent={...envelope,after:{prior_id:'fictional-prior'}};
  assert.doesNotThrow(()=>compare(saved,sent,{passResult:false,onFailure:'run'}));
  assert.throws(()=>compare(saved,sent,{passResult:true,onFailure:'run'}),/request_id conflict/);
  assert.throws(()=>compare(saved,sent,{passResult:false,onFailure:'cancel'}),/request_id conflict/);
  assert.doesNotThrow(()=>compare({...envelope,owner_token:'fixture'},{...envelope,owner_token:'fixture'}));
});
