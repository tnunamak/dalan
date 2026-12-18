import assert from 'node:assert/strict';
import test from 'node:test';
import {Store} from '../src/store.mjs';
import {runT3Tool} from '../src/t3-control.mjs';
import {assertT3Environment} from '../src/t3-cli.mjs';
import {createToolRegistry} from '../src/tool-registry.mjs';

const tool='t3_thread_send', request='fixture-approval', thread='fixture-thread', environment='fixture-environment';
const principal={worker:'dot',subject:'fixture-subject'};
const args={threadId:thread,message:'fixture sentinel',idempotency_key:'fixture-operation-1'};
const scope={version:1,request_id:request,thread_id:thread,environment_id:environment,arguments:args};
const denied={code:'tool_unavailable'};
function fixture(t) {
  let now=Date.parse('2026-12-18T00:00:00Z');
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  const registry=createToolRegistry({store});
  registry.initializeT3Grants([tool,'t3_thread_set','t3_thread_read','t3_thread_create'],['dot']);
  store.submit({schema_version:1,request_id:request,brief:'Inert standing approval',execution_scope:'read-only',inputs:[],expected_output:'fixture'},
    {mode:'t3',threadId:thread},environment,'fixture-owner');
  store.claim(request,'fixture-holder',principal.subject,6,null,'dot');
  const calls=[];
  const effect=(audience)=>{calls.push(audience);return {fixture:'receipt'};};
  const dispatch=(arguments_=args,sentinel=effect,who=principal,name=tool)=>registry.dispatchT3Standing(name,who,arguments_,sentinel);
  const approve=(selected=scope,name=tool)=>registry.grant(name,'dot',selected,{for:'10m'});
  return {store,registry,dispatch,approve,calls,tick:ms=>{now+=ms;}};
}

test('legacy worker and thread grants do not authorize an effect; read grants stay separate',async t=>{
  const {store,registry,dispatch,calls}=fixture(t);
  await assert.rejects(()=>dispatch(),denied);
  assert.deepEqual([...registry.t3Threads('t3_thread_read',principal)],[thread]);
  store.db.prepare('INSERT OR REPLACE INTO tool_grants(tool,worker,granted_at,scope) VALUES (?,?,?,?)')
    .run(tool,'dot',store.stamp(),JSON.stringify({threads:[thread]}));
  await assert.rejects(()=>dispatch(),denied);
  await assert.rejects(()=>dispatch(args,undefined,principal,'t3_thread_create'),denied);
  assert.equal(calls.length,0);
});

test('the exact operation, arguments and audience are checked again at the effect boundary',async t=>{
  const {store,registry,dispatch,approve,calls}=fixture(t);
  approve();
  for(const altered of [{...args,message:'different sentinel'},{...args,mode:'queue'},{...args,idempotency_key:'other-key'},{...args,threadId:'other-thread'}])
    await assert.rejects(()=>dispatch(altered),denied);
  await assert.rejects(()=>dispatch(args,undefined,{...principal,subject:'another-holder'}),denied);
  await assert.rejects(()=>dispatch(args,undefined,principal,'t3_thread_set'),denied);
  store.db.prepare("UPDATE assignments SET environment_id='different-environment' WHERE request_id=?").run(request);
  await assert.rejects(()=>dispatch(),denied);
  store.db.prepare('UPDATE assignments SET environment_id=? WHERE request_id=?').run(environment,request);
  assert.deepEqual(await dispatch(),{fixture:'receipt'});
  assert.deepEqual(calls,[{threadId:thread,environmentId:environment,requestId:request}]);
  assert.doesNotMatch(JSON.stringify(registry.listGrants()),/fixture sentinel/,'approval retains a digest, not the message');
  await assert.rejects(()=>dispatch(),{code:'already_dispatched'});
  assert.equal(calls.length,1);
});

test('unknown, revoked, malformed and expired authority fail without invoking a sentinel',async t=>{
  const {store,registry,dispatch,approve,calls,tick}=fixture(t);
  approve(); registry.revoke(tool,'dot');
  await assert.rejects(()=>dispatch(),denied);
  store.db.prepare("INSERT OR REPLACE INTO tool_grants(tool,worker,granted_at,scope) VALUES (?,'@dot',?,'malformed')")
    .run(tool,store.stamp());
  await assert.rejects(()=>dispatch(),denied);
  approve(); tick(11*60_000);
  await assert.rejects(()=>dispatch(),denied);
  assert.equal(calls.length,0);
});

test('a lost response leaves the original epoch exposed and is never redispatched',async t=>{
  const {store,registry,dispatch,approve}=fixture(t);
  approve();
  let entered=0;
  const lose=()=>{entered++;throw new Error('private fixture response lost');};
  await assert.rejects(()=>dispatch(args,lose),{code:'outcome_uncertain'});
  await assert.rejects(()=>dispatch(args,lose),{code:'outcome_uncertain'});
  registry.revoke(tool,'dot');
  const claim=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(request);
  assert.equal(entered,1);
  assert.equal(claim.state,'active');
  assert.equal(store.get(request).status,'claimed');
  assert.match(store.fenceRefusal(claim),/^exposed_unproven: t3_standing_effect/);
});

test('the shipped adapter carries the exact audience to the environment gate before disclosure',async()=>{
  let sent=0;
  const invoke=(observed)=>runT3Tool(tool,args,{expectedEnvironment:environment},{callT3:(argv,text)=>{
    const expected=argv[argv.indexOf('--expected-environment')+1];
    assert.equal(expected,environment);
    assertT3Environment(observed,expected);
    sent++;
    assert.equal(text,args.message);
    return {thread:{id:thread}};
  }});
  for(const actual of [undefined,'different-environment']) await assert.rejects(()=>invoke(actual),{code:'T3_AUDIENCE_CHANGED'});
  assert.equal(sent,0);
  await invoke(environment);
  assert.equal(sent,1);
});
