#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { planAffectedOrdinals } from './test-affected.mjs';

const root = path.resolve(import.meta.dirname, '..');

function* sources(dir, prefix = '') {
  for (const entry of readdirSync(path.join(dir, prefix), {withFileTypes:true})) {
    const file = path.join(prefix, entry.name);
    if (entry.isDirectory() && !['node_modules', '__pycache__'].includes(entry.name)) yield* sources(dir, file);
    else if (entry.isFile() && /\.(?:[cm]?js|sh)$/.test(entry.name)) yield file;
  }
}

function fixtureWaitCost(source) {
  const aliases = [...source.matchAll(/\bsetTimeout\s+as\s+([\w$]+)/g)].map(match => match[1]);
  const names = ['sleep', 'sleepMs', 'waitMs', 'delay', 'setTimeout', ...aliases];
  const awaited = String.raw`\bawait\s+(?:(?:\w+\.)?(?:${names.join('|')})\s*\(\s*|new Promise\s*\([^\n;]*?\bsetTimeout\s*\(\s*[^,\n]+,\s*)([\d_]+)?`;
  const shell = String.raw`\bsleep[ \t]+(\d+(?:\.\d+)?)(?=[^\w.]|$)`;
  const waits = new RegExp(awaited + '|' + shell, 'g');
  const matches = [...source.matchAll(waits)];
  return [matches.length, matches.reduce((sum, [, js, shell]) =>
    sum + (shell ? Math.ceil(Number(shell) * 1000) : Number(js?.replaceAll('_','') ?? 0)), 0)];
}

