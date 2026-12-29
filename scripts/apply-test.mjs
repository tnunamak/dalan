#!/usr/bin/env node
// `dalan apply` and the adapter's read-only applied check: digest, base ancestry, git apply --check, then the applied decision.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { appliedBefore as saidBefore, applyPatch, baseProblem, decodePatchPathOutput, detectPresentPatches, listPatchFiles, patchMatchesWorktree, readMaterializeGrant, worktreeRoot } from '../src/patch-apply.mjs';
import { startAdapter } from './acp-client.mjs';
import { fixtureMaterialize } from './lib/w4-publication-fixture.mjs';
import { testLedger } from './lib/test-ledger.mjs';
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { publisherAttestationFile } from '../src/publisher-credential.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-'));
const git = (dir, ...a) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const repo = name => { const d = path.join(base, name); fs.mkdirSync(d); git(d, 'init', '-q', '-b', 'main'); return d; };
const write = (d, f, text) => fs.writeFileSync(path.join(d, f), text);
const commit = (d, msg) => { git(d, 'add', '-A'); git(d, 'commit', '-qm', msg); return git(d, 'rev-parse', 'HEAD'); };
const sha = b => createHash('sha256').update(b).digest('hex');

// A checkout at BASE, and the patch the worker would build there (a.txt one -> uno, plus a new file).
const main = repo('main'); write(main, 'a.txt', 'one\ntwo\n'); const BASE = commit(main, 'base');
write(main, 'a.txt', 'uno\ntwo\n'); write(main, 'new.txt', 'hello\n'); git(main, 'add', '-A');
const PATCH = Buffer.from(git(main, 'diff', '--cached', '--binary') + '\n'); const candidateTree=git(main,'write-tree'); git(main, 'reset', '-q', '--hard');
assert.match(PATCH.toString(), /diff --git a\/a.txt b\/a.txt/);

// Decode the inspection frame in isolation; no malformed input is applied to a repository.
const utf8InspectionFrame = '1\t0\tcafé name.txt\0';
assert.equal(decodePatchPathOutput(Buffer.from(utf8InspectionFrame)), utf8InspectionFrame);
assert.equal(decodePatchPathOutput(Buffer.from('valid replacement character: \uFFFD')), 'valid replacement character: \uFFFD');
assert.throws(() => decodePatchPathOutput(Buffer.from([0xc3])), /patch path inspection is not valid UTF-8/);

// Check the worktree-root inspector with synthetic output, without applying a patch.
const rootInspector = path.join(base, 'root-inspector');
fs.writeFileSync(rootInspector, "#!/bin/sh\nprintf '\\303\\n'\n", { mode: 0o700 });
assert.throws(() => worktreeRoot(main, { ...process.env, DALAN_GIT: rootInspector }),
  /patch path inspection is not valid UTF-8/, 'non-UTF-8 worktree path is refused');

// End to end: a tracked file whose name holds raw byte 0xE9 (not UTF-8). The patch is refused before any change.
const latin = repo('latin1-name');
const latinName = Buffer.concat([Buffer.from(latin + '/caf'), Buffer.from([0xe9]), Buffer.from('.txt')]);
fs.writeFileSync(latinName, 'one\n');
commit(latin, 'latin1 name');
fs.writeFileSync(latinName, 'two\n');
const latinPatch = spawnSync('git', ['-C', latin, 'diff', '--binary'], { encoding: 'buffer' }).stdout;
git(latin, 'checkout', '--', '.');
const latinBefore = fs.readFileSync(latinName);
assert.throws(() => listPatchFiles(latin, latinPatch), /patch path inspection is not valid UTF-8/);
assert.deepEqual(fs.readFileSync(latinName), latinBefore, 'refusal leaves the file untouched');

// Inject a closed inspector using a valid fixture patch.
const inspector = path.join(base, 'inspect-git');
fs.writeFileSync(inspector, "#!/bin/sh\napply=no; inspection=no; reverse=no; read_only=no\nfor arg do\n  [ \"$arg\" = apply ] && apply=yes\n  [ \"$arg\" = --numstat ] && inspection=yes\n  [ \"$arg\" = --reverse ] && reverse=yes\n  [ \"$arg\" = --check ] && read_only=yes\ndone\nif [ \"$inspection\" = yes ] && { { [ \"$FAIL_INSPECTION\" = forward ] && [ \"$reverse\" != yes ]; } || { [ \"$FAIL_INSPECTION\" = reverse ] && [ \"$reverse\" = yes ]; }; }; then\n  printf '%s\\n' 'synthetic inspector refused' >&2\n  exit 9\nfi\nif [ \"$apply\" = yes ] && [ \"$inspection\" != yes ] && [ \"$read_only\" != yes ]; then\n  printf '%s\\n' write >> \"$WRITE_TRACE\"\nfi\nexec git \"$@\"\n", { mode: 0o700 });
const writeTrace = path.join(base, 'apply-write.trace');
const worktreeSnapshot = dir => ({
  head: git(dir, 'rev-parse', 'HEAD'),
  index: git(dir, 'ls-files', '--stage'),
  files: fs.readdirSync(dir).filter(name => name !== '.git').sort()
    .map(name => [name, sha(fs.readFileSync(path.join(dir, name)))]),
});
for (const direction of ['forward', 'reverse']) {
  const checkout = repo('refuse-' + direction);
  write(checkout, 'a.txt', 'one\ntwo\n');
  const commitId = commit(checkout, 'base');
  write(checkout, 'untracked.txt', 'local fixture bytes');
  const before = worktreeSnapshot(checkout);
  assert.throws(() => applyPatch({ dir: checkout, patch: PATCH, baseSha: commitId,
    env: { ...process.env, DALAN_GIT: inspector, FAIL_INSPECTION: direction, WRITE_TRACE: writeTrace } }),
  /git apply --numstat failed: synthetic inspector refused/);
  assert.deepEqual(worktreeSnapshot(checkout), before);
  assert.equal(fs.existsSync(writeTrace), false, 'inspection refusal happens before a git apply invocation');
}

// A benign rename must record both sides so rollback can restore the old file.
const renameRepo = repo('rename-snapshot');
write(renameRepo, 'before name.txt', 'fixture content\n');
commit(renameRepo, 'original');
git(renameRepo, 'mv', 'before name.txt', 'after name.txt');
const renamePatch = Buffer.from(git(renameRepo, 'diff', '--cached', '-M') + '\n');
assert.deepEqual(listPatchFiles(renameRepo, renamePatch).sort(), ['after name.txt', 'before name.txt']);

// Inject a write failure after Git has really changed the throwaway checkout.
const renameRollback = repo('rename-rollback');
const beforeRename = 'original rename bytes\n', beforeOther = 'original other bytes\n';
write(renameRollback, 'before name.txt', beforeRename);
write(renameRollback, 'other.txt', beforeOther);
const renameBase = commit(renameRollback, 'base for rollback');
git(renameRollback, 'mv', 'before name.txt', 'after name.txt');
write(renameRollback, 'other.txt', 'candidate other bytes\n');
git(renameRollback, 'add', '-A');
const mixedRename = Buffer.from(git(renameRollback, 'diff', '--cached', '-M') + '\n');
git(renameRollback, 'reset', '-q', '--hard');
const renameGit = path.join(base, 'rename-write-git');
const renameTrace = path.join(base, 'rename-write.trace');
fs.writeFileSync(renameGit, [
  '#!/bin/sh',
  'writing=no; inspecting=no',
  'for arg do case "$arg" in apply) writing=yes;; --check|--numstat) inspecting=yes;; esac; done',
  'if [ "$writing" = yes ] && [ "$inspecting" = no ]; then',
  '  git "$@" || exit "$?"',
  '  test ! -e "$RENAME_FIXTURE/before name.txt" || exit 91',
  '  test -f "$RENAME_FIXTURE/after name.txt" || exit 92',
  '  grep -qx "candidate other bytes" "$RENAME_FIXTURE/other.txt" || exit 93',
  '  printf "rename and second write reached\\n" > "$RENAME_TRACE"',
  '  printf "synthetic write failure after rename\\n" >&2',
  '  exit 9',
  'fi',
  'exec git "$@"',
].join('\n') + '\n', { mode: 0o700 });
assert.throws(() => applyPatch({ dir: renameRollback, patch: mixedRename, baseSha: renameBase,
  env: { ...process.env, DALAN_GIT: renameGit, RENAME_FIXTURE: renameRollback, RENAME_TRACE: renameTrace } }),
/every touched file was restored.*synthetic write failure after rename/);
assert.match(fs.readFileSync(renameTrace, 'utf8'), /rename and second write reached/);
assert.equal(fs.readFileSync(path.join(renameRollback, 'before name.txt'), 'utf8'), beforeRename);
assert.equal(fs.existsSync(path.join(renameRollback, 'after name.txt')), false);
assert.equal(fs.readFileSync(path.join(renameRollback, 'other.txt'), 'utf8'), beforeOther);
assert.equal(git(renameRollback, 'status', '--porcelain'), '');

// Simulate extra permission flags in stat metadata only; no special mode is set on disk.
if (typeof process.getuid === 'function') {
  const grant = path.join(renameRepo, 'fixture-grant.json');
  fs.writeFileSync(grant, JSON.stringify({ grant: ['repo:fixture/repo'], policy_revision: 'fixture-1', audience: 'public', mode: 'standing' }), { mode: 0o600 });
  assert.equal(readMaterializeGrant(grant).mode, 'standing');
  const stat = fs.fstatSync;
  try {
    for (const bit of [0o4000, 0o2000, 0o1000]) {
      fs.fstatSync = fd => {
        const info = stat(fd);
        return { size: info.size, uid: info.uid, mode: info.mode | bit, isFile: () => info.isFile() };
      };
      assert.throws(() => readMaterializeGrant(grant), { local_code: 'materialize_grant_unsafe' });
    }
  } finally {
    fs.fstatSync = stat;
  }
}

