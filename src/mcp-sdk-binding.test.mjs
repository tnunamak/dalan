import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {main,createRequesterWorkRoute} from './mcp-stdio.mjs';
import {parseWorkers,resolveContinuingWorker} from "./workers.mjs";
import {canonicalGithubRepo} from "./submission-policy.mjs";
import {Store} from "./store.mjs";
import {cancelHttpRequest,cancellableHttpRequestCount,decodeMcpRequestBody,sdkHttpExchange,writeSdkHttpExchange} from './mcp-sdk-http.mjs';
import {sdkDiscovery} from './mcp-sdk-discovery.mjs';

test('a malformed or notification id does not count as a cancellable sibling',()=>{
  assert.equal(cancellableHttpRequestCount([
    {method:'tools/call',id:1},{method:'tools/call',id:null},{method:'ping',id:false},
    {method:'ping',id:{}},{method:'notifications/cancelled'},null,
  ]),1);
  assert.equal(cancellableHttpRequestCount([{method:'ping',id:'x'},{method:'ping',id:2}]),2);
});

test('MCP text decoding refuses malformed UTF-8 without replacing it or retaining decoder state',()=>{
  assert.equal(decodeMcpRequestBody(Buffer.from('sample ☕')), 'sample ☕');
  assert.equal(decodeMcpRequestBody(Buffer.from([0x80])), null);
  assert.equal(decodeMcpRequestBody(Buffer.from([0xe2,0x82])), null);
  assert.equal(decodeMcpRequestBody(Buffer.from('another sample')), 'another sample');
  assert.equal(decodeMcpRequestBody(Buffer.from('\uFEFFsample')), '\uFEFFsample');
  assert.equal(decodeMcpRequestBody(Buffer.alloc(0)), '');
});
const version='2026-07-28', method='server/discover';
const meta={'io.modelcontextprotocol/protocolVersion':version,
  'io.modelcontextprotocol/clientInfo':{name:'strict-fixture',version:'1.0.0'},'io.modelcontextprotocol/clientCapabilities':{}};
const discover={jsonrpc:'2.0',id:1,method,params:{_meta:meta}};
const schema=JSON.parse(readFileSync(new URL('../test-fixtures/mcp-schema/2026-07-28/schema.json',import.meta.url)));
const ajv=new Ajv({strict:false});addFormats(ajv);
const definitions=schema.$defs??schema.definitions??schema;
const validator=ajv.compile({...schema,$ref:schema.$defs?'#/$defs/DiscoverResultResponse':
  (schema.definitions?'#/definitions/DiscoverResultResponse':'#/DiscoverResultResponse')});
function verify(frame){assert(validator(frame),JSON.stringify(validator.errors));assert.equal(frame.result.cacheScope,'private');assert.equal(frame.result.ttlMs,0);}
function rpc(id,method,params={}){return {jsonrpc:'2.0',id,method,params};}
async function stdio(messages,{requesterWork,maxFrameBytes}={}){
  const out=[];
  await main({input:Readable.from(messages.map(x=>Buffer.from(typeof x==='string'?x:JSON.stringify(x)+'\n'))),
    output:{write(text){out.push(JSON.parse(text));}},requesterWork,maxFrameBytes,env:{DALAN_TOOLS:'full'}});
  return out;
}

