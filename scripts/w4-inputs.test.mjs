// W4.3 typed inputs on the real Store: the manifest binds each brief alias to exact bytes in the admitting
// transaction, and every refused input leaves no job, no settlement envelope and no manifest row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, linkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { normalizedEntryName, readConfinedFile, createInputs } from '../src/w4-inputs.mjs';

const home = mkdtempSync(join(tmpdir(), 'dalan-w4-inputs-'));
test.after(() => rmSync(home, { recursive: true, force: true }));
const sha = b => createHash('sha256').update(b).digest('hex');
const REPO = 'acme/widgets', BASE = 'a'.repeat(40);
let n = 0;
function open() {
  const store = new Store(join(home, `s${++n}.db`), { capacity: 6 });
  return store;
}
const payload = (id, extra = {}) => ({ schema_version: 1, request_id: id, brief: `inputs test ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only', ...extra });
const submit = (s, p, owner = 'owner') => s.submit(p, { mode: 'none' }, '', owner);
const refusal = fn => { try { fn(); } catch (error) { return error; } return null; };
const nothingLeft = (s, id) => {
  assert.equal(s.db.prepare('SELECT 1 FROM assignments WHERE request_id=?').get(id), undefined, 'no job row');
  assert.equal(s.db.prepare('SELECT 1 FROM settlement_envelopes WHERE request_id=?').get(id), undefined, 'no settlement envelope');
  assert.equal(s.db.prepare('SELECT 1 FROM job_inputs WHERE request_id=?').get(id), undefined, 'no manifest entry');
  assert.equal(s.db.prepare('SELECT 1 FROM job_input_manifests WHERE request_id=?').get(id), undefined, 'no manifest');
};
// A sealed artifact owned by `owner`'s earlier job.
function sealed(s, { owner = 'owner', kind = 'upload', bytes = Buffer.from('hello input\n'), file, size, digest } = {}) {
  const job = `producer-${++n}`;
  submit(s, payload(job), owner);
  const dir = join(home, `art-${n}`); mkdirSync(dir);
  const at = file ?? join(dir, 'blob');
  if (!file) writeFileSync(at, bytes);
  const id = `art_${n}`;
  s.db.prepare('INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,?,?,?,?,1,?)')
    .run(id, job, 'c', kind, at, size ?? bytes.length, digest ?? sha(bytes), new Date().toISOString());
  return { id, bytes, path: at };
}
const artifactEntry = (art, extra = {}) => ({ alias: 'notes', kind: 'artifact_file', artifact_id: art.id, producer_kind: 'upload', generation: 1,
  projection: 'bytes/v1', sha256: sha(art.bytes), size: art.bytes.length, media_type: 'text/plain', ...extra });
const repoJob = (id, files, extra = {}) => payload(id, { brief: 'Read [[input:spec]].', inputs: [{ github_repo: REPO, base_sha: BASE }], scope_paths: ['docs'], input_files: files, ...extra });

test('ManifestBindsRepoAndArtifactAliasesWithTheJob', () => {
  const s = open();
  const art = sealed(s);
  const id = 'man-ok';
  submit(s, repoJob(id, [{ alias: 'spec', kind: 'repo_file', repo: `https://github.com/${REPO}`, commit: BASE, path: 'docs/spec.md' }, artifactEntry(art)],
    { brief: 'Read [[input:spec]] and [[input:notes]].' }));
  const m = s.inputs.manifest(id);
  assert.equal(m.entries.length, 2);
  const [notes, spec] = m.entries;
  assert.deepEqual({ kind: spec.kind, repo: spec.repo, commit_sha: spec.commit_sha, path: spec.path }, { kind: 'repo_file', repo: REPO, commit_sha: BASE, path: 'docs/spec.md' });
  assert.deepEqual({ kind: notes.kind, artifact_id: notes.artifact_id, producer_kind: notes.producer_kind, generation: notes.generation, projection: notes.projection,
    sha256: notes.sha256, size: notes.size, media_type: notes.media_type, owner_hash: notes.owner_hash },
  { kind: 'artifact_file', artifact_id: art.id, producer_kind: 'upload', generation: 1, projection: 'bytes/v1', sha256: sha(art.bytes), size: art.bytes.length,
    media_type: 'text/plain', owner_hash: s.db.prepare('SELECT owner_hash FROM assignments WHERE request_id=?').get(id).owner_hash });
  assert.equal(notes.confinement.object, 'regular_file');
  assert.match(m.manifest_sha256, /^[a-f0-9]{64}$/);
  assert.equal(s.db.prepare("SELECT state FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id).state, 'open');
  s.db.close();
});

