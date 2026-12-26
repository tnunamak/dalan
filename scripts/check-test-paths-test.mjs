#!/usr/bin/env node
// test_paths: load-time rule (every entry named in argv), run-time fail-fast (check_test_path_missing), the run result's test_paths,
// and `dot-worker doctor --checks` (files each check names, warning when an id names a test file argv leaves out).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-check-test-paths-'));
process.env.HOME = home;
process.env.DOT_BRIDGE_WORKSPACE_ROOT = path.join(home, 'work');
const checksFile = path.join(home, 'checks.json');
process.env.DOT_BRIDGE_CHECKS_FILE = path.join(home, 'none.json');
const { availableChecks, detectCheck, argvNamesPath, argvTestFiles, normalizeCheck, selectCheckTestFiles } = await import('../src/projects.mjs');
const { filesNamedById, argvCovers, lintChecksFile } = await import('../src/check-lint.mjs');
const { Store } = await import('../src/store.mjs');
const { Workspace } = await import('../src/workspace.mjs');
const { writeOwnerHostChecks } = await import('./lib/owner-host-checks.mjs');
const run = (cmd, args, cwd, env) => { const x = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: env ?? process.env }); if (x.status !== 0) throw new Error(x.stderr || x.stdout); return x.stdout.trim(); };
const NODE = '/runtime/node';

