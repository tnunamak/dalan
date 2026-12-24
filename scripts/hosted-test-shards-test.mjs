import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertHostedCoverage, planHostedTestRunners } from './hosted-test-shards.mjs';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const hash = text => createHash('sha256').update(text).digest('hex');
const manifest = read('./test-segments.json');
const commands = JSON.parse(manifest);
const timings = JSON.parse(read('./test-hosted-timings.json'));
const original = JSON.parse(read('./test-qualification-policy.json'));

function rebind(next) {
  const text = JSON.stringify(next);
  const policy = {...original, manifest_sha256:hash(text)};
  for (const network of ['host','local','loopback']) {
    policy[network] = original[network].map(value =>
      typeof value === 'number' ? next.indexOf(commands[value - 1]) + 1 : value);
  }
  return {text, policy};
}

function homes(plan, list) {
  const result = {};
  for (const row of plan.matrix.include) {
    const shard = JSON.parse(row.plan);
    for (const [lane, spec] of shard.lanes.entries())
      for (const ordinal of spec.ordinals) result[list[ordinal - 1]] = [row.shard, lane];
    for (const ordinal of shard.serial) result[list[ordinal - 1]] = [row.shard, 'serial'];
  }
  return result;
}

// Before the fix, the recorded policy does not exist. Capture the original
// plan in the test so the regression exercises the old greedy rebalancing too.
const recordUrl = new URL('./test-hosted-assignment.json', import.meta.url);
const assignment = existsSync(recordUrl) ? JSON.parse(readFileSync(recordUrl,'utf8')) :
  homes(planHostedTestRunners(manifest,timings,original), commands);
const baseline = homes(planHostedTestRunners(manifest,timings,original,{assignment}),commands);

test('adding a test anywhere keeps every existing hosted runner and lane', () => {
  for (const index of [0, Math.floor(commands.length / 2), commands.length]) {
    const added = 'node --test scripts/new-unreviewed-fixture.test.mjs';
    const list = [...commands.slice(0,index),added,...commands.slice(index)];
    const {text,policy} = rebind(list);
    const plan = planHostedTestRunners(text,timings,policy,{assignment});
    const placed = homes(plan,list);
    assert.equal(Object.keys(placed).length,list.length,'each command must run once');
    assert.equal(placed[added]?.[1],'serial','unreviewed command must run alone');
    for (const command of commands)
      assert.deepEqual(placed[command],baseline[command],command+' changed runner/lane after insertion');
  }
});

test('moving commands preserves homes and the recorded order', () => {
  const list = [...commands];
  [list[0],list[500]] = [list[500],list[0]];
  const {text,policy} = rebind(list);
  const moved = planHostedTestRunners(text,timings,policy,{assignment});
  const placed = homes(moved,list);
  assert.deepEqual(placed,baseline);
  const order = (plan,names) => plan.matrix.include.map(row => {
    const work = JSON.parse(row.plan);
    return [work.lanes.map(lane => lane.ordinals.map(n => names[n-1])),
      work.serial.map(n => names[n-1])];
  });
  assert.deepEqual(order(moved,list),order(planHostedTestRunners(manifest,timings,original,{assignment}),commands));
});

test('a removed command is noticed; explicit removal leaves other homes unchanged', () => {
  const removed = commands.find(command => baseline[command][1] === 'serial');
  assert.ok(removed);
  const list = commands.filter(command => command !== removed);
  const {text,policy} = rebind(list);
  assert.throws(() => planHostedTestRunners(text,timings,policy,{assignment}), /removed or renamed command/);
  const locations = {...assignment.commands};
  delete locations[removed];
  const updated = {manifest_sha256:hash(JSON.stringify(Object.keys(locations),null,2)+'\n'),commands:locations};
  const expected = {...baseline};
  delete expected[removed];
  assert.deepEqual(homes(planHostedTestRunners(text,timings,policy,{assignment:updated}),list),expected);
});

test('hosted coverage rejects a missing or repeated test', () => {
  const fixture = ['one','two'];
  const plan = ordinals => [{lanes:[],serial:{ordinals}}];
  assert.throws(() => assertHostedCoverage(fixture,plan([1])), /exactly one hosted lane/);
  assert.throws(() => assertHostedCoverage(fixture,plan([1,1])), /exactly one hosted lane/);
  assert.doesNotThrow(() => assertHostedCoverage(fixture,plan([1,2])));
});

test('stale isolation review or repeated manifest command fails loudly', () => {
  assert.throws(() => planHostedTestRunners(manifest,timings,{...original,manifest_sha256:'wrong'},{assignment}),
    /does not match the test manifest/);
  const incomplete = {...assignment,commands:{...assignment.commands}};
  delete incomplete.commands[commands[0]];
  assert.throws(() => planHostedTestRunners(manifest,timings,original,{assignment:incomplete}),
    /recorded hosted assignment does not match/);
  const list = [...commands,commands[0]];
  const {text,policy} = rebind(list);
  assert.throws(() => planHostedTestRunners(text,timings,policy,{assignment}), /duplicate manifest command/);
});