test('TrailingSlashScopeAdmitsRepoFile', () => {
  const s = open();
  submit(s, repoJob('slash-scope', [{ alias: 'spec', kind: 'repo_file', repo: REPO, commit: BASE, path: 'docs/spec.md' }], { scope_paths: ['docs/'] }));
  assert.equal(s.inputs.manifest('slash-scope').entries[0].path, 'docs/spec.md');
  s.db.close();
});

test('JobWithoutInputsIsUnchanged', () => {
  const s = open();
  submit(s, payload('plain'));
  assert.equal(s.inputs.manifest('plain'), null);
  s.db.close();
});

test('UnboundAliasIsInputRefRequired', () => {
  const s = open();
  const e = refusal(() => submit(s, payload('unbound', { brief: 'Use [[input:missing]].' })));
  assert.equal(e?.code, 'input_ref_required');
  assert.match(e.message, /^input_ref_required: /);
  nothingLeft(s, 'unbound');
  const e2 = refusal(() => submit(s, repoJob('unbound2', [], { brief: 'Use [[input:spec]].' })));
  assert.equal(e2?.code, 'input_ref_required');
  nothingLeft(s, 'unbound2');
  s.db.close();
});

// Owner scope is the tenant (v3:328 "opaque owner-scoped ID"; v1 is single tenant, Amendment 2). Every job carries its own
// owner capability, so two jobs of one requester never share one; that must not refuse the requester's own upload.
test('AnUploadFromAnotherJobOfTheSameTenantIsAdmitted', () => {
  const s = open();
  const art = sealed(s, { owner: 'first-job-capability' });
  submit(s, payload('same-tenant', { brief: '[[input:notes]]', input_files: [artifactEntry(art)] }), 'second-job-capability');
  assert.equal(s.inputs.manifest('same-tenant').entries[0].artifact_id, art.id);
  s.db.close();
});

test('ForeignAndAbsentArtifactsAreIndistinguishable', () => {
  const s = open();
  const foreign = sealed(s, { owner: 'someone-else' });
  // The producing job belongs to another tenant (written as a second tenant's envelope would be).
  const producer = s.db.prepare('SELECT request_id FROM artifacts WHERE id=?').get(foreign.id).request_id;
  s.db.prepare("UPDATE settlement_envelopes SET tenant='other-tenant' WHERE kind='job' AND request_id=?").run(producer);
  assert.equal(s.settlement.tenantOf(producer), 'other-tenant');
  const a = refusal(() => submit(s, payload('foreign', { brief: '[[input:notes]]', input_files: [artifactEntry(foreign)] })));
  const b = refusal(() => submit(s, payload('absent', { brief: '[[input:notes]]', input_files: [artifactEntry({ ...foreign, id: 'art_nope' })] })));
  assert.equal(a?.code, 'input_ref_required');
  assert.equal(a.message, b.message, 'the same refusal for a foreign and an absent artifact');
  assert.deepEqual(Object.entries(a).sort(), Object.entries(b).sort(), 'byte-identical refusal fields');
  nothingLeft(s, 'foreign'); nothingLeft(s, 'absent');
  s.db.close();
});

test('MismatchedArtifactFieldsAreInputUnverified', () => {
  const s = open();
  const art = sealed(s);
  for (const [i, extra] of [{ sha256: 'b'.repeat(64) }, { size: 3 }, { generation: 2 }, { producer_kind: 'tool_snapshot' }].entries()) {
    const id = `mismatch-${i}`;
    assert.equal(refusal(() => submit(s, payload(id, { brief: '[[input:notes]]', input_files: [artifactEntry(art, extra)] })))?.code, 'input_unverified', JSON.stringify(extra));
    nothingLeft(s, id);
  }
  s.db.close();
});