test('strict vendored discovery schema on both bindings, not a CallToolResult',async()=>{
  // Tasks are negotiated: a client that does not declare the extension is not offered it; one that does is.
  const [frame]=await stdio([discover]);verify(frame);
  assert.equal(frame.result.capabilities.extensions?.['io.modelcontextprotocol/tasks'],undefined);
  const declaring={...discover,params:{_meta:{...meta,'io.modelcontextprotocol/clientCapabilities':{extensions:{'io.modelcontextprotocol/tasks':{}}}}}};
  const [negotiated]=await stdio([declaring]);verify(negotiated);
  assert.ok(negotiated.result.capabilities.extensions['io.modelcontextprotocol/tasks']);
  assert.equal(definitions.DiscoverResultResponse!==undefined,true);
  const {response,close}=await sdkHttpExchange({rpc:discover,headers:{'mcp-protocol-version':version},
    dispatch:async m=>({jsonrpc:'2.0',id:m.id,result:await sdkDiscovery({
      identity:{name:'dalan',version:'0.9.12'},capabilities:{tools:{},events:{}},params:m.params,
    })})});
  try{assert.equal(response.status,200);const publicFrame=await response.json();verify(publicFrame);
    assert.equal(publicFrame.result.capabilities.extensions?.['io.modelcontextprotocol/tasks'],undefined);
  }finally{await close();}
});
for(const mode of ['legacy','auto'])test('official strict stdio client '+mode,async()=>{
  const client=new Client({name:'strict-fixture',version:'1.0.0'},{versionNegotiation:{mode}});
  const cwd=new URL('..',import.meta.url).pathname;
  const transport=new StdioClientTransport({command:process.execPath,args:['bin/dalan.mjs','mcp'],cwd,
    env:{DALAN_NO_FOLLOW:'1',DALAN_TOOLS:'full'}});
  try {
    await client.connect(transport,{timeout:30000});
    const {tools}=await client.listTools();
    assert(tools.some(t=>t.name==='dalan_work_recover'));
    // The SDK client does not declare the Tasks extension, so the negotiated default never offers dalan_delegate to it.
    assert.equal(tools.some(t=>t.name==='dalan_delegate'),false);
  } finally {await client.close();}
});
test('legacy initialize never carries a resultType; required missing Tasks creates no work',async()=>{
  let calls=0;
  const a=rpc(1,'initialize',{protocolVersion:'2025-11-25',_meta:meta});
  const b=rpc(2,'tools/call',{name:'dalan_work_offer',arguments:{assignment:{request_id:'fixture-original'},require_native_tasks:true},_meta:meta});
  const output=await stdio([a,b],{requesterWork:()=>{calls++;throw Error('should not run');}});
  assert.equal(output.find(x=>x.id===1).result.protocolVersion,'2025-11-25');
  assert.equal(output.find(x=>x.id===1).result.resultType,undefined);
  assert.equal(output.find(x=>x.id===2).error.code,-32021);assert.equal(calls,0);
});
test('SDK frame transport keeps the bounded admission fence and can continue after oversized input',async()=>{
  const a=JSON.stringify(rpc(1,'ping'));
  const output=await stdio([' '.repeat(a.length+4)+a+'\n',a+'\r\n'],{maxFrameBytes:a.length});
  assert.equal(output[0].error.code,-32600);
  assert.deepEqual(output[1],{jsonrpc:'2.0',id:1,result:{}});
});
test('SDK stream delivers ordinary result and signals closure',async()=>{
  const rpcInput=rpc(50,'ping');
  const {response,close}=await sdkHttpExchange({rpc:rpcInput,stream:true,dispatch:async m=>({jsonrpc:'2.0',id:m.id,result:{ok:true}})});
  try{assert.match(response.headers.get('content-type'),/text\/event-stream/);assert.match(await response.text(),/"ok":true/);}finally{await close();}
});


test('SDK HTTP disconnect cannot publish a later result frame',async()=>{
  let publish=0,started;
  const startedPromise=new Promise(w=>{started=w;});
  const ac=new AbortController();
  let resolveDispatch;
  const dispatchPromise=new Promise(w=>{resolveDispatch=w;});
  const inFlight=sdkHttpExchange({rpc:rpc(42,'ping',{_meta:meta}),headers:{'mcp-protocol-version':version},
    signal:ac.signal,dispatch:()=>{started();return dispatchPromise;},onFrame:()=>publish++});
  await startedPromise;
  const caught=assert.rejects(inFlight);
  ac.abort();
  await caught;
  resolveDispatch({jsonrpc:'2.0',id:42,result:{}});
  await new Promise(r=>setImmediate(r));
  assert.equal(publish,0);
});

