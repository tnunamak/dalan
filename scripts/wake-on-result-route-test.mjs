// The route a job takes on submit: a continuing offer, a correction and the CLI carry resume:claude:<session> when the route
// function names one, and the store keeps it. Real in-memory Store; no bridge process, no model turn.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {parseDelivery,routeQualification} from '../src/destinations/index.mjs';
import {createRequesterWorkRoute,handleFrame} from '../src/mcp-stdio.mjs';

const handle='sg_'+'b'.repeat(43), owner='fixture-owner-token', worker='dot', route='resume:claude:595cb45e-a67f-4ec0-8c62-727ae9870028';
const assignment=(request_id,brief)=>({request_id,schema_version:1,brief,inputs:[],expected_output:'One label',execution_scope:'read-only'});
function fixture(t,returnRoute) {
  const store=new Store(':memory:'), saved=[], seen=[];
  t.after(()=>store.db.close());
  const work=createRequesterWorkRoute({credential:()=>owner,returnRoute,remember:(id,token,delivery)=>saved.push([id,delivery]),
    call:async(path,o)=>{
      if(path==='/status') return {owner_features:{continuing_subagents:1,active_correction:1}};
      if(path.startsWith('/subagent?')) return store.subagentHistory(handle,o.token,0);
      assert.equal(path,'/submit'); const p=o.payload; seen.push(p.delivery);
      const scope={id:p.subagent_id};
      const grant=store.checkSubagentSubmission(p.assignment.request_id,p.owner_token,scope,[p.follows?.prior_id,p.revises?.prior_id]);
      const r=store.submit(p.assignment,parseDelivery(p.delivery),null,p.owner_token,false,null,'normal',null,p.assignment,null,
        grant?.binding?.target_worker??worker,null,'none',null,null,p.command_key,null,null,null,null,null,p.revises,p.follows,undefined,scope,
        false,undefined,null,p.consumer??null,p.action??null,null,
        p.return_mode===undefined?null:{mode:p.return_mode,route:p.return_route});
      return {...r,...store.continuingAttribution(p.assignment.request_id)};
    }});
  const call=(name,args)=>handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},{requesterWork:work});
  return {store,saved,seen,call};
}
test('a host-followed Claude offer seals native exclusive mode and never gives the Store a receiver route',async t=>{
  const f=fixture(t,()=>({route:'none',mode:'native_followed',reason:'native_follower_exclusive'}));
  const id='wake-native-followed-offer';
  const reply=(await f.call('dalan_work_offer',{subagent_id:handle,worker,assignment:assignment(id,'Choose Cedar.')})).result;
  assert.equal(reply.isError,undefined,JSON.stringify(reply));
  assert.deepEqual(f.seen,['none']);
  assert.deepEqual(f.saved,[[id,'none']]);
  assert.equal(f.store.get(id).delivery_mode,'none');
  assert.equal(f.store.db.prepare('SELECT mode FROM w2_return_binding WHERE request_id=?').get(id)?.mode,'native_followed');
});