// Root-relative patches must work even when the caller is inside the checkout.
const nested = repo('nested'); write(nested, 'a.txt', 'one\ntwo\n'); const NBASE = commit(nested, 'base');
const subdir = path.join(nested, 'sub', 'deep'); fs.mkdirSync(subdir, { recursive: true });
const nestedBuilds = [{ rid: 'req_nested', observed: false }];
const nestedHooks = { fetchPatch: async () => PATCH };
const beforeApplied = patchMatchesWorktree(subdir, PATCH);
const beforeDetected = await detectPresentPatches(nestedBuilds, subdir, nestedHooks);
const nestedFiles = applyPatch({ dir: subdir, patch: PATCH, sha256: sha(PATCH), baseSha: NBASE });
assert.deepEqual({
  beforeApplied, beforeDetected,
  rootContent: fs.readFileSync(path.join(nested, 'a.txt'), 'utf8'),
  newContent: fs.existsSync(path.join(nested, 'new.txt')) ? fs.readFileSync(path.join(nested, 'new.txt'), 'utf8') : null,
  files: nestedFiles.sort(),
}, {
  beforeApplied: false, beforeDetected: [],
  rootContent: 'uno\ntwo\n', newContent: 'hello\n', files: ['a.txt', 'new.txt'],
}, 'subdirectory calls must not report skipped root-relative paths as applied');
assert.equal(patchMatchesWorktree(subdir, PATCH), true);
assert.deepEqual(await detectPresentPatches(nestedBuilds, subdir, nestedHooks), ['req_nested']);
assert.deepEqual(await detectPresentPatches(nestedBuilds, subdir, nestedHooks), []);

// ---- module
assert.equal(patchMatchesWorktree(main, PATCH), false, 'not applied yet');
assert.equal(patchMatchesWorktree(main, Buffer.alloc(0)), false, 'an empty patch is never applied');
assert.throws(() => applyPatch({ dir: main, patch: PATCH, sha256: sha('other'), baseSha: BASE }), /sha256 does not match/);
assert.equal(fs.readFileSync(path.join(main, 'a.txt'), 'utf8'), 'one\ntwo\n', 'a digest mismatch touches nothing');
assert.throws(() => applyPatch({ dir: main, patch: PATCH, sha256: sha(PATCH), baseSha: null }), /no base commit/);
// a descendant of the base is fine; a divergent or unrelated checkout is refused with the reason
const desc = repo('desc'); write(desc, 'a.txt', 'one\ntwo\n'); commit(desc, 'desc base'); write(desc, 'later.txt', 'x\n'); const DESC_HEAD = commit(desc, 'later');
const forked = git(desc, 'rev-parse', 'HEAD~1'); // desc's own base has the same tree but is another commit than BASE
assert.match(baseProblem(desc, BASE) ?? '', /not in this checkout/, 'unknown base');
git(main, 'fetch', '-q', desc, 'main'); // now both lines are in main's object store
git(main, 'checkout', '-q', '-b', 'other', forked); write(main, 'o.txt', 'o\n'); commit(main, 'other line');
assert.match(baseProblem(main, DESC_HEAD) ?? '', /not an ancestor of HEAD/, 'divergent history');
assert.throws(() => applyPatch({ dir: main, patch: PATCH, sha256: sha(PATCH), baseSha: DESC_HEAD }), /not applied: base .* is not an ancestor/);
git(main, 'checkout', '-q', 'main');
const stack = repo('stack'); write(stack, 'a.txt', 'one\ntwo\n'); const SBASE = commit(stack, 'base'); write(stack, 'b.txt', 'b\n'); commit(stack, 'descendant');
const files = applyPatch({ dir: stack, patch: PATCH, sha256: sha(PATCH), baseSha: SBASE });
assert.deepEqual(files.sort(), ['a.txt', 'new.txt']); assert.equal(fs.readFileSync(path.join(stack, 'a.txt'), 'utf8'), 'uno\ntwo\n');
assert.equal(patchMatchesWorktree(stack, PATCH), true, 'the reverse check sees the applied patch');
git(stack, 'checkout', '-q', '--', '.'); git(stack, 'clean', '-fdq'); assert.equal(patchMatchesWorktree(stack, PATCH), false);
// a patch that no longer applies cleanly is refused before anything changes
const clash = repo('clash'); write(clash, 'a.txt', 'one\ntwo\n'); const CBASE = commit(clash, 'base'); write(clash, 'a.txt', 'ONE\ntwo\n'); commit(clash, 'conflicting edit');
assert.throws(() => applyPatch({ dir: clash, patch: PATCH, sha256: sha(PATCH), baseSha: CBASE }), /git apply --check failed/);
assert.equal(fs.existsSync(path.join(clash, 'new.txt')), false, 'a failed check applies nothing');

// A write that fails part-way leaves the tree byte-identical: a.txt is written first, then sub/b.txt cannot be (a read-only
// directory). Without the snapshot-and-restore, a.txt keeps its new content and the tree is half applied.
if (process.getuid?.() !== 0) {
  const half = repo('half'); fs.mkdirSync(path.join(half, 'sub')); write(half, 'a.txt', 'one\n'); write(half, 'sub/b.txt', 'bee\n'); write(half, 'z.txt', 'zed\n'); const HBASE = commit(half, 'base');
  write(half, 'a.txt', 'uno\n'); write(half, 'sub/b.txt', 'abeja\n'); write(half, 'sub/c.txt', 'new\n'); fs.rmSync(path.join(half, 'z.txt')); git(half, 'add', '-A');
  const HPATCH = Buffer.from(git(half, 'diff', '--cached', '--binary') + '\n'); git(half, 'reset', '-q', '--hard');
  const treeBytes = d => spawnSync('sh', ['-c', 'cd "$1" && find . -path ./.git -prune -o -type f -print | sort | xargs sha256sum', 'sh', d], { encoding: 'utf8' }).stdout;
  const before = treeBytes(half);
  fs.chmodSync(path.join(half, 'sub'), 0o555);
  try {
    assert.throws(() => applyPatch({ dir: half, patch: HPATCH, sha256: sha(HPATCH), baseSha: HBASE }), /git apply failed.*restored/s);
  } finally { fs.chmodSync(path.join(half, 'sub'), 0o755); }
  assert.equal(treeBytes(half), before, 'a failed write leaves every file byte-identical');
  assert.equal(git(half, 'status', '--porcelain'), '', 'and git sees no change');
  assert.equal(fs.existsSync(path.join(half, 'sub/c.txt')), false);
  assert.equal(applyPatch({ dir: half, patch: HPATCH, sha256: sha(HPATCH), baseSha: HBASE }).length > 0, true, 'the same patch applies once the cause is gone');
}

// A file that becomes a folder, and a folder that becomes a file, apply and are put back like any other change.
const shapeChange = (name, before, after) => {
  const dir = repo(name);
  const put = files => { for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); write(dir, file, text); } };
  put(before); const from = commit(dir, 'before');
  for (const entry of fs.readdirSync(dir)) if (entry !== '.git') fs.rmSync(path.join(dir, entry), { recursive: true });
  put(after); git(dir, 'add', '-A');
  const patch = Buffer.from(git(dir, 'diff', '--cached', '--binary', '--no-renames') + '\n');
  git(dir, 'reset', '-q', '--hard'); git(dir, 'clean', '-fdq');
  return { dir, patch, from };
};
const treeOf = dir => spawnSync('sh', ['-c', 'cd "$1" && find . -path ./.git -prune -o -type f -exec sha256sum {} + | sort', 'sh', dir], { encoding: 'utf8' }).stdout;
// Git really changes the checkout, then reports a failure.
const failingGit = path.join(base, 'shape-write-git');
fs.writeFileSync(failingGit, ['#!/bin/sh', 'writing=no', 'for arg do case "$arg" in apply) writing=yes;; --check|--numstat) writing=no; break;; esac; done',
  'if [ "$writing" = yes ]; then git "$@" || exit "$?"; echo "synthetic write failure" >&2; exit 9; fi', 'exec git "$@"'].join('\n') + '\n', { mode: 0o700 });