function checkFocusedSelection() {
  // Load: a test_path must be named in argv, as an element or a word inside a bash -c script.
  // `**` in an argv glob crosses directories (zero or more); a single `*` does not.
  assert.equal(argvCovers(['node', '--test', 'tests/**/*.test.mjs'], 'tests/deep/nested/a.test.mjs'), true);
  assert.equal(argvCovers(['node', '--test', 'tests/**/*.test.mjs'], 'tests/a.test.mjs'), true);
  assert.equal(argvCovers(['node', '--test', 'tests/*.test.mjs'], 'tests/deep/a.test.mjs'), false);
  assert.equal(argvCovers(['node', '--test', 'tests/**'], 'tests/deep/a.test.mjs'), true);
  // The lint uses the full owner normalizer, so companion/setup errors are reported, not silently accepted.
  const lintFile = path.join(home, 'lint-checks.json');
  fs.writeFileSync(lintFile, JSON.stringify({ 'o/r': { checks: {
    badsetup: { argv: [NODE, '--test', 'tests/a.test.mjs'], setup: { argv: [NODE, 'setup.mjs'], inputs: [], bogus: true } },
    badcompanion: { argv: [NODE, '--test', 'tests/a.test.mjs'], companion: 42 },
  } } }), { mode: 0o600 });
  process.env.DALAN_CHECKS_FILE = lintFile;
  try {
    const linted = lintChecksFile({ tree: () => null });
    const errors = Object.fromEntries(linted[0].checks.map(c => [c.id, c.errors]));
    assert.ok(errors.badsetup.length, 'invalid setup is a lint error');
    assert.ok(errors.badcompanion.length, 'invalid companion is a lint error');
  } finally { delete process.env.DALAN_CHECKS_FILE; }
  assert.equal(argvNamesPath(['node', '--test', 'tests/a.test.mjs'], 'tests/a.test.mjs'), true);
  assert.equal(argvNamesPath(['bash', '-c', 'node --test tests/a.test.mjs tests/b.test.mjs'], 'tests/b.test.mjs'), true);
  assert.equal(argvNamesPath(['node', '--test', 'tests/a.test.mjs'], 'a.test.mjs'), false, 'a suffix of another path is not the path');
  assert.equal(argvNamesPath(['node', '--test', 'tests/a.test.mjs'], 'tests/b.test.mjs'), false);
  assert.equal(argvNamesPath(['node', '--test', 'tests/'], 'tests'), true, 'a directory argument names the directory');
  assert.deepEqual(argvTestFiles(['bash', '-c', 'f=tests/host.test.mjs; node --test "$f" ui/a.test.mjs test_x.py']), ['tests/host.test.mjs', 'ui/a.test.mjs', 'test_x.py']);
  const fixture = checks => { const dir = fs.mkdtempSync(path.join(home, 'repo-')); fs.writeFileSync(path.join(dir, '.dot-bridge.json'), JSON.stringify({ checks })); return dir; };
  const ok = fixture({ focused: { argv: [NODE, '--test', 'tests/a.test.mjs', 'tests/b.test.mjs'], test_paths: ['tests/a.test.mjs', 'tests/b.test.mjs'] } });
  assert.deepEqual(availableChecks('o/r', ok), ['focused']);
  assert.deepEqual(detectCheck('o/r', ok, 'focused').test_paths, ['tests/a.test.mjs', 'tests/b.test.mjs']);
  assert.deepEqual(availableChecks('o/r', fixture({ viascript: { argv: ['npm', 'run', 'test:x'], test_paths: ['scripts'] } })), ['viascript'], 'a directory entry is informational');
  const drifted = fixture({ focused: { argv: [NODE, '--test', 'tests/a.test.mjs'], test_paths: ['tests/a.test.mjs', 'tests/b.test.mjs'] } });
  assert.throws(() => availableChecks('o/r', drifted), /invalid check metadata/);
  assert.throws(() => detectCheck('o/r', drifted, 'focused'), /invalid check metadata/);
  const template=normalizeCheck({argv:[NODE,'--test','{test_files}'],test_path_globs:['tests/**/*.test.mjs']},'changed-tests');
  const present=p=>['tests/a.test.mjs','tests/deep/b.test.mjs','docs/c.test.mjs'].includes(p);
  const selected=selectCheckTestFiles(template,undefined,['README.md','docs/c.test.mjs','tests/a.test.mjs','tests/deep/b.test.mjs'],present);
  assert.deepEqual(selected.argv,[NODE,'--test','--','./tests/a.test.mjs','./tests/deep/b.test.mjs']);
  assert.deepEqual(selected.test_paths,['tests/a.test.mjs','tests/deep/b.test.mjs']);
  const explicit=selectCheckTestFiles(template,['tests/deep/b.test.mjs'],['tests/a.test.mjs','docs/c.test.mjs'],present);
  assert.deepEqual(explicit.argv,[NODE,'--test','--','./tests/deep/b.test.mjs']);
  assert.deepEqual(explicit.test_paths,['tests/deep/b.test.mjs'],'explicit selection wins over changed files');
  const fixed=detectCheck('o/r',ok,'focused');
  assert.equal(selectCheckTestFiles(fixed,undefined,['tests/deep/b.test.mjs'],present),fixed,'an ordinary check keeps its owner-approved profile');
  assert.throws(()=>selectCheckTestFiles(fixed,['tests/a.test.mjs'],[],present),/check_test_files_not_supported/);

  const refusal=(code,advice)=>({code,message:new RegExp('^'+code+': .*'+advice)});
  assert.throws(()=>selectCheckTestFiles(template,[],['tests/a.test.mjs'],present),
    refusal('check_test_files_empty','explicit'), 'an empty explicit list cannot fall back to changed tests');
  assert.throws(()=>selectCheckTestFiles(template,undefined,['README.md','docs/c.test.mjs'],present),
    refusal('check_test_files_empty','changed'));
  assert.throws(()=>selectCheckTestFiles(template,['docs/c.test.mjs'],['tests/a.test.mjs'],
    ()=>assert.fail('unpermitted paths must not be probed')),
    refusal('check_test_files_nonmatching','permitted'));
  assert.throws(()=>selectCheckTestFiles(template,['tests/deep/a.test.mjs'],['tests/a.test.mjs'],present),
    refusal('check_test_files_unavailable','missing or unavailable'), 'a same-basename file elsewhere is not evidence for the requested file');
  assert.throws(()=>selectCheckTestFiles(template,undefined,['tests/deep/a.test.mjs'],present),
    refusal('check_test_files_empty','changed'), 'a same-basename file elsewhere is not a changed-file match');
  assert.throws(()=>selectCheckTestFiles(template,['tests/a.test.mjs','tests/deep/a.test.mjs'],[],present), error=>{
    assert.equal(error.code,'check_test_files_unavailable');
    assert.doesNotMatch(error.message,/a\.test\.mjs/,'no requested, missing or withheld names are exposed');
    return true;
  });
  for(const invalid of [null,['tests/../tests/a.test.mjs'],['tests/*.mjs'],['tests/a.test.mjs','tests/a.test.mjs'],Array(1)])
    assert.throws(()=>selectCheckTestFiles(template,invalid,[],present),refusal('check_test_files_invalid','repository-relative'));
  assert.throws(()=>normalizeCheck({argv:['bash','-c','{test_files}'],test_path_globs:['tests/*.mjs']},'unsafe'),/invalid test-file template/);
  assert.throws(()=>normalizeCheck({argv:[NODE,'--test','{test_files}'],test_path_globs:['tests/*.mjs']}),/invalid test-file template/);
}

