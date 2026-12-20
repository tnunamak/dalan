import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createHmac} from 'node:crypto';
import * as requesterAuthority from './a2a-requester.mjs';
import {resolveWorker,canUseWorkerConnection} from './workers.mjs';
import {Store} from './store.mjs';
import {issueTransportSession,observeTransportSession} from './transport-sessions.mjs';
import {createA2aRequester,assertA2aRequesterConfig,permitsA2aRequester,loadRequesterOnlyConnections} from './a2a-requester.mjs';

const endpoint='https://fixture.invalid/a2a', a={issuer:'iss',subject:'owner-a',client_id:'fixture',connection_id:'a',worker:'requester'},
  b={...a,subject:'owner-b',connection_id:'b'};
const e=(method,params)=>({jsonrpc:'2.0',id:17,method,params});
const send=(id,text,contextId)=>e('message/send',{message:{messageId:id,role:'user',parts:[{kind:'text',text}],...(contextId?{contextId}:{})}});
function fixture(){
  const db=new DatabaseSync(':memory:'), jobs=new Map(), offers=[];let lose=false,revoked=false,getFailure=null;
  const admin=async (route,{token,payload})=>{
    if(route==='/submit'){
      const id=payload.assignment.request_id,old=jobs.get(id);
      if(old)assert.deepEqual(old.payload,payload);
      else{
        offers.push(id);
        jobs.set(id,{status:'queued',request_id:id,subagent_id:payload.subagent_id,payload,token});
      }
      if(lose){lose=false;throw Error('synthetic missed reply');}
      return {request_id:id,subagent_id:payload.subagent_id};
    }
    const id=payload?.id??new URL(route,endpoint).searchParams.get('id'),row=jobs.get(id);
    if(getFailure&&route.startsWith('/get'))throw getFailure;
    if(!row||row.token!==token)throw Error('inert denied');
    if(route==='/cancel')row.status='cancelled';
    return row;
  };
  const make=(recoveryRefusal)=>createA2aRequester({db,endpoint,worker:'worker',credential:c=>'synthetic-cap-'+c,admin,
    authorize:p=>!!p&&!revoked&&['a','b'].includes(p.connection_id),recoveryRefusal});
  return {db,jobs,offers,make,lost:()=>{lose=true},revoke:()=>{revoked=true},failGets:error=>{getFailure=error}};
}
test('legacy SDK preserves task, context and result across lost reply and restart, denies foreign bindings',async()=>{
  const f=fixture();
  try{
    f.lost();
    let entry=f.make();
    const first=await entry.dispatch(send('stable-op','The inert request'),a);
    assert.equal(first.error,undefined,JSON.stringify(first));
    assert.equal(first.result.status.state,'submitted');
    const {id,contextId}=first.result;
    assert.equal(f.offers.length,1);
    entry=f.make();
    assert.equal((await entry.dispatch(send('stable-op','The inert request'),a)).result.id,id);
    assert.equal(f.offers.length,1);
    assert.ok((await entry.dispatch(send('stable-op','different intent'),a)).error);
    assert.equal(f.offers.length,1);
    assert.ok((await entry.dispatch(e('tasks/get',{id}),b)).error);
    assert.ok((await entry.dispatch(send('alien','no scope',contextId),b)).error);
    f.jobs.get(id).status='finished';
    f.jobs.get(id).report={late:0,outcome:'completed',receipt_id:'original-receipt',result:'exact evidence\r\n'};
    const completed=await entry.dispatch(e('tasks/get',{id}),a);
    assert.equal(completed.result.artifacts[0].parts[0].text,'exact evidence\r\n');
    assert.equal(completed.result.metadata.receipt_id,'original-receipt');
    const follow=await entry.dispatch(send('next-op','Follow on same context',contextId),a);
    assert.equal(follow.result.contextId,contextId);
    assert.notEqual(follow.result.id,id);
    assert.equal(f.jobs.get(follow.result.id).payload.follows.prior_id,id);
    const followRow=f.jobs.get(follow.result.id);
    Object.assign(followRow,{compute_stopped:false,sandbox_stop:{reason:'no_host_sandbox_ran',host_sandboxes:0,unverified:[]},claim:{state:'abandoned'}});
    const cancel=await entry.dispatch(e('tasks/cancel',{id:follow.result.id}),a);
    assert.equal(cancel.result.status.state,'canceled');
    assert.equal(cancel.result.metadata.compute_stopped,false);
    followRow.compute_stopped=true;
    assert.equal((await entry.dispatch(e('tasks/get',{id:follow.result.id}),a)).result.metadata.compute_stopped,true);

    f.revoke();
    await assert.rejects(entry.dispatch(e('tasks/get',{id}),a));
  }finally{f.db.close();}
});
test('Gemini profile uses documented native bearer/card fields; v1 SDK sees same task and denies no principal',async()=>{
  const f=fixture();
  try{
    const profile=readFileSync(new URL('../integrations/harnesses/gemini/dalan.md',import.meta.url),'utf8').split('---')[1];
    assert.match(profile,/^kind: remote$/m);assert.match(profile,/^name: dalan$/m);
    assert.match(profile,/^agent_card_url: https:.*\/a2a\/agent-card$/m);
    assert.match(profile,/^  type: http\n  scheme: Bearer\n  token: \$DALAN_A2A_REQUESTER_BEARER$/m);
    const entry=f.make();
    assert.equal(entry.card().securitySchemes.bearer.scheme,'bearer');
    assert.equal(entry.card('1.0').supportedInterfaces[0].protocolVersion,'1.0');
    const legacy=await entry.dispatch(send('synthetic-op','Dalan fake deployment proof'),a);
    const v1=await entry.dispatch(e('GetTask',{id:legacy.result.id}),a,'1.0');
    assert.equal(v1.error,undefined,JSON.stringify(v1));
    assert.equal(v1.result.contextId,legacy.result.contextId);
    await assert.rejects(entry.dispatch(e('GetTask',{id:legacy.result.id}),null,'1.0'));
  }finally{f.db.close();}
});
test('initial unknown acceptance can later recover by GET without resubmitting',async()=>{
  const db=new DatabaseSync(':memory:');
  let saved, available=false, offers=0;
  try{
    const entry=createA2aRequester({db,endpoint,worker:'fixture',credential:c=>'synthetic-'+c,authorize:p=>p===a,
      admin:async(route,{payload})=>{
        if(route==='/submit'){
          offers++;
          saved={request_id:payload.assignment.request_id,subagent_id:payload.subagent_id,status:'queued'};
          throw Error('transport dropped reply');
        }
        if(!available)throw Error('read momentarily unavailable');
        return saved;
      }});
    const unknown=await entry.dispatch(send('original-operation','one initial offer'),a);
    assert.equal(unknown.result.metadata.acceptance,'unconfirmed');
    available=true;
    const known=await entry.dispatch(e('tasks/get',{id:unknown.result.id}),a);
    assert.equal(known.result.metadata.acceptance,undefined);
    assert.equal(known.result.contextId,unknown.result.contextId);
    assert.equal(offers,1);
  }finally{db.close();}
});

