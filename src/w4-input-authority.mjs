// W4.3 "Pin bytes for a named period; never promote retention to permission" on the running bridge (rows W4-44..47).
// Part 1 (src/w4-inputs.mjs) checks each named input and records the job's manifest. This module, in the same
// admitting transaction and after the job's settlement envelope exists:
//   - pins every artifact input through the job's original hard deadline plus INPUT_RECOVERY_HORIZON_MS, and refuses
//     the send when the artifact's own retention ends sooner (input_unverified: unproved retention);
//   - binds input and store identity, owner scope, issuer, generation, audience, projection and immutable mode into
//     one plan digest per job.
// Before each new grant, retry, resume or batch start of a job (the moments its brief and input list are disclosed
// to a worker and the work may start) it rechecks the exact bytes and the current authority. A revoked or regranted
// input blocks the job with input_scope_revoked; missing or changed bytes block it with input_bytes_unavailable. The
// block is recorded once and is permanent: nothing re-binds, substitutes or extends. The job keeps its original
// settlement deadline, and the settlement drain ends it there; claims and effects already open are left as they are.
// A revoke followed by a regrant always mints a new generation, even for equal bytes, so the old binding never
// matches again.
import { createHash } from 'node:crypto';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';
import { refusalText } from './requester-advice.mjs';
import { readConfinedFile, INPUT_LIMITS, hasBeforeCommitQueue } from './w4-inputs.mjs';

const DAY = 86_400_000;
// v3 names "the promised recovery/readback horizon" but gives no value. One day after the hard deadline lets the
// owner read back exactly what a deadline-ended job was given; the settlement drain ends a due job within a minute.
// Artifact retention is 14 days from sealing (workspace ARTIFACT_RETENTION_MS) and the job deadline is 8 days from
// submit, so an input sealed up to 5 days before the submit passes; an older one must be prepared again.
export const INPUT_RECOVERY_HORIZON_MS = DAY;
// The one byte store for artifact inputs today: sealed files indexed by the bridge's own artifacts table.
export const INPUT_ARTIFACT_STORE = 'bridge-artifacts/v1';
export const INPUT_REPO_STORE = 'git-commit/v1';
export const INPUT_BLOCK_CODES = Object.freeze(['input_scope_revoked', 'input_bytes_unavailable']);
// Where the bytes and authority are rechecked. 'read' is a worker's read inside an archive input (read_archive_input);
// 'revoke' marks jobs blocked by the owner's revoke itself.
export const INPUT_CHECK_STAGES = Object.freeze(['admission', 'start', 'read', 'revoke']);

const sha = v => createHash('sha256').update(v).digest('hex');
const typed = (code, detail) => Object.assign(new Error(refusalText(code, detail)), { code });

const schema = `
CREATE TABLE IF NOT EXISTS job_input_bindings(
  request_id TEXT NOT NULL, alias TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('repo_file','artifact_file')),
  input_id TEXT NOT NULL, store_id TEXT NOT NULL, owner_hash TEXT NOT NULL, scope TEXT NOT NULL, issuer TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>=1), audience TEXT NOT NULL, projection TEXT NOT NULL, immutable_mode TEXT NOT NULL,
  sha256 TEXT, size INTEGER,
  due_ms INTEGER NOT NULL, hold_until_ms INTEGER NOT NULL CHECK(hold_until_ms>due_ms), retained_until_ms INTEGER,
  binding_sha256 TEXT NOT NULL, bound_at TEXT NOT NULL,
  disposition TEXT CHECK(disposition IS NULL OR disposition IN ('input_scope_revoked','input_bytes_unavailable')),
  disposition_stage TEXT, disposition_at TEXT,
  PRIMARY KEY(request_id, alias),
  CHECK(retained_until_ms IS NULL OR retained_until_ms>=hold_until_ms),
  CHECK((disposition IS NULL)=(disposition_at IS NULL))
);
CREATE INDEX IF NOT EXISTS job_input_bindings_input ON job_input_bindings(input_id);
CREATE TABLE IF NOT EXISTS job_input_plans(
  request_id TEXT PRIMARY KEY, manifest_sha256 TEXT NOT NULL, plan_sha256 TEXT NOT NULL,
  due_ms INTEGER NOT NULL, hold_until_ms INTEGER NOT NULL, bound_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS input_artifact_revocations(
  artifact_id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK(generation>=1), revoked_at TEXT NOT NULL
);
-- Once set, a disposition never clears and the binding never changes: no re-binding or substitution.
CREATE TRIGGER IF NOT EXISTS job_input_bindings_fixed BEFORE UPDATE ON job_input_bindings
WHEN OLD.disposition IS NOT NULL OR NEW.disposition IS NULL
  OR NEW.binding_sha256<>OLD.binding_sha256 OR NEW.input_id<>OLD.input_id OR NEW.generation<>OLD.generation
  OR NEW.due_ms<>OLD.due_ms OR NEW.hold_until_ms<>OLD.hold_until_ms
BEGIN SELECT RAISE(ABORT,'job input binding is fixed'); END;`;