test('an offer carries the session route into the store and the owner receipt',async t=>{
  const f=fixture(t,()=>route);
  const r=(await f.call('dalan_work_offer',{subagent_id:handle,worker,assignment:assignment('wake-route-offer','Choose Cedar.')})).result;
  assert.equal(r.isError,undefined,JSON.stringify(r));
  assert.deepEqual(f.seen,[route]);
  assert.deepEqual(f.saved,[['wake-route-offer',route]]);
  const row=f.store.get('wake-route-offer');
  assert.equal(row.delivery_mode,route);
});
test('a correction accepts the same route; with wake off the route stays none',async t=>{
  const f=fixture(t,()=>route);
  await f.call('dalan_work_offer',{subagent_id:handle,worker,assignment:assignment('wake-route-first','Choose Cedar.')});
  const c=(await f.call('dalan_work_correct',{subagent_id:handle,prior_request_id:'wake-route-first',assignment:assignment('wake-route-fixed','Choose Birch.')})).result;
  assert.equal(c.isError,undefined,JSON.stringify(c));
  assert.equal(f.store.get('wake-route-fixed').delivery_mode,route);
  const off=fixture(t,()=>'none');
  const r=(await off.call('dalan_work_offer',{subagent_id:handle,worker,assignment:assignment('wake-route-none','Choose Cedar.')})).result;
  assert.equal(r.isError,undefined);
  assert.equal(off.store.get('wake-route-none').delivery_mode,'none');
  assert.deepEqual(off.saved,[['wake-route-none','none']]);
});
test('return_to is a declared tool argument and refuses a malformed route',async()=>{
  const listed=(await handleFrame({jsonrpc:'2.0',id:3,method:'tools/list',params:{}},{requesterWork:{}})).result.tools;
  for(const name of ['dalan_submit','dalan_work_offer','dalan_work_follow']) assert.ok(listed.find(t=>t.name===name)?.inputSchema.properties.return_to,name);
  const bad=await handleFrame({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'dalan_submit',arguments:{brief:'x',return_to:'t3:abc'}}},{});
  assert.ok(bad.result?.isError||bad.error,JSON.stringify(bad).slice(0,300));
});
test('the CLI accepts a resume route and still refuses a malformed one',()=>{
  const home=fs.mkdtempSync(path.join(process.env.TMPDIR??os.tmpdir(),'dalan-wake-cli-'));
  try {
    const run=deliver=>spawnSync(process.execPath,[path.resolve('bin/dalan.mjs'),'submit','--brief','x','--worker',worker,'--deliver',deliver,'--json'],
      {encoding:'utf8',env:{...process.env,HOME:home,DALAN_HOME:home},timeout:30000});
    assert.doesNotMatch(run(route).stderr+run(route).stdout,/invalid delivery/);
    assert.match(run('resume:claude:x').stderr+run('resume:claude:x').stdout,/invalid delivery/);
    const flag=run('resume:claude:--dangerously-skip-permissions'), other=run('resume:fixture:-session-100');
    assert.match(flag.stderr+flag.stdout,/invalid delivery/,'a session id is never a flag');
    assert.match(other.stderr+other.stdout,/invalid delivery/);
  } finally { fs.rmSync(home,{recursive:true,force:true}); }
});
test('the Store exposes what dalan status shows: counters used and remaining per kind, and the last dispositions',t=>{
  const store=new Store(':memory:'); t.after(()=>store.db.close());
  const status=store.w2Effects.status('owner',Date.now());
  assert.deepEqual([status.continue.chain_limit,status.continue.binding_limit_24h,status.continue.owner_24h.limit,status.continue.window_minutes],[2,4,8,15]);
  assert.deepEqual([status.attention.chain_limit_24h,status.attention.binding_limit_24h,status.attention.owner_24h.limit],[2,6,12]);
  assert.equal(status.continue.owner_24h.remaining,8); assert.deepEqual(status.recent,[]);
});
test('(P1-3) return_to refuses a session id that starts with a dash',async()=>{
  const bad=await handleFrame({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'dalan_submit',arguments:{brief:'x',return_to:'resume:claude:--dangerously-skip-permissions'}}},{});
  assert.ok(bad.result?.isError||bad.error,JSON.stringify(bad).slice(0,300));
  assert.match(JSON.stringify(bad),/return_to/);
});
test('M-241 resume reads back a turn only when the W2 host receipt is live',()=>{
  const legacy=routeQualification('resume');
  assert.deepEqual([legacy.readback,legacy.notification_only],['transport',true]);
  assert.match(legacy.summary,/notification only/);
  // A caller's own flag is not evidence.
  assert.deepEqual([routeQualification('resume',{host_receipt_live:true}).readback,routeQualification('resume',{hostReceiptLive:true}).readback],['transport','transport']);
  {
    const live=routeQualification('resume',{db:{prepare:sql=>{ assert.match(sql,/w2_host_receipts/); assert.match(sql,/state='active'/); return {get:()=>({one:1})}; }}});
    assert.deepEqual([live.readback,live.notification_only],['turn',false]);
    assert.match(live.summary,/turn readback/);
  }
  const noReceipt=routeQualification('resume',{db:{prepare:()=>({get:()=>undefined})}});
  assert.deepEqual([noReceipt.readback,noReceipt.notification_only],['transport',true]);
});
test('R-158 a turn_started receipt of a depaired installation does not make resume read back a turn',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE w2_host_receipts(receipt_id TEXT, effect_key TEXT, installation_id TEXT, incarnation INTEGER, stage TEXT);
    CREATE TABLE w2_installations(installation_id TEXT, incarnation INTEGER, state TEXT);
    INSERT INTO w2_host_receipts VALUES('r1','e1','inst-1',1,'turn_started');
    INSERT INTO w2_installations VALUES('inst-1',1,'revoked');`);
  assert.equal(routeQualification('resume',{db}).readback,'transport','a revoked installation\'s receipt is not live evidence');
  db.exec("UPDATE w2_installations SET state='active', incarnation=2");
  assert.equal(routeQualification('resume',{db}).readback,'transport','a receipt of an older incarnation is not live evidence');
  db.exec("UPDATE w2_installations SET incarnation=1");
  assert.equal(routeQualification('resume',{db}).readback,'turn','the current installation\'s receipt is');
  db.close();
});
