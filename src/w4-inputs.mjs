// W4.3 typed job inputs on the running bridge (v3 "Manifest and confinement"). A brief names an input only by a local
// alias, written [[input:<alias>]]. The job's input_files list binds each alias to exact immutable bytes:
//   repo_file      canonical repo + the job's pinned commit + one normalized path inside its scope;
//   artifact_file  an owner-scoped sealed artifact ID + producer kind + generation + projection + SHA-256 + size +
//                  declared media type.
// Admission (Store.submitInTransaction) checks every entry and records the manifest in the same transaction as the
// job row and its settlement envelope, so a refused input leaves no job, no envelope and no receipt.
// Refusals: input_ref_required (alias not bound, or the artifact is absent or another owner's: indistinguishable),
// input_unverified (declared fields or bytes do not match, or the object is not a confined regular file),
// immutable_input_unsupported (no immutable commit, unknown producer, projection or media type).
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';
import { refusalText } from './requester-advice.mjs';
import { canonicalGithubRepo } from './submission-policy.mjs';
import { normalizedEntryName, sniffTar, ARCHIVE_MEDIA_TYPE } from './w4-archive-read.mjs';

export const INPUT_ALIAS_PATTERN = /\[\[input:([a-z][a-z0-9_-]{0,63})\]\]/g;
const ALIAS = /^[a-z][a-z0-9_-]{0,63}$/;
// v3 is silent on counts and sizes. Smallest defaults that cover today's artifacts (the largest sealed artifact kind,
// a local attachment patch, is capped at 4 MiB).
export const INPUT_LIMITS = Object.freeze({ maxEntries: 32, maxFileBytes: 16 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024, maxPathBytes: 1024 });
// Producer lineage: which sealed artifact kinds may be named, and as which v3 producer kind. Every other kind
// (owner reports, check output) is not an immutable input in v1.
export const INPUT_PRODUCERS = Object.freeze({ local_attachment: 'upload', upload: 'upload', patch: 'tool_snapshot' });
// One projection in v1: the exact sealed bytes.
export const INPUT_PROJECTIONS = Object.freeze(['bytes/v1']);
// A local attachment send declares its own patch with this marker in place of an artifact_id (the artifact is
// sealed later in the same transaction); the bridge binds it before commit or refuses the send.
export const INPUT_FROM_LOCAL_ATTACHMENT = 'local_attachment';

const fail = (code, detail) => { throw Object.assign(new Error(refusalText(code, detail)), { code }); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const DIGEST = /^[a-f0-9]{64}$/;
const utf8 = bytes => { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; } };
const plainText = bytes => { const t = utf8(bytes); return t !== null && !/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(t) ? t : null; };

export { normalizedEntryName };

// A git diff whose every entry is a regular file (mode 100644 or 100755) under a normalized name: no symlink (120000),
// gitlink (160000) or other mode, no rename/copy out of a name, no traversal.
function diffConfined(text) {
  if (!/^diff --git /.test(text)) return null;
  let entries = 0;
  for (const line of text.split('\n')) {
    let m;
    if ((m = /^diff --git a\/(.+) b\/(.+)$/.exec(line))) {
      if (!normalizedEntryName(m[1]) || !normalizedEntryName(m[2]) || m[1] !== m[2]) return null;
      entries++;
    } else if ((m = /^(?:new file mode|deleted file mode|old mode|new mode) (\d+)$/.exec(line))) {
      if (!['100644', '100755'].includes(m[1])) return null;
    } else if ((m = /^index [0-9a-f]+\.\.[0-9a-f]+(?: (\d+))?$/.exec(line))) {
      if (m[1] && !['100644', '100755'].includes(m[1])) return null;
    } else if (/^(?:rename|copy) (?:from|to) |^similarity index |^GIT binary patch/.test(line)) return null;
  }
  return entries ? { entries } : null;
}

