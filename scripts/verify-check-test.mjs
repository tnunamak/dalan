// R-21: a listed test that submits a job without naming a consumer must pass through the
// bridge verify-check path, not only in CI. Before the fix the verify check ran
// `node scripts/claim-epoch-test.mjs` with no fixture-consumer preload and it failed
// consumer_required on a test the worker never touched; CI passed because only its runner
// loaded the preload. Both paths now read scripts/test-runner-env.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testRunnerEnv } from './test-runner-env.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

// One shared definition: neither runner copies the preload flag or the consumer name.
for (const file of ['scripts/test-segments.mjs', 'scripts/verify-check.mjs']) {
  assert.match(read(file), /test-runner-env\.mjs/, `${file} does not read the shared test environment`);
  assert.doesNotMatch(read(file), /fixture-consumer-preload/, `${file} copies the preload flag instead of sharing it`);
}
const checks = JSON.parse(read('.dalan.json')).checks;
assert.deepEqual(checks.verify.argv.slice(0, 3), ['/runtime/node', 'scripts/verify-check.mjs', '--syntax'],
  'the verify check does not run through scripts/verify-check.mjs');
assert.deepEqual(checks.default.argv.slice(0, 3), ['/runtime/node', 'scripts/verify-check.mjs', '--exec'],
  'the default check does not run through scripts/verify-check.mjs');

// The shared environment names a consumer and loads the preload, and applying it twice
// (a runner inside a runner) does not stack flags.
const env = testRunnerEnv(root, {});
assert.equal(env.DALAN_CONSUMER, 'owner-digest');
assert.match(env.NODE_OPTIONS, /--import="[^"]*src\/test-support\/fixture-consumer-preload\.mjs"/);
assert.equal(testRunnerEnv(root, env).NODE_OPTIONS, env.NODE_OPTIONS, 'shared environment is not idempotent');
assert.equal(testRunnerEnv(root, { DALAN_CONSUMER: 'steward' }).DALAN_CONSUMER, 'steward',
  'shared environment overrides a consumer the caller named');
// Fixture jobs name made-up repositories: no test process asks GitHub for a default branch at submit (M-509).
assert.equal(env.DALAN_TEST_NO_DEFAULT_BRANCH, '1');

// The known case, in a clean environment with no preload and no consumer named: direct node
// fails consumer_required, the verify-check path passes. That pair is the red/green proof.
const clean = { ...process.env };
for (const key of ['NODE_OPTIONS', 'DALAN_CONSUMER', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete clean[key];
const direct = spawnSync(process.execPath, ['scripts/claim-epoch-test.mjs'],
  { cwd: root, env: clean, encoding: 'utf8', timeout: 180_000 });
assert.notEqual(direct.status, 0, 'claim-epoch-test passed with no preload; the fixture consumer is no longer needed?');
assert.match(`${direct.stdout}${direct.stderr}`, /consumer_required/,
  'claim-epoch-test failed without the preload for a reason other than consumer_required');

const verify = spawnSync(process.execPath, ['scripts/verify-check.mjs', 'scripts/claim-epoch-test.mjs'],
  { cwd: root, env: clean, encoding: 'utf8', timeout: 300_000 });
assert.equal(verify.status, 0,
  `verify-check path failed a listed test CI passes:\n${verify.stdout.slice(-2000)}${verify.stderr.slice(-2000)}`);
assert.match(verify.stdout, /VERIFY PASS/);
// The bridge sandbox may carry node only at its absolute path (/runtime/node), with no PATH entry
// for it, while each listed segment and each npm script runs a bare `node`. The shared environment
// puts the running node's directory first on PATH, so the listed test still finds that node.
// A PATH with every command of the caller's PATH except node.
const nodeless = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-nodeless-'));
try {
  const linked = new Set();
  for (const dir of (clean.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    // The first PATH entry wins, as in a shell lookup; a dangling link still takes its name.
    for (const name of names) if (!/^node(js)?$/.test(name) && !linked.has(name))
      { linked.add(name); fs.symlinkSync(path.join(dir, name), path.join(nodeless, name)); }
  }
  const noNode = { ...clean, PATH: nodeless };
  assert.notEqual(spawnSync('/bin/sh', ['-c', 'command -v node'], { env: noNode }).status, 0, 'the nodeless PATH still finds node');
  const pathless = spawnSync(process.execPath, ['scripts/verify-check.mjs', 'scripts/claim-epoch-test.mjs'],
    { cwd: root, env: noNode, encoding: 'utf8', timeout: 300_000 });
  assert.equal(pathless.status, 0,
    `verify-check did not find node on a PATH without it:\n${pathless.stdout.slice(-2000)}${pathless.stderr.slice(-2000)}`);
  assert.match(pathless.stdout, /VERIFY PASS/);
} finally { fs.rmSync(nodeless, { recursive: true, force: true }); }
const nodeDir = path.dirname(process.execPath);
assert.equal(testRunnerEnv(root, { PATH: '/x' }).PATH.split(path.delimiter)[0], nodeDir, 'node directory is not first on PATH');
assert.equal(testRunnerEnv(root, testRunnerEnv(root, { PATH: '/x' })).PATH, testRunnerEnv(root, { PATH: '/x' }).PATH,
  'PATH is not idempotent');

// An unlisted file is refused, not run some other way.
const unlisted = spawnSync(process.execPath, ['scripts/verify-check.mjs', 'scripts/no-such-test.mjs'],
  { cwd: root, env: clean, encoding: 'utf8', timeout: 60_000 });
assert.notEqual(unlisted.status, 0);
assert.match(unlisted.stderr, /not listed in scripts\/test-segments\.json/);

console.log('PASS verify-check runs a listed consumer-less test the same way CI does');
