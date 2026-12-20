// W4.3 rows W4-44..47 on the real Store: named inputs are pinned through the job's original deadline plus the readback
// horizon (refused before the job opens if their retention ends sooner), their authority is bound into the plan, and
// every grant rechecks the exact bytes and authority. A revoked or changed input blocks the job with one typed code,
// keeps its original deadline and never re-binds, substitutes or regrants itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const home = mkdtempSync(join(realpathSync(tmpdir()), 'dalan-w4-input-authority-'));
process.env.DALAN_WORKSPACE_ROOT = join(home, 'ws'); // src/workspace.mjs reads its root at import
process.env.DOT_BRIDGE_MIN_FREE_BYTES = '0';
const artifactsDir = join(home, 'ws', 'artifacts');
mkdirSync(artifactsDir, { recursive: true, mode: 0o700 }); // cleanup acts only inside a private artifacts directory
const { Store } = await import('../src/store.mjs');
const { Workspace } = await import('../src/workspace.mjs');
const { INPUT_RECOVERY_HORIZON_MS } = await import('../src/w4-input-authority.mjs');
test.after(() => rmSync(home, { recursive: true, force: true }));

const DAY = 86_400_000;
const sha = b => createHash('sha256').update(b).digest('hex');
let n = 0;
const open = () => new Store(join(home, `s${++n}.db`), { capacity: 6 });
const payload = (id, extra = {}) => ({ schema_version: 1, request_id: id, brief: `authority test ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only', ...extra });
const submit = (s, p, owner = 'owner') => s.submit(p, { mode: 'none' }, '', owner);
const claim = (s, id) => s.claim(id, 'dot', 'local-principal', 6);
const refusal = fn => { try { fn(); } catch (error) { return error; } return null; };
const iso = ms => new Date(ms).toISOString();

// A sealed upload from `owner`'s earlier, finished job, kept for `keepMs` from now.
function sealed(s, { owner = 'owner', bytes = Buffer.from('hello input\n'), keepMs = 14 * DAY } = {}) {
  const job = `producer-${++n}`;
  submit(s, payload(job), owner);
  const c = claim(s, job);
  s.finish(job, c.claim_id, 'completed', 'done', 'ok');
  const id = `art_input${String(n).padStart(6, '0')}`, at = join(artifactsDir, id);
  writeFileSync(at, bytes);
  s.db.prepare('INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,retention_until) VALUES(?,?,?,?,?,?,?,1,?,?)')
    .run(id, job, c.claim_id, 'upload', at, bytes.length, sha(bytes), iso(Date.now()), keepMs === null ? null : iso(Date.now() + keepMs));
  return { id, bytes, path: at };
}
const entry = (art, extra = {}) => ({ alias: 'notes', kind: 'artifact_file', artifact_id: art.id, producer_kind: 'upload', generation: 1,
  projection: 'bytes/v1', sha256: sha(art.bytes), size: art.bytes.length, media_type: 'text/plain', ...extra });
const consumer = (s, id, art, extra = {}) => submit(s, payload(id, { brief: 'Read [[input:notes]].', input_files: [entry(art, extra)] }));
const binding = (s, id) => s.db.prepare("SELECT * FROM job_input_bindings WHERE request_id=? AND alias='notes'").get(id);
const envelope = (s, id) => s.db.prepare("SELECT state,due_ms FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id);

test('W4-44 PinsAnInputThroughTheDeadlinePlusTheReadbackHorizon', () => {
  const s = open();
  const art = sealed(s);
  consumer(s, 'pin-ok', art);
  const due = s.settlement.deadlineMs('pin-ok'), b = binding(s, 'pin-ok');
  assert.ok(Number.isSafeInteger(due));
  assert.equal(b.due_ms, due);
  assert.equal(b.hold_until_ms, due + INPUT_RECOVERY_HORIZON_MS);
  assert.ok(b.retained_until_ms >= b.hold_until_ms);
  const plan = s.db.prepare('SELECT * FROM job_input_plans WHERE request_id=?').get('pin-ok');
  assert.equal(plan.hold_until_ms, b.hold_until_ms);
  assert.equal(plan.manifest_sha256, s.inputs.manifest('pin-ok').manifest_sha256);
  assert.match(plan.plan_sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(s.inputAuthority.view('pin-ok').inputs, [{ alias: 'notes', state: 'bound' }]);
  s.db.close();
});

test('W4-44 RefusesAnInputKeptShorterThanTheDeadlinePlusHorizonBeforeTheJobOpens', () => {
  const s = open();
  const art = sealed(s, { keepMs: 5 * DAY }); // the job deadline is 8 days out
  const error = refusal(() => consumer(s, 'pin-short', art));
  assert.equal(error?.code, 'input_unverified');
  assert.match(error.message, /^input_unverified: Input "notes" is kept only until .* but this job needs it until/);
  for (const table of ['assignments', 'settlement_envelopes', 'job_inputs', 'job_input_manifests', 'job_input_bindings', 'job_input_plans'])
    assert.equal(s.db.prepare(`SELECT 1 FROM ${table} WHERE request_id=?`).get('pin-short'), undefined, `no ${table} row`);
  s.db.close();
});

test('W4-44 TheRetentionSweepNeverTakesBytesAJobHolds', async () => {
  const s = open();
  const held = sealed(s), loose = sealed(s);
  consumer(s, 'pin-sweep', held);
  // Something shortens both retentions after admission; only the unheld artifact may go.
  s.db.prepare("UPDATE artifacts SET retention_until='2020-01-01T00:00:00.000Z' WHERE id IN (?,?)").run(held.id, loose.id);
  const summary = await new Workspace(s, false).sweepExpired(() => {});
  assert.equal(summary.errors, 0);
  assert.ok(existsSync(held.path) && s.db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(held.id), 'held bytes survive');
  assert.ok(!existsSync(loose.path), 'unheld expired bytes are removed');
  s.db.close();
});

test('W4-45 BindsIdentityScopeIssuerGenerationAudienceProjectionAndModeIntoThePlan', () => {
  const s = open();
  const art = sealed(s);
  consumer(s, 'bind', art);
  const b = binding(s, 'bind'), producer = s.db.prepare('SELECT request_id FROM artifacts WHERE id=?').get(art.id).request_id;
  assert.deepEqual({ input_id: b.input_id, store_id: b.store_id, issuer: b.issuer, generation: b.generation, projection: b.projection,
    immutable_mode: b.immutable_mode, sha256: b.sha256, size: b.size, audience: b.audience, scope: b.scope },
  { input_id: art.id, store_id: 'bridge-artifacts/v1', issuer: `job:${producer}/upload`, generation: 1, projection: 'bytes/v1',
    immutable_mode: 'sealed_artifact', sha256: sha(art.bytes), size: art.bytes.length, audience: '{"relationship":"direct","worker":"dot"}',
    scope: JSON.stringify({ owner: b.owner_hash, paths: ['.'] }) });
  // A repository input binds its commit pin; the job is claimable.
  const BASE = 'a'.repeat(40);
  submit(s, payload('bind-repo', { brief: 'Read [[input:spec]].', inputs: [{ github_repo: 'acme/widgets', base_sha: BASE }], scope_paths: ['docs'],
    input_files: [{ alias: 'spec', kind: 'repo_file', repo: 'acme/widgets', commit: BASE, path: 'docs/spec.md' }] }));
  const r = s.db.prepare("SELECT * FROM job_input_bindings WHERE request_id='bind-repo'").get();
  assert.deepEqual([r.input_id, r.store_id, r.immutable_mode, r.projection], [`acme/widgets@${BASE}:docs/spec.md`, 'git-commit/v1', 'commit_pinned', 'git_blob/v1']);
  assert.ok(claim(s, 'bind').claim_id, 'the bound artifact job starts');
  s.db.close();
});

test('W4-45 ChangedBytesBlockTheStartWithInputBytesUnavailableAndTheBlockIsPermanent', () => {
  const s = open();
  const art = sealed(s);
  consumer(s, 'bytes', art);
  const before = envelope(s, 'bytes');
  writeFileSync(art.path, 'HELLO INPUT\n'); // same size, different bytes
  const error = refusal(() => claim(s, 'bytes'));
  assert.equal(error?.code, 'input_bytes_unavailable');
  assert.match(error.message, /^input_bytes_unavailable: /);
  assert.equal(s.db.prepare('SELECT status FROM assignments WHERE request_id=?').get('bytes').status, 'queued', 'the refused grant left no claim');
  const b = binding(s, 'bytes');
  assert.deepEqual([b.disposition, b.disposition_stage], ['input_bytes_unavailable', 'start']);
  writeFileSync(art.path, art.bytes); // the original bytes come back: the job stays blocked, nothing re-binds
  assert.equal(refusal(() => claim(s, 'bytes'))?.code, 'input_bytes_unavailable');
  assert.deepEqual(envelope(s, 'bytes'), before, 'the original deadline is kept');
  assert.match(refusal(() => s.db.prepare("UPDATE job_input_bindings SET disposition=NULL,disposition_at=NULL WHERE request_id='bytes'").run())?.message ?? '', /fixed/);
  s.db.close();
});

test('W4-45 AChangedScopeBlocksTheStartWithInputScopeRevoked', () => {
  const s = open();
  const art = sealed(s);
  consumer(s, 'scope', art);
  const p = JSON.parse(s.db.prepare("SELECT payload FROM assignments WHERE request_id='scope'").get().payload);
  s.db.prepare("UPDATE assignments SET payload=? WHERE request_id='scope'").run(JSON.stringify({ ...p, scope_paths: ['src'] }));
  assert.equal(refusal(() => claim(s, 'scope'))?.code, 'input_scope_revoked');
  assert.equal(binding(s, 'scope').disposition, 'input_scope_revoked');
  s.db.close();
});

test('W4-46 RevokeAfterAdmissionBlocksTheJobKeepsItsDeadlineAndLeavesAnOpenClaimAsItIs', () => {
  const s = open();
  const art = sealed(s);
  consumer(s, 'rev-run', art);
  consumer(s, 'rev-wait', art);
  const before = envelope(s, 'rev-run');
  const held = claim(s, 'rev-run');
  const claimBefore = s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('rev-run');
  const r = s.transaction(() => s.inputAuthority.revokeArtifactInTransaction(art.id));
  assert.deepEqual([r.revoked, r.jobs_blocked], [true, 2]);
  for (const id of ['rev-run', 'rev-wait']) {
    const b = binding(s, id);
    assert.deepEqual([b.disposition, b.disposition_stage], ['input_scope_revoked', 'revoke']);
    assert.deepEqual(s.inputAuthority.view(id).inputs, [{ alias: 'notes', state: 'input_scope_revoked' }]);
  }
  assert.equal(refusal(() => claim(s, 'rev-wait'))?.code, 'input_scope_revoked');
  // The running claim (whose effects may be uncertain) is not cancelled or rewritten; its next start is refused.
  assert.deepEqual(s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('rev-run'), claimBefore);
  assert.equal(refusal(() => s.resume('rev-run', 'local-principal'))?.code, 'input_scope_revoked');
  assert.deepEqual(s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('rev-run'), claimBefore);
  assert.equal(held.claim_id, claimBefore.claim_id);
  assert.deepEqual(envelope(s, 'rev-run'), before, 'the original deadline is kept');
  // A new job naming a revoked artifact is refused at admission.
  assert.equal(refusal(() => consumer(s, 'rev-new', art))?.code, 'input_scope_revoked');
  assert.equal(s.hasQueuedFor(['dot']), false, 'a blocked queued row cannot wake the worker');
  // Simulate the old lease entering the idle-claim scan without mutating the original claim.
  s.idleClaims=()=>[claimBefore];
  assert.equal(s.hasWakeFor('dot'), false, 'a blocked old claim cannot wake the worker');
  const diagnostic = s.pendingResumeOffers('dot').find(row => row.request_id === 'rev-run');
  assert.equal(diagnostic?.blocked, true, 'internal diagnosis retains the blocked resume');
  // The blocked job is no queue head: a later job is listed and starts.
  submit(s, payload('rev-next'));
  assert.deepEqual(s.listPending('dot').filter(r => r.request_id.startsWith('rev-')).map(r => [r.request_id, !!r.blocked]), [['rev-next', false], ['rev-run', true], ['rev-wait', true]]);
  // Both the queued block and a former grant whose lease expired must stay out of the worker poll.
  const poll=()=>s.listPending('dot',{workerPoll:true,withMessages:false});
  const worker=poll();
  assert.deepEqual(worker.map(r=>r.request_id),['rev-next']);
  assert.doesNotMatch(JSON.stringify(worker),/rev-(?:wait|run)|notes|input_scope_revoked/);
  s.owner('rev-wait','owner');
  assert.deepEqual(s.inputAuthority.view('rev-wait').inputs,[{alias:'notes',state:'input_scope_revoked'}]);
  assert.ok(claim(s, 'rev-next').claim_id);
  assert.deepEqual(poll(),[], 'only held rows remain; worker sees ordinary empty');
  s.db.close();
});

test('W4-46 MissingBytesBlockWithInputBytesUnavailable', () => {
  const s = open();
  const art = sealed(s);
  consumer(s, 'gone', art);
  s.db.prepare('DELETE FROM artifacts WHERE id=?').run(art.id);
  assert.equal(refusal(() => claim(s, 'gone'))?.code, 'input_bytes_unavailable');
  s.db.close();
});

test('W4-47 AnEqualByteRegrantIsANewGenerationAndNeverRevivesTheOldBinding', () => {
  const s = open();
  const art = sealed(s);
  consumer(s, 'regrant-old', art);
  s.transaction(() => s.inputAuthority.revokeArtifactInTransaction(art.id));
  const g = s.transaction(() => s.inputAuthority.regrantArtifactInTransaction(art.id));
  assert.equal(g.generation, 2);
  assert.equal(s.inputs.generationOf(art.id), 2);
  // Same bytes, same artifact: the old job stays blocked; the bridge does not rebind it to generation 2.
  assert.equal(refusal(() => claim(s, 'regrant-old'))?.code, 'input_scope_revoked');
  assert.equal(binding(s, 'regrant-old').generation, 1);
  // A new job must name the new generation; naming the old one is refused.
  assert.equal(refusal(() => consumer(s, 'regrant-stale', art))?.code, 'input_unverified');
  consumer(s, 'regrant-new', art, { generation: 2 });
  assert.equal(binding(s, 'regrant-new').generation, 2);
  // A second revoke/regrant cycle moves on again; nothing re-binds by itself.
  s.transaction(() => s.inputAuthority.revokeArtifactInTransaction(art.id));
  assert.equal(s.transaction(() => s.inputAuthority.regrantArtifactInTransaction(art.id)).generation, 3);
  assert.equal(refusal(() => claim(s, 'regrant-new'))?.code, 'input_scope_revoked');
  assert.equal(refusal(() => s.transaction(() => s.inputAuthority.regrantArtifactInTransaction(art.id)))?.code, 'input_unverified', 'only a revoked artifact is granted again');
  s.db.close();
});

test('W4-47 AGenerationChangeByAnyRouteBlocksTheOldBindingAtStart', () => {
  const s = open();
  const art = sealed(s);
  consumer(s, 'gen-moved', art);
  // Another grant route moves the artifact to a new generation without a revoke here: the bound job still never runs on it.
  s.db.prepare("INSERT INTO input_artifact_generations(artifact_id,generation,changed_at) VALUES(?,2,?)").run(art.id, iso(Date.now()));
  assert.equal(refusal(() => claim(s, 'gen-moved'))?.code, 'input_scope_revoked');
  assert.deepEqual([binding(s, 'gen-moved').generation, binding(s, 'gen-moved').disposition], [1, 'input_scope_revoked']);
  s.db.close();
});

test('AJobWithoutInputsBindsNothingAndStartsAsBefore', () => {
  const s = open();
  submit(s, payload('plain'));
  assert.equal(s.db.prepare("SELECT count(*) n FROM job_input_bindings WHERE request_id='plain'").get().n, 0);
  assert.equal(s.inputAuthority.view('plain'), null);
  assert.ok(claim(s, 'plain').claim_id);
  s.db.close();
});