test('startup requires separately approved exact origin, principal, connection and unexpired requester profile', () => {
  const workers={workers:new Map([['client',{}],['inbound',{}]])};
  const now=Date.parse('2026-12-18T10:00:00.000Z'),origin='https://fixture.invalid';
  const ok={builtin:true,worker:'client',connection:'c1',target:'inbound',workers,
    origin,installedOrigin:origin,issuer:origin,subject:'fixture-subject',clientId:'fixture-client',
    expiresAt:'2026-12-18T11:00:00.000Z',now};
  assertA2aRequesterConfig(ok);
  for(const bad of [{builtin:false},{connection:''},{target:'client'},{target:'missing'},{worker:'missing'},
    {origin:undefined},{origin:'https://other.invalid'},{origin:origin+'/route'},
    {subject:undefined},{clientId:undefined},{expiresAt:undefined},{expiresAt:'2026-12-18T10:00:00.000Z'}])
    assert.throws(()=>assertA2aRequesterConfig({...ok,...bad}),/A2A requester requires/);
});

test('an admitted task keeps its ID through a bridge 5xx, and an open worker question reads as input-required',async()=>{
  const f=fixture();
  try{
    const entry=f.make();
    const {id}=(await entry.dispatch(send('op-5xx','The inert request'),a)).result;
    f.failGets(Object.assign(Error('synthetic bridge fault'),{kind:'http',http_status:503}));
    const unavailable=await entry.dispatch(e('tasks/get',{id}),a);
    assert.equal(unavailable.error,undefined,JSON.stringify(unavailable));
    assert.equal(unavailable.result.id,id);
    assert.equal(unavailable.result.metadata.status_unavailable,true);
    f.failGets(Object.assign(Error('synthetic refusal'),{kind:'http',http_status:403}));
    assert.ok((await entry.dispatch(e('tasks/get',{id}),a)).error,'a refusal is still not-found');
    f.failGets(null);
    const job=f.jobs.get(id);
    job.status='claimed';
    job.lifecycle_events=[{type:'working',reason:null},{type:'waiting',reason:'question:ask:q1'}];
    assert.equal((await entry.dispatch(e('tasks/get',{id}),a)).result.status.state,'input-required');
    job.lifecycle_events.push({type:'waiting',reason:'question:answer:q1'},{type:'working',reason:'question:consume:q1'});
    assert.equal((await entry.dispatch(e('tasks/get',{id}),a)).result.status.state,'working');
  }finally{f.db.close();}
});