// Supported qualified parsers: each checks the bytes, never the name. A type not listed here is unavailable.
export const INPUT_MEDIA_SNIFFERS = Object.freeze({
  'text/plain': b => plainText(b) !== null ? {} : null,
  'text/markdown': b => plainText(b) !== null ? {} : null,
  'application/json': b => { const t = plainText(b); try { return t !== null && (JSON.parse(t), true) ? {} : null; } catch { return null; } },
  'text/x-diff': b => { const t = plainText(b); return t === null ? null : diffConfined(t); },
  'image/png': b => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? {} : null,
  'application/pdf': b => b.subarray(0, 5).toString('latin1') === '%PDF-' ? {} : null,
  // Only while bounded_archive_read/v1 is qualified; every entry must be a regular file under a normalized name.
  [ARCHIVE_MEDIA_TYPE]: sniffTar,
});
const sniffers = new Map(Object.entries(INPUT_MEDIA_SNIFFERS));
export function registerInputMediaSniffer(type, sniff) { sniffers.set(type, sniff); }

const schema = `
CREATE TABLE IF NOT EXISTS job_input_manifests(
  request_id TEXT PRIMARY KEY, owner_hash TEXT NOT NULL, manifest_sha256 TEXT NOT NULL,
  entries INTEGER NOT NULL CHECK(entries>=0), admitted_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS job_inputs(
  request_id TEXT NOT NULL, alias TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('repo_file','artifact_file')),
  owner_hash TEXT NOT NULL,
  repo TEXT, commit_sha TEXT, path TEXT,
  artifact_id TEXT, producer_kind TEXT CHECK(producer_kind IS NULL OR producer_kind IN ('upload','tool_snapshot')),
  generation INTEGER CHECK(generation IS NULL OR generation>=1), projection TEXT,
  sha256 TEXT, size INTEGER CHECK(size IS NULL OR size>=0), media_type TEXT,
  confinement TEXT NOT NULL, admitted_at TEXT NOT NULL,
  PRIMARY KEY(request_id, alias),
  CHECK(kind<>'repo_file' OR (repo IS NOT NULL AND commit_sha IS NOT NULL AND path IS NOT NULL AND artifact_id IS NULL)),
  CHECK(kind<>'artifact_file' OR (artifact_id IS NOT NULL AND producer_kind IS NOT NULL AND generation IS NOT NULL
    AND projection IS NOT NULL AND sha256 IS NOT NULL AND size IS NOT NULL AND media_type IS NOT NULL AND path IS NULL))
);
CREATE INDEX IF NOT EXISTS job_inputs_artifact ON job_inputs(artifact_id) WHERE artifact_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS input_artifact_generations(
  artifact_id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK(generation>=1), changed_at TEXT NOT NULL
);`;

// Additive; runs inside the Store's migration transaction. An older binary ignores these tables.
export function migrateInputs(db) { db.exec(schema); }

// Every alias the job's text names.
export function referencedAliases(payload) {
  const text = ['brief', 'objective', 'expected_output', 'stop_rule'].map(k => typeof payload?.[k] === 'string' ? payload[k] : '').join('\n');
  return [...new Set([...text.matchAll(INPUT_ALIAS_PATTERN)].map(m => m[1]))].sort();
}

// The one beforeCommit-queue check both W4 input modules use: a queued callback only runs when the Store both
// exposes beforeCommit and has an open queue for it.
export const hasBeforeCommitQueue = store => typeof store?.beforeCommit === 'function' && Array.isArray(store.beforeCommitQueue);