// Additive; runs inside the Store's migration transaction after migrateInputs. An older binary ignores these.
export function migrateInputAuthority(db) { db.exec(schema); }

export function createInputAuthority(store, { horizonMs = INPUT_RECOVERY_HORIZON_MS, limits = INPUT_LIMITS } = {}) {
  const db = store.db;
  const tx = () => { if (!db.isTransaction) throw new Error('transaction_required'); };
  const job = id => db.prepare('SELECT request_id,owner_hash,target_worker,relationship_id,status,payload FROM assignments WHERE request_id=?').get(id);
  const artifact = id => db.prepare('SELECT * FROM artifacts WHERE id=?').get(id);
  const generationOf = id => store.inputs.generationOf(id);
  const revoked = id => db.prepare('SELECT * FROM input_artifact_revocations WHERE artifact_id=?').get(id);
  const attachmentRevoked = row => row?.kind === 'local_attachment' &&
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_attachment_bindings'").get() &&
    !!db.prepare('SELECT 1 FROM local_attachment_bindings WHERE work=? AND revoked_at IS NOT NULL').get(row.request_id);
  const audienceOf = a => canonicalJson({ worker: a.target_worker, relationship: a.relationship_id ?? 'direct' });
  const scopeOf = a => {
    const p = JSON.parse(a.payload);
    return canonicalJson({ owner: a.owner_hash, paths: Array.isArray(p.scope_paths) && p.scope_paths.length ? p.scope_paths : ['.'] });
  };

  // The authority and identity facts a binding covers. Recomputed at every check; any change is a different binding.
  function bindingOf(a, input) {
    if (input.kind === 'repo_file') {
      return { kind: 'repo_file', input_id: `${input.repo}@${input.commit_sha}:${input.path}`, store_id: INPUT_REPO_STORE,
        owner_hash: a.owner_hash, scope: scopeOf(a), issuer: `repo:${input.repo}`, generation: 1, audience: audienceOf(a),
        projection: 'git_blob/v1', immutable_mode: 'commit_pinned', sha256: null, size: null };
    }
    const row = artifact(input.artifact_id);
    return { kind: 'artifact_file', input_id: input.artifact_id, store_id: INPUT_ARTIFACT_STORE, owner_hash: a.owner_hash,
      scope: scopeOf(a), issuer: `job:${row?.request_id ?? ''}/${row?.kind ?? ''}`, generation: input.generation, audience: audienceOf(a),
      projection: input.projection, immutable_mode: 'sealed_artifact', sha256: input.sha256, size: input.size };
  }
  const digestOf = (requestId, alias, b) => sha(canonicalJson({ request_id: requestId, alias, ...b }));

  // Admission, in the submit transaction, once the manifest and the settlement envelope both exist.
  function bindInTransaction(requestId) {
    tx();
    const manifest = store.inputs.manifest(requestId);
    if (!manifest) return null;
    const a = job(requestId), due = store.settlement.deadlineMs(requestId);
    if (!a || !Number.isSafeInteger(due))
      throw typed('input_unverified', 'The job has no settlement deadline, so its inputs cannot be pinned for a known period.');
    const hold = due + horizonMs, at = store.stamp(), digests = [];
    for (const input of manifest.entries) {
      const b = bindingOf(a, input);
      let retained = null;
      if (input.kind === 'artifact_file') {
        const row = artifact(input.artifact_id);
        if (revoked(input.artifact_id) || attachmentRevoked(row))
          throw typed('input_scope_revoked', `Input "${input.alias}" was revoked by its owner and cannot be used.`);
        retained = row?.retention_until == null ? null : Date.parse(row.retention_until);
        if (retained !== null && !(Number.isSafeInteger(retained) && retained >= hold))
          throw typed('input_unverified', `Input "${input.alias}" is kept only until ${Number.isSafeInteger(retained) ? new Date(retained).toISOString() : 'an unreadable date'}, `
            + `but this job needs it until ${new Date(hold).toISOString()} (its deadline plus ${horizonMs / 3_600_000} hours). Prepare it again so it is kept long enough.`);
      }
      const digest = digestOf(requestId, input.alias, b);
      db.prepare(`INSERT INTO job_input_bindings(request_id,alias,kind,input_id,store_id,owner_hash,scope,issuer,generation,audience,projection,
        immutable_mode,sha256,size,due_ms,hold_until_ms,retained_until_ms,binding_sha256,bound_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(requestId, input.alias, b.kind, b.input_id, b.store_id, b.owner_hash, b.scope, b.issuer, b.generation, b.audience, b.projection,
          b.immutable_mode, b.sha256, b.size, due, hold, retained, digest, at);
      digests.push(digest);
    }
    const plan = sha(canonicalJson({ request_id: requestId, manifest_sha256: manifest.manifest_sha256, due_ms: due, hold_until_ms: hold, bindings: digests }));
    db.prepare('INSERT INTO job_input_plans(request_id,manifest_sha256,plan_sha256,due_ms,hold_until_ms,bound_at) VALUES(?,?,?,?,?,?)')
      .run(requestId, manifest.manifest_sha256, plan, due, hold, at);
    return { plan_sha256: plan, hold_until_ms: hold, inputs: digests.length };
  }

  // Store.submitInTransaction calls this once the envelope exists. A job without inputs records nothing. The binding
  // runs at commit, after part 1 has bound a send's own local attachment; outside a queued transaction it runs now.
  function admittedInTransaction(requestId) {
    tx();
    if (!store.inputs.manifest(requestId)) return;
    if (hasBeforeCommitQueue(store)) store.beforeCommit(() => bindInTransaction(requestId));
    else bindInTransaction(requestId);
  }

  // Why one bound input cannot be used now, or null. Authority first: revoked bytes are never read.
  function blockOf(a, input, bound) {
    if (bound.disposition) return bound.disposition;
    const now = bindingOf(a, input);
    if (input.kind === 'artifact_file') {
      const row = artifact(input.artifact_id);
      if (revoked(input.artifact_id) || attachmentRevoked(row) || generationOf(input.artifact_id) !== bound.generation) return 'input_scope_revoked';
      if (!row) return 'input_bytes_unavailable';
      // Owner scope is the tenant, as at admission (src/w4-inputs.mjs ownedArtifact).
      if (store.settlement.tenantOf(row.request_id) !== store.settlement.tenantOf(a.request_id)) return 'input_scope_revoked';
      if (digestOf(a.request_id, input.alias, now) !== bound.binding_sha256) return 'input_scope_revoked';
      if (row.sealed !== 1 || row.sha256 !== bound.sha256 || row.size !== bound.size) return 'input_bytes_unavailable';
      const read = readConfinedFile(row.path, limits.maxFileBytes);
      if (read.refused || read.bytes.length !== bound.size || sha(read.bytes) !== bound.sha256) return 'input_bytes_unavailable';
      return null;
    }
    // A repository file is the blob at an immutable commit; the workspace stages it from that pin.
    return digestOf(a.request_id, input.alias, now) !== bound.binding_sha256 ? 'input_scope_revoked' : null;
  }

  const block = db.prepare(`UPDATE job_input_bindings SET disposition=?,disposition_stage=?,disposition_at=?
    WHERE request_id=? AND alias=? AND disposition IS NULL`);
  function recordBlock(requestId, alias, code, stage) { block.run(code, stage, store.stamp(), requestId, alias); }

  // Before a new grant, retry, resume or batch start (claim paths). Throws the typed block; the block is recorded
  // after the refused claim transaction rolls back.
  function assertUsableInTransaction(requestId, stage = 'start') {
    const bindings = db.prepare('SELECT * FROM job_input_bindings WHERE request_id=? ORDER BY alias').all(requestId);
    if (!bindings.length) {
      // A job whose manifest names inputs but which has no bindings was never bound (or its bindings are gone):
      // it must not start as if it had no inputs. Only a job with no manifest entries is unchanged.
      const manifest = store.inputs.manifest(requestId);
      if (manifest?.entries?.length)
        throw typed('input_scope_revoked', `Job ${requestId} names inputs that are not bound. The job keeps its original deadline and will not start.`);
      return;
    }
    tx();
    const a = job(requestId), entries = new Map((store.inputs.manifest(requestId)?.entries ?? []).map(e => [e.alias, e]));
    for (const bound of bindings) {
      const input = entries.get(bound.alias);
      const code = !a || !input ? 'input_scope_revoked' : blockOf(a, input, bound);
      if (!code) continue;
      if (!bound.disposition) store.afterRollback(() => store.transaction(() => recordBlock(requestId, bound.alias, code, stage)));
      throw typed(code, code === 'input_scope_revoked'
        ? `Input "${bound.alias}" of job ${requestId} is no longer granted. The job keeps its original deadline and will not start.`
        : `Input "${bound.alias}" of job ${requestId} is no longer stored as admitted. The job keeps its original deadline and will not start.`);
    }
  }

  // The owner withdraws an artifact as an input. Every open job bound to it is blocked at once; nothing is cancelled.
  function revokeArtifactInTransaction(artifactId) {
    tx();
    if (!artifact(artifactId)) throw typed('input_ref_required', 'No such artifact.');
    const generation = generationOf(artifactId);
    db.prepare('INSERT INTO input_artifact_revocations(artifact_id,generation,revoked_at) VALUES(?,?,?) ON CONFLICT DO NOTHING')
      .run(artifactId, generation, store.stamp());
    const open = db.prepare(`SELECT b.request_id,b.alias FROM job_input_bindings b JOIN assignments a USING(request_id)
      WHERE b.input_id=? AND b.kind='artifact_file' AND b.disposition IS NULL AND a.status IN ('queued','claimed')`).all(artifactId);
    for (const r of open) recordBlock(r.request_id, r.alias, 'input_scope_revoked', 'revoke');
    return { artifact_id: artifactId, generation, revoked: true, jobs_blocked: open.length };
  }

  // A new grant of the same bytes: always a new generation. Jobs bound to an older generation stay blocked; a new job
  // must name the new generation.
  function regrantArtifactInTransaction(artifactId) {
    tx();
    if (!revoked(artifactId)) throw typed('input_unverified', 'Only a revoked artifact can be granted again.');
    const generation = generationOf(artifactId) + 1;
    db.prepare('DELETE FROM input_artifact_revocations WHERE artifact_id=?').run(artifactId);
    db.prepare(`INSERT INTO input_artifact_generations(artifact_id,generation,changed_at) VALUES(?,?,?)
      ON CONFLICT(artifact_id) DO UPDATE SET generation=excluded.generation,changed_at=excluded.changed_at`).run(artifactId, generation, store.stamp());
    return { artifact_id: artifactId, generation, revoked: false };
  }

  // A recorded block takes the job out of every pending listing and queue head (W1 chooser), so it never holds up others.
  const blockedStmt = db.prepare('SELECT 1 FROM job_input_bindings WHERE request_id=? AND disposition IS NOT NULL LIMIT 1');
  const isBlocked = requestId => !!blockedStmt.get(requestId);

  // What an entitled reader (the job's owner) may see: per alias only bound / held-until or the typed block.
  function view(requestId) {
    const plan = db.prepare('SELECT * FROM job_input_plans WHERE request_id=?').get(requestId);
    if (!plan) return null;
    return { plan_sha256: plan.plan_sha256, held_until: new Date(plan.hold_until_ms).toISOString(),
      inputs: db.prepare('SELECT alias,disposition FROM job_input_bindings WHERE request_id=? ORDER BY alias').all(requestId)
        .map(r => ({ alias: r.alias, state: r.disposition ?? 'bound' })) };
  }

  return { admittedInTransaction, isBlocked, bindInTransaction, assertUsableInTransaction, revokeArtifactInTransaction, regrantArtifactInTransaction, view };
}