test('A2A task status only settles the exact question, including after adapter restart',async()=>{
  const f=fixture();
  try{
    let entry=f.make();
    const {id,contextId}=(await entry.dispatch(send('question-scope','One inert assignment'),a)).result;
    const job=f.jobs.get(id);
    job.status='claimed';
    job.lifecycle_events=[
      {type:'waiting',reason:'question:ask:q-prior'},
      {type:'waiting',reason:'question:ask:q'},
      {type:'waiting',reason:'question:answer:q-prior'},
      {type:'working',reason:'question:consume:q-prior'},
      {type:'working',reason:'question:consume:q:other'},
    ];
    entry=f.make();
    for(const [method,version,status] of [['tasks/get',undefined,'input-required'],['GetTask','1.0','TASK_STATE_INPUT_REQUIRED']]){
      const reply=await entry.dispatch(e(method,{id}),a,version);
      assert.equal(reply.result.id,id);
      assert.equal(reply.result.contextId,contextId);
      assert.equal(reply.result.status.state,status);
      assert.equal(reply.result.metadata.reason,'worker_question');
    }
    job.lifecycle_events.push({type:'waiting',reason:'question:answer:q'});
    assert.equal((await entry.dispatch(e('tasks/get',{id}),a)).result.status.state,'working');
    job.lifecycle_events=[
      {type:'waiting',reason:'question:ask:q'},
      {type:'waiting',reason:'question:ask:q-newer'},
      {type:'working',reason:'question:consume:q-newer'},
    ];
    assert.equal((await entry.dispatch(e('tasks/get',{id}),a)).result.status.state,'input-required');
    assert.equal(f.offers.length,1);
  }finally{f.db.close();}
});

