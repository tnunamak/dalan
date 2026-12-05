import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { planAffectedOrdinals, readTestChanges } from './test-affected.mjs';
import { checkFixturePerformance, checkPerformance } from './check-test-performance.mjs';

const a = 'scripts/a-test.mjs';
const b = 'scripts/b-test.mjs';
const edited = file => ({status: 'modified', path: file});
const manifest = JSON.stringify(['node --test ' + a, 'node ' + b, 'node  --test  ' + a]);
const hash = text => createHash('sha256').update(text).digest('hex');
test('Git discovery sees local edits and PR merge commits, while detached merge gates stay full', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'd-selection-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args], {encoding:'utf8'}).trim();
  git('init', '-q', '-b', 'main');
  mkdirSync(path.join(dir, 'scripts'));
  const write = (file, text) => writeFileSync(path.join(dir, file), text);
  write(a, 'console.log("A ran")');
  write(b, 'console.log("B ran")');
  write('.gitignore', 'node_modules\n');
  write('scripts/hidden.mjs', 'export const hidden = true');
  write('package.json', JSON.stringify({scripts:{test:'node scripts/test-segments.mjs'}}));
  write('scripts/test-segments.json', manifest);
  write('scripts/test-affected.json', '[]');
  write('scripts/test-qualification-policy.json', JSON.stringify({manifest_sha256:hash(manifest)}));
  for (const file of ['test-segments.mjs', 'test-affected.mjs', 'test-dependencies.mjs']) {
    copyFileSync(new URL('./' + file, import.meta.url), path.join(dir, 'scripts', file));
  }
  git('add', '.');
  symlinkSync(path.resolve(import.meta.dirname, '../node_modules'), path.join(dir, 'node_modules'), 'dir');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  assert.deepEqual(readTestChanges(dir), []);
  write(a, 'console.log("A ran with local change")');
  assert.deepEqual(readTestChanges(dir), [edited(a)]);
  const env = {...process.env};
  delete env.NODE_TEST_CONTEXT;
  delete env.DALAN_TEST_PROFILE_JSONL;
  const run = (...args) => execFileSync(process.execPath, ['scripts/test-segments.mjs', ...args],
    {cwd:dir, encoding:'utf8', env});
  const affected = run();
  assert.match(affected, /TEST SELECTION: affected .*2\/3 segments/);
  assert.match(affected, /SEGMENT 3\/3/);
  assert.match(affected, /A ran with local change/);
  assert.doesNotMatch(affected, /B ran/);
  write(a, `import {readFileSync} from 'node:fs';
    readFileSync(['scr', 'ipts/hid', 'den', '.mjs'].join(''));`);
  assert.throws(() => run(), error => {
    assert.equal(error.status, 1);
    assert.match(error.stdout, /source read outside the test dependency graph: scripts\/hidden\.mjs/);
    return true;
  });
  write(a, 'console.log("A ran with local change")');
  git('add', a);
  write(a, 'console.log("A ran")');
  write('untracked', 'unknown');
  assert.deepEqual(readTestChanges(dir), [edited(a), {status:'?', path:'untracked'}]);
  git('add', a);
  rmSync(path.join(dir, 'untracked'));
  // A staged deletion beside a separate unstaged edit cannot use the
  // modified-only reviewed-fixture narrowing, even when both files are
  // reviewed fixtures: feedback widens to every original manifest ordinal.
  git('rm', '-q', b);
  write(a, 'console.log("A ran with unstaged change")');
  const mixedChanges = readTestChanges(dir);
  assert.deepEqual(mixedChanges, [{status:'D', path:b}, edited(a)]);
  const widened = planAffectedOrdinals({
    manifest, manifestSha256: hash(manifest), changes: mixedChanges, reviewedFixtures: [a, b],
  });
  assert.deepEqual(widened.ordinals, [1, 2, 3]);
  // Seeded control: dropping an ordinal must fail that assertion.
  assert.throws(() => assert.deepEqual(widened.ordinals.slice(0, 2), [1, 2, 3]),
    /deepStrictEqual|Expected values to be strictly deep-equal/);
  // Modified-only literal fixture control: narrowing still selects only the
  // segments that name the edited fixture.
  assert.deepEqual(planAffectedOrdinals({
    manifest, manifestSha256: hash(manifest), changes: [edited(a)], reviewedFixtures: [a],
  }), {selection:'affected', reason:'reviewed-standalone-tests', ordinals:[1, 3]});
  git('restore', '--staged', '--worktree', b);
  write(a, 'console.log("A ran")');
  git('switch', '-qc', 'topic');
  write(a, 'console.log("A ran with PR change")');
  git('commit', '-qam', 'PR change');
  assert.deepEqual(readTestChanges(dir), [edited(a)]);
  git('switch', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'topic');
  git('switch', '-q', '--detach');
  assert.equal(readTestChanges(dir), null);
  assert.equal(readTestChanges(dir, '0'.repeat(40)), null);
  assert.deepEqual(readTestChanges(dir, base), [edited(a)]);
  assert.equal(readTestChanges(dir, git('rev-parse', 'HEAD')), null);
  assert.match(run('--pr-base', base), /TEST SELECTION: affected .*2\/3 segments/);
  assert.match(run(), /TEST SELECTION: full .*3\/3 segments/);
  assert.match(run('--full'), /B ran/);
});

