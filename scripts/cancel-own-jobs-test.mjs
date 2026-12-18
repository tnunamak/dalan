// Issue 512: a lane/session of the same owner (same bridge home secret) can get and
// cancel jobs another lane of that owner submitted, even though each lane derives a
// different owner token from the home secret. A different owner is still refused
// with owner_access_unavailable, an unknown cancel is unknown_request, and a job
// the bridge cannot attribute to this home says why in one sentence naming the fix.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness } from './fault-cancel-finish-e2e.mjs';

const secret = randomBytes(32).toString('hex');
const secretDir = mkdtempSync(join(tmpdir(), 'dalan-cancel-own-'));
const secretFile = join(secretDir, 'acp-secret');
writeFileSync(secretFile, secret + '\n', { mode: 0o600 });
process.env.DOT_ACP_SECRET_FILE = secretFile;
const derive = label => createHmac('sha256', secret).update(label).digest('hex');
const handleA = 'sg_' + createHash('sha256').update('session-a-lane').digest('base64url');
const sessionAToken = derive('ordinary-stdio-work:' + handleA); // continuing-work lane
const sessionBToken = id => derive(id); // CLI/ACP lane, different session label
const defaultHandleToken = id => derive('ordinary-stdio-work:sg_' + createHash('sha256').update(id).digest('base64url'));

const h = await harness('cancel-own-jobs', { isolatedServiceHome: true });
let passed = false;
const assignment = id => ({ schema_version: 1, request_id: id, brief: 'cancel own jobs fixture', inputs: [], expected_output: 'one report', execution_scope: 'read-only' });
async function submit(id, ownerToken, extra = {}) {
  const r = await h.admin('/submit', { delivery: 'none', owner_token: ownerToken, assignment: assignment(id), ...extra },
    { 'x-owner-capability': ownerToken });
  assert.equal(r.status, 200, JSON.stringify(r));
  return r.body;
}
const get = (id, token) => h.admin('/get?id=' + encodeURIComponent(id) + '&peek=1', null, { 'x-owner-capability': token });
const cancel = (id, token, reason) => h.admin('/cancel', { id, reason }, { 'x-owner-capability': token });
try {
  await h.start();
  // Session A submits through its continuing-work handle; session B (same home
  // secret, different label/derivation) can read and cancel it.
  await submit('cancel_own_job_a', sessionAToken, { subagent_id: handleA });
  const read = await get('cancel_own_job_a', sessionBToken('cancel_own_job_a'));
  assert.equal(read.status, 200, JSON.stringify(read));
  assert.equal(read.body.request_id, 'cancel_own_job_a');
  const reason = 'The requester changed the scope, so this queued job is no longer needed for the current review.';
  assert.ok(Buffer.byteLength(reason) > 64, 'exercise the formerly rejected natural sentence');
  const cancelled = await cancel('cancel_own_job_a', sessionBToken('cancel_own_job_a'), reason);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled));
  assert.equal(cancelled.body.status, 'cancelled');
  assert.equal((await get('cancel_own_job_a', sessionAToken)).body.cancelled_reason, reason);

  // Reverse direction: ACP/CLI derivation submits, default-handle derivation cancels.
  await submit('cancel_own_job_b', sessionBToken('cancel_own_job_b'));
  const cancelledB = await cancel('cancel_own_job_b', defaultHandleToken('cancel_own_job_b'));
  assert.equal(cancelledB.status, 200, JSON.stringify(cancelledB));
  assert.equal(cancelledB.body.status, 'cancelled');

  // A different owner (different secret) is still refused with the same message.
  await submit('cancel_own_job_c', sessionAToken, { subagent_id: handleA });
  const foreign = createHmac('sha256', randomBytes(32).toString('hex')).update('cancel_own_job_c').digest('hex');
  const refused = await cancel('cancel_own_job_c', foreign);
  assert.equal(refused.status, 400, JSON.stringify(refused));
  assert.equal(refused.body.code, 'owner_access_unavailable');
  assert.equal((await get('cancel_own_job_c', sessionAToken)).body.status, 'queued');

  // Unknown request: unknown_request, not owner_access_unavailable.
  const unknown = await cancel('cancel_own_nope', sessionBToken('cancel_own_nope'));
  assert.equal(unknown.body.code, 'unknown_request', JSON.stringify(unknown));

  // A lost submit reply: reading a never-stored ID with this owner's id-bound derivation
  // (the default handle) says it does not exist; an explicit-handle or foreign token gets the generic denial.
  const absent = await get('cancel_own_never', defaultHandleToken('cancel_own_never'));
  assert.equal(absent.status, 404, JSON.stringify(absent));
  assert.equal(absent.body.code, 'unknown_request');
  const absentHandle = await h.admin('/get?id=cancel_own_never&peek=1&subagent_id=' + handleA, null, { 'x-owner-capability': sessionAToken });
  // M-244: an explicit handle's derivation is the same for every id, so it no longer proves an absent id (that would let any
  // handle holder probe which ids exist); only the id-bound derivations above do. The handle token gets the generic denial.
  assert.equal(absentHandle.body.code, 'owner_access_unavailable', JSON.stringify(absentHandle));
  const absentForeign = await get('cancel_own_never', createHmac('sha256', randomBytes(32).toString('hex')).update('cancel_own_never').digest('hex'));
  assert.notEqual(absentForeign.body.code, 'unknown_request', JSON.stringify(absentForeign));

  // A job submitted under a receipt token this home cannot derive: the bridge
  // cannot attribute it, and says why in one sentence naming the fix.
  await submit('cancel_own_job_d', randomBytes(32).toString('hex'));
  const unattributable = await cancel('cancel_own_job_d', sessionBToken('cancel_own_job_d'));
  assert.equal(unattributable.body.code, 'owner_unattributable', JSON.stringify(unattributable));
  assert.match(unattributable.body.error, /cannot attribute/);
  assert.match(unattributable.body.error, /owner receipt|bridge home that submitted/);
  assert.equal((unattributable.body.error.match(/\./g) || []).length, 1, 'one specific sentence');
  console.log('PASS same-owner cross-session get/cancel, foreign refused, unknown and unattributable named');
  passed = true;
} finally {
  if (passed) h.beginPassedTeardown();
  await h.close();
  delete process.env.DOT_ACP_SECRET_FILE;
}
