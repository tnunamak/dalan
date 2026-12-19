#!/usr/bin/env node
// An owner-approved companion binds to the declaration's raw bytes at the job's pinned base commit
// (docs/design/check-companion-inputs.md, v3 Amendment 3 item 2). A mismatch refuses before any setup or command runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { COMPANION_DIGEST_ALGORITHM, COMPANION_ISSUER, companionDigest, normalizeCompanion, planDigest, prepareCompanionFile, verifyCompanionBinding } from '../src/check-companions.mjs';
import { runHostBudget } from '../src/host-budget.mjs';
import { normalizeOwnerCheck, assignmentNamedCheck } from '../src/projects.mjs';

const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'check-companions-test-'));
process.on('exit', () => { spawnSync('chmod', ['-R', 'u+w', home]); fs.rmSync(home, { recursive: true, force: true }); });
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (repo, ...args) => { const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const budgets = { cpu_ms: 120000, wall_ms: 180000, memory_bytes: 1024 ** 3, processes: 128, disk_write_bytes: 256 * 1024 ** 2, output_bytes: 65536 };
const DECL = 'conformance/suite.env';
// Pinned: sha256 of the bytes "PDPP_SUITE_COMMIT=3fe23437\n". Not git hash-object, not the working tree.
const KNOWN = '01fb11db183e2189f3fb0b83f3be77a34c261e03cd808f77043111ec79988ef9';

const makeRepo = (name, text) => {
  const repo = path.join(home, name); fs.mkdirSync(path.join(repo, 'conformance'), { recursive: true });
  git(repo, 'init', '-q'); fs.writeFileSync(path.join(repo, DECL), text); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  return { repo, base: git(repo, 'rev-parse', 'HEAD') };
};
const store = path.join(home, 'companion-store');
const prepare = async (repo, base, ownerSpec, options = {}) => {
  const { Workspace } = await import('../src/workspace.mjs');
  return Workspace.prototype.prepareEnvironment.call({}, repo, base, ownerSpec, { argv: ['/usr/bin/true'] }, { budgets, companionCacheDir: store, ...options });
};
const approved = bytes => ({ repo: 'tnunamak/pdpp', path: DECL, digest: companionDigest(Buffer.from(bytes)) });

test('the digest is sha256 over the raw blob bytes, a known value', () => {
  assert.equal(COMPANION_DIGEST_ALGORITHM, 'sha256-blob-bytes');
  const expected = spawnSync('sha256sum', { input: 'PDPP_SUITE_COMMIT=3fe23437\n', encoding: 'utf8' }).stdout.split(' ')[0];
  assert.equal(companionDigest(Buffer.from('PDPP_SUITE_COMMIT=3fe23437\n')), expected);
  assert.equal(companionDigest(Buffer.from('PDPP_SUITE_COMMIT=3fe23437\n')), KNOWN);
  // Line endings are part of the bytes: CRLF text has another digest.
  assert.notEqual(companionDigest(Buffer.from('a\r\nb\r\n')), companionDigest(Buffer.from('a\nb\n')));
});

test('a companion entry is exactly one object with a known shape, and only an owner entry carries it', () => {
  const ok = { repo: 'tnunamak/pdpp', path: DECL, digest: 'a'.repeat(64) };
  assert.deepEqual(normalizeCompanion(ok), ok);
  assert.equal(normalizeCompanion(undefined), null);
  for (const bad of [[ok], { ...ok, name: 'x' }, { ...ok, digest: 'A'.repeat(64) }, { ...ok, digest: 'a'.repeat(63) }, { ...ok, path: '../x' }, { ...ok, path: '/x' }, { ...ok, repo: 'nope' }, 'x'])
    assert.throws(() => normalizeOwnerCheck({ argv: ['true'], companion: bad }, 'default'), /owner_check_invalid.*companion/);
  assert.deepEqual(normalizeOwnerCheck({ argv: ['true'], companion: ok }, 'default').companion, ok);
  assert.equal('companion' in normalizeOwnerCheck({ argv: ['true'] }, 'default'), false);
});

test('a base whose declaration matches the approved digest is accepted, and the receipt names it', async () => {
  const text = 'PDPP_SUITE_COMMIT=3fe23437\n';
  const { repo, base } = makeRepo('accepted', text);
  const owner = { companion: approved(text), argv: ['/usr/bin/true'] };
  const result = await prepare(repo, base, owner);
  assert.deepEqual(result.companion, { plan_digest: planDigest(owner), base_sha: base, path: DECL, digest: companionDigest(Buffer.from(text)), issuer: COMPANION_ISSUER, repo: 'tnunamak/pdpp', algorithm: 'sha256-blob-bytes' });
});

test('a check without a companion behaves as before', async () => {
  const { repo, base } = makeRepo('plain', 'x\n');
  assert.equal('companion' in await prepare(repo, base, {}), false);
});

test('a working-tree edit after approval does not change what is verified', async () => {
  const text = 'PDPP_SUITE_COMMIT=3fe23437\n';
  const { repo, base } = makeRepo('edited-after', text);
  fs.writeFileSync(path.join(repo, DECL), 'PDPP_SUITE_COMMIT=evil\n');
  assert.equal((await prepare(repo, base, { companion: approved(text) })).companion.digest, companionDigest(Buffer.from(text)));
});

test('a base whose declaration differs from the approved digest is refused before setup, even if the working tree matches the approval', async () => {
  const approvedText = 'PDPP_SUITE_COMMIT=3fe23437\n';
  const { repo, base } = makeRepo('changed-base', 'PDPP_SUITE_COMMIT=a72a061e\n');
  fs.writeFileSync(path.join(repo, DECL), approvedText); // the working tree equals the approval; the base does not
  // A setup whose tool does not exist would be reported as toolchain_missing if it were reached.
  const owner = { companion: approved(approvedText), setup: { argv: ['no-such-setup-tool-xyz'], inputs: [DECL] } };
  await assert.rejects(prepare(repo, base, owner), error => error.code === 'companion_digest_mismatch' && /no setup or command ran/.test(error.message));
});

test('a declaration missing at the base is refused', async () => {
  const { repo, base } = makeRepo('missing', 'x\n');
  await assert.rejects(prepare(repo, base, { companion: { ...approved('x\n'), path: 'conformance/other.env' } }), error => error.code === 'companion_declaration_missing');
});

test('a failed declaration read is unavailable, not missing; an empty blob is a digest mismatch', () => {
  const entry = approved('x\n');
  assert.throws(() => verifyCompanionBinding({ approved: entry, baseSha: 'a'.repeat(40), readBlob: () => { throw new Error('timed out'); } }),
    error => error.code === 'companion_read_unavailable');
  assert.throws(() => verifyCompanionBinding({ approved: entry, baseSha: 'a'.repeat(40), readBlob: () => null }),
    error => error.code === 'companion_declaration_missing');
  assert.throws(() => verifyCompanionBinding({ approved: entry, baseSha: 'a'.repeat(40), readBlob: () => Buffer.alloc(0) }),
    error => error.code === 'companion_digest_mismatch');
});

test('line-ending changes and the git object digest do not satisfy the approval', async () => {
  const lf = 'PDPP_SUITE_COMMIT=3fe23437\n';
  const { repo, base } = makeRepo('crlf', lf.replace('\n', '\r\n'));
  await assert.rejects(prepare(repo, base, { companion: approved(lf) }), error => error.code === 'companion_digest_mismatch');
  const objectDigest = git(repo, 'rev-parse', `${base}:${DECL}`);
  await assert.rejects(prepare(repo, base, { companion: { ...approved(lf), digest: objectDigest.padEnd(64, '0') } }), error => error.code === 'companion_digest_mismatch');
});

test('the receipt names a different plan when the approved plan changes', () => {
  const a = { companion: approved('x\n'), argv: ['a'] };
  assert.equal(planDigest(a), planDigest({ argv: ['a'], companion: approved('x\n') }));
  assert.notEqual(planDigest(a), planDigest({ ...a, argv: ['b'] }));
  assert.notEqual(planDigest(a), planDigest({ ...a, companion: approved('y\n') }));
});

test('a check whose approved plan names no companion gets none, even when the repository holds a declaration', async () => {
  const { repo, base } = makeRepo('unnamed', 'PDPP_SUITE_COMMIT=3fe23437\n');
  const result = await prepare(repo, base, { argv: ['/usr/bin/true'] });
  assert.equal('companion' in result, false);
  assert.equal('companionMount' in result, false);
});

test('prepareCompanionFile freezes exactly the verified bytes read-only and replaces a tampered copy', () => {
  const bytes = Buffer.from('PDPP_SUITE_COMMIT=3fe23437\n'), digest = companionDigest(bytes), cacheDir = path.join(home, 'freeze');
  const mount = prepareCompanionFile({ bytes, digest, name: DECL, cacheDir });
  assert.equal(mount.sandboxPath, '/companions/suite.env');
  assert.deepEqual(fs.readFileSync(mount.hostPath), bytes);
  assert.equal(fs.statSync(mount.hostPath).mode & 0o222, 0);
  assert.throws(() => prepareCompanionFile({ bytes: Buffer.from('other'), digest, name: DECL, cacheDir }), /companion_digest_mismatch/);
  fs.chmodSync(path.dirname(mount.hostPath), 0o700); fs.chmodSync(mount.hostPath, 0o600); fs.writeFileSync(mount.hostPath, 'tampered'); fs.chmodSync(path.dirname(mount.hostPath), 0o500);
  const again = prepareCompanionFile({ bytes, digest, name: DECL, cacheDir });
  assert.deepEqual(fs.readFileSync(again.hostPath), bytes);
});

test('the same bytes under two names freeze side by side, and neither disturbs the other', () => {
  const bytes = Buffer.from('same\n'), digest = companionDigest(bytes), cacheDir = path.join(home, 'two-names');
  const a = prepareCompanionFile({ bytes, digest, name: 'a/one.env', cacheDir }), b = prepareCompanionFile({ bytes, digest, name: 'b/two.env', cacheDir });
  assert.notEqual(a.hostPath, b.hostPath);
  assert.deepEqual(fs.readFileSync(a.hostPath), bytes); assert.deepEqual(fs.readFileSync(b.hostPath), bytes);
  assert.equal(prepareCompanionFile({ bytes, digest, name: 'a/one.env', cacheDir }).hostPath, a.hostPath);
});

const linux = process.platform === 'linux';
const sandbox = !(linux && spawnSync('/usr/bin/bwrap', ['--version']).status === 0) && 'Linux with bubblewrap required';
test('a check reads the verified bytes at DALAN_COMPANION_PATH and cannot write to them', { skip: sandbox }, async () => {
  const text = 'PDPP_SUITE_COMMIT=3fe23437\n';
  const { repo, base } = makeRepo('mounted', text);
  fs.writeFileSync(path.join(repo, DECL), 'edited in the working tree\n');
  const prepared = await prepare(repo, base, { companion: approved(text) });
  const project = path.join(home, 'project'); fs.mkdirSync(project);
  const script = 'import os,hashlib\np=os.environ["DALAN_COMPANION_PATH"]\nprint(p)\nprint(hashlib.sha256(open(p,"rb").read()).hexdigest())\ntry:\n open(p,"ab").write(b"x"); print("WROTE")\nexcept OSError: print("READONLY")\ntry:\n os.remove(p); print("REMOVED")\nexcept OSError: print("KEPT")\nfor line in open("/proc/self/mountinfo"):\n f=line.split()\n if f[4]==p: print("MOUNT-RO" if "ro" in f[5].split(",") else "MOUNT-RW")';
  const run = await runHostBudget({ dir: project, budgets, enabled: true, companionMount: prepared.companionMount, phases: [{ name: 'check', argv: ['/usr/bin/python3', '-c', script] }] });
  assert.equal(run.error, null, run.bytes?.toString());
  assert.equal(run.bytes.toString(), `/companions/suite.env\n${companionDigest(Buffer.from(text))}\nREADONLY\nKEPT\nMOUNT-RO\n`);
  assert.deepEqual(fs.readFileSync(prepared.companionMount.hostPath), Buffer.from(text));
  // A check without a companion has no such variable.
  const none = await runHostBudget({ dir: project, budgets, enabled: true, phases: [{ name: 'check', argv: ['/usr/bin/python3', '-c', 'import os; print("DALAN_COMPANION_PATH" in os.environ)'] }] });
  assert.equal(none.bytes.toString(), 'False\n');
});

test('prepare-deps --companion freezes the same verified bytes, and refuses a changed base or an unapproved check', async () => {
  const { prepareCompanionForCheck } = await import('../src/check-companions-prepare.mjs');
  const text = 'PDPP_SUITE_COMMIT=3fe23437\n';
  const { repo, base } = makeRepo('cli', text);
  fs.writeFileSync(path.join(repo, DECL), 'PDPP_SUITE_COMMIT=a72a061e\n'); git(repo, 'commit', '-qam', 'changed');
  const changed = git(repo, 'rev-parse', 'HEAD');
  const file = path.join(home, 'checks.json');
  fs.writeFileSync(file, JSON.stringify({ 'owner/repo': { checks: { default: { argv: ['/usr/bin/true'], companion: approved(text) }, plain: { argv: ['/usr/bin/true'] } } } }), { mode: 0o600 });
  const saved = process.env.DALAN_CHECKS_FILE; process.env.DALAN_CHECKS_FILE = file;
  try {
    const cacheDir = path.join(home, 'cli-store');
    const done = prepareCompanionForCheck({ repo: 'owner/repo', baseSha: base, dir: repo, cacheDir });
    assert.deepEqual(fs.readFileSync(done.stored), Buffer.from(text));
    assert.equal(done.companion.issuer, COMPANION_ISSUER);
    assert.equal(done.companion.base_sha, base);
    assert.throws(() => prepareCompanionForCheck({ repo: 'owner/repo', baseSha: changed, dir: repo, cacheDir }), /companion_digest_mismatch/);
    assert.throws(() => prepareCompanionForCheck({ repo: 'owner/repo', checkId: 'plain', baseSha: base, dir: repo, cacheDir }), /companion_not_approved/);
    // M-486: only a full 40-hex pinned base is read; a short sha, a ref name, or uppercase hex is refused before git runs.
    for (const bad of [base.slice(0, 7), 'HEAD', base.toUpperCase(), `${base}:x`, '', undefined])
      assert.throws(() => prepareCompanionForCheck({ repo: 'owner/repo', baseSha: bad, dir: repo, cacheDir }), error => error.code === 'companion_base_sha_invalid', String(bad));
    // M-486: inherited GIT_* variables must not redirect the bridge's git read (gitEnv()).
    process.env.GIT_DIR = path.join(home, 'no-such-git-dir');
    try { assert.deepEqual(fs.readFileSync(prepareCompanionForCheck({ repo: 'owner/repo', baseSha: base, dir: repo, cacheDir }).stored), Buffer.from(text)); }
    finally { delete process.env.GIT_DIR; }
  } finally { if (saved === undefined) delete process.env.DALAN_CHECKS_FILE; else process.env.DALAN_CHECKS_FILE = saved; }
});

test('a test file the requester names runs under the owner-approved companion of the default check (issue 1001)', async () => {
  const text = 'PDPP_SUITE_COMMIT=3fe23437\n';
  const owner = normalizeOwnerCheck({ argv: ['npm', 'test'], companion: approved(text) }, 'default');
  const assignment = { execution_scope: 'implementation', checks: ['node test/a.test.mjs'] };
  const named = assignmentNamedCheck(assignment, 'named/1', owner);
  assert.deepEqual(named.companion, owner.companion);
  // It is then verified like any other: a base whose declaration changed is refused before setup.
  const { repo, base } = makeRepo('named', 'PDPP_SUITE_COMMIT=a72a061e\n');
  await assert.rejects(prepare(repo, base, named), error => error.code === 'companion_digest_mismatch');
  // A default entry without a companion yields a named check without one.
  assert.equal('companion' in assignmentNamedCheck(assignment, 'named/1', normalizeOwnerCheck({ argv: ['npm', 'test'] }, 'default')), false);
});

test('prepareCompanionFile keeps an intact directory a concurrent freeze installed while it staged (M-188)', () => {
  const bytes = Buffer.from('concurrent\n'), digest = companionDigest(bytes), cacheDir = path.join(home, 'concurrent-freeze');
  const dir = path.join(cacheDir, `${digest}.suite.env`), file = path.join(dir, 'suite.env');
  const originalMkdtemp = fs.mkdtempSync;
  let concurrentIno;
  fs.mkdtempSync = (...args) => {
    const stage = originalMkdtemp(...args);
    // A concurrent freeze wins the race after our first intact() check: it installs a valid directory.
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, bytes, { mode: 0o400 }); fs.chmodSync(dir, 0o500);
    concurrentIno = fs.statSync(file).ino;
    fs.mkdtempSync = originalMkdtemp;
    return stage;
  };
  try {
    const mount = prepareCompanionFile({ bytes, digest, name: DECL, cacheDir });
    assert.equal(mount.hostPath, file);
    assert.equal(fs.statSync(file).ino, concurrentIno, 'the intact concurrent directory must not be removed or replaced');
    assert.deepEqual(fs.readFileSync(file), bytes);
  } finally { fs.mkdtempSync = originalMkdtemp; }
});

