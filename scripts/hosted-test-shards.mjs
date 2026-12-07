import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function planHostedTestShards(manifest, historicalSeconds, shardCount = 16) {
  const commands = JSON.parse(manifest);
  assert(Array.isArray(commands) && commands.length > 0 &&
    commands.every(command => typeof command === 'string' && command.trim()),
  'test manifest must contain commands');
  assert(Number.isInteger(shardCount) && shardCount > 0, 'invalid test shard count');
  const jobs = commands.map((command, index) => ({
    ordinal: index + 1,
    seconds: Object.hasOwn(historicalSeconds, command) ? historicalSeconds[command] : 3,
  }));
  assert(jobs.every(({seconds}) => Number.isFinite(seconds) && seconds > 0), 'invalid historical timing');
  const lanes = Array.from({length: Math.min(shardCount, jobs.length)}, (_, index) =>
    ({shard: index + 1, seconds: 0, ordinals: []}));
  jobs.sort((left, right) => right.seconds - left.seconds || left.ordinal - right.ordinal);
  for (const job of jobs) {
    const lane = lanes.reduce((lightest, current) => current.seconds < lightest.seconds ? current : lightest);
    lane.seconds += job.seconds;
    lane.ordinals.push(job.ordinal);
  }
  const coverage = lanes.flatMap(lane => lane.ordinals).sort((left, right) => left - right);
  assert(coverage.length === commands.length && coverage.every((ordinal, index) => ordinal === index + 1),
    'each test segment must appear in exactly one hosted shard');
  const include = lanes.map(({shard, ordinals}) => ({
    shard,
    ordinals: ordinals.sort((left, right) => left - right).join(','),
  }));
  return {
    manifestSha256: createHash('sha256').update(manifest).digest('hex'),
    matrix: {include},
  };
}

if (import.meta.main) {
  const readFixture = name => readFileSync(new URL(name, import.meta.url), 'utf8');
  const {manifestSha256, matrix} = planHostedTestShards(readFixture('./test-segments.json'),
    JSON.parse(readFixture('./test-hosted-timings.json')));
  console.log('manifest_sha256=' + manifestSha256);
  console.log('matrix=' + JSON.stringify(matrix));
}
