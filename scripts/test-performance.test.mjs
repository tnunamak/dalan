import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { planAffectedOrdinals, readTestChanges } from './test-affected.mjs';
import { checkFixturePerformance, checkPerformance } from './check-test-performance.mjs';
import { planHostedTestRunners } from './hosted-test-shards.mjs';
import { parseHostedTimings } from './hosted-test-timings.mjs';
import './hosted-test-shards-test.mjs';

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
  env.DALAN_TEST_VERIFY_DEPENDENCIES = '1';
  assert.throws(() => run('--ordinals', '1', '--manifest-sha256', hash(manifest)), error => {
    assert.equal(error.status, 1);
    assert.match(error.stdout, /source read outside the test dependency graph: scripts\/hidden\.mjs/);
    return true;
  });
  delete env.DALAN_TEST_VERIFY_DEPENDENCIES;
  write(a, 'console.log("A ran with local change")');
  git('add', a);
  write(a, 'console.log("A ran")');
  write('untracked', 'unknown');
  assert.deepEqual(readTestChanges(dir), [edited(a), {status:'?', path:'untracked'}]);
  git('add', a);
  rmSync(path.join(dir, 'untracked'));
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
  write(b, "import { execFileSync } from 'node:child_process'; execFileSync('git', ['ls-files']);");
  assert.deepEqual(ordinals('src/value.mjs'), [1, 2, 3], 'a whole-tree scan is selected and never read-traced');
  write(b, "'dalan-test: reads sources found at run time';\nimport { readdirSync } from 'node:fs'; readdirSync('src');");
  const independent = 'scripts/independent-test.mjs';
  write(independent, "console.log('unrelated');");
  const declared = pick([edited('src/value.mjs')], JSON.stringify([
    ...JSON.parse(source), `node ${independent}`,
  ]));
  assert.equal(declared.selection, 'affected', 'a full-suite fallback cannot prove the declaration was recognized');
  assert.equal(declared.reason, 'source-dependencies');
  assert.deepEqual(declared.ordinals, [1, 2, 3], 'the declaring test stays selected without running the unrelated segment');
  assert.deepEqual(declared.graph?.unresolved, [2, 3],
    'every segment containing the declaring test is excluded from read tracing');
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

test('fixture wait lint counts returned sleeps and complete AbortSignal observation windows', () => {
  const file = 'scripts/observation-test.mjs';
  const source = `
    import { once } from 'node:events';
    import { setTimeout as sleep } from 'node:timers/promises';
    const sample = ms => once(AbortSignal.timeout(ms), 'abort').catch(() => {});
    const fakeRead = () => { return sleep(2_000).then(() => []); };
    const SECOND = 1_000;
    await sample(3 * SECOND);
    const signal = AbortSignal.timeout(25);
    await once(signal, 'abort');
  `;
  assert.deepEqual(checkFixturePerformance({[file]: source}, {[file]: [3,5025]}), []);
  assert.match(checkFixturePerformance({[file]: source}, {[file]: [3,5024]}).join(''), /3 calls, 5025 ms/);
});

test('fixture wait lint excludes readiness and rejection guards but charges resolving timers', () => {
  const file = 'scripts/readiness-test.mjs';
  const source = `
    import { once } from 'node:events';
    import { setTimeout as pause } from 'node:timers/promises';
    const deadline = AbortSignal.timeout(10_000);
    await once(child, 'ready', {signal: deadline});
    await Promise.race([ready, once(AbortSignal.timeout(12_000), 'abort')]);
    await Promise.race([ready, pause(6_000)]);
    await new Promise(resolve => { child.once('ready', resolve); setTimeout(resolve, 7_000); });
    const timeout = new Promise((_, reject) => setTimeout(() => reject(Error('startup')), 8_000));
    await Promise.race([ready, timeout]);
    await new Promise(resolve => setTimeout(resolve, 30));
    clearTimeout(setTimeout(() => fail('watchdog'), 20_000));
    await observe.ready();
    function fake() { return pause(10).then(() => {}); }
    // return pause(999);
    const example = "return pause(999);";
  `;
  assert.deepEqual(checkFixturePerformance({[file]: source}, {[file]: [2,40]}), []);
  assert.match(checkFixturePerformance({[file]: source}, {[file]: [2,39]}).join(''), /2 calls, 40 ms/);
});