test('request and perform remain separate across exact credential, stale epoch and transport session',async()=>{
  const now0=Date.parse('2026-12-18T10:00:00.000Z'),origin='https://fixture.invalid';
  const workers={workers:new Map([['requester',{}],['performer',{}]])};
  const profile=assertA2aRequesterConfig({builtin:true,worker:'requester',connection:'fixture-request-connection',
    target:'performer',workers,origin,installedOrigin:origin,issuer:origin+'/issuer',subject:'fixture-subject',
    clientId:'fixture-request-client',expiresAt:'2026-12-18T11:00:00.000Z',now:now0});
  let now=now0,live=true,adminCalls=0,job;
  const requester={builtin:true,connection:{worker:'requester'},subject:profile.subject,
    issuer:profile.issuer,client_id:profile.clientId,connection_id:profile.connection,scopes:new Set(['dalan.read','dalan.work'])};
  const performer={...requester,worker:'performer',connection:{worker:'performer'},client_id:'fixture-perform-client',
    connection_id:'fixture-perform-connection'};
  const db=new DatabaseSync(':memory:'),store=new Store(':memory:');
  try{
    const api=createA2aRequester({db,endpoint:origin+'/a2a',worker:'performer',
      authorize:p=>permitsA2aRequester(profile,p,{now,connectionIsLive:c=>live&&c===profile.connection}),
      credential:context=>'inert-request-receipt-'+context,admin:async(route,{token,payload})=>{
        adminCalls++;
        assert.match(token,/^inert-request-receipt-/);
        if(route==='/submit'){
          assert.equal(payload.worker,'performer');
          assert.equal(payload.assignment.execution_scope,'read-only');
          assert.deepEqual(payload.assignment.inputs,[]);
          job={request_id:payload.assignment.request_id,subagent_id:payload.subagent_id,status:'queued'};
        }
        return job;
      }});
    const sent=await api.dispatch(send('one-fixture-operation','Inert scoped request.'),requester);
    assert.ok(sent.result.id);
    const read=e('tasks/get',{id:sent.result.id}),seen=adminCalls;

    // Synthetic credentials only: no alternate requester can handle this exact job.
    for(const other of [performer,{...requester,client_id:'different-fixture-client'},
      {...requester,connection_id:'different-fixture-connection'},{...requester,issuer:origin+'/other'},
      {...requester,subject:'different-fixture-subject'}]){
      await assert.rejects(api.dispatch(read,other));
    }
    live=false;
    await assert.rejects(api.dispatch(read,requester));
    live=true;
    now=profile.deadline; // equality is already expired
    await assert.rejects(api.dispatch(read,requester));
    assert.equal(adminCalls,seen);

    // The two MCP runtime callers (ordinary dispatch and listen reauth) share
    // worker resolution before reading or issuing the transport session.
    assert.throws(()=>resolveWorker(workers,requester,{requesterOnly:profile}),{code:'requester_only_connection'});
    assert.throws(()=>resolveWorker(workers,{...requester,connection_id:'rotated-fixture'},{requesterOnly:profile}),
      {code:'requester_only_connection'});
    assert.equal(resolveWorker(workers,performer,{requesterOnly:profile}),'performer');
    assert.equal(loadRequesterOnlyConnections(db).size,0);
    loadRequesterOnlyConnections(db,profile);
    const reloaded=loadRequesterOnlyConnections(db); // profile disabled on restart
    assert.throws(()=>resolveWorker(workers,requester,{requesterConnections:reloaded}),{code:'requester_only_connection'});
    assert.equal(resolveWorker(workers,performer,{requesterConnections:reloaded}),'performer');
    assert.equal(canUseWorkerConnection('performer',profile.connection,{requesterConnections:reloaded}),false);
    assert.equal(canUseWorkerConnection('performer',performer.connection_id,{requesterConnections:reloaded}),true);
    const session=issueTransportSession(store.db,performer,new Date(now0));
    assert.ok(observeTransportSession(store.db,session,performer));
    assert.equal(observeTransportSession(store.db,session,{...performer,connection_id:'other-fixture'}),null);

    // Install this inert accepted worker claim in the in-memory store. No
    // execution, real approval, credentials, local host or endpoint involved.
    const assignment={schema_version:1,request_id:sent.result.id,brief:'Inert work.',inputs:[],
      execution_scope:'read-only',expected_output:'Inert'};
    store.submit(assignment,{mode:'none'},null,'inert-owner',false,null,'normal',null,assignment,null,'dot');
    store.destinationProfile=()=>store.workers;
    store.connectionIsLive=id=>id===performer.connection_id||id==='other-fixture';
    const take=(who)=>store.claim(assignment.request_id,who,'local-principal',8,null,'dot',null,60000,null,performer.connection_id);
    const old=take('original fixture runner');
    store.releaseWorkerClaim(assignment.request_id,old.claim_id,old.epoch,'fixture stopped',{connectionId:performer.connection_id});
    const held=take('current fixture runner');
    const readClaim=()=>store.assertClaim(assignment.request_id,held.claim_id,'local-principal','dot',{revive:false});
    const c=readClaim();
    assert.equal(c.epoch,2);
    assert.throws(()=>store.assertMutationConnection(assignment.request_id,c,'other-fixture'), error=>error.destination?.error==='connection_not_live');
    const before=store.db.prepare('SELECT claim_id,epoch,connection_id FROM claims WHERE request_id=?').get(assignment.request_id);
    store.assertMutationConnection(assignment.request_id,c,performer.connection_id);
    assert.throws(()=>store.assertClaim(assignment.request_id,old.claim_id,'local-principal','dot',{revive:false}),/invalid claim/);
    assert.deepEqual(store.db.prepare('SELECT claim_id,epoch,connection_id FROM claims WHERE request_id=?').get(assignment.request_id),before);
  }finally{db.close();store.db.close();}
});