for (const [name, before, after] of [
  ['file-to-folder', { 'topic': 'one file\n', 'z.txt': 'z\n' }, { 'topic/deep/a.txt': 'a\n', 'topic/b.txt': 'b\n', 'z.txt': 'zz\n' }],
  ['folder-to-file', { 'topic/deep/a.txt': 'a\n', 'topic/b.txt': 'b\n', 'z.txt': 'z\n' }, { 'topic': 'one file\n', 'z.txt': 'zz\n' }],
]) {
  const { dir, patch, from } = shapeChange(name, before, after), start = treeOf(dir);
  assert.throws(() => applyPatch({ dir, patch, baseSha: from, env: { ...process.env, DALAN_GIT: failingGit } }), /every touched file was restored.*synthetic write failure/, name);
  assert.equal(treeOf(dir), start, `${name}: a failed write puts the old shape back`);
  assert.equal(git(dir, 'status', '--porcelain'), '');
  applyPatch({ dir, patch, baseSha: from });
  for (const [file, text] of Object.entries(after)) assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), text, `${name}: ${file}`);
  assert.equal(patchMatchesWorktree(dir, patch), true);
}
// A folder with a file that Git does not track, ignored or not, is never replaced.
for (const [name, ignored] of [['folder-untracked', false], ['folder-ignored', true]]) {
  const { dir, patch, from } = shapeChange(name, { 'topic/b.txt': 'b\n' }, { 'topic': 'one file\n' });
  write(dir, 'topic/mine.txt', 'my own notes\n');
  if (ignored) fs.appendFileSync(path.join(dir, '.git/info/exclude'), 'mine.txt\n');
  assert.throws(() => applyPatch({ dir, patch, baseSha: from, checkOnly: true }),
    /not applied: the patch replaces the folder "topic" with a file, and Git does not track "topic\/mine.txt" in that folder\. Move it out of the folder, then apply the patch again\./);
  assert.equal(fs.readFileSync(path.join(dir, 'topic/mine.txt'), 'utf8'), 'my own notes\n');
  assert.equal(fs.readFileSync(path.join(dir, 'topic/b.txt'), 'utf8'), 'b\n');
}
// The names of a very large patch do not fit on one command line.
{
  const long = 'n'.repeat(200), names = Array.from({ length: 11000 }, (_, i) => `${long}${i}.txt`);
  const dir = repo('many-files');
  for (const name of names) write(dir, name, 'one\n');
  const from = commit(dir, 'many');
  for (const name of names) write(dir, name, 'two\n');
  const patch = spawnSync('git', ['-C', dir, 'diff'], { maxBuffer: 64 * 1024 * 1024 }).stdout;
  git(dir, 'checkout', '-q', '--', '.');
  assert.equal(applyPatch({ dir, patch, baseSha: from }).length, names.length);
  assert.equal(fs.readFileSync(path.join(dir, names.at(-1)), 'utf8'), 'two\n');
  fs.rmSync(dir, { recursive: true });
}

// Patch presence is an observation, including equivalent preexisting changes.
const mine = repo('mine'); write(mine, 'a.txt', 'one\ntwo\n'); commit(mine, 'base');
const builds = [{ rid: 'req_build_aaaa', artifact_id: 'art_aaaaaaaa1', observed: false }];
const hooks = { fetchPatch: async () => PATCH };
assert.deepEqual(await detectPresentPatches(builds, mine, hooks), []);
applyPatch({ dir: mine, patch: PATCH, sha256: sha(PATCH), baseSha: git(mine, 'rev-parse', 'HEAD') });
assert.deepEqual(await detectPresentPatches(builds, mine, hooks), ['req_build_aaaa']);
assert.equal(builds[0].observed, true);
assert.deepEqual(await detectPresentPatches(builds, mine, hooks), [], 'notify once');
const failing = [{rid:'req_build_bbbb',observed:false}], errors = [];
assert.deepEqual(await detectPresentPatches(failing, mine, {fetchPatch:async()=>{throw Error('artifact unavailable');},onError:(b,e)=>errors.push(e.message)}), []);
assert.equal(failing[0].observed,false); assert.deepEqual(errors,['artifact unavailable']);
assert.deepEqual(await detectPresentPatches([{rid:'req_build_cccc'}], mine, {fetchPatch:async()=>null}), []);