test('fixture wait lint charges races with no independent event', () => {
  const file = 'scripts/timer-only-test.mjs';
  const source = `
    import { setTimeout as pause } from 'node:timers/promises';
    import { once } from 'node:events';
    const short = pause(9000);
    await Promise.race([short.then(() => 'done'), pause(10000)]);
    await Promise.race([once(AbortSignal.timeout(25), 'abort'), pause(35)]);
    await Promise.race([new Promise(resolve => setTimeout(resolve, 6)), pause(7)]);
  `;
  assert.match(checkFixturePerformance({[file]: source}, {}).join(''), /6 calls, 19073 ms/);
});

test('fixture wait lint identifies resolving and rejecting timers regardless of callback names', () => {
  const file = 'scripts/timer-resolver-test.mjs';
  const source = `
    await new Promise(_ => setTimeout(_, 90));
    await new Promise((_, fail) => setTimeout(() => fail(Error('guard')), 100));
    await new Promise((fail, resolve) => setTimeout(fail, 110));
  `;
  assert.match(checkFixturePerformance({[file]: source}, {}).join(''), /2 calls, 200 ms/);
});

test('fixture wait lint follows lexical binding for shadowed resolver names', () => {
  const file = 'scripts/timer-resolver-shadow-test.mjs';
  const source = `
    await new Promise(resolve => {
      setTimeout(resolve, 90);
      const unrelated = resolve => resolve();
      unrelated(() => {});
    });
    await new Promise(resolve => {
      setTimeout(resolve, 110);
      const unrelated = ({resolve}) => resolve();
      unrelated({resolve: () => {}});
    });
    await new Promise(resolve => {
      setTimeout(resolve, 120);
      { const resolve = () => {}; resolve(); }
    });
    await new Promise(resolve => {
      setTimeout(resolve, 100);
      child.once('ready', resolve);
    });
  `;
  assert.match(checkFixturePerformance({[file]: source}, {}).join(''), /3 calls, 320 ms/);
});

test('fixture wait lint sees a var hoisted from an if block in an unrelated function', () => {
  const file = 'scripts/timer-resolver-hoisted-var-test.mjs';
  const source = `
    await new Promise(resolve => {
      setTimeout(resolve, 90);
      function unrelated() {
        if (ready) { var resolve; }
        resolve();
      }
    });
  `;
  assert.match(checkFixturePerformance({[file]: source}, {}).join(''), /1 calls, 90 ms/);
});

test('fixture wait lint treats a class static block as its own var scope', () => {
  const file = 'scripts/timer-resolver-static-block-test.mjs';
  // A var nested in a block inside a static block hoists to that static
  // block, so this resolve() is shadowed and the timer is still a wait.
  const shadowed = `
    await new Promise(resolve => {
      setTimeout(resolve, 90);
      class Unrelated { static { if (ready) { var resolve; } resolve(); } }
    });
  `;
  assert.match(checkFixturePerformance({[file]: shadowed}, {}).join(''), /1 calls, 90 ms/);
  // That same var does not bind in the enclosing function, so this
  // resolve() is a second exit and the timer is only a guard.
  const enclosing = `
    await new Promise(resolve => {
      setTimeout(resolve, 90);
      function unrelated() {
        class Unrelated { static { var resolve; } }
        resolve();
      }
    });
  `;
  assert.deepEqual(checkFixturePerformance({[file]: enclosing}, {}), []);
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
    ['src/test-support/try-hosted-world', 'reservedPort({ attempts: 3, start:', 'reservedPort({ attempts: 1, start:', /trial bind/],
    ['mcp-sse-idle-test', 'reservedPort({ start:', 'reservedPort({ unused:', /streaming fixture ports/],
    ['webhook-deadline-test', "server.listen(0,'127.0.0.1'", "server.listen(18001,'127.0.0.1'", /kernel-assigned ports/],
    ['submission-policy-e2e', 'hasStoredAssignment.get(a.request_id)', 'new Store(file).hasAssignment(a.request_id)', /read-only admission query/],
    ['destination-revision-admission-test', 'durable?file:', 'true?file:', /in-memory admission databases/],
    ['tool-registry-admission-test', "function fixture(t, file = ':memory:')", 'function fixture(t, file = dbPath)', /in-memory registry admission/],
    ['tool-registry-test', "new Store(':memory:')", 'new Store(dbPath)', /in-memory registry databases/],
  ];
  for (const [fixture, good, bad, expected] of cases) {
    const file = fixture.includes('/') ? `${fixture}.mjs` : `scripts/${fixture}.mjs`;
    const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    assert.ok(source.includes(good), `stale mutation for ${fixture}: ${good}`);
    const errors = checkFixturePerformance({[file]:source.replace(good, bad)});
    assert.match(errors.join('\n'), expected);
  }
});

test('the checkout enforces the performance decisions', () => {
  assert.deepEqual(checkPerformance(), []);
});

