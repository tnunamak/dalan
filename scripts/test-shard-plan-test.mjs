import assert from 'node:assert/strict';
import { test } from 'node:test';

const cases = [
  {ordinal:1, command:'repeat-a', measuredMs:10},
  {ordinal:2, command:'repeat-b', measuredMs:10},
  {ordinal:3, command:'longest', measuredMs:30},
  {ordinal:4, command:'host-only', measuredMs:100, serial:true},
  {ordinal:5, command:'small', measuredMs:5},
  {ordinal:6, command:'unmeasured'},
];
const loadPlanner = async () => {
  try {
    return await import('./test-shard-plan.mjs');
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/test-shard-plan.mjs')) throw error;
    assert.fail('the opt-in shard planner must be available');
  }
};

test('opt-in shard planner is available and schedules stable measured work before the exclusive phase', async () => {
  const {planTestShards, assertPlanCoverage} = await loadPlanner();
  const plan = planTestShards(cases, 2);
  assert.deepEqual(plan, planTestShards([...cases].reverse(), 2));
  assert.deepEqual(plan.lanes.map(lane => lane.entries.map(x => x.ordinal)), [[3], [1,2,5]]);
  assert.deepEqual(plan.lanes.map(lane => lane.estimatedMs), [30,25]);
  assert.deepEqual(plan.exclusive.map(x => x.ordinal), [4,6]);
  assertPlanCoverage(cases, plan);
});

test('shard coverage rejects wrong assignments, duplicate ordinals and missing ordinals independently', async () => {
  const {planTestShards, assertPlanCoverage} = await loadPlanner();
  const wrong = planTestShards(cases, 2);
  wrong.lanes[0].entries[0].command = 'different';
  assert.throws(() => assertPlanCoverage(cases, wrong), /command does not match manifest ordinal/);
  const duplicate = planTestShards(cases, 2);
  duplicate.lanes[1].entries.push(duplicate.lanes[0].entries[0]);
  assert.throws(() => assertPlanCoverage(cases, duplicate), /duplicate planned ordinal/);
  const missing = planTestShards(cases, 2);
  missing.lanes[0].entries.pop();
  assert.throws(() => assertPlanCoverage(cases, missing), /missing planned ordinal/);
});