const time0=Date.parse('2026-12-18T10:00:00.000Z'), fixtureOrigin='https://fixture.invalid';
const fixturePrincipal={builtin:true,subject:'owner',issuer:fixtureOrigin+'/fixture-path/oauth',
  client_id:'fixture-client',connection_id:'fixture-connection',worker:'requester',connection:{worker:'requester'},
  scopes:new Set(['dalan.read','dalan.work'])};
const fixtureSettings={worker:'requester',connection:fixturePrincipal.connection_id,
  target:'performer',subject:fixturePrincipal.subject,origin:fixtureOrigin,clientId:fixturePrincipal.client_id,
  expiresAt:new Date(time0+60_000).toISOString()};
const fixtureConfig={builtin:true,installedOrigin:fixtureOrigin,issuer:fixturePrincipal.issuer,expectedSubject:'owner',
  workers:{workers:new Map([['requester',{}],['performer',{}],['other',{}]])},now:time0};

test('expired requester approval stops writes, not exact same-principal receipt lookup',()=>{
  const profile=assertA2aRequesterConfig({...fixtureConfig,...fixtureSettings});
  const opts={now:profile.deadline,connectionIsLive:id=>id===profile.connection};
  assert.equal(permitsA2aRequester(profile,fixturePrincipal,{...opts,operation:'read'}),true);
  assert.equal(permitsA2aRequester(profile,fixturePrincipal,{...opts,operation:'submit'}),false);
  assert.equal(permitsA2aRequester(profile,fixturePrincipal,{...opts,operation:'cancel'}),false);
  assert.equal(permitsA2aRequester(profile,{...fixturePrincipal,subject:'another-owner'},{...opts,operation:'read'}),false);
  assert.equal(permitsA2aRequester(profile,fixturePrincipal,{...opts,operation:'read',connectionIsLive:()=>false}),false);
});

