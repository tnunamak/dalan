import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';

const cases = [
  {ordinal:1, command:'repeat', measuredMs:10},
  {ordinal:2, command:'repeat', measuredMs:10},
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

test('affected plan preserves original ordinals, including repeated standalone commands', async () => {
  const {planAffectedOrdinals} = await loadPlanner();
  const manifest = JSON.stringify([
    'node --test scripts/a-test.mjs',
    'node scripts/b-test.mjs',
    '  node   --test   scripts/a-test.mjs   ',
    'node scripts/helper.mjs',
  ]);
  const manifestSha256 = createHash('sha256').update(manifest).digest('hex');
  const base = { manifest, manifestSha256, reviewedFixtures: {
    'scripts/a-test.mjs': 'standalone-test',
    'scripts/b-test.mjs': 'standalone-test',
  }};
  const a = {status:'modified', path:'scripts/a-test.mjs'};
  assert.deepEqual(planAffectedOrdinals({...base, changes:[a]}),
    {selection:'affected', reason:'reviewed-standalone-tests', ordinals:[1,3]});
  assert.deepEqual(planAffectedOrdinals({...base, changes:[{status:'modified', path:'scripts/b-test.mjs'}, a]}),
    {selection:'affected', reason:'reviewed-standalone-tests', ordinals:[1,2,3]});
  for (const change of [
    {status:'deleted', path:a.path},
    {status:'renamed', path:a.path, previousPath:'scripts/old-test.mjs'},
    {status:'modified', path:'scripts/helper.mjs'},
    {status:'modified', path:'scripts/not-registered-test.mjs'},
    {status:'modified', path:' scripts/a-test.mjs'},
    {status:'modified', path:'scripts/../scripts/a-test.mjs'},
    {status:'modified', path:'scripts/a-test.mjs; true'},
  ]) {
    assert.deepEqual(planAffectedOrdinals({...base, changes:[change]}).ordinals,[1,2,3,4]);
    assert.equal(planAffectedOrdinals({...base, changes:[change]}).selection,'full');
  }
  assert.equal(planAffectedOrdinals({...base, changes:[a], manifestSha256:'0'.repeat(64)}).reason,'manifest-mismatch');
  assert.equal(planAffectedOrdinals({...base, changes:[a], reviewedFixtures:{}}).reason,'unreviewed-or-unsafe-file');
  assert.equal(planAffectedOrdinals({...base, changes:[]}).reason,'no-verified-changes');
  const ambiguous = JSON.stringify(['node --test scripts/a-test.mjs','node --test scripts/a-test.mjs scripts/b-test.mjs']);
  assert.deepEqual(planAffectedOrdinals({...base, manifest:ambiguous,
    manifestSha256:createHash('sha256').update(ambiguous).digest('hex'), changes:[a]}),
  {selection:'full',reason:'unregistered-or-ambiguous-command',ordinals:[1,2]});
});

test('shard coverage rejects stale phase and duration without changing ordinal coverage', async () => {
  const {planTestShards, assertPlanCoverage} = await loadPlanner();
  for (const ordinal of [4, 6]) {
    const inWorker = planTestShards(cases, 2);
    const at = inWorker.exclusive.findIndex(entry => entry.ordinal === ordinal);
    const [entry] = inWorker.exclusive.splice(at, 1);
    inWorker.lanes[0].entries.push(entry);
    inWorker.lanes[0].estimatedMs += entry.measuredMs ?? 0;
    assert.throws(() => assertPlanCoverage(cases, inWorker), /phase does not match/);
  }
  const inExclusive = planTestShards(cases, 2);
  const entry = inExclusive.lanes[0].entries.pop();
  inExclusive.lanes[0].estimatedMs -= entry.measuredMs;
  inExclusive.exclusive.push(entry);
  assert.throws(() => assertPlanCoverage(cases, inExclusive), /phase does not match/);

  const duration = planTestShards(cases, 2);
  duration.lanes[0].entries[0].measuredMs += 1;
  duration.lanes[0].estimatedMs += 1;
  assert.throws(() => assertPlanCoverage(cases, duration), /duration does not match/);

  const laneSum = planTestShards(cases, 2);
  laneSum.lanes[0].estimatedMs += 1;
  assert.throws(() => assertPlanCoverage(cases, laneSum), /lane estimate does not match/);
});
