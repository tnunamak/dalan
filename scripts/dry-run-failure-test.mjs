#!/usr/bin/env node
// Dry-run failures must name the phase and a closed child failure category, and must never
// carry subprocess output (which can contain a secret) onto the FAIL line.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  childFailure,
  childFailureCategory,
  executeDryRun,
  formatDryRunFailure,
  main,
} from './live-trial/dry-run.mjs';

const SENTINEL = 'sentinel-subprocess-output';
const SECRET = 'fake-secret-value';

test('child failure categories come only from spawnSync result fields', () => {
  const noisy = { stdout: `${SENTINEL} ${SECRET}`, stderr: `${SECRET} ${SENTINEL}` };
  assert.equal(childFailureCategory({ ...noisy, error: { code: 'ETIMEDOUT' }, status: null, signal: 'SIGTERM' }), 'timeout');
  assert.equal(childFailureCategory({ ...noisy, error: { code: 'ENOBUFS' }, status: null, signal: null }), 'output-too-large');
  assert.equal(childFailureCategory({ ...noisy, error: { code: 'ENOENT' }, status: null, signal: null }), 'spawn-ENOENT');
  assert.equal(childFailureCategory({ ...noisy, error: { code: 'not a code!' }, status: null, signal: null }), 'spawn-error');
  assert.equal(childFailureCategory({ ...noisy, error: null, status: null, signal: 'SIGKILL' }), 'signal-SIGKILL');
  assert.equal(childFailureCategory({ ...noisy, error: null, status: null, signal: 'SIGTERM' }), 'signal-SIGTERM');
  assert.equal(childFailureCategory({ ...noisy, error: null, status: 3, signal: null }), 'exit-3');
  assert.equal(childFailureCategory({ ...noisy, error: null, status: 0, signal: null }), 'internal');
});

test('a real spawnSync timeout categorizes as timeout', () => {
  const result = spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeout: 300 });
  assert.equal(result.error?.code, 'ETIMEDOUT');
  assert.equal(childFailureCategory(result), 'timeout');
});

test('a child stopped by an outside SIGTERM categorizes as signal-SIGTERM', () => {
  const result = spawnSync(process.execPath, ['-e', "process.kill(process.pid, 'SIGTERM')"], { timeout: 10000 });
  assert.equal(result.signal, 'SIGTERM');
  assert.equal(result.error, undefined);
  assert.equal(childFailureCategory(result), 'signal-SIGTERM');
});

test('FAIL line names phase and category and omits sentinel and secret', () => {
  const result = { error: null, status: 2, signal: null, stdout: SENTINEL, stderr: SECRET };
  const line = formatDryRunFailure('public exposure', childFailure(result, 'check-public'));
  assert.equal(line, 'FAIL dry-run phase=public-exposure category=exit-2 child=check-public');
  assert.ok(!line.includes(SENTINEL) && !line.includes(SECRET));
  // Non-child failures are closed categories too, never the error message.
  assert.equal(formatDryRunFailure('jobs', new assert.AssertionError({ message: `${SENTINEL} ${SECRET}` })),
    'FAIL dry-run phase=jobs category=assertion');
  assert.equal(formatDryRunFailure('wait', new Error(`${SENTINEL} ${SECRET}`)),
    'FAIL dry-run phase=wait category=internal');
  assert.equal(formatDryRunFailure('setup', Object.assign(new Error(SECRET), { dryRunCategory: SENTINEL })),
    'FAIL dry-run phase=setup category=internal');
});

test('cleanup failure does not mask the original phase and category', async () => {
  const lines = [];
  let exitCode = 0;
  await executeDryRun({
    getPhase: () => 'jobs',
    body: async () => { throw childFailure({ error: null, status: 2, signal: null, stdout: SENTINEL, stderr: SECRET }, 'job'); },
    cleanup: async () => { throw new Error(`${SENTINEL} ${SECRET}`); },
    logError: line => lines.push(line),
    setExitCode: code => { exitCode = code; },
  });
  assert.deepEqual(lines, [
    'FAIL dry-run phase=jobs category=exit-2 child=job',
    'cleanup_after_failure: category=internal',
  ]);
  assert.equal(exitCode, 1);
  assert.ok(!lines.join('\n').includes(SENTINEL) && !lines.join('\n').includes(SECRET));
});

test('a cleanup-only failure reports phase=cleanup', async () => {
  const lines = [];
  let exitCode = 0;
  await executeDryRun({
    getPhase: () => 'teardown',
    body: async () => {},
    cleanup: async () => { assert.ok(false, `${SENTINEL} ${SECRET}`); },
    logError: line => lines.push(line),
    setExitCode: code => { exitCode = code; },
  });
  assert.deepEqual(lines, ['FAIL dry-run phase=cleanup category=assertion']);
  assert.equal(exitCode, 1);
});

test('main reports the real phase for a failing setup child, with no subprocess output', async () => {
  const lines = [];
  let exitCode = 0;
  let calls = 0;
  const runScript = () => {
    calls++;
    if (calls === 1) {
      return { error: null, status: 1, signal: null, stdout: SENTINEL, stderr: `unknown option --reveal-resource-url ${SECRET}` };
    }
    return { error: null, status: 7, signal: null, stdout: `${SENTINEL} ${SECRET}`, stderr: SECRET };
  };
  const originalLog = console.log;
  console.log = () => {};
  try {
    await main({ runScript, logError: line => lines.push(line), setExitCode: code => { exitCode = code; } });
  } finally {
    console.log = originalLog;
  }
  assert.deepEqual(lines, ['FAIL dry-run phase=setup category=exit-7 child=setup']);
  assert.equal(exitCode, 1);
  assert.ok(!lines.join('\n').includes(SENTINEL) && !lines.join('\n').includes(SECRET));
});

test('a run through a symlinked path still runs the dry run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-run-link-'));
  try {
    const link = path.join(dir, 'dry-run.mjs');
    fs.symlinkSync(fileURLToPath(new URL('./live-trial/dry-run.mjs', import.meta.url)), link);
    const result = spawnSync(process.execPath, [link], { encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(result.status, 0, `dry run through a symlink failed: status=${result.status} signal=${result.signal}`);
    assert.match(result.stdout, /^dry-run: all checks passed$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