// Regular-blob lookup in the bridge's own mirror(s): mirrorsFor(repo, worker) -> candidate mirror paths.
// Returns {mode,type} for the object at commit:path, null when no mirror holds it (unverifiable here), and
// never follows a symlink or gitlink: ls-tree reports their mode/type as-is.
export function mirrorRepoObject(mirrorsFor) {
  return ({ repo, commit, path: name, worker }) => {
    for (const mirror of [].concat(mirrorsFor(repo, worker) ?? [])) {
      if (!mirror || !fs.existsSync(mirror)) continue;
      const r = spawnSync('git', ['-C', mirror, '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', name],
        { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' } });
      if (r.error || r.status !== 0) continue;
      const m = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/.exec(r.stdout ?? '');
      if (m && m[4] === name) return { mode: m[1], type: m[2] };
      return { mode: '000000', type: 'missing' }; // ls-tree resolved the commit: this path is absent or not one object
    }
    return null;
  };
}

// Read an artifact file with explicit confinement: an absolute path with no symlink anywhere on it, a regular file
// with one link (no hardlink, device, FIFO or socket), opened without following links, unchanged while read.
export function readConfinedFile(file, maxBytes = INPUT_LIMITS.maxFileBytes) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file) return { refused: 'not_absolute' };
  let fd;
  try {
    const seen = fs.lstatSync(file, { bigint: true });
    if (seen.isSymbolicLink()) return { refused: 'symlink' };
    if (!seen.isFile()) return { refused: 'not_regular_file' };
    if (seen.nlink !== 1n) return { refused: 'hardlink' };
    if (fs.realpathSync(file) !== file) return { refused: 'symlinked_parent' };
    if (seen.size > BigInt(maxBytes)) return { refused: 'too_large' };
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.ino !== seen.ino || opened.dev !== seen.dev || !opened.isFile()) return { refused: 'changed' };
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let n = 0;
    while (n < bytes.length) { const got = fs.readSync(fd, bytes, n, bytes.length - n, null); if (!got) break; n += got; }
    if (n !== Number(opened.size)) return { refused: 'changed' };
    return { bytes: bytes.subarray(0, n) };
  } catch { return { refused: 'unreadable' }; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function createInputs(store, { limits = INPUT_LIMITS, repoObject = null } = {}) {
  const db = store.db;
  const stamp = () => new Date(store.nowMs()).toISOString();
  const generationOf = artifactId => db.prepare('SELECT generation FROM input_artifact_generations WHERE artifact_id=?').get(artifactId)?.generation ?? 1;

  // The sealed artifact this owner may name; a foreign, absent or unsealed artifact is the same refusal.
  // Owner scope is the tenant (v3 W4.3 "opaque owner-scoped ID"; v1 is single tenant, Amendment 2), never a job's owner
  // capability: each job has its own capability, so comparing those would refuse a requester's own earlier upload. A
  // producer in another tenant and an absent artifact give the same refusal.
  function ownedArtifact(artifactId, tenant) {
    const row = typeof artifactId === 'string' && artifactId.length <= 128 ? db.prepare(`SELECT ar.* FROM artifacts ar
      JOIN assignments a ON a.request_id=ar.request_id WHERE ar.id=? AND ar.sealed=1`).get(artifactId) : null;
    if (!row || store.settlement.tenantOf(row.request_id) !== tenant) fail('input_ref_required', 'The named input is not available to this requester.');
    return row;
  }

  // Check the declared artifact_file fields against the sealed row and the actual bytes. Returns the row to record.
  function verifyArtifact(entry, row, budget) {
    const producer = INPUT_PRODUCERS[row.kind];
    if (!producer) fail('immutable_input_unsupported', `Input "${entry.alias}" is not an immutable input kind.`);
    if (!INPUT_PROJECTIONS.includes(entry.projection)) fail('immutable_input_unsupported', `Input "${entry.alias}" asks for an unsupported projection.`);
    const sniff = sniffers.get(entry.media_type);
    if (typeof entry.media_type !== 'string' || !sniff) fail('immutable_input_unsupported', `Input "${entry.alias}" has an unsupported media type.`);
    if (entry.producer_kind !== producer || entry.generation !== generationOf(row.id) || entry.sha256 !== row.sha256 || entry.size !== row.size)
      fail('input_unverified', `Input "${entry.alias}" does not match the sealed artifact (producer, generation, digest or size).`);
    if (row.retention_until && Date.parse(row.retention_until) <= store.nowMs()) fail('input_unverified', `Input "${entry.alias}" has expired.`);
    budget.bytes += row.size;
    if (row.size > limits.maxFileBytes || budget.bytes > limits.maxTotalBytes) fail('input_unverified', `Input "${entry.alias}" exceeds the input size limit.`);
    const read = readConfinedFile(row.path, limits.maxFileBytes);
    if (read.refused) fail('input_unverified', `Input "${entry.alias}" is not a confined regular file (${read.refused}).`);
    if (read.bytes.length !== row.size || sha(read.bytes) !== row.sha256) fail('input_unverified', `Input "${entry.alias}" bytes do not match its digest.`);
    const sniffed = sniff(read.bytes);
    if (!sniffed) fail('input_unverified', `Input "${entry.alias}" bytes are not ${entry.media_type}.`);
    return { kind: 'artifact_file', artifact_id: row.id, producer_kind: producer, generation: entry.generation, projection: entry.projection,
      sha256: row.sha256, size: row.size, media_type: entry.media_type,
      confinement: { object: 'regular_file', links: 1, sniffed: entry.media_type, ...sniffed } };
  }

  function verifyRepoFile(entry, payload) {
    const pins = (Array.isArray(payload.inputs) ? payload.inputs : []).filter(i => typeof i?.github_repo === 'string')
      .map(i => ({ repo: canonicalGithubRepo(i.github_repo), commit: i.head_sha || i.base_sha }));
    if (typeof entry.commit !== 'string' || !OID.test(entry.commit)) fail('immutable_input_unsupported', `Input "${entry.alias}" must name a full commit ID.`);
    const repo = typeof entry.repo === 'string' ? canonicalGithubRepo(entry.repo) : null;
    if (!repo || !pins.some(p => p.repo === repo && p.commit === entry.commit))
      fail('input_unverified', `Input "${entry.alias}" must name this job's pinned repository and commit.`);
    const name = normalizedEntryName(entry.path, limits.maxPathBytes);
    if (!name) fail('input_unverified', `Input "${entry.alias}" path is not a normalized repository path.`);
    const scope = Array.isArray(payload.scope_paths) && payload.scope_paths.length ? payload.scope_paths : ['.'];
    if (!scope.some(raw => { const s = typeof raw === 'string' ? raw.replace(/\/+$/, '') : raw; return s === '.' || name === s || name.startsWith(`${s}/`); })) fail('input_unverified', `Input "${entry.alias}" is outside the job's scope.`);
    // Admit only a regular blob (v3:347): a symlink (120000), gitlink (160000), tree or missing object is refused
    // whenever the object can be looked up. repoObject is the mirror lookup the Store wires in; without a mirror
    // holding the commit the object is unverifiable at admission and the workspace staging recheck still applies.
    const object = typeof repoObject === 'function' ? repoObject({ repo, commit: entry.commit, path: name, worker: payload.target_worker }) : null;
    if (object && (object.type !== 'blob' || !['100644', '100755'].includes(object.mode)))
      fail('input_unverified', `Input "${entry.alias}" is not a regular file object at the pinned commit.`);
    return { kind: 'repo_file', repo, commit_sha: entry.commit, path: name,
      confinement: { object: object ? 'regular_blob' : 'git_path', ...(object ? { mode: object.mode } : {}), commit_pinned: true, normalized: true } };
  }

  const insert = (id, ownerHash, alias, r, at) => db.prepare(`INSERT INTO job_inputs(request_id,alias,kind,owner_hash,repo,commit_sha,path,
    artifact_id,producer_kind,generation,projection,sha256,size,media_type,confinement,admitted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, alias, r.kind, ownerHash, r.repo ?? null, r.commit_sha ?? null, r.path ?? null, r.artifact_id ?? null, r.producer_kind ?? null,
      r.generation ?? null, r.projection ?? null, r.sha256 ?? null, r.size ?? null, r.media_type ?? null, canonicalJson(r.confinement), at);

  function writeManifest(id, ownerHash, at) {
    const rows = db.prepare('SELECT * FROM job_inputs WHERE request_id=? ORDER BY alias').all(id);
    const entries = rows.map(r => ({ alias: r.alias, ...Object.fromEntries(['kind', 'repo', 'commit_sha', 'path', 'artifact_id', 'producer_kind',
      'generation', 'projection', 'sha256', 'size', 'media_type'].filter(k => r[k] !== null).map(k => [k, r[k]])) }));
    db.prepare(`INSERT INTO job_input_manifests(request_id,owner_hash,manifest_sha256,entries,admitted_at) VALUES(?,?,?,?,?)
      ON CONFLICT(request_id) DO UPDATE SET manifest_sha256=excluded.manifest_sha256, entries=excluded.entries`)
      .run(id, ownerHash, sha(canonicalJson(entries)), entries.length, at);
  }

  // Bind the local attachment this send sealed (same transaction) to its declared alias, or refuse the whole send.
  function bindLocalAttachment(id, ownerHash, entry, at, budget) {
    const rows = db.prepare("SELECT id FROM artifacts WHERE request_id=? AND kind='local_attachment' AND sealed=1").all(id);
    if (rows.length !== 1) fail('input_ref_required', `Input "${entry.alias}" names this send's local attachment, but none was sealed.`);
    const r = verifyArtifact({ ...entry, artifact_id: rows[0].id }, ownedArtifact(rows[0].id, store.settlement.tenantOf(id)), budget);
    insert(id, ownerHash, entry.alias, r, at);
    writeManifest(id, ownerHash, at);
  }

  // Store.submitInTransaction calls this after the job row is written. A job with no input_files and no
  // [[input:...]] reference records nothing and is unchanged.
  function admitInTransaction({ id, payload, ownerHash }) {
    if (!db.isTransaction) throw new Error('transaction_required');
    const referenced = referencedAliases(payload);
    if (payload?.input_files === undefined && !referenced.length) return null;
    const declared = payload.input_files ?? [];
    if (!Array.isArray(declared) || declared.length > limits.maxEntries ||
        declared.some(e => !e || typeof e !== 'object' || Array.isArray(e) || typeof e.alias !== 'string' || !ALIAS.test(e.alias)))
      fail('input_unverified', `input_files must be a list of at most ${limits.maxEntries} entries, each with an alias.`);
    const aliases = declared.map(e => e.alias);
    if (new Set(aliases).size !== aliases.length) fail('input_unverified', 'Each input alias may be bound once.');
    const missing = referenced.filter(a => !aliases.includes(a));
    if (missing.length) fail('input_ref_required', `The brief names input "${missing[0]}" but input_files does not bind it.`);
    const at = stamp(), budget = { bytes: 0 }, deferred = [];
    for (const entry of declared) {
      if (entry.kind === 'repo_file') insert(id, ownerHash, entry.alias, verifyRepoFile(entry, payload), at);
      else if (entry.kind === 'artifact_file' && entry.from === INPUT_FROM_LOCAL_ATTACHMENT && entry.artifact_id === undefined) deferred.push(entry);
      else if (entry.kind === 'artifact_file') insert(id, ownerHash, entry.alias, verifyArtifact(entry, ownedArtifact(entry.artifact_id, store.settlement.admissionTenant()), budget), at);
      else fail('immutable_input_unsupported', `Input "${entry.alias}" has an unsupported kind.`);
    }
    if (deferred.length > 1) fail('input_unverified', 'A send has one local attachment; bind it to one alias.');
    writeManifest(id, ownerHash, at);
    if (deferred.length) {
      if (!hasBeforeCommitQueue(store)) fail('input_ref_required', `Input "${deferred[0].alias}" cannot be bound outside a send.`);
      // The deferred attachment shares the job's running byte budget, so maxTotalBytes covers every entry.
      store.beforeCommit(() => bindLocalAttachment(id, ownerHash, deferred[0], at, budget));
    }
    return { entries: declared.length };
  }

  // Bytes of a recorded artifact_file entry, re-read under the same confinement and re-checked against the recorded
  // digest, size and current generation. The single read path for anything that uses input bytes after admission.
  function verifiedBytes(row, maxBytes = limits.maxFileBytes) {
    const art = db.prepare('SELECT * FROM artifacts WHERE id=? AND sealed=1').get(row.artifact_id);
    if (!art || generationOf(row.artifact_id) !== row.generation) fail('input_unverified', `Input "${row.alias}" is no longer the admitted generation.`);
    const read = readConfinedFile(art.path, Math.max(maxBytes, row.size));
    if (read.refused || read.bytes.length !== row.size || sha(read.bytes) !== row.sha256) fail('input_unverified', `Input "${row.alias}" bytes no longer match.`);
    return read.bytes;
  }

  // The recorded manifest for a job (owner and part-2 readers): entries in alias order and the manifest digest.
  function manifest(id) {
    const head = db.prepare('SELECT * FROM job_input_manifests WHERE request_id=?').get(id);
    if (!head) return null;
    const entries = db.prepare('SELECT * FROM job_inputs WHERE request_id=? ORDER BY alias').all(id)
      .map(r => ({ ...r, confinement: JSON.parse(r.confinement) }));
    return { manifest_sha256: head.manifest_sha256, admitted_at: head.admitted_at, entries };
  }

  return { admitInTransaction, manifest, generationOf, verifiedBytes };
}