test('legacy SDK disconnect releases a pending exchange and a fresh connection reads the same receipt',{timeout:2500},async t=>{
  const legacyHeaders={'mcp-protocol-version':'2025-11-25'};
  const started=Promise.withResolvers(), sendReply=Promise.withResolvers(), ac=new AbortController();
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  let issued=0,frames=0,receipt;
  const statement='fixture-completed-work', owner='fixture-owner';
  store.submit({schema_version:1,request_id:statement,brief:'A read-only fixture',inputs:[],
    expected_output:'One result',execution_scope:'read-only'},{mode:'none'},null,owner);
  const grant=store.claim(statement,'fixture worker');
  const pending=sdkHttpExchange({rpc:rpc(7,'tools/call',{name:'finish'}),headers:legacyHeaders,signal:ac.signal,
    dispatch:message=>{
      // An irreversible fake result has already committed independently of its lost response.
      const done=store.finish(statement,grant.claim_id,'completed','fixture complete','original answer');
      receipt={receipt_id:done.receipt_id,status:'finished'};
      issued++;started.resolve();
      return sendReply.promise.then(()=>({jsonrpc:'2.0',id:message.id,result:receipt}));
    },onFrame:()=>frames++});
  const completion=pending.then(exchange=>({exchange}),error=>({error}));
  t.after(()=>sendReply.resolve());
  await started.promise;
  ac.abort();
  let timer;
  const old=await Promise.race([completion,new Promise(r=>{timer=setTimeout(()=>r('HANG'),300);})]);
  clearTimeout(timer);
  assert.notEqual(old,'HANG','the RPC exchange must terminate without waiting for app work that ignores the signal');
  assert.equal(old.error?.name,'AbortError');
  assert.equal(cancelHttpRequest({requestId:7,headers:legacyHeaders}),0,'the disconnect removed the old request registration');

  const recovered=await sdkHttpExchange({rpc:rpc(7,'tools/call',{name:'get'}),headers:legacyHeaders,
    dispatch:async message=>{
      store.owner(statement,owner);
      const row=store.get(statement);
      return {jsonrpc:'2.0',id:message.id,result:{receipt_id:row.report.receipt_id,status:row.status}};
    }});
  try { assert.deepEqual((await recovered.response.json()).result,receipt); }
  finally { await recovered.close(); }
  sendReply.resolve();
  await new Promise(r=>setImmediate(r));
  assert.equal(issued,1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(statement).n,1);
  assert.equal(frames,0,'the disconnected exchange cannot emit its late frame or touch the fresh exchange');
});

test('an already-disconnected HTTP fixture cannot enter the SDK dispatcher',{timeout:1000},async()=>{
  const ac=new AbortController();
  ac.abort();
  let turns=0;
  const result=rpc(99,'ping');
  const pending=sdkHttpExchange({rpc:result,signal:ac.signal,dispatch:async()=>{
    turns++;return {jsonrpc:'2.0',id:99,result:{}};
  }});
  let timer;
  const observed=await Promise.race([pending.then(()=>null,error=>error),
    new Promise(r=>{timer=setTimeout(()=>r('HANG'),300);})]);
  clearTimeout(timer);
  assert.equal(turns,0,'no app dispatch is authorized after disconnect');
  assert.notEqual(observed,'HANG');
  assert.equal(observed?.name,'AbortError');
});

// A dispatch that waits until its request signal aborts (a stand-in for a long poll), or for `ms`.
const parked=(ms,calls)=>(m,signal)=>new Promise(resolve=>{
  calls?.push({id:m.id,signal});
  const timer=setTimeout(()=>resolve({jsonrpc:'2.0',id:m.id,result:{ran:'to-completion'}}),ms);
  signal.addEventListener('abort',()=>{clearTimeout(timer);resolve({jsonrpc:'2.0',id:m.id,result:{ran:'aborted'}});},{once:true});
});
const settled=(promise,ms=3000)=>Promise.race([promise,new Promise(r=>setTimeout(()=>r('HANG'),ms))]);
// A request can be cancelled from the moment its dispatch has begun.
const begun=async(...lists)=>{const end=Date.now()+30000;while(lists.some(list=>!list.length)){assert.ok(Date.now()<end,'the dispatch did not begin');await new Promise(r=>setTimeout(r,5));}};

test('an explicit notifications/cancelled aborts the request signal and ends the exchange with 202 (R-170)',async()=>{
  const calls=[];
  const headers={authorization:'Bearer cancel-a'};
  const inFlight=sdkHttpExchange({rpc:rpc(9001,'tools/call',{name:'x'}),headers,dispatch:parked(60000,calls)});
  await begun(calls);
  assert.equal(cancelHttpRequest({requestId:9001,headers}),1);
  const exchange=await settled(inFlight);
  assert.notEqual(exchange,'HANG','the cancelled exchange ended');
  try{assert.equal(exchange.response.status,202);}finally{await exchange.close();}
  assert.equal(calls[0].signal.aborted,true,'dispatch saw the abort');
});