test('hosted runners cover every original ordinal once and keep each isolation class in its lane', () => {
  const commands = ['slow host', 'quick-a', 'quick-b', 'local', 'loop a', 'loop b', 'loop c', 'new unreviewed', 'unreviewed'];
  const source = JSON.stringify(commands);
  const timings = {'slow host': 100, 'quick-a': 1, 'quick-b': 1, local: 5, 'loop a': 40, 'loop b': 30, 'loop c': 20, unreviewed: 2};
  const policy = {manifest_sha256: hash(source), local_lanes: 1, host: ['slow host'], local: ['local'], loopback: ['quick-a','quick-b','loop a','loop b','loop c']};
  const locations = {'slow host':[1,0],local:[2,0],'loop a':[1,1],'loop b':[1,2],'loop c':[2,1],'quick-a':[2,2],'quick-b':[2,2],'new unreviewed':[2,'serial'],unreviewed:[2,'serial']};
  const assignment = {manifest_sha256:hash(JSON.stringify(Object.keys(locations),null,2)+'\n'),commands:locations};
  const plan = planHostedTestRunners(source, timings, policy, {runners: 2, loopbackLanes: 2, assignment});
  assert.equal(plan.manifestSha256, hash(source));
  const runners = plan.matrix.include.map(entry => ({...entry, plan: JSON.parse(entry.plan)}));
  assert.deepEqual(runners.map(runner => runner.shard), [1, 2]);
  assert.deepEqual(runners.map(runner => runner.plan), [
    {lanes: [{network: 'host', ordinals: [1]}, {network: 'loopback', ordinals: [5]},
      {network: 'loopback', ordinals: [6]}], serial: []},
    {lanes: [{network: 'host', ordinals: [4]}, {network: 'loopback', ordinals: [7]},
      {network: 'loopback', ordinals: [2, 3]}], serial: [8, 9]},
  ]);
  const covered = runners.flatMap(runner => [...runner.plan.lanes.flatMap(lane => lane.ordinals), ...runner.plan.serial]);
  assert.deepEqual(covered.sort((x, y) => x - y), commands.map((_, index) => index + 1));
  assert.throws(() => planHostedTestRunners(source, timings, {...policy, manifest_sha256: hash('other')}),
    /isolation policy does not match/);
  assert.throws(() => planHostedTestRunners(source, timings, {...policy, local: ['slow host']}), /repeats a command/);
  assert.throws(() => planHostedTestRunners(source, timings, policy, {runners: 0}), /invalid hosted runner count/);
  assert.throws(() => planHostedTestRunners(source, timings, policy, {loopbackLanes: 0}), /invalid loopback lane count/);
});

test('hosted timings come from passing segment lines of the same manifest', () => {
  const log = [
    'Test shard 1\tRun tests\t2026-12-14T00:00:00Z === SEGMENT 2/3: PASS === 4.26s',
    '=== SEGMENT 3/3: PASS, 1 check(s) SKIPPED === 1.04s',
    '=== SEGMENT 1/3: FAIL exit=1 === 9.00s',
    '=== SEGMENT 1/3: SKIP === 0.01s',
  ].join('\n');
  assert.deepEqual(parseHostedTimings(log, ['a', 'b', 'b']), {a: 0.1, b: 4.3});
  assert.throws(() => parseHostedTimings(log, ['a', 'b']), /different test manifest/);
});

