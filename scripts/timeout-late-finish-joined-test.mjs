#!/usr/bin/env node
// A-48 (v3 T8): "Time out requester transport. Finish one still-authorized job, then a separate revoked attempt after a new
// grant." must "Join currently separate controls. Recover current receipt once; late attempt cannot overwrite. Mark unretained
// or unresolved evidence explicitly." The pieces were proved apart: the requester wait timeout (dot-worker-timeout-test), the
// old-epoch refusal (claim-epoch-test) and the cancelled-job late evidence (fault-cancel-finish-e2e). This runs them as one story
// on a real bridge: the requester's wait times out, the first grant is lost, a second grant finishes the job, the first grant's
// late finish is refused and kept nowhere, and the requester recovers exactly the second grant's receipt, once.
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { harness } from './fault-cancel-finish-e2e.mjs';

const h=await harness('timeout-late-finish');
let passed=false;
const pass=message=>console.log(`PASS ${message}`);
try {
  await h.start();
  const f=h.fixture(); await h.submit(f);
  const auth={'x-owner-capability':f.owner};
  // The worker side runs on a Store with a clock the test moves, so the first grant's lease can lapse.
  let clock=Date.now();
  const worker=fn=>{const s=new Store(h.dbPath,{now:()=>clock});try{return fn(s);}finally{s.db.close();}};
  const count=(sql,...a)=>h.inspect(s=>s.db.prepare(sql).get(...a).n);
  const wait=(extra='')=>h.admin(`/wait?id=${encodeURIComponent(f.id)}&timeout=1${extra}`,null,auth);

  // The first grant is taken; the requester's wait gives up before any result: a transport timeout, not an outcome.
  const first=worker(s=>s.claim(f.id,'dot','subject_a',6));
  const timedOut=await wait('&peek=1');
  assert.equal(timedOut.status,200,JSON.stringify(timedOut.body));
  assert.notEqual(timedOut.body.status,'finished','a timed-out wait carries no result');
  assert.equal(count('SELECT count(*) n FROM reports WHERE request_id=?',f.id),0);

  // The first grant is lost; a new grant (the next epoch) is the only one still authorized, and it finishes the job once.
  clock+=3*3600*1000;
  worker(s=>s.sweepStaleLeases());
  const second=worker(s=>s.claim(f.id,'dot','subject_b',6));
  assert.equal(second.epoch,first.epoch+1);
  const finished=worker(s=>s.finish(f.id,second.claim_id,'completed','current summary','current result','subject_b'));
  assert.equal(finished.duplicate,false); assert.equal(finished.result_authority,true);
  const report=()=>h.inspect(s=>({...s.db.prepare('SELECT receipt_id,outcome,summary,result FROM reports WHERE request_id=?').get(f.id)}));
  const current=report();
  assert.equal(current.receipt_id,finished.receipt_id);

  // The revoked attempt: the first grant, after the new grant, tries to finish with other text. It is refused as an invalid
  // claim and it overwrites nothing.
  const late=worker(s=>{try{s.finish(f.id,first.claim_id,'failed','late summary','late result','subject_a');return null;}catch(error){return error.message;}});
  assert.ok(late,'the late attempt was accepted');
  assert.match(late,/^invalid claim/,'refused as an invalid claim');
  assert.ok(!late.includes(second.claim_id),'the refusal does not disclose the current grant');
  assert.deepEqual(report(),current,'the late attempt overwrote the current result');
  // Unretained evidence is explicit: the refused attempt's text is stored nowhere (it is not late evidence either: that table
  // is for output filed after a cancel), and the refusal says so as an error rather than returning success.
  assert.equal(count('SELECT count(*) n FROM late_evidence WHERE request_id=?',f.id),0);
  assert.equal(count("SELECT count(*) n FROM reports WHERE request_id=? AND (summary LIKE '%late%' OR result LIKE '%late%')",f.id),0);
  assert.equal(count("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='completed'",f.id),1,'one completed event');
  // A repeat of the current grant's finish replays its receipt and never makes a second one; other text from it is refused too.
  const replay=worker(s=>s.finish(f.id,second.claim_id,'completed','current summary','current result','subject_b'));
  assert.deepEqual([replay.duplicate,replay.receipt_id],[true,current.receipt_id]);
  const other=worker(s=>{try{s.finish(f.id,second.claim_id,'completed','other','other result','subject_b');return null;}catch(error){return error.message;}});
  assert.equal(JSON.parse(other).error,'already_accepted');
  assert.deepEqual(report(),current);
  pass('after a timed-out wait and a lost first grant, the current grant finishes once; the first grant\'s late finish is refused and overwrites nothing');

  // The requester recovers the current receipt, and only it, however many times it asks.
  const recovered=await wait();
  assert.equal(recovered.status,200,JSON.stringify(recovered.body));
  assert.equal(recovered.body.status,'finished');
  assert.equal(recovered.body.receipt_id,current.receipt_id,'the wait after the timeout returns the current receipt');
  assert.equal(recovered.body.report_summary,'current summary');
  assert.equal(recovered.body.report_result,'current result');
  // Unresolved evidence is explicit: the lost first attempt is listed as an attempt with no observed start, and the start is
  // reported as unknown rather than as a start or a no-start.
  assert.deepEqual(recovered.body.timing.attempts.map(a=>[a.epoch,a.first_substantive_at]),[[first.epoch,null],[second.epoch,null]]);
  assert.equal(recovered.body.timing.start_receipt,'unknown');
  const again=await h.ownerGet(f);
  assert.equal(again.report.receipt_id,current.receipt_id,'a later read returns the same receipt');
  assert.equal(again.report.summary,'current summary');
  assert.equal(count('SELECT count(*) n FROM reports WHERE request_id=?',f.id),1,'one receipt exists');
  pass('the requester recovers the current receipt once after the transport timeout, and a later read returns the same one');
  passed=true;
} finally { if(passed)h.beginPassedTeardown(); await h.close(); }
