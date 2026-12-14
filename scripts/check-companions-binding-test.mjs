#!/usr/bin/env node
// An owner-approved companion binds to the declaration's raw bytes at the job's pinned base commit
// (docs/design/check-companion-inputs.md, v3 Amendment 3 item 2). A mismatch refuses before any setup or command runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { COMPANION_DIGEST_ALGORITHM, companionDigest, normalizeCompanion } from '../src/check-companions.mjs';
import { normalizeOwnerCheck } from '../src/projects.mjs';

const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'check-companions-test-'));
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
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
const prepare = async (repo, base, ownerSpec) => {
  const { Workspace } = await import('../src/workspace.mjs');
  return Workspace.prototype.prepareEnvironment.call({}, repo, base, ownerSpec, { argv: ['/usr/bin/true'] }, { budgets });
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
  const result = await prepare(repo, base, { companion: approved(text) });
  assert.deepEqual(result.companion, { repo: 'tnunamak/pdpp', path: DECL, digest: companionDigest(Buffer.from(text)), algorithm: 'sha256-blob-bytes', base_sha: base });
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

test('line-ending changes and the git object digest do not satisfy the approval', async () => {
  const lf = 'PDPP_SUITE_COMMIT=3fe23437\n';
  const { repo, base } = makeRepo('crlf', lf.replace('\n', '\r\n'));
  await assert.rejects(prepare(repo, base, { companion: approved(lf) }), error => error.code === 'companion_digest_mismatch');
  const objectDigest = git(repo, 'rev-parse', `${base}:${DECL}`);
  await assert.rejects(prepare(repo, base, { companion: { ...approved(lf), digest: objectDigest.padEnd(64, '0') } }), error => error.code === 'companion_digest_mismatch');
});