test('legacy and renewed requester tasks retain original bytes and receipt without broad alternate access',async()=>{
  const db=new DatabaseSync(':memory:'),jobs=new Map(),contexts=new Map(),offers=[],calls=[];
  const secret='inert-home-secret', oldSecret='inert-operator-secret';
  let now=time0;
  const oldToken=context=>createHmac('sha256',oldSecret).update('a2a-requester-owner:'+context).digest('hex');
  const complete=(id,value)=>Object.assign(jobs.get(id),{status:'finished',report:{outcome:'completed',result:value,receipt_id:id+'-fixture-receipt'}});
  const admin=async(route,{token,payload,subagentOwner})=>{
    calls.push(route);
    if(route==='/submit'){
      const task=payload.assignment.request_id,context=payload.subagent_id,prior=payload.follows;
      if(prior){
        assert.equal(subagentOwner,contexts.get(context).token);
        assert.equal(prior.prior_token,jobs.get(prior.prior_id).token);
      }else if(!contexts.has(context))contexts.set(context,{token,target:payload.worker});
      assert.equal(jobs.has(task),false,'the exact committed submission must not be repeated');
      offers.push({task,token});
      const row={status:'queued',request_id:task,subagent_id:context,token,target:payload.worker};
      jobs.set(task,row);return row;
    }
    if(!route.startsWith('/get?'))throw Error('no mutations allowed in this fixture');
    const id=new URL(route,fixtureOrigin).searchParams.get('id'),row=jobs.get(id);
    if(!row||row.token!==token)throw Error('fixture owner mismatch');
    return row;
  };
  try{
    const old=createA2aRequester({db,endpoint,worker:'performer',credential:oldToken,admin,authorize:p=>p===fixturePrincipal});
    const submitted=(await old.dispatch(send('pre-upgrade','Original 0.9.90 work'),fixturePrincipal)).result;
    complete(submitted.id,'original exact receipt bytes\r\n');
    const make=(expiresAt,target='performer')=>{
      const profile=assertA2aRequesterConfig({...fixtureConfig,...fixtureSettings,expiresAt,target,now,allowExpired:true});
      const creds=requesterAuthority.requesterOwnerCredentials({profile,secret,legacySecret:oldSecret,
        ownsTask:(row,token)=>{const job=jobs.get(row.task_id);return job?.token===token&&job.target===target&&job.subagent_id===row.context_id;},
        ownsContext:(context,token)=>{const binding=contexts.get(context);return binding?.token===token&&binding.target===target;}});
      const api=createA2aRequester({db,endpoint,worker:target,...creds,admin,authorize:(p,operation)=>permitsA2aRequester(
        profile,p,{now,operation,connectionIsLive:id=>id===profile.connection})});
      return {api,creds};
    };
    let {api,creds}=make(fixtureSettings.expiresAt);
    const read=id=>e('tasks/get',{id});
    const found=(await api.dispatch(read(submitted.id),fixturePrincipal)).result;
    assert.equal(found.artifacts[0].parts[0].text,'original exact receipt bytes\r\n');
    assert.equal(found.metadata.receipt_id,submitted.id+'-fixture-receipt');
    const {id:follow}= (await api.dispatch(send('new-follow','New approved continuation',submitted.contextId),fixturePrincipal)).result;
    assert.notEqual(offers[1].token,offers[0].token);
    assert.equal(offers[1].token,creds.credential(submitted.contextId));
    complete(follow,'new stable receipt');
    const stable=creds.credential(submitted.contextId);
    now=time0+60_000;
    assert.equal((await api.dispatch(read(follow),fixturePrincipal)).result.metadata.receipt_id,follow+'-fixture-receipt');
    assert.equal((await api.dispatch(send('pre-upgrade','Original 0.9.90 work'),fixturePrincipal)).result.id,submitted.id);
    assert.ok((await api.dispatch(send('expired-new','No approval'),fixturePrincipal)).error);
    assert.ok((await api.dispatch(e('tasks/cancel',{id:follow}),fixturePrincipal)).error);
    await assert.rejects(api.dispatch(read(follow),{...fixturePrincipal,subject:'other-owner'}));
    assert.equal(offers.length,2);
    assert.ok(calls.every(x=>x==='/submit'||x.startsWith('/get?')));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM inbound_a2a_tasks').get().n,2);
    ({api,creds}=make(new Date(now+90_000).toISOString()));
    assert.equal(creds.credential(submitted.contextId),stable);
    assert.equal((await api.dispatch(e('GetTask',{id:follow}),fixturePrincipal,'1.0')).result.metadata.receipt_id,follow+'-fixture-receipt');
    assert.ok((await api.dispatch(read(submitted.id),fixturePrincipal)).result);
    assert.ok((await make(new Date(now+90_000).toISOString(),'other').api.dispatch(read(submitted.id),fixturePrincipal)).error);
    assert.equal(offers.length,2);
  }finally{db.close();}
});