test('UnsupportedInputsAreImmutableInputUnsupported', () => {
  const s = open();
  const report = sealed(s, { kind: 'owner-report' });
  const art = sealed(s);
  const cases = [
    payload('u-kind', { brief: '[[input:notes]]', input_files: [artifactEntry(report)] }),
    payload('u-proj', { brief: '[[input:notes]]', input_files: [artifactEntry(art, { projection: 'summary' })] }),
    payload('u-media', { brief: '[[input:notes]]', input_files: [artifactEntry(art, { media_type: 'application/x-unknown' })] }),
    repoJob('u-branch', [{ alias: 'spec', kind: 'repo_file', repo: REPO, commit: 'main', path: 'docs/spec.md' }]),
  ];
  for (const p of cases) { assert.equal(refusal(() => submit(s, p))?.code, 'immutable_input_unsupported', p.request_id); nothingLeft(s, p.request_id); }
  s.db.close();
});

test('RepoFileBindsThePinnedCommitAndANormalizedScopedPath', () => {
  const s = open();
  const bad = [
    ['r-commit', { commit: 'c'.repeat(40) }],
    ['r-repo', { repo: 'acme/other' }],
    ['r-dotdot', { path: 'docs/../secret' }],
    ['r-abs', { path: '/etc/passwd' }],
    ['r-git', { path: 'docs/.git/config' }],
    ['r-nfd', { path: 'docs/café.md' }],
    ['r-scope', { path: 'src/app.mjs' }],
  ];
  for (const [id, extra] of bad) {
    assert.equal(refusal(() => submit(s, repoJob(id, [{ alias: 'spec', kind: 'repo_file', repo: REPO, commit: BASE, path: 'docs/spec.md', ...extra }])))?.code, 'input_unverified', id);
    nothingLeft(s, id);
  }
  s.db.close();
});

test('ArtifactBytesMustBeAConfinedRegularFileOfTheDeclaredType', () => {
  const s = open();
  // Symlink, hardlink, device and changed bytes are refused even when the row's digest and size are right.
  const real = sealed(s);
  const linkDir = join(home, 'links'); mkdirSync(linkDir);
  const sym = join(linkDir, 'sym'); symlinkSync(real.path, sym);
  const symArt = sealed(s, { file: sym, bytes: real.bytes });
  const hardSrc = join(linkDir, 'hard-src'); writeFileSync(hardSrc, real.bytes); const hard = join(linkDir, 'hard'); linkSync(hardSrc, hard);
  const hardArt = sealed(s, { file: hard, bytes: real.bytes });
  const devArt = sealed(s, { file: '/dev/null', bytes: Buffer.alloc(0) });
  const tampered = sealed(s); writeFileSync(tampered.path, 'changed after sealing\n');
  const binary = sealed(s, { bytes: Buffer.from([0, 1, 2, 3]) });
  for (const [id, art, extra] of [['c-sym', symArt], ['c-hard', hardArt], ['c-dev', devArt], ['c-tamper', tampered], ['c-type', binary]]) {
    const e = refusal(() => submit(s, payload(id, { brief: '[[input:notes]]', input_files: [artifactEntry(art, extra)] })));
    assert.equal(e?.code, 'input_unverified', id);
    nothingLeft(s, id);
  }
  assert.equal(readConfinedFile(sym).refused, 'symlink');
  assert.equal(readConfinedFile(hard).refused, 'hardlink');
  assert.equal(readConfinedFile('/dev/null').refused, 'not_regular_file');
  s.db.close();
});

