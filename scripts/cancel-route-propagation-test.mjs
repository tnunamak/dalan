#!/usr/bin/env node
// A-43 (v3 T3): "Add route propagation where caller uses the atomic primitive." scripts/cancel-if-queued-test.mjs proves the
// Store primitive. This proves the callers reach it: the legacy withdraw route and the versioned owner withdraw route, through a
// real server and its admin socket, and the plain cancel route as the contrast (it stops a claimed job; the withdraw routes never do).
import assert from 'node:assert/strict';
import { harness } from './fault-cancel-finish-e2e.mjs';

const h=await harness('cancel-route-propagation');
let passed=false;
try {
  await h.start();
  const auth=f=>({'x-owner-capability':f.owner});
  const row=(sql,...args)=>h.inspect(s=>s.db.prepare(sql).get(...args));

  // A queued job is withdrawn by the legacy route, with the primitive's disposition and a cancelled row.
  const queued=h.fixture(); await h.submit(queued);
  const withdrawn=await h.admin('/cancel-if-queued',{id:queued.id,command_key:'withdraw-'+queued.id},auth(queued));
  assert.equal(withdrawn.status,200,JSON.stringify(withdrawn));
  assert.deepEqual([withdrawn.body.disposition,withdrawn.body.cancelled,withdrawn.body.status],['withdrawn_while_queued',true,'cancelled']);
  assert.equal(row('SELECT status FROM assignments WHERE request_id=?',queued.id).status,'cancelled');
  // The same key replays the original receipt; another key on the same job conflicts (the primitive's keyed receipt).
  const replay=await h.admin('/cancel-if-queued',{id:queued.id,command_key:'withdraw-'+queued.id},auth(queued));
  assert.equal(replay.body.disposition,'withdrawn_while_queued');
  const conflict=await h.admin('/cancel-if-queued',{id:queued.id,command_key:'another-key'},auth(queued));
  assert.equal(conflict.status,409); assert.deepEqual([conflict.body.code,conflict.body.request_certainty],['withdrawal_key_conflict','declined']);

  // A claimed job is never cancelled by a withdraw route: it reports the winning acceptance and the worker can still finish.
  const claimed=h.fixture(); await h.submit(claimed);
  const grant=h.inspect(s=>s.claim(claimed.id,'dot'));
  const kept=await h.admin('/cancel-if-queued',{id:claimed.id,command_key:'withdraw-'+claimed.id},auth(claimed));
  assert.equal(kept.status,200,JSON.stringify(kept));
  assert.deepEqual([kept.body.disposition,kept.body.cancelled,kept.body.status],['already_accepted',false,'claimed']);
  assert.equal(row('SELECT cancelled_at FROM assignments WHERE request_id=?',claimed.id).cancelled_at,null,'the legacy withdraw route did not cancel a claimed job');
  assert.equal(h.inspect(s=>s.finish(claimed.id,grant.claim_id,'completed','done','done')).duplicate,false,'the worker can still finish');

  // The versioned owner route is the same primitive: a claimed job again reports already_accepted and stays claimed.
  const v1=h.fixture(); await h.submit(v1);
  h.inspect(s=>s.claim(v1.id,'dot'));
  const viaV1=await h.admin('/owner/v1/job/withdraw',{id:v1.id,command_key:'withdraw-'+v1.id},auth(v1));
  assert.equal(viaV1.status,200,JSON.stringify(viaV1));
  assert.deepEqual([viaV1.body.disposition,viaV1.body.cancelled],['already_accepted',false]);
  assert.equal(row('SELECT cancelled_at FROM assignments WHERE request_id=?',v1.id).cancelled_at,null);
  // And a queued job through the versioned route is withdrawn.
  const v1Queued=h.fixture(); await h.submit(v1Queued);
  const v1Withdrawn=await h.admin('/owner/v1/job/withdraw',{id:v1Queued.id,command_key:'withdraw-'+v1Queued.id},auth(v1Queued));
  assert.deepEqual([v1Withdrawn.status,v1Withdrawn.body.disposition],[200,'withdrawn_while_queued']);

  // The contrast: the plain owner cancel route does act on a claimed job. That is why a withdrawing caller must use the other route.
  const plain=await h.cancel(v1);
  assert.equal(plain.status,200,JSON.stringify(plain));
  assert.ok(row('SELECT cancelled_at FROM assignments WHERE request_id=?',v1.id).cancelled_at,'the plain cancel route cancels a claimed job');

  console.log('PASS cancel routes: the withdraw routes (legacy and /owner/v1/job/withdraw) use cancel-if-queued, and a claimed job is never cancelled by them');
  passed=true;
} finally { if(passed)h.beginPassedTeardown(); await h.close(); }