test('optional requester config reports typed disablement and keeps validated requester-only role on failed startup',()=>{
  const db=new DatabaseSync(':memory:');
  let builds=0;
  const boot=(settings,build=()=>{builds++;return {}})=>requesterAuthority.configureA2aRequester({db,settings,config:fixtureConfig,build});
  try{
    assert.equal(boot({expiresAt:fixtureSettings.expiresAt}).code,'a2a_requester_config_incomplete');
    assert.equal(boot({...fixtureSettings,subject:'wrong'}).code,'a2a_requester_config_invalid');
    assert.equal(boot({...fixtureSettings,expiresAt:new Date(time0+3*86400000).toISOString()}).code,'a2a_requester_config_invalid');
    assert.equal(builds,0);
    const failed=boot(fixtureSettings,()=>{throw Error('inert missing secret')});
    assert.equal(failed.requester,null);
    assert.equal(failed.code,'a2a_requester_startup_unavailable');
    const reloaded=boot({});
    assert.equal(reloaded.requester,null);
    assert(reloaded.requesterConnections.has(fixtureSettings.connection));
    const external={connection_id:fixtureSettings.connection,builtin:false};
    assert.throws(()=>resolveWorker({...fixtureConfig.workers,resolve:()=> 'performer'},external,reloaded),{code:'requester_only_connection'});
    assert.equal(resolveWorker({...fixtureConfig.workers,resolve:()=> 'performer'},{...external,connection_id:'distinct'},reloaded),'performer');
    const expired=boot({...fixtureSettings,expiresAt:new Date(time0).toISOString()});
    assert.equal(expired.state,'recovery_only');
    assert.equal(expired.code,'a2a_requester_approval_expired');
    assert.equal(builds,1);
  }finally{db.close();}
});


test('offline requester gate checks the installed issuer path and the subject the AS actually emits',async()=>{
  const {builtinIssuer,ACCOUNT}=await import('./as.mjs');
  const issuer=builtinIssuer(fixtureOrigin,fixtureOrigin+'/fixture-path/mcp');
  assert.equal(issuer,fixturePrincipal.issuer);
  const profile=assertA2aRequesterConfig({...fixtureConfig,...fixtureSettings,issuer});
  const connection={client_id:fixturePrincipal.client_id,connection_id:fixturePrincipal.connection_id,scopes:'dalan.read dalan.work'};
  const installed={issuer,account:ACCOUNT,worker:'requester',connection,now:time0};
  requesterAuthority.assertInstalledA2aRequester(profile,installed);
  for(const bad of [{issuer:fixtureOrigin},{account:'wrong-owner'},{connection:{...connection,scopes:'dalan.read'}},{connection:{...connection,client_id:'different'}}])
    assert.throws(()=>requesterAuthority.assertInstalledA2aRequester(profile,{...installed,...bad}),/do not match/);
});

test('A2A holds before inserting a new task but existing task reads and retries continue',async()=>{
  const f=fixture();
  try {
    const opened=f.make();
    const admitted=(await opened.dispatch(send('old-recovery-op','Existing inert work'),a)).result;
    const held=f.make(()=>({code:'recovery_point_unverified',error:'SYNTHETIC_PRIVATE_OPERATOR_NOTE',retry_after_seconds:15}));
    const refusal=await held.dispatch(send('new-recovery-op','New inert work'),a);
    assert.match(JSON.stringify(refusal.error),/recovery_point_unverified/);
    assert.doesNotMatch(JSON.stringify(refusal.error),/SYNTHETIC_PRIVATE_OPERATOR_NOTE/);
    assert.match(JSON.stringify(refusal.error),/"request_certainty":"declined"/);
    assert.match(JSON.stringify(refusal.error),/"retry_after_seconds":"15"/);
    assert.equal(f.db.prepare('SELECT count(*) n FROM inbound_a2a_tasks').get().n,1);
    assert.equal(f.offers.length,1);
    assert.equal((await held.dispatch(e('tasks/get',{id:admitted.id}),a)).result.id,admitted.id);
    assert.equal((await held.dispatch(send('old-recovery-op','Existing inert work'),a)).result.id,admitted.id);
  } finally { f.db.close(); }
});