test('DiffMediaTypeAdmitsOnlyRegularFileEntries', () => {
  const s = open();
  const ok = Buffer.from('diff --git a/docs/a.md b/docs/a.md\nindex 0000000..1111111 100644\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-a\n+b\n');
  const sym = Buffer.from('diff --git a/docs/l b/docs/l\nnew file mode 120000\nindex 0000000..1111111\n--- /dev/null\n+++ b/docs/l\n@@ -0,0 +1 @@\n+/etc/passwd\n');
  const trav = Buffer.from('diff --git a/../x b/../x\nnew file mode 100644\n');
  const sub = Buffer.from('diff --git a/vendor b/vendor\nnew file mode 160000\n');
  const good = sealed(s, { kind: 'local_attachment', bytes: ok });
  submit(s, payload('d-ok', { brief: '[[input:notes]]', input_files: [artifactEntry(good, { media_type: 'text/x-diff' })] }));
  assert.equal(s.inputs.manifest('d-ok').entries[0].confinement.entries, 1);
  for (const [id, bytes] of [['d-sym', sym], ['d-trav', trav], ['d-sub', sub]]) {
    const art = sealed(s, { kind: 'local_attachment', bytes });
    assert.equal(refusal(() => submit(s, payload(id, { brief: '[[input:notes]]', input_files: [artifactEntry(art, { media_type: 'text/x-diff' })] })))?.code, 'input_unverified', id);
    nothingLeft(s, id);
  }
  s.db.close();
});

test('LocalAttachmentSendBindsItsSealedPatchBeforeCommit', () => {
  const s = open();
  const patch = Buffer.from('diff --git a/docs/a.md b/docs/a.md\nindex 0000000..1111111 100644\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-a\n+b\n');
  const entry = { alias: 'edits', kind: 'artifact_file', from: 'local_attachment', producer_kind: 'upload', generation: 1, projection: 'bytes/v1',
    sha256: sha(patch), size: patch.length, media_type: 'text/x-diff' };
  const dir = join(home, 'la'); mkdirSync(dir);
  const seal = (id, bytes) => { const f = join(dir, id); writeFileSync(f, bytes);
    s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,'owner:local-attachment','local_attachment',?,?,?,1,?)")
      .run(`art_${id}`, id, f, bytes.length, sha(bytes), new Date().toISOString()); };
  // The send: job row, then the sealed patch, in one transaction (as the local attachment route does).
  s.transaction(() => { s.submitInTransaction(payload('la-ok', { brief: 'Apply [[input:edits]].', input_files: [entry] }), { mode: 'none' }, '', 'owner'); seal('la-ok', patch); });
  const bound = s.inputs.manifest('la-ok').entries[0];
  assert.deepEqual([bound.alias, bound.artifact_id, bound.producer_kind, bound.sha256], ['edits', 'art_la-ok', 'upload', sha(patch)]);
  // No patch sealed by commit: the whole send is refused.
  const e = refusal(() => s.transaction(() => s.submitInTransaction(payload('la-none', { brief: 'Apply [[input:edits]].', input_files: [entry] }), { mode: 'none' }, '', 'owner')));
  assert.equal(e?.code, 'input_ref_required');
  nothingLeft(s, 'la-none');
  // A sealed patch whose bytes differ from the declared digest: refused, and the sealed row rolls back too.
  const e2 = refusal(() => s.transaction(() => { s.submitInTransaction(payload('la-bad', { brief: 'Apply [[input:edits]].', input_files: [entry] }), { mode: 'none' }, '', 'owner'); seal('la-bad', Buffer.from('diff --git a/docs/b.md b/docs/b.md\n')); }));
  assert.equal(e2?.code, 'input_unverified');
  nothingLeft(s, 'la-bad');
  assert.equal(s.db.prepare("SELECT 1 FROM artifacts WHERE request_id='la-bad'").get(), undefined);
  // An ordinary /submit cannot declare a pending local attachment it never seals.
  assert.equal(refusal(() => submit(s, payload('la-plain', { brief: '[[input:edits]]', input_files: [entry] })))?.code, 'input_ref_required');
  s.db.close();
});

test('EntryNamesAreNormalizedBeforeUse', () => {
  assert.equal(normalizedEntryName('docs/a.md'), 'docs/a.md');
  for (const bad of ['', '/a', 'a//b', './a', 'a/./b', 'a/../b', '..', 'a\\b', '.git/x', 'a/.GIT/b', 'café', 'a\nb']) assert.equal(normalizedEntryName(bad), null, JSON.stringify(bad));
});