// ---- CLI against a fake bridge
const home = path.join(base, 'home'), root = path.join(home, '.local/share/dot-bridge'), receipts = path.join(root, 'receipts');
fs.mkdirSync(receipts, { recursive: true, mode: 0o700 });
const RID = 'req_applycli0001', ART = 'art_applycli0001';
fs.writeFileSync(path.join(receipts, createHash('sha256').update(RID).digest('hex') + '.json'), JSON.stringify({ request_id: RID, token: 't'.repeat(32), body: 'x', delivery: 'none' }) + '\n');
let evidenceSha = sha(PATCH), served = PATCH, decided = [], getStatus = 'finished', reportOutcome = 'completed', correctionLandsDuringDownload = false, corrected = false;
// The fake bridge's apply reservation: null, 'applying', 'applied' or 'released'. dropConfirm loses the confirm; the other flags break one step.
let reservation = null, dropConfirm = false, correctionAfterReserve = false, releaseReasons = [], attemptNo = 0, currentAttempt = null, takeoverAfterReserve = false, artifactGate = null, artifactSeen = null;
const readFixture=peek=>bindCheckReceipts({ request_id: RID, status: getStatus, publication_authority: { relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner'] }, assignment: { execution_scope:'implementation',scope_paths:['.'],inputs: [{ base_sha: CLI_BASE, github_repo: 'example-owner/example-repo' }] }, ...(reservation ? { apply: { state: reservation === 'applying' ? 'applying' : reservation, uncertain: reservation === 'applying' } } : {}), ...(corrected && (reservation !== 'applying' || peek === '1') ? { revised_by: { request_id: 'req_correction1' } } : {}), report: { outcome: reportOutcome, receipt_id: 'receipt_' + RID, delegated_result: { requirements:{publication:'draft',pr_base:'main'}, verification: { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] } }, workspace_evidence: { base_sha: CLI_BASE, patch_artifact: { artifact_id: ART, size: PATCH.length, sha256: evidenceSha } } } },{tree:candidateTree});
let reportPending = false;
let takenReads = 0; // reads that a real bridge records as the owner taking the result in
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/status') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({default_worker:'dot'})); }
  if (url.pathname === '/get') { if (url.searchParams.get('peek') !== '1') takenReads++; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ ...readFixture(url.searchParams.get('peek')), ...(reportPending ? { report: null } : {}) })); }
  if (url.pathname === '/artifact') { if (artifactSeen) artifactSeen(); if (artifactGate) return artifactGate.then(() => { if (correctionLandsDuringDownload) corrected = true; res.setHeader('x-artifact-sha256', sha(served)); res.setHeader('content-type', 'application/octet-stream'); res.end(served); }); if (correctionLandsDuringDownload) corrected = true; res.setHeader('x-artifact-sha256', sha(served)); res.setHeader('content-type', 'application/octet-stream'); return res.end(served); }
  if (url.pathname === '/decide') { let b = ''; req.on('data', c => b += c); req.on('end', () => {
    const body = JSON.parse(b), json = (code, value) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
    const refuse = () => json(400, { error: 'stale_revision: ' + RID + ' was revised by req_correction1; its result is kept as evidence and cannot be accepted or applied.', stale: { request_id: RID, revised_by: 'req_correction1', recorded: true } });
    const log = () => decided.push({ ...body, token: req.headers['x-owner-capability'] });
    // Like the real bridge: every reserve mints a token and does the stale check (an open reservation is taken over unless a
    // correction exists, even when the tree already holds the patch); confirm and release need it.
    if (body.phase === 'reserve') {
      if (corrected) return refuse();
      if (reservation === 'applied') return json(200, { request_id: RID, state: 'applied' });
      const open = reservation === 'applying';
      if (corrected) return refuse();
      log(); reservation = 'applying'; currentAttempt = 'tok' + (++attemptNo); if (correctionAfterReserve) corrected = true;
      const mine = currentAttempt; if (takeoverAfterReserve) currentAttempt = 'tok-other-run';
      return json(200, { request_id: RID, state: 'applying', resumed: open, attempt: mine });
    }
    if (body.phase === 'confirm') {
      if (dropConfirm) return req.socket.destroy();
      if (reservation !== 'applying') return json(400, { error: 'no open apply reservation for ' + RID });
      if (body.attempt !== currentAttempt) return json(400, { error: 'superseded apply attempt for ' + RID + ': not the current attempt; reserve again' });
      log(); reservation = 'applied'; return json(200, { request_id: RID, decision: 'applied' });
    }
    if (body.phase === 'release') {
      if (!body.force && body.attempt !== currentAttempt) return json(400, { error: 'superseded apply attempt for ' + RID + ': not the current attempt' });
      log(); releaseReasons.push(body.reason); reservation = 'released'; return json(200, { request_id: RID, state: 'released' });
    }
    if (corrected) return refuse();
    decided.push({ ...body, token: req.headers['x-owner-capability'] }); json(200, { request_id: RID, decision: body.decision });
  }); return; }
  // The publication record the CLI reserves with before it sends anything: this stand-in always answers positively.
  if (url.pathname.startsWith('/publication/') && req.method === 'POST') { let b = ''; req.on('data', c => b += c); req.on('end', () => {
    const body = JSON.parse(b || '{}'); res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(url.pathname === '/publication/reserve' ? { ok: true, claim: 'claim-' + body.stage, epoch: 1, op: { op_id: body.id + '~1' } }
      // peek reads an earlier publication of the job: this stand-in holds none.
      : url.pathname === '/publication/peek' ? { ok: true, op: null } : { ok: true, recorded: true, op: { op_id: body.op_id } }));
  }); return; }
  res.statusCode = 404; res.end('{"error":"nope"}');
});
await new Promise(r => server.listen(path.join(root, 'admin.sock'), r));
const runWithEnv = (extra, ...argv) => new Promise(resolve => {
  const child = spawn(process.execPath, [new URL('../bin/dot-worker.mjs', import.meta.url).pathname, ...argv], { env: { ...process.env, HOME: home, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
  child.on('close', code => resolve({ code, stdout, stderr }));
});
const run = (...argv) => runWithEnv({}, ...argv);
const clone = name => { const d = path.join(base, name); const r = spawnSync('git', ['clone', '-q', cli, d]); assert.equal(r.status, 0, String(r.stderr)); return d; };
const cli = repo('cli'); write(cli, 'a.txt', 'one\ntwo\n'); const CLI_BASE = commit(cli, 'base');
try {
  // Materialize is a dry-run even when the fixture owner has a standing grant.
  const fixtureConfig = path.join(home, '.config/dot-bridge/materialize.json');
  fs.mkdirSync(path.dirname(fixtureConfig), {recursive: true});
  installFixturePublisher(fixtureConfig);
  const grantFile = (text, mode=0o600) => {
    fs.writeFileSync(fixtureConfig, text, {mode});
    fs.chmodSync(fixtureConfig, mode);
  };
  const preview = (...args) => run('materialize', RID, '--dry-run', '--json', ...args);
  const ungranted = await preview();
  assert.equal(ungranted.code, 0, ungranted.stderr);
  const ungrantedPlan=JSON.parse(ungranted.stdout);
  assert.equal(ungrantedPlan.decision.push,false);
  assert.equal(ungrantedPlan.dry_run,true);
  assert.equal(ungrantedPlan.published,false);
  for (const key of ['org:EXAMPLE-OWNER', 'repo:example-owner/EXAMPLE-REPO', 'repo:example-owner/other-repo', 'org:example-owne']) {
    grantFile(JSON.stringify({grant:[key],policy_revision: 'fixture-1', audience: 'public', mode: 'standing',draft:true}));
    const trial = await preview();
    assert.equal(trial.code, 0, trial.stderr);
    const result = JSON.parse(trial.stdout);
    assert.equal(result.repo, 'example-owner/example-repo');
    assert.equal(result.base_sha, CLI_BASE);
    assert.equal(result.decision.branch, 'dalan/' + RID);
    assert.equal(result.decision.push,false);
    // A refusal before any write is reported as the typed refusal, with the patch kept (r091-v3-w3-publication-source).
    if(key==='org:EXAMPLE-OWNER'||key==='repo:example-owner/EXAMPLE-REPO')
      assert.deepEqual([result.outcome,result.refusal,result.decision.reason,result.patch_available],['refused_before_write','w4_class_missing','w4_class_missing',true]);
  }
  grantFile(JSON.stringify({grant:['repo:example-owner/example-repo'],policy_revision: 'fixture-1', audience: 'public', mode: 'per_pr'}));
  const prompted = await preview();
  assert.equal(prompted.code, 0, prompted.stderr);
  const promptedResult=JSON.parse(prompted.stdout);
  assert.deepEqual([promptedResult.outcome,promptedResult.refusal,promptedResult.decision.reason,promptedResult.patch_available],['refused_before_write','w4_class_missing','w4_class_missing',true]);
  // The hook points only at a local bare fixture. No GitHub API or push is used.
  const bare = path.join(base, 'materialize-remote.git');
  git(base,'init','--quiet','--bare',bare);
  const checkout = clone('materialize-checkout');
  git(checkout,'config','user.email','materialize@example.test');
  git(checkout,'config','user.name','Materialize Fixture');
  const remote = 'https://github.com/example-owner/example-repo.git';
  git(checkout,'remote','set-url','origin',remote);
  // The job names main (M-048); the remote holds it, at the job's base.
  git(checkout,'push','-q',bare,CLI_BASE+':refs/heads/main');
  const gitBin = path.join(base,'materialize-git'), ghBin = path.join(base,'materialize-gh');
  const trace = path.join(base,'materialize-gh.log'), fail = path.join(base,'fail-materialize-push');
  const pull = path.join(base,'draft-pull');
  const createFails = path.join(base,'fail-after-draft-created');
  const executable = (to, contents) => fs.writeFileSync(to, '#!'+process.execPath+'\n'+contents, {mode:0o700});
  executable(gitBin,`
    const fs=require('node:fs'), {spawnSync}=require('node:child_process');
    const args=process.argv.slice(2);
    if(args.includes('push') && fs.existsSync(${JSON.stringify(fail)})) process.exit(17);
    const child=spawnSync('git',args.map(a=>a===${JSON.stringify(remote)}?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(args.includes(${JSON.stringify(remote)})?{GIT_ALLOW_PROTOCOL:'file'}:{})}});
    process.exit(child.status ?? 1);
  `);
  executable(ghBin,`
    const fs=require('node:fs'),{execFileSync}=require('node:child_process');
    const args=process.argv.slice(2);${ghTargetStub('args')}
    if(args[0]==='auth') { console.log('Logged in to github.com account fixture'); process.exit(0); }
    if(args[0]==='repo' && args[1]==='view') console.log('main');
    else if(args[0]==='pr' && args[1]==='create') {
      fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(args)+'\\n');
      fs.writeFileSync(${JSON.stringify(pull)},JSON.stringify({head:args[args.indexOf('--head')+1],base:args[args.indexOf('--base')+1]}));
      // The draft is created, but the create call itself reports failure.
      if(fs.existsSync(${JSON.stringify(createFails)})) process.exit(1);
      console.log('https://github.com/example-owner/example-repo/pull/1');
    } else if(args[0]==='pr' && args[1]==='list') {
      // Honest lookup: the draft this fake already created for the asked head, none before that.
      const made=fs.existsSync(${JSON.stringify(pull)})?JSON.parse(fs.readFileSync(${JSON.stringify(pull)},'utf8')):null;
      if(made&&made.head===args[args.indexOf('--head')+1]) console.log('https://github.com/example-owner/example-repo/pull/1');
    } else if(args[0]==='api' && args[1]==='repos/example-owner/example-repo/pulls/1') {
      const pull=JSON.parse(fs.readFileSync(${JSON.stringify(pull)},'utf8'));
      const sha=execFileSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+pull.head],{encoding:'utf8'}).trim();
      console.log(['example-owner/example-repo',sha,pull.head,'example-owner/example-repo',pull.base,'open','true'].join(' '));
    } else process.exit(1);
  `);
  const materializeCli = (...flags) => new Promise(resolve => {
    const child=spawn(process.execPath,[new URL('../bin/dot-worker.mjs',import.meta.url).pathname,'materialize',RID,'--dir',checkout,'--json',...flags],{
      env:{...process.env,HOME:home,DALAN_GIT:gitBin,DALAN_GH:ghBin},stdio:['ignore','pipe','pipe']
    });
    let stdout='',stderr='';
    child.stdout.on('data',b=>stdout+=b);
    child.stderr.on('data',b=>stderr+=b);
    child.on('close',code=>resolve({code,stdout,stderr}));
  });
  const materialize=async(...flags)=>{
    const saved={HOME:process.env.HOME,DALAN_GIT:process.env.DALAN_GIT,DALAN_GH:process.env.DALAN_GH};
    Object.assign(process.env,{HOME:home,DALAN_GIT:gitBin,DALAN_GH:ghBin});
    try {
      const result=await fixtureMaterialize({id:RID,got:readFixture('1'),dir:checkout,grantFile:fixtureConfig,
        prBase:'main',ledger:testLedger(),approve:flags.includes('--approve'),download:async()=>PATCH,
        recheck:async()=>readFixture('1')},PATCH);
      return {code:0,stdout:JSON.stringify(result),stderr:''};
    } catch(error) { return {code:1,stdout:'',stderr:error.message}; }
    finally { for(const [k,v] of Object.entries(saved)) { if(v===undefined)delete process.env[k];else process.env[k]=v; } }
  };
  const refusedCli=await materializeCli('--approve');
  assert.match(refusedCli.stdout+refusedCli.stderr,/w4_class_missing/,'no CLI flag creates the missing publication authority');
  const legacyBranch='refs/heads/dalan/'+RID;
  let branch;
  const worktrees=git(checkout,'worktree','list','--porcelain');
  const empty=()=>assert.equal(git(bare,'for-each-ref','--format=%(refname)','refs/heads/dalan'),'');
  const denied=await materialize();
  assert.equal(denied.code,0,denied.stderr);
  assert.equal(JSON.parse(denied.stdout).decision.needs_approval,true);
  empty();
  grantFile(JSON.stringify({grant:['repo:example-owner/other-repo'],policy_revision: 'fixture-1', audience: 'public', mode: 'standing'}));
  assert.equal((await materialize('--approve')).code,0);
  empty();
  grantFile(JSON.stringify({grant:['repo:example-owner/example-repo'],policy_revision: 'fixture-1', audience: 'public', mode: 'per_pr',draft:true}));
  fs.writeFileSync(fail,'');
  assert.notEqual((await materialize('--approve')).code,0);
  empty();
  assert.equal(git(checkout,'worktree','list','--porcelain'),worktrees);
  fs.unlinkSync(fail);
  // W3 F2: a publisher attestation with no usable commit identity (here an invalid commit_email) refuses git_identity_missing before any write, whatever the checkout's identity is.
  {
    const file=publisherAttestationFile(fixtureConfig), good=fs.readFileSync(file,'utf8');
    fs.writeFileSync(file,JSON.stringify({...JSON.parse(good),commit_email:'not an <email>'}));
    const noIdentity=await materialize('--approve');
    fs.writeFileSync(file,good);
    assert.notEqual(noIdentity.code,0);
    assert.match(noIdentity.stdout+noIdentity.stderr,/git_identity_missing/);
    empty();
  }
  // W3-21: the checkout's own .git/config and info/attributes are hostile. Publication must read neither: the commit is the sealed
  // bytes, the push still reaches the bare fixture (the url rewrite would send it elsewhere), and no hostile program runs.
  const marker=path.join(base,'hostile-marker'), hostile=path.join(base,'hostile.sh');
  const hooksDir=path.join(base,'hostile-hooks'), included=path.join(base,'hostile-include.gitconfig');
  const checkoutConfig=path.join(checkout,'.git','config'), checkoutAttributes=path.join(checkout,'.git','info','attributes');
  const originalConfig=fs.readFileSync(checkoutConfig,'utf8');
  fs.writeFileSync(hostile,'#!/bin/sh\ntouch '+marker+'\ncat\n',{mode:0o700});
  fs.mkdirSync(hooksDir);
  for(const hook of ['pre-commit','commit-msg','pre-push','post-checkout','reference-transaction','prepare-commit-msg']) fs.writeFileSync(path.join(hooksDir,hook),'#!/bin/sh\ntouch '+marker+'\n',{mode:0o700});
  fs.writeFileSync(included,'[core]\n\tsshCommand = '+hostile+'\n[filter "evil"]\n\tclean = '+hostile+'\n');
  fs.writeFileSync(checkoutConfig,originalConfig+['[filter "evil"]','\tclean = '+hostile,'\tsmudge = '+hostile,'\trequired = true',
    '[diff "evil"]','\ttextconv = '+hostile,'[core]','\thooksPath = '+hooksDir,'\tfsmonitor = '+hostile,
    '[include]','\tpath = '+included,'[url "https://evil.invalid/"]','\tinsteadOf = '+bare,'[user]','\tname = Hostile','\temail = hostile@example.test',''].join('\n'));
  fs.mkdirSync(path.dirname(checkoutAttributes),{recursive:true});
  fs.writeFileSync(checkoutAttributes,'* filter=evil diff=evil text eol=crlf\n');
  // pr create fails after a fresh push although the draft exists: the draft is found, not stranded.
  fs.writeFileSync(createFails,'');
  const published=await materialize('--approve');
  fs.unlinkSync(createFails);
  assert.equal(fs.existsSync(marker),false,'no filter, textconv, hook, include or fsmonitor program from the checkout ran');
  fs.writeFileSync(checkoutConfig,originalConfig);
  fs.rmSync(checkoutAttributes,{force:true});
  assert.equal(published.code,0,published.stderr);
  // The branch is named for the commit it holds, not for the job alone.
  const publishedBranch=JSON.parse(published.stdout).branch;
  assert.match(publishedBranch,/^dalan\/v1\/[a-f0-9]{40}$/);
  branch='refs/heads/'+publishedBranch;
  assert.match(JSON.parse(published.stdout).pr_url,/\/pull\/1$/);
  assert.equal(git(bare,'cat-file','-t',branch+':new.txt'),'blob');
  // W3 F2: the commit carries the publisher login's identity (publisher.json principal), never the checkout's own user.name/user.email.
  assert.equal(git(bare,'show','-s','--format=%an <%ae> | %cn <%ce>',branch),'fixture <fixture@users.noreply.github.com> | fixture <fixture@users.noreply.github.com>');
  const args=JSON.parse(fs.readFileSync(trace,'utf8').trim());
  assert.ok(args.includes('--draft'));
  assert.equal(args[args.indexOf('--base')+1],'main');
  assert.equal(args[args.indexOf('--head')+1],publishedBranch);
  assert.equal(git(checkout,'worktree','list','--porcelain'),worktrees);
  git(checkout,'push','--force',bare,'HEAD:'+branch);
  // This result carries no timestamp, so a rerun makes a different commit: it gets a new branch name, and never touches the branch
  // someone else moved. Its generation is the ledger's (M-140), never a count in the local log; this fixture ledger holds no earlier one.
  const reforce=await materialize('--approve');
  assert.equal(reforce.code,0,reforce.stderr);
  const second=JSON.parse(reforce.stdout);
  assert.notEqual(second.branch,publishedBranch);
  assert.equal(second.generation,1);
  assert.equal(git(bare,'rev-parse',branch),CLI_BASE);
  assert.equal(git(checkout,'worktree','list','--porcelain'),worktrees);

  grantFile('{invalid');
  assert.notEqual((await preview()).code, 0);
  grantFile(JSON.stringify({grant:['org:example-owner'],policy_revision: 'fixture-1', audience: 'public', mode: 'standing'}), 0o644);
  const wide = await preview();
  assert.notEqual(wide.code, 0);
  assert.match(wide.stdout + wide.stderr, /materialize_grant_unsafe/);
  fs.unlinkSync(fixtureConfig);
  assert.equal(decided.length, 0);
  assert.equal(reservation, null);
  assert.equal(fs.existsSync(path.join(cli, 'new.txt')), false);
  assert.equal(fs.existsSync(path.join(root, 'artifact-index')), false);

  // digest in the evidence does not match the bytes served: refused, nothing applied, nothing recorded
  evidenceSha = sha('lie'); let r = await run('apply', RID, '--dir', cli);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /sha256 does not match/); assert.equal(decided.length, 0); assert.equal(fs.existsSync(path.join(cli, 'new.txt')), false);
  evidenceSha = sha(PATCH);
  for (const direction of ['forward', 'reverse']) {
    const beforeInspection = worktreeSnapshot(cli);
    const refusedInspection = await runWithEnv({
      DALAN_GIT: inspector, FAIL_INSPECTION: direction, WRITE_TRACE: writeTrace,
    }, 'apply', RID, '--dir', cli);
    assert.notEqual(refusedInspection.code, 0, `${direction} inspection refusal exits nonzero`);
    assert.match(refusedInspection.stderr, /synthetic inspector refused/);
    assert.equal(decided.length, 0, 'no apply receipt is recorded');
    assert.equal(fs.existsSync(writeTrace), false, 'inspection refusal happens before a git apply invocation');
    assert.deepEqual(worktreeSnapshot(cli), beforeInspection);
  }
  // base not an ancestor of HEAD: refused with the reason
  const elsewhere = repo('elsewhere'); write(elsewhere, 'a.txt', 'one\ntwo\n'); commit(elsewhere, 'unrelated');
  r = await run('apply', RID, '--dir', elsewhere);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /not in this checkout|not an ancestor/); assert.equal(decided.length, 0);
  // success: applies, then records applied through the owner capability
  r = await run('apply', RID, '--dir', cli, '--json');
  assert.equal(r.code, 0, r.stderr); const out = JSON.parse(r.stdout);
  assert.equal(out.applied, true); assert.deepEqual(out.files.sort(), ['a.txt', 'new.txt']); assert.equal(out.decision, 'applied');
  assert.equal(fs.readFileSync(path.join(cli, 'a.txt'), 'utf8'), 'uno\ntwo\n');
  assert.deepEqual(decided.map(d => [d.id, d.decision, d.phase, d.via, d.token]), [[RID, 'applied', 'reserve', 'apply', 't'.repeat(32)], [RID, 'applied', 'confirm', 'apply', 't'.repeat(32)]], 'reserve, then write, then confirm');
  assert.equal(reservation, 'applied');
  // A correction that commits after the initial get, while the artifact is still downloading, must stop the apply before the
  // patch touches the directory. The bridge records the decision first (its stale check shares that transaction) and the
  // patch is written only after the bridge accepts it.
  git(cli, 'reset', '--hard'); git(cli, 'clean', '-fdq');
  reservation = null; const decidedBefore = decided.length; correctionLandsDuringDownload = true;
  r = await run('apply', RID, '--dir', cli);
  correctionLandsDuringDownload = false; corrected = false;
  assert.notEqual(r.code, 0); assert.match(r.stderr, /stale_revision.*revised by req_correction1/);
  assert.equal(fs.readFileSync(path.join(cli, 'a.txt'), 'utf8'), 'one\ntwo\n', 'a correction that lands during the download leaves the directory unchanged');
  assert.equal(fs.existsSync(path.join(cli, 'new.txt')), false, 'no file of the stale patch was written');
  assert.equal(decided.length, decidedBefore, 'the refused decision is not recorded by the fake bridge');
  // Human output must succeed after the mutation, just as JSON output does.
  git(cli, 'reset', '--hard'); git(cli, 'clean', '-fdq');
  r = await run('apply', RID, '--dir', cli);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /applied 2 files/);
  assert.equal(fs.readFileSync(path.join(cli, 'a.txt'), 'utf8'), 'uno\ntwo\n');
  assert.equal(decided.length, decidedBefore + 2, 'each explicit application reserves once and confirms once');
  assert.equal(reservation, 'applied');
  // Applying a job that is already applied, into another checkout, writes the patch and records nothing more.
  const again = clone('again'); const n = decided.length;
  r = await run('apply', RID, '--dir', again); assert.equal(r.code, 0, r.stderr); assert.equal(decided.length, n, 'an already applied job is not reserved or confirmed again');
  assert.equal(fs.readFileSync(path.join(again, 'a.txt'), 'utf8'), 'uno\ntwo\n');
  // The same command again, where the change is in already: the job's record says so, nothing is written, and the exit code stays.
  const twice = async (dir, reason) => {
    const before = worktreeSnapshot(dir), count = decided.length;
    for (const more of [[], ['--dry-run']]) {
      const second = await run('apply', RID, '--dir', dir, ...more);
      assert.equal(second.code, 1, second.stdout);
      assert.match(second.stderr, new RegExp(`${RID} is already recorded as applied(?:, on \\d{4}-\\d\\d-\\d\\d)?\\. Nothing was written now\\. ${reason}`));
      assert.match(second.stderr, /git apply --check failed/); assert.doesNotMatch(second.stderr, /not applied:|stash|worktree add/);
    }
    assert.deepEqual(worktreeSnapshot(dir), before); assert.equal(decided.length, count, 'nothing is recorded');
  };
  await twice(again, 'The files in .*again already hold this change\\.');
  git(again, 'add', '-A'); git(again, 'commit', '-qm', 'the change');
  await twice(again, 'The files in .*again already hold this change\\.');
  write(again, 'a.txt', 'eins\ntwo\n');
  await twice(again, 'The change does not fit the files in .*again as they are now\\.');
  // The day comes from the record, and a refusal of another kind stays as it is.
  const misfit = new Error('not applied: git apply --check failed: error: a.txt: patch does not apply');
  assert.match(saidBefore(misfit, { id: RID, at: '2026-12-24T10:00:00.000Z', dir: again, patch: PATCH }).message, /is already recorded as applied, on 2026-12-24\. /);
  assert.equal(saidBefore(new Error('not applied: something else'), { id: RID, dir: again, patch: PATCH }).message, 'not applied: something else');
  // ---- Two-phase: the reservation, the write and the confirm are separate steps, each with its own failure.
  const phases = from => decided.slice(from).map(d => d.phase);
  // A correction that lands after the reservation is new work: the apply goes on and the bridge confirms.
  reservation = null; correctionAfterReserve = true; let at = decided.length; const lateFix = clone('late-fix');
  r = await run('apply', RID, '--dir', lateFix); correctionAfterReserve = false; corrected = false;
  assert.equal(r.code, 0, r.stderr); assert.deepEqual(phases(at), ['reserve', 'confirm']); assert.equal(fs.readFileSync(path.join(lateFix, 'a.txt'), 'utf8'), 'uno\ntwo\n');
  // A write that fails part-way: the tree is byte-identical, the reservation is released with the reason, nothing is confirmed.
  if (process.getuid?.() !== 0) {
    const sub = clone('mid-write'); fs.mkdirSync(path.join(sub, 'sub')); write(sub, 'sub/b.txt', 'bee\n'); commit(sub, 'sub'); write(sub, 'a.txt', 'uno\ntwo\n'); write(sub, 'sub/b.txt', 'abeja\n'); git(sub, 'add', '-A');
    const SUBPATCH = Buffer.from(git(sub, 'diff', '--cached', '--binary') + '\n'); git(sub, 'reset', '-q', '--hard');
    const stash = served; served = SUBPATCH; evidenceSha = sha(SUBPATCH);
    reservation = null; at = decided.length; fs.chmodSync(path.join(sub, 'sub'), 0o555);
    try { r = await run('apply', RID, '--dir', sub); } finally { fs.chmodSync(path.join(sub, 'sub'), 0o755); }
    assert.notEqual(r.code, 0); assert.match(r.stderr, /apply_failed|not applied/); assert.match(r.stderr, /unchanged|restored/);
    assert.equal(git(sub, 'status', '--porcelain'), '', 'the tree is byte-identical after a failed write');
    assert.deepEqual(phases(at), ['reserve', 'release']); assert.equal(reservation, 'released'); assert.match(releaseReasons.at(-1), /write failed|git apply failed/);
    // The cause is gone: the same command now applies.
    r = await run('apply', RID, '--dir', sub); assert.equal(r.code, 0, r.stderr); assert.deepEqual(phases(at), ['reserve', 'release', 'reserve', 'confirm']);
    served = stash; evidenceSha = sha(PATCH);
  }
  // A write that fails and a file that cannot be put back: the reservation stays, and this run and the next one show the way back.
  if (process.getuid?.() !== 0) {
    const stuck = clone('cannot-restore'), halfGit = path.join(base, 'half-write-git'); reservation = null; at = decided.length;
    fs.writeFileSync(halfGit, ['#!/bin/sh', 'writing=no', 'for arg do case "$arg" in apply) writing=yes;; --check|--numstat) writing=no; break;; esac; done',
      'if [ "$writing" = yes ]; then cat >/dev/null; echo half > "$HALF/a.txt"; chmod 444 "$HALF/a.txt"; chmod 555 "$HALF"; echo "synthetic half write" >&2; exit 9; fi', 'exec git "$@"'].join('\n') + '\n', { mode: 0o700 });
    try { r = await runWithEnv({ DALAN_GIT: halfGit, HALF: stuck }, 'apply', RID, '--dir', stuck); } finally { fs.chmodSync(stuck, 0o755); }
    assert.equal(r.code, 1); assert.match(r.stderr, /a\.txt could not be restored/); assert.match(r.stderr, /still shows an apply in progress/); assert.doesNotMatch(r.stderr, /can be applied again/);
    assert.match(r.stderr, /git -C .*checkout -- a\.txt new\.txt/); assert.deepEqual(phases(at), ['reserve']); assert.equal(reservation, 'applying');
    r = await run('apply', RID, '--dir', stuck); assert.equal(r.code, 1); assert.match(r.stderr, /may be partly changed/); assert.match(r.stderr, /git -C .*checkout -- a\.txt new\.txt/);
    git(stuck, 'checkout', '--', 'a.txt'); r = await run('apply', RID, '--dir', stuck); assert.equal(r.code, 0, r.stderr); assert.equal(reservation, 'applied');
  }
  // Ctrl-C while Git writes reaches both programs: every file is put back. A stop signal for Dalan alone waits until the change is in and recorded.
  const stopGit = path.join(base, 'stop-write-git');
  fs.writeFileSync(stopGit, ['#!/bin/sh', 'writing=no', 'for arg do case "$arg" in apply) writing=yes;; --check|--numstat) writing=no; break;; esac; done',
    'if [ "$writing" = yes ]; then git "$@" || exit "$?"; kill -"$STOP" "$PPID"; [ "$STOP" = INT ] || exit 0; trap - INT; kill -INT $$; exit 1; fi', 'exec git "$@"'].join('\n') + '\n', { mode: 0o700 });
  const ctrlC = clone('ctrl-c'), clean = worktreeSnapshot(ctrlC); reservation = null; at = decided.length;
  r = await runWithEnv({ DALAN_GIT: stopGit, STOP: 'INT' }, 'apply', RID, '--dir', ctrlC);
  assert.equal(r.code, 130, r.stderr); assert.deepEqual(worktreeSnapshot(ctrlC), clean); assert.match(r.stderr, /restored.*stopped by SIGINT.*can be applied again/s); assert.deepEqual(phases(at), ['reserve', 'release']);
  const told = clone('terminated'); reservation = null; at = decided.length;
  r = await runWithEnv({ DALAN_GIT: stopGit, STOP: 'TERM' }, 'apply', RID, '--dir', told);
  assert.equal(r.code, 143, r.stderr); assert.match(r.stdout, /applied 2 files/); assert.equal(fs.readFileSync(path.join(told, 'a.txt'), 'utf8'), 'uno\ntwo\n'); assert.deepEqual(phases(at), ['reserve', 'confirm']);
  // A crash after the write and before the confirm: the response is lost, the tree has the patch, the reservation is uncertain.
  // A re-run sees the patch in the tree, does not write again, and confirms.
  const crashed = clone('crash-after-write'); reservation = null; at = decided.length; dropConfirm = true;
  r = await run('apply', RID, '--dir', crashed); dropConfirm = false;
  assert.notEqual(r.code, 0); assert.match(r.stderr, /patch is in .*did not confirm/); assert.match(r.stderr, /dalan apply/);
  assert.equal(fs.readFileSync(path.join(crashed, 'a.txt'), 'utf8'), 'uno\ntwo\n'); assert.equal(reservation, 'applying'); assert.deepEqual(phases(at), ['reserve']);
  r = await run('apply', RID, '--dir', crashed); assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /already in|already present/);
  assert.deepEqual(phases(at), ['reserve', 'reserve', 'confirm'], 'the re-run reserves again (a new token and a stale check), confirms and writes nothing'); assert.equal(reservation, 'applied');
  // M-199: an already-present tree is not confirmed when the served patch bytes do not match the recorded digest.
  const presentBadDigest = clone('present-bad-digest'); write(presentBadDigest, 'a.txt', 'uno\ntwo\n'); write(presentBadDigest, 'new.txt', 'hello\n');
  reservation = 'applying'; currentAttempt = 'crashed-run'; at = decided.length; evidenceSha = sha('lie');
  r = await run('apply', RID, '--dir', presentBadDigest); evidenceSha = sha(PATCH);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /sha256 does not match/);
  assert.deepEqual(phases(at), [], 'a digest mismatch is not confirmed as already present'); assert.equal(reservation, 'applying');
  // M-199: nor when the recorded base is not in this checkout, even though the tree holds the patch contents.
  const presentBadBase = repo('present-bad-base'); write(presentBadBase, 'a.txt', 'uno\ntwo\n'); write(presentBadBase, 'new.txt', 'hello\n'); commit(presentBadBase, 'unrelated');
  reservation = 'applying'; currentAttempt = 'crashed-run'; at = decided.length;
  r = await run('apply', RID, '--dir', presentBadBase);
  assert.notEqual(r.code, 0); assert.match(r.stderr, /not in this checkout|not an ancestor/);
  assert.deepEqual(phases(at), [], 'a base problem is not confirmed as already present'); assert.equal(reservation, 'applying');
  // R-202: the initial GET predates a correction that lands during the patch download, and the tree holds the patch but its base is not here.
  // The owner is told how to undo or release it; the missing base is never offered as the reason it is current. Nothing is reserved or confirmed.
  correctionLandsDuringDownload = true; at = decided.length;
  r = await run('apply', RID, '--dir', presentBadBase); correctionLandsDuringDownload = false; corrected = false;
  assert.notEqual(r.code, 0); assert.match(r.stderr, /stale_revision.*req_correction1/);
  assert.match(r.stderr, /git -C .* apply -R /); assert.match(r.stderr, /dalan apply .*--release/);
  const lateUndo = /apply -R (\S+)/.exec(r.stderr)?.[1]; assert.ok(lateUndo && fs.existsSync(lateUndo)); fs.rmSync(lateUndo, { force: true });
  assert.deepEqual(phases(at), [], 'a freshly observed revision is never reserved or confirmed'); assert.equal(reservation, 'applying');
  // A crash after the reservation and before the write: a re-run resumes the reservation, writes and confirms.
  const early = clone('crash-before-write'); reservation = 'applying'; currentAttempt = 'crashed-run'; at = decided.length;
  r = await run('apply', RID, '--dir', early); assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(phases(at), ['reserve', 'confirm'], 'an open reservation is taken over with a new token, never written without one'); assert.equal(fs.readFileSync(path.join(early, 'a.txt'), 'utf8'), 'uno\ntwo\n');
  // Crash after the write, then a correction, then a re-run: the tree holds the patch of a job that is now revised. The re-run is
  // refused, records nothing, leaves the reservation open, and says what the tree contains and how to undo it.
  const superseded = clone('superseded-in-tree'); write(superseded, 'a.txt', 'uno\ntwo\n'); write(superseded, 'new.txt', 'hello\n'); reservation = 'applying'; currentAttempt = 'crashed-run'; at = decided.length; corrected = true;
  // M-200: a symlink planted at the old fixed tmp name must not be followed when the undo patch is written.
  const fixedKeep = path.join(os.tmpdir(), 'dalan-revised-' + RID + '.diff'), keepVictim = path.join(base, 'keep-victim.txt');
  fs.rmSync(fixedKeep, { force: true }); write(base, 'keep-victim.txt', 'victim\n'); fs.symlinkSync(keepVictim, fixedKeep);
  r = await run('apply', RID, '--dir', superseded); corrected = false;
  assert.notEqual(r.code, 0); assert.match(r.stderr, /stale_revision/);
  assert.match(r.stderr, new RegExp('working tree contains the superseded patch from request ' + RID)); assert.match(r.stderr, /the correction is req_correction1/);
  assert.match(r.stderr, /git -C .* apply -R /); assert.match(r.stderr, /dalan apply .*--release/);
  const undo = /apply -R (\S+)/.exec(r.stderr)?.[1]; assert.ok(undo && fs.existsSync(undo), 'the undo patch file exists: ' + undo);
  assert.notEqual(undo, fixedKeep, 'the undo patch is not written to the fixed tmp name');
  assert.equal(fs.readFileSync(keepVictim, 'utf8'), 'victim\n', 'the planted symlink target is untouched');
  fs.rmSync(fixedKeep, { force: true });
  assert.deepEqual(phases(at), [], 'nothing is recorded'); assert.equal(reservation, 'applying');
  assert.equal(spawnSync('git', ['-C', superseded, 'apply', '-R', undo]).status, 0, 'the printed command undoes the patch'); assert.equal(git(superseded, 'status', '--porcelain'), '');
  fs.rmSync(undo, { force: true });
  // An already applied job: a correction lands between the get (which showed no correction) and the reserve. The stale check comes
  // before the already-applied shortcut, so the run is refused and writes nothing.
  const appliedBefore = clone('applied-then-corrected'); reservation = 'applied'; at = decided.length; correctionLandsDuringDownload = true;
  r = await run('apply', RID, '--dir', appliedBefore); correctionLandsDuringDownload = false; corrected = false;
  assert.notEqual(r.code, 0); assert.match(r.stderr, /stale_revision/); assert.equal(fs.readFileSync(path.join(appliedBefore, 'a.txt'), 'utf8'), 'one\ntwo\n'); assert.deepEqual(phases(at), []);
  // A stale GET: run A saw an open reservation, then waits in the download. Meanwhile B fails and releases and a correction lands.
  // A must still reserve (the stale check), which is refused, so A writes nothing.
  const stalled = clone('stale-get'); reservation = 'applying'; currentAttempt = 'crashed-run'; at = decided.length;
  let openGate; artifactGate = new Promise(r => { openGate = r; }); const seen = new Promise(r => { artifactSeen = r; });
  const runA = run('apply', RID, '--dir', stalled); await seen;
  reservation = 'released'; corrected = true; openGate(); r = await runA; artifactGate = null; artifactSeen = null; corrected = false;
  assert.notEqual(r.code, 0); assert.match(r.stderr, /stale_revision.*revised by req_correction1/);
  assert.equal(fs.readFileSync(path.join(stalled, 'a.txt'), 'utf8'), 'one\ntwo\n', 'a run that read a stale open reservation writes nothing after the correction');
  assert.deepEqual(phases(at), [], 'and records nothing');
  // A takeover during the write: another run took the reservation, so this run\'s confirm is refused and says so.
  const taken = clone('taken-over'); reservation = null; at = decided.length; takeoverAfterReserve = true;
  r = await run('apply', RID, '--dir', taken); takeoverAfterReserve = false;
  assert.notEqual(r.code, 0); assert.match(r.stderr, /superseded/); assert.deepEqual(phases(at), ['reserve']); assert.equal(reservation, 'applying');
  // Half-written tree: an open reservation, and the checkout matches neither the patch nor the base. The reservation stays
  // uncertain; the message names the request and the files, and gives the recovery steps. --release gives it up on purpose.
  const dirty = clone('dirty'); write(dirty, 'a.txt', 'changed\ntwo\n'); reservation = 'applying'; currentAttempt = 'crashed-run'; at = decided.length;
  r = await run('apply', RID, '--dir', dirty); assert.notEqual(r.code, 0);
  assert.match(r.stderr, /may be partly changed/); assert.ok(r.stderr.includes(RID)); assert.match(r.stderr, /a\.txt/); assert.match(r.stderr, /new\.txt/);
  assert.match(r.stderr, /git -C .*diff -- a\.txt new\.txt/); assert.match(r.stderr, /git -C .*checkout -- a\.txt new\.txt/); assert.match(r.stderr, /dalan apply .*--release/); assert.match(r.stderr, /git apply --check failed/);
  assert.deepEqual(phases(at), []); assert.equal(reservation, 'applying');
  r = await run('apply', RID, '--release', '--json'); assert.equal(r.code, 0, r.stderr); assert.equal(JSON.parse(r.stdout).released, true);
  assert.deepEqual(phases(at), ['release']); assert.equal(decided.at(-1).force, true); assert.equal(reservation, 'released'); assert.equal(fs.readFileSync(path.join(dirty, 'a.txt'), 'utf8'), 'changed\ntwo\n', '--release touches no file');
  r = await run('apply', RID, '--release'); assert.notEqual(r.code, 0); assert.match(r.stderr, /no apply in progress/);
  // A preview names every file, and the ones that can run later, before anything is written or recorded.
  const looked = clone('preview'), before = worktreeSnapshot(looked), beforeEvidence = evidenceSha;
  const hook = Buffer.from('diff --git a/.husky/pre-commit b/.husky/pre-commit\nnew file mode 100644\n--- /dev/null\n+++ b/.husky/pre-commit\n@@ -0,0 +1 @@\n+echo hello\n');
  served = Buffer.concat([PATCH, hook]); evidenceSha = sha(served); reservation = null; at = decided.length; takenReads = 0;
  r = await run('apply', RID, '--dir', looked, '--dry-run', '--json'); assert.equal(r.code, 0, r.stderr);
  const plan = JSON.parse(r.stdout);
  assert.deepEqual([plan.applied, plan.dry_run, plan.artifact_id, [...plan.files].sort(), plan.runs_later], [false, true, ART, ['.husky/pre-commit', 'a.txt', 'new.txt'], ['.husky/pre-commit']]);
  r = await run('apply', RID, '--dir', looked, '--dry-run'); assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /would apply 3 files in .*nothing was written or recorded/); assert.match(r.stdout, /can run code on your computer later: \.husky\/pre-commit/);
  assert.ok(r.stdout.includes(`dalan artifact ${ART} --output NEW_FILE`), r.stdout);
  // It says which branch is checked out there, and names both repositories when the folder is another one than the job's.
  assert.match(r.stdout, /would apply 3 files in \S*preview \(branch main\);/); assert.doesNotMatch(r.stderr, /Note: this job was for/, 'a folder whose remotes are not on GitHub gets no note');
  git(looked, 'remote', 'add', 'other', 'https://someone:not-shown@github.com/fixture/elsewhere.git');
  r = await run('apply', RID, '--dir', looked, '--dry-run'); assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /^Note: this job was for example-owner\/example-repo, but the folder belongs to fixture\/elsewhere\./); assert.doesNotMatch(r.stdout + r.stderr, /not-shown/);
  git(looked, 'remote', 'add', 'third', 'git@github.com:Example-Owner/example-repo.git'); git(looked, 'checkout', '-q', '--detach');
  r = await run('apply', RID, '--dir', looked, '--dry-run'); assert.equal(r.code, 0, r.stderr); assert.doesNotMatch(r.stderr, /Note: this job was for/); assert.match(r.stdout, /preview \(no branch checked out\);/);
  git(looked, 'checkout', '-q', 'main'); for (const name of ['other', 'third']) git(looked, 'remote', 'remove', name);
  assert.deepEqual(worktreeSnapshot(looked), before); assert.deepEqual(phases(at), []); assert.equal(reservation, null, 'a preview reserves nothing'); assert.equal(takenReads, 0, 'a preview does not mark the result as read');
  write(looked, 'a.txt', 'changed\ntwo\n');
  r = await run('apply', RID, '--dir', looked, '--dry-run'); assert.notEqual(r.code, 0); assert.match(r.stderr, /git apply --check failed/, 'a patch that does not fit is said before the write');
  r = await run('apply', RID, '--dry-run', '--release'); assert.notEqual(r.code, 0); assert.match(r.stderr, /cannot go together/);
  served = PATCH; evidenceSha = beforeEvidence;
  // The owner's own edits in the way: the message names them, nothing is written, and the steps it prints work as printed.
  const mine = clone('own edits'); write(mine, 'a.txt', 'changed\ntwo\n'); reservation = null; at = decided.length;
  r = await run('apply', RID, '--dir', mine); assert.equal(r.code, 1);
  assert.match(r.stderr, /not applied: the patch does not fit the files in .*own edits as they are now\. You have changes there that are not committed: a\.txt\. No file was changed\. \(git apply --check failed: /);
  assert.deepEqual(phases(at), [], 'nothing is reserved'); assert.equal(fs.readFileSync(path.join(mine, 'a.txt'), 'utf8'), 'changed\ntwo\n');
  const printed = [...r.stderr.matchAll(/^dalan: fix: (?:put your changes aside|bring your changes back): (.*)$/gm)].map(m => m[1]); assert.equal(printed.length, 2, r.stderr);
  assert.equal(spawnSync('sh', ['-c', printed[0]]).status, 0);
  assert.ok(r.stderr.includes(`apply ${RID} --dir '${mine}'\n`), r.stderr);
  r = await run('apply', RID, '--dir', mine); assert.equal(r.code, 0, r.stderr);
  spawnSync('sh', ['-c', printed[1]]); // git exits 1 for a conflict it has marked
  const merged = fs.readFileSync(path.join(mine, 'a.txt'), 'utf8'); assert.match(merged, /<<<<<<<[\s\S]*=======[\s\S]*changed[\s\S]*>>>>>>>/);
  // A new file of the owner's with the name of one that the patch creates, and a checkout with other commits.
  const extra = clone('own-file'); write(extra, 'new.txt', 'mine\n'); reservation = null;
  r = await run('apply', RID, '--dir', extra); assert.equal(r.code, 1);
  assert.match(r.stderr, /not committed: new\.txt\./); assert.match(r.stderr, /fix: give your own new files another name, .*: new\.txt\n/); assert.doesNotMatch(r.stderr, /stash/);
  assert.equal(fs.readFileSync(path.join(extra, 'new.txt'), 'utf8'), 'mine\n');
  // The same when git ignores that file: no status line names it, and to send the job again would not help.
  write(extra, '.git/info/exclude', 'new.txt\n');
  r = await run('apply', RID, '--dir', extra); assert.equal(r.code, 1); assert.match(r.stderr, /not committed: new\.txt\./); assert.doesNotMatch(r.stderr, /send the job again/);
  // Other commits on top of the job's commit, and then another line of history: the printed line applies it in a new folder.
  const moved = clone('moved'), as = (...args) => { const done = spawnSync('git', ['-C', moved, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' }); assert.equal(done.status, 0, done.stderr); };
  write(moved, 'a.txt', 'changed\ntwo\n'); as('commit', '-qam', 'later'); reservation = null;
  r = await run('apply', RID, '--dir', moved); assert.equal(r.code, 1);
  assert.match(r.stderr, /They are not the files that the job started from\. No file was changed\./);
  const refused = r.stderr;
  // The commands name the home of this bridge when a plain `dalan` uses another one, as in a trial. Programs still read the plain form.
  const named = await runWithEnv({ DALAN_HOME: home, DALAN_CALLER_HOME: base }, 'apply', RID, '--dir', moved);
  assert.match(named.stderr, /&& DALAN_HOME='[^']+' .* apply req_applycli0001 --dir /);
  const line = /^dalan: fix: apply it in a new folder, on the commit that the job started from: (git .* && )\S.* apply \S+ --dir (.*)$/m.exec(r.stderr); assert.ok(line, r.stderr);
  assert.equal(spawnSync('sh', ['-c', `${line[1]}true`]).status, 0);
  const folder = spawnSync('sh', ['-c', `printf %s ${line[2]}`], { encoding: 'utf8' }).stdout;
  r = await run('apply', RID, '--dir', folder); assert.equal(r.code, 0, r.stderr); assert.ok(fs.existsSync(path.join(folder, 'new.txt')));
  assert.equal(fs.readFileSync(path.join(moved, 'a.txt'), 'utf8'), 'changed\ntwo\n');
  // The next line brings the change back as a commit. Here both changed one line, so git marks it and the owner can undo it all.
  const back = refused.match(/^dalan: fix: bring the change back from there as a commit: (.*)$/m)[1];
  const ids = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@localhost', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@localhost' };
  assert.equal(spawnSync('sh', ['-c', back], { env: ids }).status, 1);
  assert.match(fs.readFileSync(path.join(moved, 'a.txt'), 'utf8'), /<<<<<<<[\s\S]*changed[\s\S]*>>>>>>>/); assert.ok(fs.existsSync(path.join(moved, 'new.txt')));
  as('cherry-pick', '--abort'); assert.equal(fs.readFileSync(path.join(moved, 'a.txt'), 'utf8'), 'changed\ntwo\n');
  const fits = clone('fits'); assert.equal(spawnSync('sh', ['-c', back.replaceAll(moved, fits).replace(/^.*?&& (?=git -C \S+ cherry-pick)/, `git -C ${fits} fetch -q ${folder} HEAD && `)], { env: ids }).status, 0);
  assert.ok(fs.existsSync(path.join(fits, 'new.txt')), 'the same command where nothing is in the way');
  as('checkout', '-q', '--orphan', 'other'); as('commit', '-qm', 'other history'); reservation = null;
  r = await run('apply', RID, '--dir', moved); assert.equal(r.code, 1);
  assert.match(r.stderr, /is not an ancestor of HEAD/); assert.match(r.stderr, /fix: apply it in a new folder, .*worktree add --detach /);
  reservation = 'applied';
  // A prior build can match the working tree even though the owner rejected it.
  // Drive the real next-prompt path with persisted session state and a fake bridge.
  for (const ownerDecision of ['not_useful', null]) {
    let latest = ownerDecision;
    const before = decided.length;
    const agent = startAdapter({ HOME: home }, cli);
    try {
      await agent.init();
      const { sessionId } = await agent.newSession(cli);
      const stateDir = path.join(home, '.local/state/dot-bridge/acp');
      fs.mkdirSync(stateDir, {recursive:true});
      fs.writeFileSync(path.join(stateDir, sessionId + '.json'), JSON.stringify({id:sessionId,cwd:cli,pending:null,builds:[{rid:RID,artifact_id:ART,recorded:false}]}), {mode:0o600});
      // The fake bridge refuses the unrelated next request after processing observations.
      const turn = await agent.prompt(sessionId, '[dot-build] a.txt\nInspect this trial change.');
      assert.ok(turn.error, 'the fixture must not submit another job');
      assert.match(agent.rawText('agent_message_chunk'), /matches the working tree; no owner decision recorded/);
      if (decided.length > before) latest = decided.at(-1).decision;
      assert.equal(latest, ownerDecision, 'reverse applicability must not create or overwrite an owner decision');
      assert.equal(decided.length, before, 'the adapter must not post an owner-applied decision');
    } finally {
      agent.kill('SIGTERM');
      await agent.exited;
    }
  }
  // decide: vocabulary check is local; the word goes to the bridge with the capability
  r = await run('decide', RID, 'maybe'); assert.notEqual(r.code, 0); assert.match(r.stderr, /unknown decision 'maybe'/);
  r = await run('decide', RID, 'useful_no_change', '--note', 'confirmed the design', '--json'); assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(decided.at(-1), { id: RID, decision: 'useful_no_change', note: 'confirmed the design', token: 't'.repeat(32) });
  // get (human output) ends with the decide line on stderr for a completed report
  r = await run('get', RID); assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, new RegExp(`^Next: .* apply ${RID}$`, 'm'), 'a change that is not applied yet names the apply command first');
  assert.equal(r.stderr.trim().split('\n').at(-1), `or decide: node '${fs.realpathSync(new URL('../bin/dot-worker.mjs', import.meta.url).pathname)}' decide ${RID} WORD  # WORD: accepted, applied, useful_no_change, useful_negative or not_useful`);
  r = await run('get', RID, '--json'); assert.doesNotMatch(r.stderr, /decide:/, '--json keeps stderr clean');
  reportOutcome = 'blocked';
  r = await run('get', RID); assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).report.outcome, 'blocked');
  assert.doesNotMatch(r.stderr, /decide:/, 'a blocked report does not ask for acceptance');
  reportOutcome = 'completed';
  getStatus = 'queued'; r = await run('get', RID); assert.doesNotMatch(r.stderr, /decide:/, 'only a finished result asks for a decision');
  // While Dalan's checks run, the report is held back. That is not a result without a patch.
  reportPending = true;
  for (const [status, words] of [['checking', /has no result yet; its checks still run\. Wait for it with .* wait req_applycli0001/], ['claimed', /has no result yet\. Wait for it with/]]) {
    getStatus = status; r = await run('apply', RID, '--dir', clone(`early-${status}`));
    assert.notEqual(r.code, 0); assert.match(r.stderr, words); assert.doesNotMatch(r.stderr, /nothing to apply/);
  }
  console.log('apply-test ok');
} finally { server.close(); fs.rmSync(base, { recursive: true, force: true }); }
