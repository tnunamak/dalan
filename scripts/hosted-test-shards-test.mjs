import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { planHostedTestRunners } from './hosted-test-shards.mjs';

const json = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const commands = json('./test-segments.json');
const timings = json('./test-hosted-timings.json');
const policy = json('./test-qualification-policy.json');
const plan = (list, reviewed = policy) => planHostedTestRunners(JSON.stringify(list), timings, reviewed);

// The commands in each parallel lane, and those that run alone afterwards.
function grouped(list) {
  const names = ordinals => ordinals.map(ordinal => list[ordinal - 1]);
  const runners = plan(list).matrix.include.map(row => JSON.parse(row.plan));
  return {
    lanes: runners.map(runner => runner.lanes.map(({network, ordinals}) => [network, names(ordinals)])),
    alone: runners.flatMap(runner => names(runner.serial)).sort(),
  };
}

test('a test added anywhere runs alone and moves no test in a parallel lane', () => {
  const added = 'node --test scripts/new-unreviewed-fixture.test.mjs';
  const before = grouped(commands);
  assert.deepEqual([...before.lanes.flat().flatMap(([, names]) => names), ...before.alone].sort(),
    [...commands].sort(), 'every test runs exactly once');
  for (const index of [0, Math.floor(commands.length / 2), commands.length]) {
    assert.deepEqual(grouped(commands.toSpliced(index, 0, added)),
      {lanes: before.lanes, alone: [...before.alone, added].sort()}, `added at ${index}`);
  }
});

test('a missing, renamed or repeated command is refused', () => {
  const [first] = policy.host;
  const at = commands.indexOf(first);
  assert.throws(() => plan(commands.toSpliced(at, 1)), /names a command that is not in the manifest/);
  assert.throws(() => plan(commands.with(at, first + ' --renamed')), /names a command that is not in the manifest/);
  assert.throws(() => plan([...commands, first]), /manifest repeats a command/);
  assert.throws(() => plan(commands, {...policy, local: [...policy.local, first]}), /policy repeats a command/);
});

test('time-measuring tests run after the lanes, and their runner gets shorter lanes', () => {
  const list = ['measure', 'a', 'b', 'c', 'd', 'unreviewed'];
  const seconds = {measure: 50, a: 40, b: 40, c: 40, d: 30, unreviewed: 1};
  const classes = {host: [], local: [], loopback: ['a', 'b', 'c', 'd'], alone: ['measure']};
  const runners = planHostedTestRunners(JSON.stringify(list), seconds, classes, {runners: 2, loopbackLanes: 1})
    .matrix.include.map(row => JSON.parse(row.plan));
  assert.deepEqual(runners.map(runner => runner.lanes.map(lane => lane.ordinals)), [[[4]], [[2, 3, 5]]]);
  assert.deepEqual(runners.map(runner => runner.serial), [[1, 6], []]);
  assert.throws(() => planHostedTestRunners(JSON.stringify(list), seconds, {...classes, alone: ['a']}), /policy repeats a command/);
});

test('host sandbox timing segments run after the parallel lanes without changing loopback isolation', () => {
  const groupedPlan = grouped(commands);
  const serial = new Set(groupedPlan.alone);
  const parallel = groupedPlan.lanes.flat();
  for (const command of ['node scripts/sandbox-stop-test.mjs', 'node scripts/sandbox-probe-e2e.mjs']) {
    assert(policy.alone.includes(command), command);
    assert(serial.has(command), command);
    assert(!parallel.some(([, names]) => names.includes(command)), command);
  }
  // The existing serial phase runs on the host network; a loopback-only
  // command must not be reclassified into it merely for timing isolation.
  const workerBreak = 'node scripts/worker-break-e2e.mjs';
  assert(policy.loopback.includes(workerBreak));
  assert(parallel.some(([network, names]) => network === 'loopback' && names.includes(workerBreak)));
  assert(!serial.has(workerBreak));
});