test('the receipt plan_digest is the frozen normalized-definition digest (M-226)', async () => {
  const text = 'PDPP_SUITE_COMMIT=3fe23437\n';
  const { repo, base } = makeRepo('plan-digest', text);
  // The frozen checkDigests fingerprint normalizeOwnerCheck minus first_party_build
  // (delegated-frozen-requirements normalizedDefinition); the receipt must name that digest.
  const owner = normalizeOwnerCheck({ argv: ['/usr/bin/true'], companion: approved(text) }, 'default');
  const withBuild = { ...owner, first_party_build: { argv: ['make'] } };
  assert.equal(planDigest(withBuild), planDigest(owner), 'first_party_build must not change the plan digest');
  assert.equal((await prepare(repo, base, withBuild)).companion.plan_digest, planDigest(owner));
  // On the owner-verification leg the frozen digest itself is put in the receipt verbatim.
  const frozen = planDigest(owner);
  assert.equal((await prepare(repo, base, withBuild, { planDigest: frozen })).companion.plan_digest, frozen);
  await assert.rejects(prepare(repo, base, withBuild, { planDigest: 'f'.repeat(64) }),
    error => error.code === 'verification_definition_changed');
  // A malformed override never reaches a receipt; the normalized digest is used instead.
  assert.equal((await prepare(repo, base, withBuild, { planDigest: 'nope' })).companion.plan_digest, planDigest(owner));
});
