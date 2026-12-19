import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { adminSocketPath } from './admin-socket.mjs';
import { defaultPath } from './paths.mjs';
import { Store } from './store.mjs';
import { W4_CLOCK_DRIFT_PPM } from './w4-clock.mjs';
import { fixtureEnv } from './test-support/fixture-env.mjs';

const subject='local-principal',worker='dot',claimant='w1-holds';
const start=Date.parse('2026-12-14T00:00:00Z');
const MIN=60_000;

function fixture(t,ids) {
  const root=mkdtempSync(path.join(os.homedir(),'.tmp','dalan-w1-holds-'));
  let now=start;
  const store=new Store(path.join(root,'store.db'),{now:()=>now});
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  for(const request_id of ids) store.submit({schema_version:1,request_id,brief:'Hold fixture.',inputs:[],expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const claim=id=>store.claim(id,claimant,subject,8,null,worker,`acq-${id}`,60_000);
  const capability=id=>store.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(id).execution??'none';
  return {store,claim,capability,set:v=>{now=v;},advance:ms=>{now+=ms;},at:()=>now};
}
const hold=(store,over={})=>store.recordAllocatorHold({pool:worker,realm:worker,capability:'none',issuer:'provider-observer',authority:'auth-1',
  until:new Date(store.nowMs()+300_000).toISOString(),provenance:'verified',...over});
const refusal=fn=>{try{fn();}catch(e){return JSON.parse(e.message);}return null;};

test('a verified 300 s hold still refuses an ordinary claim at +130 s after a 120 s exchange expires',t=>{
  const {store,claim,capability,advance}=fixture(t,['a1','a2']);
  const cap=capability('a1');
  const h=store.recordAllocatorHold({pool:worker,realm:worker,capability:cap,issuer:'provider-observer',authority:'auth-1',until:new Date(store.nowMs()+300_000).toISOString()});
  const exchangeExpires=store.nowMs()+120_000;
  advance(130_000);
  assert.ok(store.nowMs()>exchangeExpires);
  assert.equal(refusal(()=>claim('a1')).error,'allocator_hold');
  assert.equal(refusal(()=>store.assertNoAllocatorHold(worker,worker,cap,'handoff')).error,'allocator_hold');
  advance(173_000); // past the cutoff by more than the 2 s clock uncertainty (M-351)
  assert.equal(claim('a1').request_id,'a1','the hold ends at its own cutoff');
  assert.equal(store.allocatorHold(h.id).cleared_at,null);
});

test('a hold on realm A never refuses realm B',t=>{
  const {store,claim,capability}=fixture(t,['b1']);
  // No grant path names realm-a (a worker's realm is its own name), so recording that hold is refused outright
  // rather than left unenforced in status.
  assert.equal(refusal(()=>hold(store,{realm:'realm-a',capability:capability('b1')})).error,'hold_realm_unknown');
  assert.equal(claim('b1').request_id,'b1');
  assert.equal(store.allocatorHoldFor(worker,'realm-b',capability('b1')),null);
  hold(store,{capability:'other-cap'});
  assert.equal(store.status().allocator_holds.find(h=>h.capability==='other-cap').state,'active','a hold on the worker realm is enforced');
});

test('a hold whose realm names no configured worker is refused at record time',t=>{
  const {store}=fixture(t,['u1']);
  const r=refusal(()=>hold(store,{realm:'no-such-worker'}));
  assert.equal(r?.error,'hold_realm_unknown',JSON.stringify(r));
  assert.match(r.message,/no-such-worker/);
  assert.match(r.message,/configured worker/);
  assert.equal(store.openAllocatorHolds().length,0,'the refused hold is not recorded');
  assert.equal(hold(store).realm,worker,'a hold on a known realm still records');
});

test('a hold whose pool differs from its realm is refused at record time',t=>{
  const {store}=fixture(t,['p1']);
  const r=refusal(()=>hold(store,{pool:'x'}));
  assert.equal(r?.error,'hold_pool_unknown',JSON.stringify(r));
  assert.match(r.message,/Pool "x"/);
  assert.equal(store.openAllocatorHolds().length,0,'the refused hold is not recorded');
});

test('only the issuer under the same authority clears a hold; maintenance never expires it early',t=>{
  const {store,claim,capability,advance}=fixture(t,['c1']);
  const h=hold(store,{capability:capability('c1')});
  for(const who of [{issuer:'other',authority:'auth-1'},{issuer:'provider-observer',authority:'auth-2'},{}])
    assert.equal(refusal(()=>store.clearAllocatorHold(h.id,who)).error,'allocator_hold_clear_refused');
  advance(299_000);
  assert.deepEqual(store.expireAllocatorHolds(),[]);
  assert.equal(refusal(()=>claim('c1')).error,'allocator_hold');
  advance(4_000); // lower bound past the cutoff, beyond the 2 s uncertainty (M-351)
  assert.deepEqual(store.expireAllocatorHolds(),[h.id]);
  assert.ok(store.allocatorHold(h.id).expired_at);
  const d=hold(store,{capability:capability('c1')});
  assert.equal(store.clearAllocatorHold(d.id,{issuer:'provider-observer',authority:'auth-1'}).cleared_by,'provider-observer/auth-1');
  assert.equal(claim('c1').request_id,'c1');
});

test('an unknown-provenance hold suppresses exchange only, and status lists holds',t=>{
  const {store,claim,capability}=fixture(t,['d1']);
  const cap=capability('d1');
  hold(store,{capability:cap,provenance:'unknown'});
  assert.equal(refusal(()=>store.assertNoAllocatorHold(worker,worker,cap,'exchange')).error,'allocator_hold');
  assert.equal(claim('d1').request_id,'d1');
  const status=store.status();
  assert.equal(status.allocator_holds.length,1);
  assert.equal(status.clock.state,'trusted');
});

// The finish exchange is a bridge-run claim on the "handoff" path (src/server.mjs runHandoff). A real bridge over HTTP: a worker with
// finish_handoff finishes a job while an unknown-provenance hold covers its route; the queued job must not be handed to it.
async function bridge(t) {
  const home=mkdtempSync(path.join(os.homedir(),'.tmp','dalan-w1-holds-server-'));
  const env=fixtureEnv(home,{DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_RESUME_IDLE_MS:'0'});
  delete env.DALAN_LEGACY_PROFILE;
  env.DALAN_WORKERS_FILE=path.join(home,'workers.json');
  fs.writeFileSync(env.DALAN_WORKERS_FILE,JSON.stringify({workers:{[worker]:{unmediated_effects:false,finish_handoff:{wait_ms:0},
    connections:[{issuer:'https://issuer.test',subject,client_id:'fixture'}]}},default_execution:'none'}),{mode:0o600});
  const server=spawn(process.execPath,['src/server.mjs'],{cwd:path.resolve(import.meta.dirname,'..'),env,detached:true,stdio:['ignore','pipe','pipe']});
  const stopped=new Promise(resolve=>server.once('exit',resolve));
  t.after(async()=>{
    try{process.kill(-server.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
    await stopped;rmSync(home,{recursive:true,force:true});
  });
  let out='',errors='',port;
  server.stdout.on('data',b=>{out+=b;port??=Number(/^MCP listening on [^\r\n]+:(\d+)\r?\n/m.exec(out)?.[1])||undefined;});
  server.stderr.on('data',b=>{errors+=b;});
  for(const deadline=Date.now()+15_000;!port&&server.exitCode===null&&Date.now()<deadline;) await new Promise(r=>setTimeout(r,25));
  assert.ok(port,`bridge did not start: ${errors}`);
  const read=name=>fs.readFileSync(path.join(home,'.config/dalan',name),'utf8');
  const secret=read('env').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1],operator={'x-operator-key':read('operator.key').trim()};
  const socketPath=adminSocketPath(defaultPath(home,'.local/share/dot-bridge'));
  const admin=(route,body,headers={})=>new Promise((resolve,reject)=>{
    const q=http.request({socketPath,path:route,method:'POST',headers:{'content-type':'application/json',...headers}},r=>{
      let b='';r.on('data',x=>{b+=x;});r.on('end',()=>resolve({status:r.statusCode,body:b?JSON.parse(b):null}));});
    q.on('error',reject);q.end(JSON.stringify(body));
  });
  let id=0;
  const ok=async(name,args={})=>{
    const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})});
    const {result}=await r.json();
    assert.equal(result.isError,false,JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  const submit=async request_id=>{
    const r=await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',consumer:'owner-digest',
      assignment:{schema_version:1,request_id,brief:`Hold fixture ${request_id}`,inputs:[],expected_output:'One line',execution_scope:'read-only'}});
    assert.equal(r.status,200,JSON.stringify(r.body));
  };
  const finish=job=>ok('finish',{request_id:job.request_id,claim_id:job.claim_id,outcome:'completed',summary:'done',result:'done'});
  return {admin,operator,ok,submit,finish};
}