async function legacyJourney() {
  await import('./require-host-checks.mjs');

  // Run: the declared file is missing from the checkout, so nothing runs.
  const repo = path.join(home, 'repo');
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  run('git', ['init', '-q'], repo); run('git', ['config', 'user.email', 't@example.com'], repo); run('git', ['config', 'user.name', 'T'], repo);
  fs.writeFileSync(path.join(repo, 'tests/a.test.mjs'), 'console.log("A_RAN");\n');
  fs.writeFileSync(path.join(repo, 'tests/sample-feature50.test.mjs'), 'console.log("SAMPLE_FEATURE_RAN");\n');
  // The commands are the owner's: a repository file cannot supply one.
  process.env.DOT_BRIDGE_CHECKS_FILE = path.join(home, '.config/dot-bridge/checks.json');
  writeOwnerHostChecks(home, 'example-owner/fixture', {
    focused: { argv: [NODE, 'tests/a.test.mjs'], test_paths: ['tests/a.test.mjs'], timeout_ms: 30000 },
    'sample-feature50': { argv: [NODE, 'tests/a.test.mjs'], timeout_ms: 30000 },
  });
  run('git', ['add', '.'], repo); run('git', ['commit', '-qm', 'base'], repo);
  const base = run('git', ['rev-parse', 'HEAD'], repo);
  process.env.DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE = repo;
  const store = new Store(path.join(home, 'db.sqlite'));
  const ws = new Workspace(store);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const assignment = () => {
    const id = `req_${randomUUID()}`, payload = { schema_version: 1, request_id: id, brief: 'fixture', inputs: [{ github_repo: 'example-owner/fixture', base_sha: base }], expected_output: 'patch', execution_scope: 'implementation' };
    store.submit(payload, 'thread', 'environment', 'owner', false, null, 'normal', null, payload, null, null, null);
    const claim = store.claim(id, 'dot', 'subject', 99).claim_id;
    ws.ensure(id, claim, 'subject');
    return { id, claim, dir: path.join(home, 'work/worktrees', id) };
  };
  const check = async (a, checkId) => {
    let r = await ws.check(a.id, a.claim, 'subject', checkId);
    for (let i = 0; i < 1200 && r.status === 'running'; i++) { await sleep(100); const j = store.db.prepare('SELECT status FROM check_jobs WHERE id=?').get(r.check_run_id); if (j.status !== 'running') r = { ...r, status: j.status }; }
    return r;
  };
  let a = assignment();
  let r = await check(a, 'focused');
  assert.equal(r.status, 'completed', JSON.stringify(r));
  assert.deepEqual(r.test_paths, ['tests/a.test.mjs'], 'the result carries the declared test_paths');
  assert.deepEqual(r.evidence.test_paths, ['tests/a.test.mjs']);
  r = await check(a, 'sample-feature50');
  assert.deepEqual(r.test_paths, ['tests/a.test.mjs'], 'without test_paths the result carries the test files argv names');
  a = assignment();
  fs.rmSync(path.join(a.dir, 'tests/a.test.mjs'));
  r = await ws.check(a.id, a.claim, 'subject', 'focused');
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'check_test_path_missing: tests/a.test.mjs');
  assert.equal(r.blocker, 'check_test_path_missing');
  assert.equal(store.db.prepare('SELECT count(*) n FROM check_jobs WHERE request_id=?').get(a.id).n, 0, 'nothing ran, so no job row');

  // Doctor: id names a test file that argv leaves out.
  assert.deepEqual(filesNamedById('sample-feature50-adapter', ['tests/v1-sample-feature50-adapter.test.mjs', 'tests/v1-sample-helper.test.mjs']), ['tests/v1-sample-feature50-adapter.test.mjs']);
  assert.deepEqual(filesNamedById('sample-engine', ['tests/v1-sample-policy.test.mjs']), []);
  assert.deepEqual(filesNamedById('host', ['tests/host.test.mjs', 'tests/sample-repo-host.test.mjs']), ['tests/host.test.mjs']);
  const mirror = path.join(home, 'work/mirrors/o/r.git');
  fs.mkdirSync(path.dirname(mirror), { recursive: true });
  run('git', ['clone', '-q', '--bare', repo, mirror]);
  const work = path.join(home, 'tree');
  fs.mkdirSync(path.join(work, 'tests'), { recursive: true });
  run('git', ['init', '-q'], work); run('git', ['config', 'user.email', 't@example.com'], work); run('git', ['config', 'user.name', 'T'], work);
  for (const f of ['tests/v1-sample-feature50-adapter.test.mjs', 'tests/v1-sample-helper.test.mjs', 'tests/v1-sample-engine.test.mjs']) fs.writeFileSync(path.join(work, f), '\n');
  run('git', ['add', '.'], work); run('git', ['commit', '-qm', 'tree'], work);
  run('git', ['clone', '-q', '--bare', work, path.join(home, 'work/mirrors/o/r2.git')]);
  fs.writeFileSync(checksFile, JSON.stringify({
    'o/r2': { checks: {
      'sample-feature50-adapter': { argv: [NODE, '--test', 'tests/v1-sample-helper.test.mjs'] },
      'sample-engine': { argv: [NODE, '--test', 'tests/v1-sample-engine.test.mjs', 'tests/v1-sample-helper.test.mjs'], test_paths: ['tests/v1-sample-engine.test.mjs', 'tests/missing.test.mjs'].slice(0, 1) },
      broken: { argv: [NODE], test_paths: ['x/y.test.mjs'] },
    } },
    'o/nomirror': { checks: { a: { argv: [NODE, 'a.test.mjs'] } } },
  }), { mode: 0o600 });
  const env = { ...process.env, DOT_BRIDGE_CHECKS_FILE: checksFile };
  const doctor = (...flags) => spawnSync(process.execPath, ['bin/dot-worker.mjs', 'doctor', '--checks', ...flags], { encoding: 'utf8', env });
  let out = doctor();
  assert.equal(out.status, 1, 'an invalid definition is an error exit');
  assert.match(out.stdout, /o\/r2\n {2}sample-feature50-adapter: tests\/v1-sample-helper\.test\.mjs\n {4}WARNING: id suggests tests\/v1-sample-feature50-adapter\.test\.mjs, which argv does not run/);
  assert.match(out.stdout, / {2}sample-engine: tests\/v1-sample-engine\.test\.mjs\n/);
  assert.doesNotMatch(out.stdout, /sample-engine[^\n]*\n {4}WARNING/);
  assert.match(out.stdout, /broken: \(argv names no test files\)\n {4}ERROR: owner_check_invalid: check "broken" is invalid; review test_paths in owner configuration/);
  assert.match(out.stdout, /o\/nomirror \(no local mirror: id\/file name lint skipped\)/);
  assert.match(out.stdout, /1 warning\(s\), 1 error\(s\)/);
  out = doctor('--json');
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.checks.find(x => x.repo === 'o/r2').checks[0].warnings.length, 1);
  console.log('check-test-paths-test ok');
}