test('a cancel reaches only the requests of its own session, not another session of the same bearer (R-171)',async()=>{
  const bearer={authorization:'Bearer person-a'};
  const callsA=[],callsB=[];
  const a=sdkHttpExchange({rpc:rpc(1,'tools/call',{name:'x'}),headers:bearer,session:'session-a',dispatch:parked(60000,callsA)});
  const b=sdkHttpExchange({rpc:rpc(1,'tools/call',{name:'x'}),headers:bearer,session:'session-b',dispatch:parked(600,callsB)});
  await begun(callsA,callsB);
  assert.equal(cancelHttpRequest({requestId:1,headers:bearer,session:'session-a'}),1,'only A\'s request matched');
  assert.equal(callsA[0].signal.aborted,true);assert.equal(callsB[0].signal.aborted,false,'B was not aborted');
  const [exA,exB]=await Promise.all([settled(a),settled(b)]);
  try{
    assert.equal(exA.response.status,202);
    assert.equal(exB.response.status,200);assert.deepEqual((await exB.response.json()).result,{ran:'to-completion'},'B ran to completion');
  }finally{await exA.close();await exB.close();}
  // Without a verified session, the claimed header session still scopes by principal and session together.
  const callsOther=[];
  const other=sdkHttpExchange({rpc:rpc(2,'tools/call',{name:'x'}),headers:{...bearer,'mcp-session-id':'s1'},dispatch:parked(600,callsOther)});
  await begun(callsOther);
  assert.equal(cancelHttpRequest({requestId:2,headers:{authorization:'Bearer person-b','mcp-session-id':'s1'}}),0,'another principal cannot cancel by reusing the id');
  const ex=await settled(other);try{assert.equal(ex.response.status,200);}finally{await ex.close();}
});

test('cancelling one request of a batch keeps the exchange open for its siblings (R-172)',async()=>{
  const headers={authorization:'Bearer batch-a'};
  const batch=[rpc(1,'tools/call',{name:'x'}),rpc(2,'tools/call',{name:'y'})];
  const calls=[];
  const inFlight=sdkHttpExchange({rpc:batch,headers,dispatch:(m,signal)=>m.id===1?parked(60000,calls)(m,signal):new Promise(r=>setTimeout(()=>r({jsonrpc:'2.0',id:2,result:{sibling:true}}),300))});
  await begun(calls);
  assert.equal(cancelHttpRequest({requestId:1,headers}),1);
  const exchange=await settled(inFlight);
  assert.notEqual(exchange,'HANG');
  try{
    assert.equal(exchange.response.status,200);
    const frames=await exchange.response.json();
    assert.equal(frames.find(f=>f.id===2).result.sibling,true,'the sibling was answered');
    assert.equal(frames.find(f=>f.id===1).error.code,-32800,'the cancelled request got a cancelled error frame');
  }finally{await exchange.close();}
});