// Each check names the measured decision and the cost of undoing it.
// Count call sites where a removed startup or database open could hide behind
// an otherwise identical fixture API. Independent lifecycle checks stay in scope.
const fixtureContracts = [
  ['dalan-try-test', 'one persisted trial home', 'EOF, saved-route refusals and restart share two real bridge starts',
    source => {
      const trial = source.match(/^test\('one persisted trial home[^]*?^\}\);/m)?.[0] ?? '';
      const attempts = trial.match(/\bstart(?:Auto)?Try\(/g)?.length ?? 0;
      const portless = (trial.match(/startTry\(\['--home',\s*home\]\)/g)?.length ?? 0) === 4;
      const changedRoute = (trial.match(/startTry\(\['--home',\s*home,\s*'--port',\s*String\(other\)\]\)/g)?.length ?? 0) === 1;
      return attempts === 5 && portless && changedRoute &&
        (trial.match(/await t\.test\(/g)?.length ?? 0) === 3 &&
        trial.includes('the occupied-port fixture is closed before rebind');
    }],
  ['claim-binding-followups-e2e', 'one native bridge for the held workspace matrix',
    'each isolated case can reuse the authenticated bridge and clean up its own claims and grants',
    source => /workspaceBridge\s*\?\?=\s*fixture\(/.test(source) &&
      (source.match(/await workspaceFixture\(t\)/g)?.length ?? 0) === 2],
  ['backup-recipe-test', 'one successful backup fixture',
    'restore rejection cases can copy one backup instead of starting another bridge',
    source => /if \(sharedSuccessfulBackup\) return sharedSuccessfulBackup/.test(source) &&
      /const shared = successfulBackupFixture\(\)/.test(source) &&
      /copyTreePreservingModes\(shared\.dir, dir\)/.test(source)],
  ['finish-handoff-test', 'condition-based lease waits and one live bridge',
    'watch for requeue and stop the previous server before starting its replacement',
    source => /await bridge\?\.stop\(\);\s*bridge = await startBridge\(/.test(source) &&
      (source.match(/await \w+\.awaitRequeue\(/g)?.length ?? 0) >= 5],
  ['drained-slot-test', 'wait for process exit and slot ownership',
    'observe the replacement slot and reap the child as soon as it exits',
    source => /await first\.exit/.test(source) && /while \([^\n]*!replacementOwnsSlot\(\)/.test(source)],
  ['acp-e2e', 'observe repository preparation',
    'let the Git readiness and release barriers drive cancellation without waiting out a timer',
    source => source.includes('existsSync(gitEntered)') && source.includes('writeFile(gitReleased,')],
  ['acp-review-test', 'observe the preview and Git barriers',
    'release held fixtures as soon as the caller reaches the asserted state',
    source => source.includes('await bounded(previewEntered.promise') &&
      source.includes('await bounded(previewSent.promise') && source.includes('await writeFile(release,')],
  ['dalan-try-hosted-test', 'observe hosted trial output and release watchdogs',
    'completion messages and the virtual deadline let the fixture finish promptly',
    source => source.includes('await run.until(/not as the demo asked') &&
      /finally\s*\{\s*clearTimeout\(timer\)/.test(source) && source.includes('trialClock') && /await run\.until\([^\n]+\n\s+expire\(\);/.test(source)],
  ['dalan-try-hosted-test', 'retry the initial trial bind',
    'use a successful bind rather than trusting a released candidate port',
    source => /reservedPort\(\{\s*attempts: 3, start:/.test(source)],
  ['mcp-sse-idle-test', 'reserve streaming fixture ports through bind',
    'retry collisions for both the auth fixture and the bridge',
    source => (source.match(/reservedPort\(\{[^{}]*\bstart:/g)?.length ?? 0) >= 2],
  ['webhook-deadline-test', 'webhook listeners on kernel-assigned ports',
    'let the kernel pick ports to avoid collisions with concurrent fixture runs',
    source => /server\.listen\(0,'127\.0\.0\.1'/.test(source)],
  ['submission-policy-e2e', 'one shared read-only admission query',
    'avoid reopening the database and running Store initialization for each refusal',
    source => (source.match(/new DatabaseSync\(/g)?.length ?? 0) === 1 &&
      /\{readOnly:true\}/.test(source) &&
      /async function denied\([^]*?hasStoredAssignment\.get\(a\.request_id\)[^]*?^\}/m.test(source) &&
      (source.match(/\bnew Store\(/g)?.length ?? 0) <= 9],
  ['destination-revision-admission-test', 'in-memory admission databases',
    'ordinary cases avoid database writes and durable cases can reopen the same file',
    source => /durable\s*=\s*false/.test(source) &&
      /database\s*=\s*durable\s*\?\s*file\s*:\s*':memory:'/.test(source) &&
      (source.match(/\bnew Store\((?!['"]:memory:['"])/g)?.length ?? 0) <= 7],
  ['tool-registry-admission-test', 'in-memory registry admission databases',
    'keep persistence costs in the reopen case',
    source => /function fixture\(t, file = ':memory:'\)/.test(source) &&
      (source.match(/\bnew Store\(/g)?.length ?? 0) <= 2],
  ['tool-registry-test', 'in-memory registry databases',
    'only persistence and multi-connection cases need file-backed Stores',
    source => (source.match(/\bnew Store\((?!['"]:memory:['"])/g)?.length ?? 0) <= 9],
];

export function checkFixturePerformance(files, waitBudgets = {}) {
  const violations = [];
  for (const [file, source] of Object.entries(files)) {
    // The policy's mutation controls contain intentionally invalid source text.
    if (file === 'scripts/test-performance.test.mjs') continue;
    if (/(?:-test|\.test|-e2e|-fixture)\.[cm]?js$|(?:^|\/)test-support\/|(?:^|\/)test\/|\.sh$/.test(file)) {
      const [count, ms] = fixtureWaitCost(source);
      const [allowedCount, allowedMs] = waitBudgets[file] ?? [0, 0];
      if (count > allowedCount || ms > allowedMs) {
        violations.push(`${file}: fixed fixture waits increased (${count} calls, ${ms} ms). Wait for the event or condition, or advance a test clock.`);
      }
    }
  }
  for (const [fixture, decision, why, holds] of fixtureContracts) {
    const file = `scripts/${fixture}.mjs`;
    if (Object.hasOwn(files, file) && !holds(files[file])) violations.push(`${file}: keep ${decision}. ${why}.`);
  }
  return violations;
}

export function checkPerformance(dir = root) {
  const read = file => readFileSync(path.join(dir, file), 'utf8');
  const json = file => JSON.parse(read(file));
  const files = Object.fromEntries(['scripts', 'src', 'packages', 'integrations'].flatMap(prefix =>
    [...sources(dir, prefix)].map(file => [file, read(file)])));
  const waitBudgets = json('scripts/test-wait-budgets.json');
  const errors = checkFixturePerformance(files, waitBudgets);
  const check = (pass, reason) => { if (!pass) errors.push(reason); };
  for (const [fixture] of fixtureContracts) {
    check(Object.hasOwn(files, `scripts/${fixture}.mjs`), `Keep the performance fixture ${fixture} registered, or move its check with it.`);
  }

  const manifest = read('scripts/test-segments.json');
  const segments = JSON.parse(manifest);
  const policy = json('scripts/test-qualification-policy.json');
  const digest = createHash('sha256').update(manifest).digest('hex');
  const reviewed = ['host','local','loopback'].flatMap(lane => policy[lane]);
  check(policy.manifest_sha256 === digest, 'Bind qualification to the exact segment manifest. Review changed ordinals and regenerate the policy digest.');
  check(new Set(reviewed).size === reviewed.length &&
    reviewed.every(ordinal => Number.isInteger(ordinal) && ordinal > 0 && ordinal <= segments.length),
  'Keep reviewed qualification ordinals unique and in range. Unreviewed ordinals run serially.');
  check(Number.isInteger(policy.local_lanes) && policy.local_lanes >= 0 && policy.local_lanes < 11 &&
    Boolean(policy.local_lanes) === Boolean(policy.local.length),
  'Reserve a qualification lane for loopback and keep the configured local lanes tied to reviewed tests.');
  for (const command of [
    'timeout --kill-after=5s 60s node scripts/wake-resource-test.mjs --isolated-resource',
    'timeout --kill-after=5s 110s node scripts/host-budget-reclaim-resource-test.mjs',
  ]) {
    const ordinal = segments.indexOf(command) + 1;
    check(ordinal > 0 && segments.lastIndexOf(command) === ordinal - 1 && !reviewed.includes(ordinal),
      `Keep ${command} in the isolated serial resource lane, never in a concurrent test lane.`);
  }
  check(['scripts/request-log-ratio-test.mjs', 'scripts/db-read-volume-test.mjs']
    .every(file => segments.some(command => command.includes(file))),
  'Run the scaling and indexed-read performance tests during full qualification.');
  check(policy.host.some(ordinal => segments[ordinal - 1]?.includes('scripts/prepared-pnpm-test.mjs')),
    'Keep prepared pnpm checks in the host lane to preserve filesystem ownership and nested sandbox access.');

  const affected = json('scripts/test-affected.json');
  check(affected.length > 0 && new Set(affected).size === affected.length,
    'Keep an explicit set of reviewed standalone tests so ordinary edits get affected feedback.');
  for (const file of affected) {
    const plan = planAffectedOrdinals({
      manifest, manifestSha256: digest, reviewedFixtures: affected, changes:[{status:'modified', path:file}],
    });
    check(/^(?:scripts\/)(?:[\w-]+\/)*[\w.-]+(?:-test|\.test|-e2e)\.mjs$/.test(file) &&
      plan.selection === 'affected' && Object.hasOwn(files,file),
    `${file}: keep affected tests behind a direct manifest command with no ambiguous invocation.`);
    const basename = path.basename(file);
    const users = Object.entries(files).filter(([other, text]) => other !== file && other !== 'scripts/test-performance.test.mjs' && text.includes(basename));
    check(users.length === 0, `${file}: affected selection requires a standalone test. Used by ${users.map(([other]) => other).join(', ')}.`);
  }

  const scripts = json('package.json').scripts;
  check(scripts.test === 'node scripts/check-test-performance.mjs && node scripts/test-segments.mjs',
    'Run the performance check before npm test so the local merge gate inherits it.');
  check(scripts['test:fast']?.endsWith('npm test -- --full'),
    'Keep the full smoke profile available even when an ordinary commit selects fewer tests.');
  const workflow = read('.github/workflows/test.yml');
  check(/^on:\n  pull_request:\n  merge_group:\n    types: \[checks_requested\]\n  push:\n    branches: \[main(?:, v3-all)?\]\n    tags: \['v\*'\]\n  workflow_dispatch:$/m.test(workflow) &&
    workflow.includes('needs: [performance-policy, test-plan, test-shard]') &&
    workflow.includes('run: node scripts/check-test-performance.mjs') &&
    workflow.includes('run: node --test scripts/test-performance.test.mjs') &&
    workflow.includes('node scripts/hosted-test-shards.mjs') &&
    workflow.includes('node scripts/hosted-test-lanes.mjs --plan "$RUNNER_PLAN" --manifest-sha256 "$MANIFEST_SHA256"') &&
    workflow.includes("DALAN_TEST_VERIFY_DEPENDENCIES: '1'"),
  'Require the Performance policy and all manifest-bound test shards on every PR.');
  check(/assertTestPerformance\(\);\s*const result = await runTestQualification/.test(files['scripts/test-segments.mjs']),
    'Check performance before launching qualification while retaining every segment receipt.');
  return errors;
}

export function assertTestPerformance() {
  const errors = checkPerformance();
  assert(!errors.length, errors.join('\n'));
}

if (import.meta.main) {
  const errors = checkPerformance();
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else console.log('PASS test performance policy');
}