test('an unknown-provenance hold stops the finish exchange on a real bridge; an ordinary claim still passes',async t=>{
  const b=await bridge(t);
  for(const id of ['hold-job-1','hold-job-2','hold-job-3']) await b.submit(id);
  const first=await b.ok('claim',{request_id:'hold-job-1',claimant:'fixture-worker'});
  // Control: with no hold, the finish exchange hands over the next queued job.
  const handed=await b.finish(first);
  assert.equal(handed.next_job?.request_id,'hold-job-2',JSON.stringify(handed));
  const recorded=await b.admin('/allocator-holds',{pool:worker,realm:worker,capability:'none',issuer:'provider-observer',authority:'auth-1',
    until:new Date(Date.now()+300_000).toISOString(),provenance:'unknown'},b.operator);
  assert.equal(recorded.status,200,JSON.stringify(recorded.body));
  const reply=await b.finish(handed.next_job);
  assert.equal(reply.next_job,undefined,`an unknown hold must suppress the finish exchange: ${JSON.stringify(reply)}`);
  // M-497: a hold-refused exchange ends 'held' with the hold reason, not 'no_matching_work'.
  assert.equal(reply.finish_exchange?.disposition,'held',JSON.stringify(reply.finish_exchange));
  assert.match(reply.finish_exchange?.hold_reason??'',/allocator hold/);
  assert.deepEqual((await b.ok('list_pending')).assignments.map(x=>x.request_id),['hold-job-3'],'the queued job stays queued');
  assert.equal((await b.ok('claim',{request_id:'hold-job-3',claimant:'fixture-worker'})).request_id,'hold-job-3','an ordinary claim is not suppressed');
});