async function guardedJourney(probe, runJourney, skip) {
  const guard = probe();
  assert.ifError(guard.error);
  assert.equal(guard.signal, null, 'legacy guard must finish normally');
  if (guard.status === 77) {
    assert.match(guard.stdout, /^SKIP host executor journey: /m, 'only the original guard can skip the journey');
    skip('original host guard refused; legacy journey was not entered');
    return;
  }
  assert.equal(guard.status, 0, 'legacy guard failed without an explicit skip');
  await runJourney();
}

try {
  // The isolated Node test child classifies the inherited exit 77 as a subtest skip.
  // Standalone invocation still executes the original guard inline and retains its exit status.
  if (['child', 'child-v8'].includes(process.env.NODE_TEST_CONTEXT)) {
    await test('focused test selection', checkFocusedSelection);
    await test('legacy guard refusal cannot enter the host journey', async () => {
      const blocked = { status: 77, signal: null, stdout: 'SKIP host executor journey: fixture refusal\n' };
      let entered = 0, skipped = 0;
      const enter = () => { entered++; };
      const skip = () => { skipped++; };
      await guardedJourney(() => blocked, enter, skip);
      await assert.rejects(guardedJourney(() => ({ ...blocked, stdout: '' }), enter, skip));
      await assert.rejects(guardedJourney(() => ({ ...blocked, status: 1 }), enter, skip));
      assert.deepEqual([entered, skipped], [0, 1]);
    });
    await test('legacy host executor journey', t => guardedJourney(() =>
      spawnSync(process.execPath, [fileURLToPath(new URL('./require-host-checks.mjs', import.meta.url))], { encoding: 'utf8' }),
      legacyJourney, reason => t.skip(reason)));
  } else {
    checkFocusedSelection();
    await legacyJourney();
  }
} finally { fs.rmSync(home, { recursive: true, force: true }); }