test('persisted task resumes across the recovery hold; a typed recovery response never becomes invalid',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    let hold=false, cuts=0, submitted;
    const continueAccepted=(payload,stillPending,send)=>{
      assert.equal(stillPending(),true);
      return send(payload.assignment.request_id);
    };
    const make=()=>createA2aRequester({db,endpoint,worker:'fixture',credential:c=>'synthetic-'+c,authorize:p=>p===a,
      continueAccepted,recoveryRefusal:()=>hold?{
        code:'recovery_point_unverified',error:'Run dalan backup',retry_after_seconds:30,
      }:null,admin:async(route,{payload,acceptedRecoveryReplay})=>{
        if(route==='/submit'){
          cuts++;
          if(cuts===1)throw Object.assign(Error('fixture crash before assignment write'),{kind:'transport'});
          if(cuts===2)throw Object.assign(Error('SYNTHETIC_PRIVATE_ADMIN_NOTE'),{kind:'http',http_status:503,
            request_certainty:'declined',code:'recovery_point_unverified',retry_after_seconds:1000000});
          assert.equal(acceptedRecoveryReplay,payload.assignment.request_id);
          return submitted={request_id:payload.assignment.request_id,subagent_id:payload.subagent_id,status:'queued'};
        }
        if(!submitted)throw Error('not assigned yet');
        return submitted;
      }});
    const original=send('persisted-op','The same accepted intent');
    const lost=await make().dispatch(original,a);
    assert.equal(lost.result.metadata.acceptance,'unconfirmed');
    assert.equal(db.prepare('SELECT submitted FROM inbound_a2a_tasks').get().submitted,0);
    hold=true;
    const entry=make();
    const fresh=await entry.dispatch(send('fresh-op','Unaccepted intent'),a);
    assert.ok(fresh.error,'new work stays on hold');
    assert.equal(cuts,1);
    const held=await entry.dispatch(original,a);
    assert.match(JSON.stringify(held.error),/recovery_point_unverified/);
    assert.doesNotMatch(JSON.stringify(held.error),/SYNTHETIC_PRIVATE_ADMIN_NOTE/);
    assert.match(JSON.stringify(held.error),/"retry_after_seconds":"900"/);
    assert.doesNotMatch(JSON.stringify(held.error),/A single bounded text message/);
    const retried=await entry.dispatch(original,a);
    assert.equal(retried.error,undefined);
    assert.equal(retried.result.id,lost.result.id);
    assert.equal(db.prepare('SELECT submitted FROM inbound_a2a_tasks').get().submitted,1);
  } finally { db.close(); }
});

test('A2A 1.0 sends only fixed recovery data and a safe default retry hint',async()=>{
  const f=fixture();
  try {
    const api=f.make(()=>({code:'recovery_point_unverified',error:'SYNTHETIC_PRIVATE_A2A_DETAIL',
      retry_after_seconds:'600',operator_detail:'SYNTHETIC_PRIVATE_A2A_DETAIL'}));
    const wire=await api.dispatch(e('SendMessage',{message:{messageId:'v1-held',role:'ROLE_USER',parts:[{text:'Inert work'}]}}),a,'1.0');
    assert.equal(wire.result,undefined);
    assert.equal(wire.error.message,'New work is paused while Dalan verifies its recovery point. Retry the same request after the indicated delay.');
    assert.deepEqual(wire.error.data,[{reason:'RECOVERY_POINT_UNVERIFIED',domain:'dalan',
      metadata:{code:'recovery_point_unverified',request_certainty:'declined',retry_after_seconds:'1'}}]);
    assert.doesNotMatch(JSON.stringify(wire),/SYNTHETIC_PRIVATE_A2A_DETAIL/);
    assert.equal(f.offers.length,0);
  } finally {f.db.close();}
});
