#!/usr/bin/env node
// Run one hosted runner's planned test lanes at once, then its unreviewed segments alone.
//   node scripts/hosted-test-lanes.mjs --plan JSON --manifest-sha256 SHA
// Each lane is an ordinary `test-segments.mjs --ordinals` run in its own clean
// checkout at the same commit, with its own suite HOME and TMPDIR. Loopback lanes
// also get private network and PID namespaces. This is the reviewed isolation of
// docs/test-suite-isolation.md, applied on one runner.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
assert(args.length === 4 && args[0] === '--plan' && args[2] === '--manifest-sha256',
  'use --plan JSON --manifest-sha256 SHA');
const plan = JSON.parse(args[1]);
const manifestSha256 = args[3];
const manifest = await readFile(path.join(root, 'scripts/test-segments.json'), 'utf8');
assert.equal(createHash('sha256').update(manifest).digest('hex'), manifestSha256, 'lane manifest mismatch');
assert(Array.isArray(plan.lanes) && Array.isArray(plan.serial), 'invalid hosted lane plan');
for (const lane of plan.lanes) {
  assert(['host', 'loopback'].includes(lane.network) && Array.isArray(lane.ordinals) && lane.ordinals.length,
    'invalid hosted lane');
}
assert(plan.lanes.filter(lane => lane.network === 'host').length <= 1, 'a runner has at most one shared-network lane');

const children = new Set();
let interrupted = null;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    interrupted ??= signal;
    for (const child of children) child.kill(signal);
  });
}

const run = (command, argv, options) => new Promise((resolve, reject) => {
  const child = spawn(command, argv, options);
  children.add(child);
  if (interrupted) child.kill(interrupted);
  child.once('error', reject);
  child.once('close', (code, signal) => { children.delete(child); resolve({code, signal}); });
});

// /proc/stat CPU totals show how busy the runner was while the lanes ran.
const cpuTimes = () => {
  const [, ...fields] = readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).map(Number);
  return {idle: fields[3] + fields[4], total: fields.reduce((sum, value) => sum + value, 0)};
};

const commit = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();
// Prepared dependency caches refuse a checkout below a directory other users can
// write, such as the runner's shared temp directory. Use the private home scratch.
const homeScratch = path.join(os.homedir(), '.tmp');
await mkdir(homeScratch, {recursive: true, mode: 0o700});
const scratch = await mkdtemp(path.join(homeScratch, 'lanes-'));
const lanes = plan.lanes.map((lane, index) => ({...lane, name: `lane-${index + 1}-${lane.network}`,
  checkout: path.join(scratch, String(index + 1)), log: path.join(scratch, `lane-${index + 1}.log`)}));

// Stage a clean checkout per lane at the tested commit, with its own dependencies.
for (const lane of lanes) {
  execFileSync('git', ['worktree', 'add', '--quiet', '--detach', lane.checkout, commit], {cwd: root, stdio: 'inherit'});
}
const installs = await Promise.all(lanes.map(lane => run('npm',
  ['ci', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error'], {cwd: lane.checkout, stdio: 'inherit'})));
assert(installs.every(result => result.code === 0), 'lane dependency install failed');

const segmentArgs = ordinals => ['scripts/test-segments.mjs', '--ordinals', ordinals.join(','),
  '--manifest-sha256', manifestSha256];
const started = performance.now();
const cpuBefore = cpuTimes();
const results = await Promise.all(lanes.map(async lane => {
  const file = await open(lane.log, 'wx', 0o600);
  try {
    const argv = segmentArgs(lane.ordinals);
    const [command, commandArgs] = lane.network === 'loopback'
      ? ['/usr/bin/bwrap', ['--dev-bind', '/', '/', '--unshare-net', '--unshare-pid', '--proc', '/proc',
        '--die-with-parent', '--', process.execPath, ...argv]]
      : [process.execPath, argv];
    // Intentional process failures are covered by their exit and log receipts.
    // Core dumps are unrelated to the tests and can fill the runner disk.
    const result = await run('/bin/sh', ['-c', 'ulimit -c 0 && exec "$@"', lane.name, command, ...commandArgs],
      {cwd: lane.checkout, env: process.env, stdio: ['ignore', file.fd, file.fd]});
    return {...lane, ...result, seconds: (performance.now() - started) / 1000};
  } finally { await file.close(); }
}));
const cpuAfter = cpuTimes();
const busy = 1 - (cpuAfter.idle - cpuBefore.idle) / Math.max(1, cpuAfter.total - cpuBefore.total);

// A lane's exit status is not enough: require one PASS or SKIP line for each assigned
// ordinal, and none for any other ordinal, so a lane that ran less than its plan fails.
const total = JSON.parse(manifest).length;
const missingReceipts = (log, ordinals) => {
  const seen = [...log.matchAll(new RegExp(`^=== SEGMENT (\\d+)/${total}: (?:PASS|SKIP)`, 'gm'))].map(match => Number(match[1]));
  const wanted = [...ordinals].sort((a, b) => a - b);
  return JSON.stringify([...seen].sort((a, b) => a - b)) === JSON.stringify(wanted) ? null
    : `expected receipts for ${wanted.length} segments, found ${seen.length}`;
};
const failed = [];
for (const lane of results) {
  const log = await readFile(lane.log, 'utf8');
  console.log(`::group::${lane.name}: ${lane.ordinals.length} segments, exit ${lane.signal ?? lane.code}, ${lane.seconds.toFixed(1)}s`);
  process.stdout.write(log);
  console.log('::endgroup::');
  const receipts = lane.code === 0 && !lane.signal ? missingReceipts(log, lane.ordinals) : null;
  if (lane.code !== 0 || lane.signal || receipts) failed.push(`${lane.name}${receipts ? ` (${receipts})` : ''}`);
}
console.log(`LANES: ${results.length} lanes in ${((performance.now() - started) / 1000).toFixed(1)}s, ` +
  `runner CPU ${(busy * 100).toFixed(0)}% busy across ${os.availableParallelism()} CPUs`);

// A lane stopped by a signal may not have stopped its own descendants. Do not start
// the unreviewed phase, which must run with nothing else running.
const signalled = results.filter(lane => lane.signal).map(lane => lane.name);
if (plan.serial.length && signalled.length) {
  failed.push(`unreviewed segments not run after ${signalled.join(', ')} ended by signal`);
} else if (plan.serial.length && !interrupted) {
  console.log(`\nUNREVIEWED SEGMENTS: ${plan.serial.length}, run with no other lane`);
  const log = path.join(scratch, 'unreviewed.log');
  const file = await open(log, 'wx', 0o600);
  let serial;
  try {
    serial = await run(process.execPath, segmentArgs(plan.serial), {cwd: root, env: process.env, stdio: ['ignore', file.fd, file.fd]});
  } finally { await file.close(); }
  const text = await readFile(log, 'utf8');
  process.stdout.write(text);
  const receipts = serial.code === 0 && !serial.signal ? missingReceipts(text, plan.serial) : null;
  if (serial.code !== 0 || serial.signal || receipts) failed.push(`unreviewed segments${receipts ? ` (${receipts})` : ''}`);
}

// Lane checkouts are disposable; the runner is discarded after the job.
for (const lane of lanes) {
  try { execFileSync('git', ['worktree', 'remove', '--force', lane.checkout], {cwd: root, stdio: 'ignore'}); } catch {}
}
if (failed.length) {
  console.error(`FAILED: ${failed.join(', ')}. Open the lane's log group above for its FAIL lines.`);
  process.exitCode = 1;
}
if (interrupted) process.exitCode = 1;