test('native continuing offer and follow advertise the full assignment and refuse incomplete intent before the bridge',async()=>{
  const discovery=await stdio([rpc(1,'tools/list')]);
  const tools=Object.fromEntries(discovery[0].result.tools.map(tool=>[tool.name,tool]));
  const getAssignment=name=>tools[name].inputSchema.properties.assignment;
  assert.deepEqual(getAssignment('dalan_submit').required,[]);
  assert.deepEqual(getAssignment('dalan_forecast').required,[]);
  for(const name of ['dalan_work_offer','dalan_work_follow']){
    assert.deepEqual(getAssignment(name).required,['request_id','schema_version','inputs','expected_output','execution_scope']);
    assert.deepEqual(getAssignment(name).properties.execution_scope.enum,['read-only','implementation']);
    assert.equal(getAssignment(name).properties.execution_scope.default,undefined);
    assert.deepEqual(getAssignment(name).properties.schema_version.enum,[1,2]);
  }
  const id='fixture-native-offer';
  const original={request_id:id,schema_version:1,brief:'Return an inert receipt.',inputs:[],
    expected_output:'One receipt.',execution_scope:'read-only'};
  let creds=0,captures=0,calls=[];
  const route=createRequesterWorkRoute({
    credential:()=>{creds++;return 'inert owner';},
    capture:()=>{captures++;throw Error('unexpected selection');},
    call:async(endpoint,{payload})=>{
      calls.push({endpoint,payload});
      if(endpoint==='/submit')return {subagent_id:payload.subagent_id,request_id:payload.assignment.request_id,status:'queued',selected_worker:'fixture-worker'};
      const handle=new URL(endpoint,'http://fixture.invalid').searchParams.get('id');
      return {subagent_id:handle,work:[]};
    },
  });
  const action=(id,name,args)=>rpc(id,'tools/call',{name,arguments:args});
  const invalid=await stdio([action(2,'dalan_work_offer',
    {assignment:{request_id:id,brief:original.brief,inputs:[]},local_context_file:'inert.md',require_local_context:true}),
    action(3,'dalan_work_follow',{subagent_id:'sg_'+'a'.repeat(22),prior_request_id:'fixture-initial',
      assignment:{...original,execution_scope:'unknown'}})],{requesterWork:route});
  invalid.sort((a,b)=>a.id-b.id); // two calls run side by side
  for(const reply of invalid){
    assert.equal(reply.result.isError,true);
    assert.equal(reply.result.structuredContent.request_certainty,'not_sent');
  }
  assert.equal(invalid[0].result.structuredContent.code,'assignment_version_unsupported');
  assert.match(invalid[0].result.structuredContent.fix,/Send schema_version 2/);
  assert.match(invalid[1].result.structuredContent.code,/^(invalid_work_assignment|invalid_submit_controls)$/); // an unknown execution_scope is a malformed submit control (submit-controls row)
  assert.match(invalid[1].result.structuredContent.error,/execution_scope/);
  assert.equal(creds,0);assert.equal(captures,0);assert.deepEqual(calls,[]);
  const full=await stdio([action(4,'dalan_work_offer',{assignment:original})],{requesterWork:route});
  const submits=()=>calls.filter(c=>c.endpoint==="/submit");
  const handle=full[0].result.structuredContent.subagent_id;
  assert.equal(full[0].result.structuredContent.request_id,id);
  assert.equal(full[0].result.structuredContent.selected_worker,'fixture-worker');
  assert.equal(submits()[0].payload.continuing_worker_selection,true);
  assert.deepEqual(submits()[0].payload.assignment,original);
  assert.equal(Object.hasOwn(submits()[0].payload,'execution'),false);
  const successor={...original,request_id:'fixture-native-follow',execution_scope:'implementation'};
  await stdio([action(5,'dalan_work_follow',{subagent_id:handle,prior_request_id:id,assignment:successor})],{requesterWork:route});
  assert.deepEqual(submits()[1].payload.assignment,successor);
  assert.equal(submits()[1].payload.follows.prior_id,id);
  const structured={...original,request_id:'fixture-native-structured',objective:'Inspect one point.',stop_rule:'Stop after one observation.'};
  delete structured.brief;
  await stdio([action(6,'dalan_work_offer',{assignment:structured})],{requesterWork:route});
  assert.deepEqual(submits()[2].payload.assignment,structured);
});

test('a follow-up is sent as written and relays the bridge carry; a lost withdraw reply names its safe retry',async()=>{
  const action=(id,name,args)=>rpc(id,'tools/call',{name,arguments:args});
  const prior='fixture-carry-prior',handle='sg_'+'b'.repeat(22);
  const successor={request_id:'fixture-carry-follow',schema_version:1,brief:'Fix what the report found.',inputs:[],
    expected_output:'One receipt.',execution_scope:'read-only'};
  const calls=[];
  const route=createRequesterWorkRoute({credential:()=>'inert owner',
    call:async(endpoint,{payload})=>{
      calls.push({endpoint,payload});
      if(endpoint==='/submit')return {subagent_id:payload.subagent_id,request_id:payload.assignment.request_id,status:'queued',
        selected_worker:'fixture-worker',prior_result_carried:true};
      if(endpoint.startsWith('/subagent'))return {subagent_id:handle,work:[]};
      if(endpoint.startsWith('/get'))return {request_id:new URL(endpoint,'http://fixture.invalid').searchParams.get('id'),subagent_id:handle,
        status:'finished',offer:{},report:{outcome:'completed',summary:'Prior summary.',result:'Prior finding.'}};
      if(endpoint==='/cancel-if-queued')throw Object.assign(new Error('socket hang up'),{code:'ECONNRESET'});
      throw Error('unexpected '+endpoint);
    }});
  // The bridge carries the prior result at admission for every route, so the requester neither reads the predecessor nor
  // changes the brief: a retry after a lost reply is the same offer.
  const [follow]=await stdio([action(1,'dalan_work_follow',{subagent_id:handle,prior_request_id:prior,assignment:successor})],{requesterWork:route});
  assert.equal(follow.result.isError,undefined,JSON.stringify(follow.result));
  assert.equal(follow.result.structuredContent.prior_result_carried,true);
  assert.deepEqual(calls.find(c=>c.endpoint==='/submit').payload.assignment,successor);
  assert.equal(calls.some(c=>c.endpoint.startsWith('/get')),false);
  const key={subagent_id:handle,request_id:successor.request_id,command_key:'withdraw-fixture-1'};
  const [withdraw]=await stdio([action(2,'dalan_work_withdraw',key)],{requesterWork:route});
  assert.equal(withdraw.result.isError,true);
  assert.equal(withdraw.result.structuredContent.request_certainty,'unconfirmed');
  assert.deepEqual(withdraw.result.structuredContent.recovery,{tool:'dalan_work_withdraw',arguments:key});
});

