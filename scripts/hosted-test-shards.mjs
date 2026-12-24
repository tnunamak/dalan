import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// A GitHub-hosted runner has 4 vCPUs; one shared and two private lanes leave
// room for other PRs and for timing-sensitive tests.
export const HOSTED_RUNNERS = 5;
export const HOSTED_LOOPBACK_LANES = 2;

// Ordinals are addresses in the exact checked-out manifest, never the
// identity of a reviewed command or its persistent hosted assignment.
export function reviewedCommands(commands, policy) {
  assert(new Set(commands).size === commands.length, 'duplicate manifest command');
  const names = new Set(commands);
  const reviewed = new Map();
  for (const network of ['host','local','loopback']) {
    assert(Array.isArray(policy[network]), 'isolation policy requires command arrays');
    for (const command of policy[network]) {
      assert(names.has(command), 'isolation policy contains a removed or renamed command');
      assert(!reviewed.has(command), 'isolation policy repeats a command');
      reviewed.set(command, network);
    }
  }
  return reviewed;
}

const stableBin = (command, count) =>
  createHash('sha256').update(command).digest().readUInt32BE(0) % count;

// The recorded assignment preserves the passing baseline. Unrecorded
// commands get a deterministic compatible bin; adding another command cannot
// change that choice. The exact manifest digest still binds execution.
export function planHostedTestRunners(manifest, historicalSeconds, policy,
  {runners = HOSTED_RUNNERS, loopbackLanes = HOSTED_LOOPBACK_LANES, assignment} = {}) {
  const commands = JSON.parse(manifest);
  assert(Array.isArray(commands) && commands.length > 0 &&
    commands.every(command => typeof command === 'string' && command.trim()),
  'test manifest must contain commands');
  assert(Number.isInteger(runners) && runners > 0, 'invalid hosted runner count');
  assert(Number.isInteger(loopbackLanes) && loopbackLanes > 0, 'invalid loopback lane count');
  const manifestSha256 = createHash('sha256').update(manifest).digest('hex');
  assert.equal(policy.manifest_sha256, manifestSha256, 'isolation policy does not match the test manifest');
  const reviewed = reviewedCommands(commands, policy);
  assert(assignment?.commands && typeof assignment.commands === 'object' && !Array.isArray(assignment.commands),
    'recorded hosted assignment is required');
  const recordedNames = JSON.stringify(Object.keys(assignment.commands),null,2) + '\n';
  assert.equal(createHash('sha256').update(recordedNames).digest('hex'),assignment.manifest_sha256,
    'recorded hosted assignment does not match its command list');
  const names = new Set(commands);
  const placements = new Map();
  for (const [command, location] of Object.entries(assignment.commands)) {
    assert(names.has(command), 'hosted assignment contains a removed or renamed command: ' + command);
    assert(Array.isArray(location) && location.length === 2, 'invalid hosted assignment');
    const [shard, lane] = location;
    assert(Number.isInteger(shard) && shard >= 1 && shard <= runners &&
      (lane === 'serial' || Number.isInteger(lane) && lane >= 0 && lane <= loopbackLanes),
      'invalid hosted assignment location');
    const network = reviewed.get(command);
    assert(lane === 'serial' ? !network : lane === 0 ? ['host','local'].includes(network) : network === 'loopback',
      'hosted assignment does not match reviewed isolation: ' + command);
    placements.set(command, location);
  }

  const seconds = command => {
    const value = Object.hasOwn(historicalSeconds, command) ? historicalSeconds[command] : 3;
    assert(Number.isFinite(value) && value > 0, 'invalid historical timing');
    return value;
  };
  const plans = Array.from({length:runners}, (_, index) => ({
    shard:index + 1,
    lanes:[{network:'host',seconds:0,ordinals:[]},
      ...Array.from({length:loopbackLanes}, () => ({network:'loopback',seconds:0,ordinals:[]}))],
    serial:{seconds:0,ordinals:[]},
  }));
  const ordinal = new Map(commands.map((command,index) => [command,index+1]));
  const ordered = [...placements.keys(), ...commands.filter(command => !placements.has(command)).sort()];
  for (const command of ordered) {
    const network = reviewed.get(command);
    const recorded = placements.get(command);
    const bin = stableBin(command, network === 'loopback' ? runners * loopbackLanes : runners);
    const [shard, lane] = recorded ?? (network === 'loopback'
      ? [Math.floor(bin / loopbackLanes) + 1, bin % loopbackLanes + 1]
      : [bin + 1, network ? 0 : 'serial']);
    const plan = plans[shard - 1];
    const target = lane === 'serial' ? plan.serial : plan.lanes[lane];
    target.seconds += seconds(command);
    target.ordinals.push(ordinal.get(command));
  }
  const finish = plan => Math.max(0,...plan.lanes.map(lane => lane.seconds)) + plan.serial.seconds;
  assertHostedCoverage(commands, plans);
  const include = plans.filter(plan => plan.lanes.some(lane => lane.ordinals.length) || plan.serial.ordinals.length)
    .map(plan => ({
      shard:plan.shard,
      estimated_seconds:Math.round(finish(plan)),
      plan:JSON.stringify({
        lanes:plan.lanes.filter(lane => lane.ordinals.length).map(({network,ordinals}) => ({network,ordinals})),
        serial:plan.serial.ordinals,
      }),
    }));
  return {manifestSha256, matrix:{include}};
}

export function assertHostedCoverage(commands, plans) {
  const coverage = plans.flatMap(plan => [...plan.lanes.flatMap(lane => lane.ordinals), ...plan.serial.ordinals])
    .sort((a,b) => a-b);
  assert(coverage.length === commands.length && coverage.every((ordinal,index) => ordinal === index+1),
    'each test segment must appear in exactly one hosted lane');
}

if (import.meta.main) {
  const readFixture = name => readFileSync(new URL(name, import.meta.url), 'utf8');
  const {manifestSha256,matrix} = planHostedTestRunners(readFixture('./test-segments.json'),
    JSON.parse(readFixture('./test-hosted-timings.json')),
    JSON.parse(readFixture('./test-qualification-policy.json')),
    {assignment:JSON.parse(readFixture('./test-hosted-assignment.json'))});
  console.log('manifest_sha256=' + manifestSha256);
  console.log('matrix=' + JSON.stringify(matrix));
}