for (const {name, mode, cached, staleIndex, expected} of [
  {name: 'a warm policy install', mode: 'policy', cached: 'package', expected: ['plan:strace', 'offline:strace', 'install:strace']},
  {name: 'warm shard installs', mode: 'shard', cached: 'package', expected: [
    'plan:strace', 'offline:strace', 'install:strace', 'plan:golang-go', 'offline:golang-go', 'install:golang-go',
  ]},
  {name: 'a cache miss on a current image index', mode: 'policy', expected: [
    'plan:strace', 'offline:strace', 'download:strace', 'install:strace',
  ]},
  {name: 'a rejected archive on an old image index', mode: 'policy', cached: 'invalid archive', staleIndex: true, expected: [
    'plan:strace', 'offline:strace', 'download:strace', 'update', 'plan:strace', 'download:strace', 'install:strace',
  ]},
]) {
  test('test-tool cache handles ' + name, {skip:process.platform !== 'linux'}, t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'test-tool-cache-'));
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    const bin = path.join(dir, 'bin');
    const archives = path.join(dir, 'apt-archives');
    const log = path.join(dir, 'calls');
    mkdirSync(bin);
    mkdirSync(archives);
    if (cached) {
      for (const pkg of ['strace', 'golang-go']) writeFileSync(path.join(archives, pkg + '_1%3a2_amd64.deb'), cached);
    }
    writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n', {mode:0o755});
    // Both apt entry points are stand-ins. No repository, package install or network is used.
    writeFileSync(path.join(bin, 'apt-get'), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const log = process.env.APT_FIXTURE_LOG;
const record = line => fs.appendFileSync(log, line + '\\n');
if (args.includes('update')) {
  record('update');
  fs.writeFileSync(log + '.refreshed', '');
  process.exit(0);
}
const name = args.at(-1);
if (name === 'golang-go' && !args.includes('--reinstall')) process.exit(2);
const file = name + '_1%3a2_amd64.deb';
if (args.includes('--print-uris')) {
  record('plan:' + name);
  console.log("'file:/fixture/" + file + "' " + file + ' 7 SHA256:${hash('package')}');
  process.exit(0);
}
const destination = args.find(arg => arg.startsWith('Dir::Cache::archives=')).split('=')[1];
const target = path.join(destination, file);
if (args.includes('--no-download')) {
  record((args.includes('--download-only') ? 'offline:' : 'install:') + name);
  process.exit(fs.existsSync(target) && fs.readFileSync(target, 'utf8') === 'package' ? 0 : 1);
}
if (!args.includes('--download-only')) process.exit(2);
record('download:' + name);
if (fs.existsSync(target)) process.exit(2);
if (process.env.APT_FIXTURE_STALE === '1' && !fs.existsSync(log + '.refreshed')) process.exit(1);
fs.writeFileSync(target, 'package');
`, {mode:0o755});
    execFileSync('bash', [path.join(import.meta.dirname, 'install-ci-test-tools.sh'), mode], {
      env:{...process.env, PATH:[bin, '/usr/bin', '/bin'].join(path.delimiter), HOME:dir, TMPDIR:dir,
        APT_FIXTURE_LOG:log, APT_FIXTURE_STALE:staleIndex ? '1' : '0'},
    });
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), expected);
    assert.equal(readFileSync(path.join(archives, 'strace_1%3a2_amd64.deb'), 'utf8'), 'package');
  });
}

test('each main push tip has its own test slot without changing PR cancellation or the exact-SHA publish gate',()=>{
  const workflow=readFileSync(new URL('../.github/workflows/test.yml',import.meta.url),'utf8');
  const group=workflow.match(/^  group: (tests-.*)$/m)?.[1];
  assert.ok(group,'the concurrency group is missing');
  assert.match(group,/github\.event\.pull_request\.number \|\| \(github\.ref == 'refs\/heads\/main' && github\.event_name == 'push' && format\('main-\{0\}', github\.sha\)\) \|\| github\.ref/,
    'a newer main push must not replace an older pending main tip, but PRs and other refs keep their existing keys');
  assert.match(workflow,/^  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m);
  const publish=readFileSync(new URL('../.github/workflows/publish.yml',import.meta.url),'utf8');
  assert.match(publish,/git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/);
  assert.match(publish,/--workflow test\.yml --commit "\$GITHUB_SHA" --event push/);
  assert.match(publish,/select\(\.conclusion=="success"\)/);
  assert.match(publish,/No completed Tests run on \$GITHUB_SHA after 45 minutes; no release/);
});

test('port race registration leaves the new command unreviewed',()=>{
  const text=readFileSync(new URL('./test-segments.json',import.meta.url),'utf8');
  const manifest=JSON.parse(text);
  const policy=JSON.parse(readFileSync(new URL('./test-qualification-policy.json',import.meta.url),'utf8'));
  const added='node --test src/port-race.test.mjs';
  assert.ok(manifest.includes(added),'new fixture is registered');
  assert.equal(policy.manifest_sha256,hash(text));
  assert.ok(![...policy.host,...policy.local,...policy.loopback].includes(added));
});

test('the shared try lifecycle requires four portless attempts and one intentional changed route',()=>{
  const source=readFileSync(new URL('./dalan-try-test.mjs',import.meta.url),'utf8');
  const path='scripts/dalan-try-test.mjs';
  const limits=JSON.parse(readFileSync(new URL('./test-wait-budgets.json',import.meta.url),'utf8'));
  assert.deepEqual(checkFixturePerformance({[path]:source},limits),[]);
  const changed=source.replace("const again = startTry(['--home', home])","const again = startTry(['--home', home, '--port', String(port)])");
  assert.notEqual(changed,source);
  assert.match(checkFixturePerformance({[path]:changed},limits).join('\n'),/one persisted trial home/);
});