test('reviewed fixtures widen for Node discovery but keep literal selection', () => {
  const plan = other => {
    const manifest = JSON.stringify([`node --test ${a}`, other]);
    return planAffectedOrdinals({ manifest, manifestSha256: hash(manifest), changes: [edited(a)], reviewedFixtures: [a] });
  };
  for (const command of [
    `node --test ${b}`,
    `FIXTURE=1 node --test ${b}`,
    `timeout --kill-after=5s 90s nice -n 10 node --test --test-timeout=60000 ${b}`,
    'node --test integrations/t3/acp-kit/test/*.test.mjs',
  ]) {
    assert.deepEqual(plan(command), { selection: 'affected', reason: 'reviewed-standalone-tests', ordinals: [1] }, command);
  }
  for (const command of ['node --test --test-reporter=tap', 'node --test scripts']) {
    assert.deepEqual(plan(command), { selection: 'full', reason: 'unregistered-or-ambiguous-command', ordinals: [1, 2] }, command);
  }
});

test('source feedback follows imports, spawned scripts and grouped commands', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'd-source-graph-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(dir, file)), {recursive:true});
    writeFileSync(path.join(dir, file), text);
  };
  write(a, "import './support.mjs';");
  write(b, "console.log('independent');");
  write('scripts/support.mjs', "import { spawnSync } from 'node:child_process'; spawnSync(process.execPath, ['bin/tool.mjs']);");
  write('bin/tool.mjs', "export { value } from '../src/value.mjs';");
  write('src/value.mjs', 'export const value = 1;');
  const source = JSON.stringify([`node --test ${a}`, `node ${b}`, `node ${b} && node ${a}`]);
  const pick = (changes, commands = source, digest = hash(commands)) => planAffectedOrdinals({
    root: dir, manifest: commands, manifestSha256: digest, changes,
  });
  const ordinals = file => pick([edited(file)]).ordinals;
  assert.deepEqual(ordinals('src/value.mjs'), [1, 3]);
  assert.deepEqual(ordinals('scripts/support.mjs'), [1, 3]);
  assert.deepEqual(ordinals('bin/tool.mjs'), [1, 3]);
  assert.deepEqual(pick([{status:'A', path:'src/value.mjs'}]).ordinals, [1, 3]);
  assert.equal(pick([edited('src/value.mjs'), edited('package.json')]).selection, 'full');
  assert.equal(pick([{status:'D', path:'src/value.mjs'}]).selection, 'full');
  assert.equal(pick([edited('src/missing.mjs')]).reason, 'unknown-source-dependency');
  assert.equal(pick([edited('src/value.mjs')], source, '0'.repeat(64)).reason, 'manifest-mismatch');
  assert.equal(pick([edited('src/value.mjs')], JSON.stringify(['node --test'])).reason, 'unverifiable-segment-command');
  write(b, "await import(process.env.TEST_MODULE);");
  assert.deepEqual(ordinals('src/value.mjs'), [1, 2, 3]);
});

test('fixture performance checks name each violated decision', () => {
  const violations = checkFixturePerformance({
    'scripts/new-test.mjs': 'async function wait() { await sleep(50); }',
    'scripts/dalan-try-test.mjs': "const home = path.join(tmp, 'more'); await startTry([]);",
    'scripts/destination-revision-admission-test.mjs': 'function fixture(t) { const store = new Store(file); }',
  });
  assert.match(violations.join('\n'), /fixed fixture waits/);
  assert.match(violations.join('\n'), /one persisted trial home/);
  assert.match(violations.join('\n'), /in-memory admission databases/);
});

test('each optimized fixture rejects a regression to its former setup', () => {
  const cases = [
    ['dalan-try-test', "const again = startTry(['--home', home])", "const again = startTry(['--home', otherHome])", /one persisted trial home/],
    ['claim-binding-followups-e2e', 'workspaceBridge??=fixture', 'workspaceBridge=fixture', /one native bridge/],
    ['backup-recipe-test', 'if (sharedSuccessfulBackup) return sharedSuccessfulBackup;', '', /one successful backup/],
    ['finish-handoff-test', 'await bridge?.stop();', '', /one live bridge/],
    ['drained-slot-test', 'await first.exit', 'await sleep(2500)', /wait for process exit/],
    ['acp-e2e', 'existsSync(gitEntered)', 'Date.now() > 0', /observe repository preparation/],
    ['acp-review-test', 'await bounded(previewSent.promise);', '', /preview and Git barriers/],
    ['dalan-try-hosted-test', '    expire();', '    await sleepMs(6000);', /observe hosted trial output/],
    ['dalan-try-hosted-test', 'reservedPort({ attempts: 3, start:', 'reservedPort({ attempts: 1, start:', /trial bind/],
    ['mcp-sse-idle-test', 'reservedPort({ start:', 'reservedPort({ unused:', /streaming fixture ports/],
    ['webhook-deadline-test', "server.listen(0,'127.0.0.1'", "server.listen(18001,'127.0.0.1'", /kernel-assigned ports/],
    ['submission-policy-e2e', 'hasStoredAssignment.get(a.request_id)', 'new Store(file).hasAssignment(a.request_id)', /read-only admission query/],
    ['destination-revision-admission-test', 'durable?file:', 'true?file:', /in-memory admission databases/],
    ['tool-registry-admission-test', "function fixture(t, file = ':memory:')", 'function fixture(t, file = dbPath)', /in-memory registry admission/],
    ['tool-registry-test', "new Store(':memory:')", 'new Store(dbPath)', /in-memory registry databases/],
  ];
  for (const [fixture, good, bad, expected] of cases) {
    const file = fixture + '.mjs';
    const source = readFileSync(new URL('./' + file, import.meta.url), 'utf8');
    assert.ok(source.includes(good), `stale mutation for ${fixture}: ${good}`);
    const errors = checkFixturePerformance({['scripts/' + file]:source.replace(good, bad)});
    assert.match(errors.join('\n'), expected);
  }
});

test('the checkout enforces the performance decisions', () => {
  assert.deepEqual(checkPerformance(), []);
});
