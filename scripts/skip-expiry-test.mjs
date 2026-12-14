#!/usr/bin/env node
// Skip expiry at store level with an injected clock: a queued worker assignment skipped_by_worker for >= 6 h (default) with
// passed_over >= 3 is cancelled with cancelled_reason 'skipped_by_worker' and a lifecycle event; everything else is untouched.
import http from 'node:http';
import {withConsumer} from './lib/test-consumer.mjs';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { parseWorkers } from '../src/workers.mjs';

const home=await mkdtemp(join(tmpdir(),'dalan-bridge-skip-expiry-'));
const assert=(ok,message)=>{if(!ok) throw new Error(message);};
const log=message=>console.log(`PASS ${message}`);
const MIN=60000,HOUR=3600000;
let now=Date.parse('2026-10-24T00:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const payload=id=>({schema_version:1,request_id:id,brief:`skip expiry ${id}`,inputs:[],expected_output:'findings',execution_scope:'read-only'});
const s=new Store(join(home,'s.db'),{now:()=>now,capacity:6,backgroundMaxInFlight:4});
const mark=(id,{at=now,passed=5}={})=>s.db.prepare('UPDATE assignments SET skipped_at=?,passed_over=? WHERE request_id=?').run(iso(at),passed,id);
const submit=(id,target)=>s.submit(payload(id),{mode:'none'},'','owner',false,null,'normal',null,payload(id),null,target);
try {
  for(const id of ['sk_old','sk_young','sk_fewpass','sk_claimed','sk_unmarked']) submit(id);
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the claimed row gets its own
  // profile (domain) so it can be claimed while the older queued rows stay queued.
  s.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run('["w1-fixture-other"]','sk_claimed');
  mark('sk_old'); mark('sk_young'); mark('sk_fewpass',{passed:2}); mark('sk_claimed');
  const c=s.claim('sk_claimed','dot','local-principal',6);
  now+=5*HOUR+59*MIN;
  assert(s.sweepSkipped().length===0,'swept before 6 h');
  now+=2*MIN; // sk_old is now 6 h 1 min old
  mark('sk_young',{at:now-HOUR});
  s.setPause('maintenance');assert(JSON.stringify(s.sweepSkipped())==='["sk_old"]'&&s.get('sk_old').status==='cancelled','maintenance did not sweep while paused');s.setPause(null);
  assert(s.sweepSkipped().length===0,'sweep not idempotent after resume');
  const got=s.get('sk_old');
  assert(got.status==='cancelled'&&got.cancelled_reason==='skipped_by_worker'&&got.cancelled_at===iso(now),'cancelled with reason: '+JSON.stringify([got.status,got.cancelled_reason]));
  const ev=s.db.prepare("SELECT type,actor,reason FROM lifecycle_events WHERE request_id='sk_old' ORDER BY id DESC LIMIT 1").get();
  assert(ev.type==='cancelled'&&ev.actor==='system'&&ev.reason==='skipped_by_worker','lifecycle: '+JSON.stringify(ev));
  for(const id of ['sk_young','sk_fewpass','sk_unmarked']) assert(s.get(id).status==='queued',id+' was cancelled');
  assert(s.get('sk_claimed').status==='claimed'&&s.claims()[0].claim_id===c.claim_id,'claimed row touched');
  assert(s.sweepSkipped().length===0,'sweep not idempotent');
  log('skipped+passed_over>=3+age>=6h is cancelled as skipped_by_worker (lifecycle cancelled/system), including while paused; younger, passed_over<3, unmarked and claimed rows stay; idempotent');

  // a target other than the default worker is untouched
  const ISS='https://idp.example/realm';
  const t=new Store(join(home,'t.db'),{now:()=>now,capacity:6,backgroundMaxInFlight:4,workers:parseWorkers({workers:{dot:{connections:[{issuer:ISS,subject:'owner',client_id:'c-dot'}]},lark:{connections:[{issuer:ISS,subject:'owner',client_id:'c-lark'}]}}})});
  t.submit(payload('sk_other'),{mode:'none'},'','owner',false,null,'normal',null,payload('sk_other'),null,'lark');
  t.db.prepare("UPDATE assignments SET skipped_at=?,passed_over=9 WHERE request_id='sk_other'").run(iso(now-9*HOUR));
  assert(t.sweepSkipped().length===0&&t.get('sk_other').status==='queued','non-default target swept');
  log('non-default target_worker is untouched');

  // the sender sees it: the get row (what wait reads) carries the reason, and the wait summary does too
  assert(s.get('sk_old').status==='cancelled'&&s.get('sk_old').cancelled_reason==='skipped_by_worker','get row');
  const server=await readFile(new URL('../src/server.mjs',import.meta.url),'utf8');
  assert(/status==='cancelled'&&row\.cancelled_reason\?\{cancelled_reason/.test(server),'waitSummary lacks cancelled_reason');
  log('get shows cancelled_reason skipped_by_worker; wait summary carries cancelled_reason for cancelled rows (exit 4)');

  // A paused or quiescing listing is not an opportunity for the worker to claim.
  const p=new Store(join(home,'p.db'),{now:()=>now,capacity:6});
  const rid='sk_paused';
  p.submit(payload(rid),{mode:'none'},'','owner');
  const listing=claimsAccepted=>p.recordListed(p.listPending('dot'),1,'dot',claimsAccepted);
  const state=()=>p.db.prepare('SELECT status,eligible_since,skipped_at FROM assignments WHERE request_id=?').get(rid);
  p.setPause('maintenance');
  listing();
  now+=11*MIN;
  listing();
  assert(state().status==='queued'&&state().eligible_since===null&&state().skipped_at===null,'paused listing marked an unclaimable job eligible or skipped');
  p.setPause(null);
  listing();
  now+=11*MIN;
  listing(false);
  assert(state().eligible_since===null&&state().skipped_at===null,'quiescing listing did not clear eligibility');
  listing();
  now+=9*MIN;
  listing();
  assert(state().skipped_at===null,'wait did not restart after claims resumed');
  now+=MIN;
  listing();
  assert(state().skipped_at===iso(now),'normal skip interval did not resume');
  log('paused and quiescing listings do not age the skip clock; the normal interval resumes');

  // A recent listing while paused must not create a pass-over.
  const unseen=new Store(':memory:',{now:()=>now,capacity:6});
  try {
    for(const id of ['sk_not_seen','sk_later']) unseen.submit(payload(id),{mode:'none'},'','owner');
    const count=()=>unseen.db.prepare("SELECT last_seen_listed_at,passed_over FROM assignments WHERE request_id='sk_not_seen'").get();
    const listing=unseen.listPending('dot');
    unseen.setPause('maintenance');
    unseen.recordListed(listing,1,'dot');
    assert(count().last_seen_listed_at===null,'paused listing cannot count as a fresh sighting');
    unseen.setPause(null);
    unseen.recordPassedOver('sk_later');
    assert(count().passed_over===0,'a later claim cannot pass over work only seen during a pause');
    unseen.recordListed(listing,1,'dot',false);
    assert(count().last_seen_listed_at===null,'quiescing listing cannot count either');
    unseen.recordListed(listing,1,'dot');
    unseen.recordPassedOver('sk_later');
    assert(count().passed_over===1,'a genuinely available listing still counts');
  } finally {unseen.db.close();}

  // A pause with no listing in it must not leave the pre-pause clock running.
  const q=new Store(join(home,'q.db'),{now:()=>now,capacity:6});
  q.submit(payload('sk_quiet'),{mode:'none'},'','owner');
  const qlist=()=>q.recordListed(q.listPending('dot'),1,'dot');
  const qstate=()=>q.db.prepare('SELECT eligible_since,skipped_at FROM assignments WHERE request_id=?').get('sk_quiet');
  qlist();
  q.setPause('maintenance');
  now+=11*MIN;
  q.setPause(null);
  qlist();
  assert(qstate().skipped_at===null&&qstate().eligible_since===iso(now),'a pause with no listing let the old clock skip the job on resume');
  now+=9*MIN;
  qlist();
  assert(qstate().skipped_at===null,'wait did not restart after an unlisted pause');
  now+=MIN;
  qlist();
  assert(qstate().skipped_at===iso(now),'normal skip interval did not resume after an unlisted pause');
  log('a pause with no listing in it restarts the skip clock on resume');

  // Ordinary restart preserves eligibility. Restart ending a quiesce does not count the quiesced interval.
  for(const quiesced of [false,true])
  {
    const {spawn}=await import('node:child_process');
    const {DatabaseSync}=await import('node:sqlite');
    const fixtureEnv=(await import('../src/test-support/fixture-env.mjs')).fixtureEnv;
    const repo=join(new URL('..',import.meta.url).pathname);
    const h=await mkdtemp(join(tmpdir(),'dalan-skip-restart-'));
    const env={...fixtureEnv(h),HOME:h,DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'0'};
    let srv,out,port,dead,call=0;
    const start=()=>{out='';port=undefined;dead=false;srv=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,detached:true,stdio:['ignore','pipe','pipe']});srv.once('exit',()=>{dead=true;});srv.stdout.on('data',b=>{out+=b;const m=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(out);if(m)port=Number(m[1]);});srv.stderr.on('data',()=>{});};
    const until=async what=>{const end=Date.now()+15000;while(!port&&!dead&&Date.now()<end)await new Promise(r=>setTimeout(r,20));assert(port,what);};
    const stop=async()=>{if(srv&&!dead){try{process.kill(-srv.pid,'SIGTERM');}catch{}while(!dead)await new Promise(r=>setTimeout(r,20));}};
    const admin=(route,method,body)=>new Promise((resolve,reject)=>{const q=http.request({socketPath:join(h,'.local/share/dalan/admin.sock'),path:route,method,headers:{'content-type':'application/json','x-operator-key':readFileSync(join(h,'.config/dalan/operator.key'),'utf8').trim()}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve(JSON.parse(b)));});q.on('error',reject);q.end(JSON.stringify(withConsumer(route,body??{})));});
    try {
      start();await until('server did not start');
      const secret=readFileSync(join(h,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
      const list=async()=>{const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name:'list_pending',arguments:{}}})});assert(r.status===200,'list_pending '+r.status);};
      {const sr=await admin('/submit','POST',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:payload('sk_boot_restart')});assert(!sr.error,'submit failed '+JSON.stringify(sr));}
      await list();
      if(quiesced) assert((await admin('/quiesce','POST',{on:true})).on===true,'quiesce did not close');
      await stop();
      // the process was down for 11 minutes: age the stamp the way real downtime would
      const old=new Date(Date.now()-11*MIN).toISOString();
      const d=new DatabaseSync(join(h,'.local/share/dalan/bridge.db'),{timeout:5000});
      const had=d.prepare("UPDATE assignments SET eligible_since=? WHERE request_id='sk_boot_restart' AND eligible_since IS NOT NULL").run(old).changes;
      d.close();
      assert(had===(quiesced?0:1),quiesced?'entering quiesce did not clear eligibility':'first listing did not stamp eligibility');
      start();await until('server did not restart');
      await list();
      const e=new DatabaseSync(join(h,'.local/share/dalan/bridge.db'),{timeout:5000});
      const row=e.prepare("SELECT skipped_at FROM assignments WHERE request_id='sk_boot_restart'").get();
      e.close();
      assert((row.skipped_at===null)===quiesced,quiesced?'quiesced time counted toward skipping':'ordinary restart discarded accrued eligibility');
      log(quiesced?'quiesce excludes time even when ended by restart':'ordinary restart preserves skip eligibility');
    } finally { await stop(); await rm(h,{recursive:true,force:true}); }
  }

  // Work performed on a different execution lane is not a refusal of the build.
  let busyNow = now;
  const busy = new Store(join(home, 'busy.db'), { now:()=>busyNow, capacity:6, backgroundMaxInFlight:12, skipExpireMs:5*MIN });
  try {
    const build = { ...payload('sk_waiting_build'), execution_scope:'implementation' };
    const queue = (p, execution) => busy.submit(p, {mode:'none'}, '', 'owner', false, null, 'normal', null, p, null, 'dot', execution);
    queue(build, 'host');
    const reviews = Array.from({length:10}, (_, i)=>payload('sk_waiting_review_'+i));
    for (const review of reviews) queue(review, 'worker');
    for (const review of reviews) {
      const listed = busy.listPending();
      assert(listed.find(x=>x.kind==='assignment')?.request_id===build.request_id, 'older build fell behind a newer review');
      busy.recordListed(listed, 1);
      const grant = busy.claim(review.request_id, 'dot', 'local-principal', 6);
      busy.finish(review.request_id, grant.claim_id, 'completed', 'done', 'done');
      busyNow += 3*MIN;
    }
    busy.recordListed(busy.listPending(), 1);
    const state = busy.db.prepare('SELECT status, skipped_at, passed_over FROM assignments WHERE request_id=?').get(build.request_id);
    assert(state.status==='queued' && state.skipped_at===null && state.passed_over===0, 'working reviews charged a waiting build as skipped');
    assert(busy.listPending().find(x=>x.kind==='assignment')?.request_id===build.request_id, 'build lost its queue position');
    assert(!busy.sweepSkipped().includes(build.request_id), 'skip sweep cancelled the waiting build');
    log('different-execution reviews leave an older host build queued and unskipped');
  } finally { busy.db.close(); }

  let clock=now;
  const working=new Store(join(home,'live-listing.db'),{now:()=>clock,capacity:6,backgroundMaxInFlight:12});
  try {
    const build={...payload('sk_live_build'),execution_scope:'implementation'};
    const review=payload('sk_live_review');
    for(const [row,execution] of [[build,'host'],[review,'worker']])
      working.submit(row,{mode:'none'},'','owner',false,null,'normal',null,row,null,'dot',execution);
    const grant=working.claim(review.request_id,'dot','local-principal',6);
    working.recordListed(working.listPending(),5);
    clock+=11*MIN;
    assert(working.liveWorkerClaims('dot')===1,'fixture lease must still be active');
    working.recordListed(working.listPending(),5);
    const state=()=>working.db.prepare('SELECT status,skipped_at,passed_over,eligible_since,listed_count FROM assignments WHERE request_id=?').get(build.request_id);
    const busy=state();
    assert(busy.status==='queued'&&busy.skipped_at===null&&busy.passed_over===0&&busy.eligible_since===null&&busy.listed_count>=2,'busy listing must not count as a refusal');
    log('busy worker holding a live claim leaves a waiting other-class row unskipped');
    working.finish(review.request_id,grant.claim_id,'completed','done','done');
    working.recordListed(working.listPending(),5);
    clock+=11*MIN;
    working.recordListed(working.listPending(),5);
    assert(state().skipped_at!==null,'idle worker must still mark the unclaimed job skipped');
  } finally { working.db.close(); }

  // configurable threshold
  const u=new Store(join(home,'u.db'),{now:()=>now,capacity:6,backgroundMaxInFlight:4,skipExpireMs:HOUR});
  u.submit(payload('sk_short'),{mode:'none'},'','owner');
  u.db.prepare("UPDATE assignments SET skipped_at=?,passed_over=3 WHERE request_id='sk_short'").run(iso(now-90*MIN));
  assert(JSON.stringify(u.sweepSkipped())==='["sk_short"]','custom threshold');
  log('skipExpireMs option (DOT_BRIDGE_SKIP_EXPIRE_HOURS) sets the threshold');
} finally { await rm(home,{recursive:true,force:true}); }