test('continuing worker selection considers only eligible candidates and is deterministic',()=>{
  const a={worker:'alpha',free_lanes:1,admission_ms:200,ahead:1};
  const b={worker:'beta',free_lanes:2,admission_ms:600,ahead:0};
  assert.equal(resolveContinuingWorker({candidates:[a,b]}),'beta');
  assert.equal(resolveContinuingWorker({candidates:[{...b,free_lanes:1},a]}),'alpha');
  assert.equal(resolveContinuingWorker({candidates:[{worker:'beta'},{worker:'alpha'}]}),'alpha');
  assert.equal(resolveContinuingWorker({candidates:[{worker:'alpha'},{worker:'beta'}]}),'alpha');
  assert.equal(resolveContinuingWorker({candidates:[b]}),'beta');
  assert.equal(resolveContinuingWorker({pin:'alpha',candidates:[a,b]}),'alpha');
  assert.equal(resolveContinuingWorker({boundTarget:'alpha',candidates:[b]}),'alpha');
  for(const [input,code] of [
    [{pin:'forbidden',candidates:[a,b]},'no_eligible_worker'],
    [{candidates:[]},'no_eligible_worker'],
    [{pin:'beta',boundTarget:'alpha',candidates:[a,b]},'continuing_worker_conflict'],
    [{autoAllowed:false,candidates:[a,b]},'worker_pin_required'],
  ])assert.throws(()=>resolveContinuingWorker(input),error=>error.continuing_selection_code===code);
});

test('a refused pin names the check that refused it',()=>{
  const refusals=new Map([['alpha','repository github.com/o/r is not allowed for worker "alpha"']]);
  assert.throws(()=>resolveContinuingWorker({pin:'alpha',candidates:[],refusals}),
    error=>error.continuing_selection_code==='no_eligible_worker'&&error.continuing_selection_detail===refusals.get('alpha'));
  assert.throws(()=>resolveContinuingWorker({candidates:[],refusals}),
    error=>error.continuing_selection_detail.startsWith('alpha: repository github.com/o/r'));
  assert.throws(()=>resolveContinuingWorker({pin:'alpha',candidates:[]}),
    error=>error.continuing_selection_code==='no_eligible_worker'&&error.continuing_selection_detail===undefined);
});

