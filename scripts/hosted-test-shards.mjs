import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// A GitHub-hosted runner has 4 vCPUs. Each runner runs one shared-network lane
// and `loopbackLanes` private-network lanes at once, then its `alone` and
// unreviewed segments. The account runs about 20 jobs at once; nine short jobs
// hold fewer machine minutes per run than the five long ones before them. Four
// lanes per runner kept the CPUs 78-83% busy on the slowest runners, and
// timing-sensitive tests failed there; three lanes leave headroom.
export const HOSTED_RUNNERS = 9;
export const HOSTED_LOOPBACK_LANES = 2;

// `head` holds the seconds that each bin already has before its first ordinal.
const balance = (ordinals, seconds, head) => {
  const lanes = head.map(() => ({seconds: 0, ordinals: []}));
  for (const ordinal of [...ordinals].sort((a, b) => seconds(b) - seconds(a) || a - b)) {
    const lane = lanes.reduce((lightest, current, index) =>
      current.seconds + head[index] < lightest.seconds + head[lanes.indexOf(lightest)] ? current : lightest);
    lane.seconds += seconds(ordinal);
    lane.ordinals.push(ordinal);
  }
  for (const lane of lanes) lane.ordinals.sort((a, b) => a - b);
  return lanes;
};

// Assign every manifest ordinal exactly once. The reviewed isolation policy
// decides which segments may share a runner with other segments:
// host and local segments share the runner's network in one lane, loopback
// segments get private network and PID namespaces. Segments in the `alone` class
// measure time, and unreviewed segments are not known to be safe beside others:
// both run after the lanes, with nothing else running.
export function planHostedTestRunners(manifest, historicalSeconds, policy,
  {runners = HOSTED_RUNNERS, loopbackLanes = HOSTED_LOOPBACK_LANES} = {}) {
  const commands = JSON.parse(manifest);
  assert(Array.isArray(commands) && commands.length > 0 &&
    commands.every(command => typeof command === 'string' && command.trim()),
  'test manifest must contain commands');
  assert(Number.isInteger(runners) && runners > 0, 'invalid hosted runner count');
  assert(Number.isInteger(loopbackLanes) && loopbackLanes > 0, 'invalid loopback lane count');
  const manifestSha256 = createHash('sha256').update(manifest).digest('hex');
  const positions = new Map(commands.map((command, index) => [command, index + 1]));
  assert.equal(positions.size, commands.length, 'the test manifest repeats a command');
  const seconds = ordinal => {
    const command = commands[ordinal - 1];
    const value = Object.hasOwn(historicalSeconds, command) ? historicalSeconds[command] : 3;
    assert(Number.isFinite(value) && value > 0, 'invalid historical timing');
    return value;
  };
  const reviewed = new Map();
  for (const network of ['host', 'local', 'loopback', 'alone']) {
    for (const command of policy[network] ?? []) {
      const ordinal = positions.get(command);
      assert(ordinal, `isolation policy names a command that is not in the manifest: ${command}`);
      assert(!reviewed.has(ordinal), `isolation policy repeats a command: ${command}`);
      reviewed.set(ordinal, network);
    }
  }
  const all = commands.map((_, index) => index + 1);
  // A runner with much `alone` work gets shorter lanes, so all runners finish together.
  const alone = balance(all.filter(o => reviewed.get(o) === 'alone'), seconds, Array(runners).fill(0));
  const head = alone.map(lane => lane.seconds);
  const shared = balance(all.filter(o => ['host', 'local'].includes(reviewed.get(o))), seconds, head);
  const loopback = balance(all.filter(o => reviewed.get(o) === 'loopback'), seconds,
    Array.from({length: runners * loopbackLanes}, (_, index) => head[Math.floor(index / loopbackLanes)]));
  const plans = Array.from({length: runners}, (_, index) => ({
    shard: index + 1,
    lanes: [
      {network: 'host', ...shared[index]},
      ...loopback.slice(index * loopbackLanes, (index + 1) * loopbackLanes)
        .map(lane => ({network: 'loopback', ...lane})),
    ].filter(lane => lane.ordinals.length),
    serial: {seconds: alone[index].seconds, ordinals: [...alone[index].ordinals]},
  }));
  // The unreviewed phase follows the lanes, so give it to the runner that
  // would otherwise finish first.
  const finish = plan => Math.max(0, ...plan.lanes.map(lane => lane.seconds)) + plan.serial.seconds;
  for (const ordinal of all.filter(o => !reviewed.has(o)).sort((a, b) => seconds(b) - seconds(a) || a - b)) {
    const plan = plans.reduce((first, current) => finish(current) < finish(first) ? current : first);
    plan.serial.seconds += seconds(ordinal);
    plan.serial.ordinals.push(ordinal);
  }
  const coverage = plans.flatMap(plan => [...plan.lanes.flatMap(lane => lane.ordinals), ...plan.serial.ordinals])
    .sort((a, b) => a - b);
  assert(coverage.length === commands.length && coverage.every((ordinal, index) => ordinal === index + 1),
    'each test segment must appear in exactly one hosted lane');
  const include = plans.filter(plan => plan.lanes.length || plan.serial.ordinals.length).map(plan => ({
    shard: plan.shard,
    estimated_seconds: Math.round(finish(plan)),
    plan: JSON.stringify({
      lanes: plan.lanes.map(({network, ordinals}) => ({network, ordinals})),
      serial: plan.serial.ordinals.sort((a, b) => a - b),
    }),
  }));
  return {manifestSha256, matrix: {include}};
}

if (import.meta.main) {
  const readFixture = name => readFileSync(new URL(name, import.meta.url), 'utf8');
  const {manifestSha256, matrix} = planHostedTestRunners(readFixture('./test-segments.json'),
    JSON.parse(readFixture('./test-hosted-timings.json')),
    JSON.parse(readFixture('./test-qualification-policy.json')));
  console.log('manifest_sha256=' + manifestSha256);
  console.log('matrix=' + JSON.stringify(matrix));
}
