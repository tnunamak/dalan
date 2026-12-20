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
  // Granted threads are keyed by the environment they were claimed in, so a grant never crosses T3 environments.
  assert.deepEqual([...registry.t3Threads('t3_thread_read',principal)].map(([env,threads])=>[env,[...threads]]),[[environment,[thread]]]);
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

test('a proved pre-send refusal permits only fresh exact approval and clears its sole exposure',async t=>{
  const {store,dispatch,approve}=fixture(t);
  const read=()=>store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(request);
  const refused={code:'t3_send_not_attempted'};
  approve();
  await assert.rejects(()=>dispatch(args,()=>{throw Object.assign(new Error('fixture: no send'),{t3ErrorCode:'THREAD_SETTLED'});}),refused);
  assert.equal(store.exposureMark(read()),null);
  let calls=0;
  const sentinel=()=>++calls;
  await assert.rejects(()=>dispatch(args,sentinel),refused);
  approve({...scope,arguments:{...args,message:'changed fixture'}});
  await assert.rejects(()=>dispatch({...args,message:'changed fixture'},sentinel),refused);
  approve();
  assert.equal(await dispatch(args,sentinel),1);
  await assert.rejects(()=>dispatch(args,sentinel),{code:'already_dispatched'});
});

test('a pre-send code with uncertain adapter cleanup never retries after renewal',async t=>{
  const {dispatch,approve}=fixture(t);
  approve();
  await assert.rejects(()=>dispatch(args,()=>{throw Object.assign(new Error('fixture: uncertain'),{t3ErrorCode:'T3_PRE_DISPATCH',cleanupUnconfirmed:true});}),{code:'outcome_uncertain'});
  approve();
  await assert.rejects(()=>dispatch(args,()=>assert.fail('must not redispatch')),{code:'outcome_uncertain'});
});

test('standing send preserves a different disclosed tool kind as mixed',async t=>{
  const {store,dispatch,approve}=fixture(t);
  const read=()=>store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(request);
  store.db.prepare('UPDATE claims SET effect_exposed_at=?,effect_exposed_basis=? WHERE request_id=?')
    .run(store.stamp(),JSON.stringify({edge:'prior',tools:[tool],kinds:{[tool]:'command'}}),request);
  approve();
  await dispatch();
  assert.equal(store.exposureMark(read()).basis.kinds[tool],'mixed');
});

test('registry migration removes old built-in write rows on the same Store, even for initialized workers',t=>{
  const {store,approve}=fixture(t);
  for(const name of [tool,'t3_thread_create','t3_thread_set'])
    store.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at) VALUES (?,?,?)').run(name,'dot',store.stamp());
  approve();
  // A private grant remains; use another first-class worker key to represent a row not rewritten by approval.
  store.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at) VALUES (?,?,?)').run(tool,'muse',store.stamp());
  createToolRegistry({store}).initializeT3Grants([tool,'t3_thread_set','t3_thread_read'],['dot']);
  createToolRegistry({store});
  const rows=store.db.prepare('SELECT tool,worker FROM tool_grants ORDER BY worker,tool').all().map(r=>[r.tool,r.worker]);
  assert.deepEqual(rows,[[tool,'@dot'],['t3_thread_read','dot']]);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM tool_registry_log WHERE outcome='legacy_t3_write_removed'").get().n,3);
});

test('standing approval reports replacement',t=>{
  const {approve}=fixture(t);
  approve();
  assert.equal(approve({...scope,arguments:{...args,message:'other fixture'}}).replaced_active_approval,true);
});

test('standing approval cannot move to revised material',async t=>{
  const {store,dispatch,approve}=fixture(t);
  approve();
  store.db.prepare("UPDATE assignments SET revision='new fixture material' WHERE request_id=?").run(request);
  await assert.rejects(()=>dispatch(),denied);
});

test('standing approval cannot move to a later epoch',async t=>{
  const {store,dispatch,approve}=fixture(t);
  approve();
  store.db.prepare("UPDATE claims SET claim_id='fixture-next-claim',epoch=epoch+1 WHERE request_id=?").run(request);
  await assert.rejects(()=>dispatch(),denied);
});

test('the final send gate checks fresh environment after the ticket and before the inert transport',async()=>{
  const {dispatch}=await import('../src/t3-cli.mjs');
  const session={baseDir:'/unused-fixture',origin:'http://127.0.0.1:1',serverVersion:'fixture',environmentId:environment,token:'fixture-sentinel'};
  const command={type:'message.dispatch',threadId:thread};
  const calls=[];
  const input=observed=>({expectedEnvironment:environment,
    request:async()=>{calls.push('ticket');return {ticket:'fixture-ticket'};},
    readRuntime:async()=>{calls.push('observe');return {...session,environmentId:observed};},
    invoke:()=>{calls.push('sentinel');return 'fixture-only';}});
  await assert.rejects(()=>dispatch(session,command,input('changed')),{code:'T3_AUDIENCE_CHANGED'});
  assert.deepEqual(calls,['ticket','observe']);
  assert.equal(await dispatch(session,command,input(environment)),'fixture-only');
  assert.deepEqual(calls,['ticket','observe','ticket','observe','sentinel']);
});

test('a proved pre-send failure cannot subtract a concurrent standing exposure',async t=>{
  const {store,dispatch,approve}=fixture(t);
  const deferred=Promise.withResolvers();
  approve();
  const prior=assert.rejects(()=>dispatch(args,()=>deferred.promise),{code:'t3_send_not_attempted'});
  const next={...args,idempotency_key:'fixture-other-operation'};
  approve({...scope,arguments:next});
  await dispatch(next,()=>({fixture:'no external effect'}));
  deferred.reject(Object.assign(new Error('fixture: no send'),{code:'T3_PRE_DISPATCH'}));
  await prior;
  const claim=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(request);
  assert.match(store.fenceRefusal(claim),/^exposed_unproven:/);
});

test('tool grant CLI dry parser requires both send flags and reads the selected scope only',async()=>{
  const {parseToolGrantFlags}=await import('../src/tool-grant-cli.mjs');
  const files=[];
  const read=file=>{files.push(file);return JSON.stringify(scope);};
  const usage='both flags required';
  assert.throws(()=>parseToolGrantFlags(tool,'dot',['--for','10m'],usage,read),/both flags required/);
  assert.throws(()=>parseToolGrantFlags(tool,'dot',['--scope-file','fixture.json'],usage,read),/both flags required/);
  files.length=0;
  assert.deepEqual(parseToolGrantFlags(tool,'dot',['--scope-file','fixture.json','--for','10m'],usage,read),{name:tool,worker:'dot',scope,for:'10m'});
  assert.deepEqual(files,['fixture.json']);
  assert.deepEqual(parseToolGrantFlags('t3_thread_read','dot',[],usage,read),{name:'t3_thread_read',worker:'dot'});
});