test('continuing exact replay, follow and owner history preserve the stored worker after availability flips',t=>{
  const workers=parseWorkers({workers:{alpha:{},beta:{}},default_execution:'none'},{builtin:true});
  const root=mkdtempSync(join(tmpdir(),'dalan-fixture-handle-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const open=()=>new Store(join(root,'store.sqlite'),{workers});
  let store=open();
  const author='fixture-owner',handle='sg_'+'a'.repeat(22),first='fixture_sticky_initial',next='fixture_sticky_follow';
  function original(id){return {request_id:id,schema_version:1,brief:'Read one inert item.',inputs:[],
    expected_output:'One observation.',execution_scope:'read-only'};}
  function submit(p,worker,follows=null,token=author){
    return store.submit(p,{mode:'none'},null,token,false,null,'normal',null,p,null,worker,'none','none',
      null,null,p.request_id,null,null,null,null,null,null,follows,false,{id:handle});
  }
  try{
    let a=original(first);
    const initial=resolveContinuingWorker({candidates:[{worker:'alpha',free_lanes:8},{worker:'beta',free_lanes:1}]});
    const receipt=submit(a,initial);
    assert.equal(receipt.duplicate,false);
    assert.deepEqual(store.continuingAttribution(first),{selected_worker:'alpha'});
    const rebound=store.checkSubagentSubmission(first,author,{id:handle}).binding.target_worker;
    const after=resolveContinuingWorker({boundTarget:rebound,candidates:[{worker:'beta',free_lanes:8}]});
    assert.equal(after,'alpha');assert.equal(submit(a,after).duplicate,true);
    assert.throws(()=>submit({...a,brief:'Different intent.'},after),/KEY_CONFLICT|request_id conflict/);
    assert.throws(()=>store.checkSubagentSubmission(first,'wrong owner',{id:handle}));
    assert.throws(()=>store.subagentHistory(handle,'wrong owner'));
    const claim=store.claim(first,'fixture-claimant','fixture-subject',4,null,'alpha');
    store.finish(first,claim.claim_id,'completed','result','Exact result.','fixture-subject',null,'alpha');
    const linked={prior_id:first,prior_token:author};
    const binding=store.checkSubagentSubmission(next,author,{id:handle},[first]).binding.target_worker;
    assert.throws(()=>resolveContinuingWorker({boundTarget:binding,pin:'beta'}),/bound/);
    assert.equal(store.hasAssignment(next),false);
    submit(original(next),resolveContinuingWorker({boundTarget:binding}),linked);
    assert.equal(store.get(next).target_worker,'alpha');
    assert.deepEqual(store.subagentHistory(handle,author).work.map(x=>[x.request_id,x.selected_worker]),
      [[first,'alpha'],[next,'alpha']]);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM assignments').get().n,2);
    const page=store.subagentHistory(handle,author,0,1);
    assert.equal(page.work[0].request_id,first);
    // "Stop, then go on from here": a job stopped in the middle can be continued on the same handle, with the same worker.
    const resumed='fixture_sticky_resumed';
    store.claim(next,'fixture-claimant','fixture-subject',4,null,'alpha');
    store.cancel(next,'withdrawn');
    submit(original(resumed),'alpha',{prior_id:next,prior_token:author});
    assert.equal(store.get(resumed).target_worker,'alpha');
    assert.equal(store.subagentHistory(handle,author).work.at(-1).request_id,resumed);
    store.db.close();
    try {
      const script=`
        import assert from 'node:assert/strict';
        import { Store } from ${JSON.stringify(new URL('./store.mjs',import.meta.url).href)};
        const [file,handle,author,cursor,expected]=process.argv.slice(1);
        const store=new Store(file);
        try {
          assert.equal(store.subagentOwner(handle,author).target_worker,'alpha');
          assert.deepEqual(store.subagentHistory(handle,author,Number(cursor),1).work.map(x=>x.request_id),[expected]);
          assert.throws(()=>store.subagentHistory(handle,'another-fixture-owner',Number(cursor),1),/subagent_unavailable/);
        } finally { store.db.close(); }`;
      const reopened=spawnSync(process.execPath,['--input-type=module','-e',script,join(root,'store.sqlite'),
        handle,author,String(page.next_after),next],{encoding:'utf8',timeout:10_000});
      assert.equal(reopened.status,0,reopened.stderr||String(reopened.error??''));
    } finally { store=open(); }

  }finally{store.db.close();}
});

test('worker HTTP preserves numeric errors generated directly by the SDK transport',async()=>{
  const response=Response.json({jsonrpc:'2.0',id:75,error:{code:-32603,message:'fixture body is not log data'}},{status:500});
  const chunks=[];
  let observed;
  let closed=false;
  const res={writeHead(){},write(chunk){chunks.push(Buffer.from(chunk));return true;},end(){}};
  await writeSdkHttpExchange(res,{response,close:()=>{closed=true;}},{
    beforeEnd:(bytes,sdkErrorCode)=>{observed={bytes,sdkErrorCode};},
  });
  assert.equal(closed,true);
  const body=Buffer.concat(chunks);
  assert.equal(JSON.parse(body).error.code,-32603);
  assert.deepEqual(observed,{bytes:body.length,sdkErrorCode:-32603});
});

test('exact spellings of one repository map to owner/repo and nothing else does',()=>{
  for(const spelling of ['github.com/o/r','https://github.com/o/r','http://www.github.com/o/r.git','https://github.com/o/r/','o/r.git','o/r/'])
    assert.equal(canonicalGithubRepo(spelling),'o/r',spelling);
  for(const other of ['o/r','gitlab.com/o/r','https://github.com/o','https://github.com/o/r/pulls','github.com//r','o','github.com/o/r extra'])
    assert.equal(canonicalGithubRepo(other),other,other);
});