test('RepoFileObjectMustBeARegularBlob', () => {
  const objects = { 'docs/spec.md': { mode: '100644', type: 'blob' }, 'docs/run.sh': { mode: '100755', type: 'blob' },
    'docs/link': { mode: '120000', type: 'blob' }, 'docs/sub': { mode: '160000', type: 'commit' }, 'docs/dir': { mode: '040000', type: 'tree' } };
  const s = new Store(join(home, `s${++n}.db`), { capacity: 6, inputRepoObject: ({ path }) => objects[path] ?? { mode: '000000', type: 'missing' } });
  submit(s, repoJob('obj-ok', [{ alias: 'spec', kind: 'repo_file', repo: REPO, commit: BASE, path: 'docs/spec.md' }]));
  assert.deepEqual([s.inputs.manifest('obj-ok').entries[0].confinement.object, s.inputs.manifest('obj-ok').entries[0].confinement.mode], ['regular_blob', '100644']);
  submit(s, repoJob('obj-exec', [{ alias: 'spec', kind: 'repo_file', repo: REPO, commit: BASE, path: 'docs/run.sh' }]));
  for (const [id, path] of [['obj-link', 'docs/link'], ['obj-sub', 'docs/sub'], ['obj-dir', 'docs/dir'], ['obj-gone', 'docs/gone.md']]) {
    assert.equal(refusal(() => submit(s, repoJob(id, [{ alias: 'spec', kind: 'repo_file', repo: REPO, commit: BASE, path }])))?.code, 'input_unverified', id);
    nothingLeft(s, id);
  }
  s.db.close();
});

test('LocalAttachmentSharesTheTotalByteBudget', () => {
  const s = open();
  const patch = Buffer.from('diff --git a/docs/a.md b/docs/a.md\nindex 0000000..1111111 100644\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-a\n+b\n');
  // Each entry fits maxFileBytes and the patch alone fits maxTotalBytes; together they exceed it.
  s.inputs = createInputs(s, { limits: { maxEntries: 32, maxFileBytes: 1000, maxTotalBytes: patch.length + 4, maxPathBytes: 1024 } });
  const art = sealed(s, { bytes: Buffer.from('12345678') });
  const entry = { alias: 'edits', kind: 'artifact_file', from: 'local_attachment', producer_kind: 'upload', generation: 1, projection: 'bytes/v1',
    sha256: sha(patch), size: patch.length, media_type: 'text/x-diff' };
  const dir = join(home, 'la-budget'); mkdirSync(dir);
  const e = refusal(() => s.transaction(() => {
    s.submitInTransaction(payload('la-over', { brief: '[[input:notes]] [[input:edits]]', input_files: [artifactEntry(art), entry] }), { mode: 'none' }, '', 'owner');
    const f = join(dir, 'patch'); writeFileSync(f, patch);
    s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES('art_la-over','la-over','owner:local-attachment','local_attachment',?,?,?,1,?)")
      .run(f, patch.length, sha(patch), new Date().toISOString());
  }));
  assert.equal(e?.code, 'input_unverified');
  nothingLeft(s, 'la-over');
  s.db.close();
});

test('ManifestWithoutBindingsBlocksAssertUsable', () => {
  const s = open();
  submit(s, repoJob('unbound-manifest', [{ alias: 'spec', kind: 'repo_file', repo: REPO, commit: BASE, path: 'docs/spec.md' }]));
  s.transaction(() => s.inputAuthority.assertUsableInTransaction('unbound-manifest'));
  s.db.prepare('DELETE FROM job_input_bindings WHERE request_id=?').run('unbound-manifest');
  const e = refusal(() => s.transaction(() => s.inputAuthority.assertUsableInTransaction('unbound-manifest')));
  assert.equal(e?.code, 'input_scope_revoked');
  submit(s, payload('plain-usable'));
  s.transaction(() => s.inputAuthority.assertUsableInTransaction('plain-usable'));
  s.db.close();
});