// Trusted time is the W4 authority clock: the settlement drain arms it and every W1 gate reads the same instance.
// c.wall is the host wall clock and c.mono the same-boot elapsed clock; they move together unless a test splits them.
function armed(t) {
  const root=mkdtempSync(path.join(os.homedir(),'.tmp','dalan-w1-holds-'));
  const c={wall:start,mono:1_000_000};
  const store=new Store(path.join(root,'store.db'),{now:()=>c.wall,wallNow:()=>c.wall,elapsedNow:()=>c.mono,bootId:'boot-1',capacity:8,
    settlement:{intervalMs:0,horizonMs:24*60*MIN,maxDrainAgeMs:1_000_000,maxOldestDueAgeMs:1_000_000,clockUncertaintyMs:2_000}});
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  const submit=id=>store.submit({schema_version:1,request_id:id,brief:'Clock fixture.',inputs:[],expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const claim=id=>store.claim(id,claimant,subject,8,null,worker,`acq-${id}`,60_000);
  const capability=id=>store.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(id).execution??'none';
  const code=fn=>{try{fn();}catch(e){return e.code;}return null;};
  assert.equal(store.settlement.drain().status,'verified');
  return {store,c,submit,claim,capability,code};
}

test('a wall clock stepped below the high-water refuses new grants and releases nothing early',t=>{
  const {store,c,submit,claim,code}=armed(t);
  submit('e1');submit('e2');
  const first=claim('e1');
  const h=hold(store,{capability:'other-cap'});
  for(let i=0;i<10;i++){c.wall+=MIN;c.mono+=MIN;store.settlement.drain();}
  c.wall-=60*MIN;
  assert.equal(store.assessClock().reason,'wall_below_high_water');
  assert.equal(code(()=>claim('e2')),'clock_unverified');
  assert.equal(store.status().clock.state,'clock_unverified');
  assert.equal(store.status().clock.source,'settlement.clock');
  c.mono+=10*MIN;
  assert.deepEqual(store.sweepStaleLeases(),[]);
  assert.equal(store.db.prepare("SELECT state FROM claims WHERE request_id='e1'").get().state,'active');
  assert.equal(code(()=>store.clearAllocatorHold(h.id,{issuer:'provider-observer',authority:'auth-1'})),'clock_unverified');
  assert.equal(store.liveAllocatorHolds().length,1,'a hold is not released while the clock is untrusted');
  // The operator corrects the host clock; the drain records it and reopens rights once the overdue cohort is empty.
  c.wall+=70*MIN;
  store.settlement.drain();store.settlement.drain();
  assert.equal(store.assessClock().verified,true);
  assert.equal(claim('e2').request_id,'e2','trusted time back at the high-water clears the state');
  assert.equal(first.request_id,'e1');
});

// The old W1 check rolled its anchor forward every second, so 1 s lost per minute (17 ms a second) never reached its 5 s
// tolerance. The W4 clock keeps a fixed elapsed anchor, so the same drift trips it after about five minutes.
test('slow wall-clock drift trips the W4 clock: new grants are refused and a hold stays in force past its deadline',t=>{
  const {store,c,submit,claim,capability,code}=armed(t);
  submit('f1');submit('f2');
  const cap=capability('f1');
  assert.ok(claim('f1'),'a grant succeeds while the clock is trusted');
  const h=hold(store,{capability:cap,until:new Date(store.nowMs()+30*MIN).toISOString()});
  let tripped=null;
  for(let i=1;i<=45;i++) {
    c.mono+=MIN;c.wall+=MIN-1_000;
    store.settlement.drain();
    if(tripped===null&&!store.assessClock().verified) tripped=i;
  }
  assert.ok(tripped>=5&&tripped<=7,`drift tripped after ${tripped} min`);
  assert.equal(store.assessClock().reason,'wall_behind_elapsed');
  assert.equal(store.status().clock.state,'clock_unverified');
  // 45 elapsed minutes passed, beyond the hold's 30-minute deadline: the hold is not released and still refuses.
  assert.deepEqual(store.expireAllocatorHolds(),[]);
  assert.equal(store.liveAllocatorHolds().map(x=>x.id).join(),String(h.id));
  assert.equal(code(()=>store.assertAllocatorGrant(worker,cap==='none'?null:cap)),'clock_unverified');
  assert.equal(code(()=>claim('f2')),'clock_unverified');
  assert.equal(hold(store,{capability:'third-cap'}).capability,'third-cap','a hold seen on a drifted clock persists typed (M-353)');
  assert.deepEqual(store.sweepStaleLeases(),[],'no lease is released on a drifted clock');
});

// v3 W1.3 "One clock": on a running bridge the W4 authority clock decides trusted time for W1 holds and grants. A restart
// on a new boot whose wall clock jumped past a hold's cutoff is ambiguity, not progress: the bridge's maintenance round
// (server maintain: settlement drain, then expireAllocatorHolds) must not release the hold early or grant new work until
// the W4 clock requalifies.
test('after a restart on a new boot past a hold cutoff, maintenance keeps the hold until clock attestation and drain',t=>{
  const root=mkdtempSync(path.join(os.homedir(),'.tmp','dalan-w1-holds-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'store.db'), settlement={intervalMs:0,maxDrainAgeMs:1_000_000,maxOldestDueAgeMs:1_000_000};
  const c={wall:start,mono:1_000_000};
  const open=boot=>new Store(file,{now:()=>c.wall,wallNow:()=>c.wall,elapsedNow:()=>c.mono,bootId:boot,settlement});
  const maintain=s=>{s.settlement.drain();return s.expireAllocatorHolds();};
  let store=open('boot-a');
  assert.equal(store.settlement.drain().status,'verified');
  for(const request_id of ['r1','r2']) store.submit({schema_version:1,request_id,brief:'Hold fixture.',inputs:[],expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const cap=store.db.prepare("SELECT execution FROM assignments WHERE request_id='r1'").get().execution??'none';
  const h=hold(store,{capability:cap});
  store.db.close();
  // The host was off for ten minutes; the new boot's wall clock reads well past the 300 s cutoff.
  c.wall+=10*MIN; c.mono=5_000;
  store=open('boot-b');
  t.after(()=>{try{store.db.close();}catch{}});
  assert.deepEqual(maintain(store),[],'no hold is expired while the authority clock is unverified');
  assert.equal(store.allocatorHold(h.id).expired_at,null);
  assert.equal(store.status().clock.state,'clock_unverified');
  assert.equal(refusal(()=>store.assertTrustedClock()).error,'clock_unverified');
  // Steady samples on a different boot cannot bridge the unobserved gap.
  for(let i=0;i<8;i++){c.wall+=20_000;c.mono+=20_000;maintain(store);}
  assert.equal(store.status().clock.state,'clock_unverified');
  assert.equal(store.allocatorHold(h.id).expired_at,null);
  assert.equal(refusal(()=>store.assertTrustedClock()).error,'clock_unverified');
  // Fixture operator has verified the synthetic host clock; attestation still requires the normal drain.
  assert.equal(store.settlement.attestClock('fixture-operator').status,'draining');
  maintain(store);
  assert.equal(store.status().clock.state,'trusted');
  assert.ok(store.allocatorHold(h.id).expired_at,'the hold ends once trusted time proves its cutoff passed');
});

// M-351: with 2 s clock uncertainty a hold until T must not expire at wall time T, when the trusted lower
// bound is still T-2 s; it expires only once lower_ms reaches T.
test('hold expiry waits for the trusted lower bound under clock uncertainty',t=>{
  const {store,c}=armed(t);
  const h=hold(store,{capability:'uncertainty-cap'});
  c.wall+=300_000;c.mono+=300_000;store.settlement.drain();
  assert.equal(store.assessClock().lower_ms,h.until_wall_ms-2_000-Math.ceil(300_000*W4_CLOCK_DRIFT_PPM/1e6));
  assert.deepEqual(store.expireAllocatorHolds(),[],'wall time at the cutoff is not proof the cutoff passed');
  assert.equal(store.liveAllocatorHolds().length,1);
  c.wall+=2_000;c.mono+=2_000;store.settlement.drain();
  assert.deepEqual(store.expireAllocatorHolds(),[],'base margin alone does not cover elapsed-clock drift');
  const remaining=Math.ceil(302_000*W4_CLOCK_DRIFT_PPM/(1e6-W4_CLOCK_DRIFT_PPM));
  c.wall+=remaining-1;c.mono+=remaining-1;store.settlement.drain();
  assert.equal(store.assessClock().lower_ms,h.until_wall_ms-1);
  assert.deepEqual(store.expireAllocatorHolds(),[]);
  c.wall++;c.mono++;store.settlement.drain();
  assert.equal(store.assessClock().lower_ms,h.until_wall_ms);
  assert.deepEqual(store.expireAllocatorHolds(),[h.id]);
});

// M-353(a): a verified hold upgrades an open unknown hold on the same key instead of being blocked by it.
test('a verified hold upgrades an open unknown hold on the same key',t=>{
  const {store}=fixture(t,['g1']);
  const unknown=hold(store,{provenance:'unknown'});
  const verified=hold(store,{issuer:'verified-issuer',authority:'auth-2',until:new Date(store.nowMs()+600_000).toISOString()});
  assert.equal(verified.provenance,'verified');
  assert.equal(verified.issuer,'verified-issuer');
  assert.equal(store.openAllocatorHolds().length,1,'the unknown hold is upgraded, not duplicated');
  assert.ok(store.allocatorHoldFor(worker,worker,'none','claim'),'the upgraded hold now refuses ordinary claims');
  assert.equal(store.clearAllocatorHold(verified.id,{issuer:'verified-issuer',authority:'auth-2'}).cleared_by,'verified-issuer/auth-2');
  assert.equal(unknown.provenance,'unknown');
});

// M-353(b): a hold seen on an untrusted clock is persisted typed; only its expiry and clearing freeze.
test('a hold recorded on an untrusted clock persists with expiry and clearing frozen',t=>{
  const {store,c,code}=armed(t);
  for(let i=0;i<10;i++){c.wall+=MIN;c.mono+=MIN;store.settlement.drain();}
  c.wall-=60*MIN;
  assert.equal(store.assessClock().verified,false);
  const h=store.recordAllocatorHold({pool:worker,realm:worker,capability:'untrusted-cap',issuer:'provider-observer',authority:'auth-1',
    until:new Date(start+2*60*MIN).toISOString(),provenance:'verified'});
  assert.equal(h.provenance,'verified');
  assert.deepEqual(store.liveAllocatorHolds().map(x=>x.id),[h.id]);
  assert.deepEqual(store.expireAllocatorHolds(),[],'expiry stays frozen on an untrusted clock');
  assert.equal(code(()=>store.clearAllocatorHold(h.id,{issuer:'provider-observer',authority:'auth-1'})),'clock_unverified','clearing stays frozen');
});
