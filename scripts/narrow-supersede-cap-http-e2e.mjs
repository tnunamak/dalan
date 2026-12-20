#!/usr/bin/env node
// H2: the HTTP admission check must agree with Store.submit on supersede cap room.
import assert from 'node:assert/strict';
import { harness } from './fault-cancel-finish-e2e.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const h=await harness('narrow-supersede-cap',{legacyHome:true});
let passed=false;
try {
  // M-220: settlement capacity 6; each admitted job holds 3 units (M-514), so the two jobs left open below fill it exactly.
  await mkdir(join(h.home,'.config/dot-bridge'),{recursive:true});
  await writeFile(join(h.home,'.config/dot-bridge/limits.json'),JSON.stringify({settlement_capacity:6}),{mode:0o600});
  await h.start();
  const A=h.fixture(),P=h.fixture(),R=h.fixture(),R1=h.fixture(),R2=h.fixture();
  const submit=(f,extra={})=>h.admin('/submit',{delivery:'none',owner_token:f.owner,assignment:f.assignment,max_queued:1,...extra});
  const replace=(f,t,extra={})=>submit(f,{supersedes:{target_id:t.id,target_token:t.owner},...extra});
  const queued=()=>h.inspect(s=>s.db.prepare("SELECT count(*) n FROM assignments WHERE status='queued'").get().n);
  assert.equal((await submit(A)).status,200);assert.equal(queued(),1);
  // A plain submit at the cap is still deferred (refuse_defer) or refused by the store (default).
  const deferred=await submit(P,{refuse_defer:true});
  assert.equal(deferred.status,409,JSON.stringify(deferred.body));assert.equal(deferred.body.verdict,'defer');
  const full=await submit(P);assert.notEqual(full.status,200);assert.match(full.body.error,/queue is full/);
  h.inspect(s=>assert.equal(s.hasAssignment(P.id),false));
  // A replacement leaves the queued count unchanged, so the advisory check must not defer it.
  const preview=await h.admin('/submit-preview',{delivery:'none',owner_token:R.owner,assignment:R.assignment,max_queued:1,supersedes:{target_id:A.id,target_token:A.owner}});
  assert.equal(preview.status,200);assert.ok(!(preview.body.reasons??[]).some(r=>r.code==='queue_full'),JSON.stringify(preview.body));
  // A wrong target token at the cap is refused before any queue verdict; the queue_depth threshold also skips a valid target.
  const forged=await h.admin('/submit-preview',{delivery:'none',owner_token:R.owner,assignment:R.assignment,max_queued:1,supersedes:{target_id:A.id,target_token:'wrong-target'}});
  assert.equal(forged.status,400);assert.equal(forged.body.code,'owner_access_unavailable');assert.equal(forged.body.verdict,undefined);
  const depth=await h.admin('/submit-preview',{delivery:'none',owner_token:R.owner,assignment:R.assignment,defer_queued:1,supersedes:{target_id:A.id,target_token:A.owner}});
  assert.equal(depth.status,200);assert.ok(!(depth.body.reasons??[]).some(r=>r.code==='queue_depth'),JSON.stringify(depth.body));
  const accepted=await replace(R,A,{refuse_defer:true});
  assert.equal(accepted.status,200,JSON.stringify(accepted.body));assert.equal(accepted.body.duplicate,false);
  h.inspect(s=>{assert.equal(s.get(A.id).status,'cancelled');assert.equal(s.get(R.id).status,'queued');});
  assert.equal(queued(),1);
  // Two concurrent replacements of one target: exactly one wins and the queue never grows.
  const replies=await Promise.all([replace(R1,R),replace(R2,R)]);
  assert.equal(replies.filter(r=>r.status===200&&r.body.duplicate===false).length,1,JSON.stringify(replies.map(r=>r.body)));
  const loser=replies.find(r=>r.status!==200);assert.ok(loser,'one replacement must be refused');
  assert.match(loser.body.error,/supersede_target_not_queued/);
  assert.equal(queued(),1);
  h.inspect(s=>assert.equal(s.get(R.id).status,'cancelled'));
  // Waiting callers bypass the backlog cap in preview and atomic admission, but cap one another.
  const waiting=h.fixture(),over=h.fixture();
  const waitingBody={delivery:'none',owner_token:waiting.owner,assignment:waiting.assignment,max_queued:1,caller_waiting:true};
  const waitingPreview=await h.admin('/submit-preview',waitingBody);
  assert.equal(waitingPreview.body.verdict,'admissible',JSON.stringify(waitingPreview.body));
  assert.equal(waitingPreview.body.admission.ahead.count,1,'the waiting marker does not skip the queued job');
  assert.equal((await submit(waiting,{caller_waiting:true,refuse_defer:true})).status,200);
  h.inspect(s=>assert.equal(s.db.prepare('SELECT caller_waiting FROM assignments WHERE request_id=?').get(waiting.id).caller_waiting,1));
  const waitingFull=await submit(over,{caller_waiting:true,refuse_defer:true});
  assert.equal(waitingFull.status,409);assert.match(waitingFull.body.error,/queue is full \(1 queued/);
  for(const caller_waiting of ['true',1,null,{}]) {
    const invalid=await submit(over,{caller_waiting});
    assert.match(invalid.body.error,/caller_waiting: must be a boolean/);
  }
  // M-220: at full settlement capacity a plain submit is refused, but a supersede frees its own slot in the same
  // transaction, so it is admitted. Dalan row r091-v3-w4-successor-capacity: a withdrawing correction no longer
  // borrows the prior job's reservation; at full capacity it is refused with a receipt and the prior is unchanged.
  const openEnvelopes=()=>h.inspect(s=>s.db.prepare("SELECT count(*) n FROM settlement_envelopes WHERE state IN ('open','isolated')").get().n);
  const plain=(f,extra={})=>h.admin('/submit',{delivery:'none',owner_token:f.owner,assignment:f.assignment,...extra});
  assert.equal(openEnvelopes(),2,'winner and waiting job fill settlement capacity');
  const plainFull=await plain(h.fixture());
  assert.notEqual(plainFull.status,200,JSON.stringify(plainFull.body));
  assert.match(plainFull.body.error,/settlement_capacity_full/,JSON.stringify(plainFull.body));
  const superseding=h.fixture();
  const superseded=await plain(superseding,{supersedes:{target_id:waiting.id,target_token:waiting.owner}});
  assert.equal(superseded.status,200,JSON.stringify(superseded.body));
  h.inspect(s=>{assert.equal(s.get(waiting.id).status,'cancelled');assert.equal(s.get(superseding.id).status,'queued');});
  assert.equal(openEnvelopes(),2,'supersede at full capacity leaves occupancy unchanged');
  const winner=[R1,R2].find(f=>h.inspect(s=>s.get(f.id).status)==='queued');
  assert.ok(winner,'one concurrent replacement is still queued');
  const correcting=h.fixture();
  const corrected=await plain(correcting,{command_key:'m220-withdraw-prior',revises:{prior_id:winner.id,prior_token:winner.owner,withdraw_prior:true,require_active_prior:true}});
  assert.equal(corrected.status,409,JSON.stringify(corrected.body));
  assert.equal(corrected.body.code,'successor_settlement_capacity_full',JSON.stringify(corrected.body));
  assert.equal(corrected.body.request_certainty,'declined',JSON.stringify(corrected.body));
  const receipt=corrected.body.successor_refusal;
  assert.match(receipt?.receipt_id??'',/^srf_[a-f0-9-]{36}$/,JSON.stringify(corrected.body));
  assert.equal(receipt.code,'successor_settlement_capacity_full');assert.equal(receipt.link,'withdrawing_revision');
  assert.equal(receipt.allocated,false);assert.equal(receipt.request_id,correcting.id);assert.equal(receipt.original.request_id,winner.id);
  h.inspect(s=>{assert.equal(s.get(winner.id).status,'queued');assert.equal(s.hasAssignment(correcting.id),false);});
  assert.equal(openEnvelopes(),2,'refused withdrawing correction at full capacity leaves occupancy unchanged');
  const stillFull=await plain(h.fixture());
  assert.notEqual(stillFull.status,200,JSON.stringify(stillFull.body));
  assert.match(stillFull.body.error,/settlement_capacity_full/,JSON.stringify(stillFull.body));
  console.log('PASS M-220 supersede admitted and withdrawing correction refused with a receipt at full settlement capacity');
  console.log('PASS waiting caller HTTP preview, admission, cap and boolean validation');
  console.log('PASS H2 at-cap replacement over HTTP (refuse_defer, preview, defer_queued), forged target token, plain at-cap refusal, two concurrent replacements');
  passed=true;
} finally { if(passed)h.beginPassedTeardown(); await h.close(); }
