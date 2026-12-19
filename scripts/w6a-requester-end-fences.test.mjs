// W6a-18, v3 line 639: ending a requester relationship cancels its queued work and fences its claimed work in one
// operation; a result that already finished stays readable by the owner.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { LEGACY_PROFILE } from '../src/workers.mjs';

const OWNER = 'fixture owner';
function fixture(t) {
  const store = new Store(':memory:', { destinationProfile: () => LEGACY_PROFILE });
  t.after(() => store.db.close());
  const add = (id, ref) => store.db.prepare('INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(id, 'requester', ref, 'outbound_only', 'unknown', 'none', store.stamp());
  add('rel_ended', 'dot'); add('rel_other', 'other');
  const submit = (id, relationship) => {
    const a = { schema_version: 1, request_id: id, brief: 'Fixture work.', inputs: [], expected_output: 'One result', execution_scope: 'read-only' };
    store.submit(a, { mode: 'none' }, null, OWNER);
    store.db.prepare('UPDATE assignments SET relationship_id=? WHERE request_id=?').run(relationship, id);
  };
  return { store, submit };
}
const row = (store, id) => store.db.prepare('SELECT status,cancelled_reason FROM assignments WHERE request_id=?').get(id);

test('ending a relationship cancels its queued jobs with the revocation reason and counts them', t => {
  const { store, submit } = fixture(t);
  submit('job_q1', 'rel_ended'); submit('job_q2', 'rel_ended');
  const out = store.endRelationship('rel_ended');
  assert.deepEqual([out.cancelled, out.fenced], [2, 0]);
  assert.ok(out.relationship.ended_at);
  for (const id of ['job_q1', 'job_q2']) assert.deepEqual({ ...row(store, id) }, { status: 'cancelled', cancelled_reason: 'requester_authority_revoked' });
});

test('a claimed job is fenced: the worker finish after the end is refused and no result is kept', t => {
  const { store, submit } = fixture(t);
  submit('job_c', 'rel_ended');
  const grant = store.claim('job_c', 'native run');
  const out = store.endRelationship('rel_ended');
  assert.deepEqual([out.cancelled, out.fenced], [0, 1]);
  assert.deepEqual({ ...row(store, 'job_c') }, { status: 'cancelled', cancelled_reason: 'requester_authority_revoked' });
  assert.notEqual(store.sandboxStop('job_c',true).compute_stopped,true,'a relationship fence is not verified compute stop');
  assert.throws(() => store.finish('job_c', grant.claim_id, 'completed', 'Done.', 'Late result.'), /assignment_cancelled.*requester_authority_revoked/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get('job_c').n, 0);
});

test('a finished result remains durable, but the revoked bearer cannot read it', t => {
  const { store, submit } = fixture(t);
  submit('job_f', 'rel_ended');
  const grant = store.claim('job_f', 'native run');
  store.finish('job_f', grant.claim_id, 'completed', 'Kept summary.', 'Kept result.');
  const out = store.endRelationship('rel_ended');
  assert.deepEqual([out.cancelled, out.fenced], [0, 0]);
  assert.throws(() => store.owner('job_f',OWNER),{message:'assignment not found',owner_access_unavailable:true});
  const view = store.get('job_f');
  assert.equal(view.status, 'finished');
  assert.equal(view.report.result, 'Kept result.');
});

test('ending twice is idempotent and cancels nothing new', t => {
  const { store, submit } = fixture(t);
  submit('job_q', 'rel_ended');
  const first = store.endRelationship('rel_ended');
  const again = store.endRelationship('rel_ended');
  assert.deepEqual([first.cancelled, again.cancelled, again.fenced], [1, 0, 0]);
  assert.equal(again.relationship.ended_at, first.relationship.ended_at);
});

test('jobs of another relationship are untouched, and an unknown relationship is refused', t => {
  const { store, submit } = fixture(t);
  submit('job_other', 'rel_other'); submit('job_mine', 'rel_ended');
  store.endRelationship('rel_ended');
  assert.equal(row(store, 'job_other').status, 'queued');
  assert.equal(store.db.prepare('SELECT ended_at FROM relationships WHERE relationship_id=?').get('rel_other').ended_at, null);
  assert.throws(() => store.endRelationship('rel_missing'), /relationship/i);
});

test('revocation never depends on settling work: a job that cannot be stopped now is held and reported, the rest settle', t => {
  const { store, submit } = fixture(t);
  submit('job_uncertain', 'rel_ended'); submit('job_q', 'rel_ended');
  store.claim('job_uncertain', 'native run');
  // A result notice whose delivery is uncertain must be reconciled before the job can be cancelled.
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,state,created_at) VALUES('n_uncertain','result','job_uncertain','uncertain',?)").run(store.stamp());
  assert.throws(() => store.transaction(() => store.cancelInTransaction('job_uncertain', 'probe')), /uncertain_delivery/, 'fixture: the job really cannot be cancelled now');
  const out = store.endRelationship('rel_ended');
  assert.ok(out.relationship.ended_at, 'the relationship is ended even though one job could not be stopped');
  assert.equal(store.db.prepare('SELECT ended_at FROM relationships WHERE relationship_id=?').get('rel_ended').ended_at, out.relationship.ended_at);
  assert.deepEqual([out.cancelled, out.fenced], [1, 0]);
  assert.deepEqual(out.held.map(h => [h.request_id, h.reason]), [['job_uncertain', 'uncertain_delivery']]);
  assert.equal(row(store, 'job_uncertain').status, 'claimed', 'the held job is left as it was');
  store.db.prepare("UPDATE notifications SET state='delivered' WHERE id='n_uncertain'").run();
  const again = store.endRelationship('rel_ended');
  assert.deepEqual([again.cancelled, again.fenced, again.held.length], [0, 1, 0], 'ending again settles the job once its delivery is reconciled');
});


test('an exact submit can replay before revocation but not with the old owner capability afterward',t=>{
  const {store}=fixture(t);
  const id='fixture_end_exact_retry';
  const a={schema_version:1,request_id:id,brief:'Fixture work.',inputs:[],expected_output:'One result',execution_scope:'read-only'};
  const retry=()=>store.submit(a,{mode:'none'},null,OWNER);
  assert.equal(retry().duplicate,false);
  assert.equal(retry().duplicate,true);
  store.endRelationship('rel_ended');
  const snap=()=>store.db.prepare('SELECT status,cancelled_reason,owner_hash FROM assignments WHERE request_id=?').get(id);
  const before=snap();
  assert.equal(before.cancelled_reason,'requester_authority_revoked');
  assert.throws(retry,{message:'assignment not found',owner_access_unavailable:true});
  assert.deepEqual(snap(),before,'a refused replay cannot mutate the existing assignment');
});
