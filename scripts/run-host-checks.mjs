#!/usr/bin/env node
// Runs the tests that need a real check on this host. The ordinary suite skips them (DALAN_HOST_CHECKS=0 in the hosted shards), so
// without this list a fault in "a worker runs a check on your computer" passes every pull request. Here a skip is a failure.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testRunnerEnv } from './test-runner-env.mjs';

const root = path.resolve(import.meta.dirname, '..');
const files = [
  'workspace-e2e.mjs', 'workspace-http-e2e.mjs', 'check-evidence-test.mjs', 'receipt-repair-test.mjs',
  'check-cancel-await-test.mjs', 'check-skip-e2e.mjs', 'check-skip-reporting-test.mjs', 'host-stop-production-path-test.mjs',
  'npm-question-test.mjs', 'prepared-node-modules-test.mjs', 'regrant-effects-e2e.mjs', 'sandbox-init-identity-test.mjs',
  'sandbox-source-exemption-test.mjs', 'install-gate-test.mjs', 'workspace-disk-test.mjs', 'check-test-paths-test.mjs',
];
const env = { ...testRunnerEnv(root), DALAN_HOST_CHECKS: '1', DOT_BRIDGE_ALLOW_SHARED_NET_INSTALL: '1' };
// The tests make their folders in it, as with the other runners; a new computer does not have it.
fs.mkdirSync(path.join(os.homedir(), '.tmp'), { recursive: true, mode: 0o700 });
const failed = [];
for (const file of files) {
  const started = Date.now();
  const run = spawnSync(process.execPath, [path.join('scripts', file)], { cwd: root, env, encoding: 'utf8', timeout: 240_000, maxBuffer: 64 * 1024 ** 2 });
  const result = run.status === 0 ? 'PASS' : run.status === 77 ? 'SKIPPED' : 'FAIL';
  console.log(`${result} ${file} (${Math.round((Date.now() - started) / 1000)} s)`);
  if (result === 'PASS') continue;
  failed.push(file);
  console.log(`${run.stdout ?? ''}\n${run.stderr ?? ''}\n${run.error?.message ?? ''}`.slice(-8000));
}
if (failed.length) { console.error(`Host checks failed or were skipped: ${failed.join(', ')}`); process.exitCode = 1; }
