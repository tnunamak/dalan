import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { runEvidencePlan } from '../src/integrator.mjs';

const scratch = path.join(os.homedir(), '.tmp', 'dalan-integrator');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });

async function captureRunnerEnv() {
  const checkout = fs.mkdtempSync(path.join(scratch, 'runner-env-'));
  assert.equal(childProcess.spawnSync('git', ['init', '-q', checkout]).status, 0);
  let childEnv;
  const original = childProcess.spawn;
  childProcess.spawn = (_file, _args, options) => {
    childEnv = options.env;
    throw new Error('capture runner environment');
  };
  syncBuiltinESMExports();
  try {
    await runEvidencePlan({ schema_version: 1, checks: [{
      id: 'env', argv: ['/usr/bin/true'], issuer: 'owner', trust_profile: 'bridge_verified',
    }] }, checkout);
    return childEnv;
  } finally {
    childProcess.spawn = original;
    syncBuiltinESMExports();
    fs.rmSync(checkout, { recursive: true, force: true });
  }
}

test('integrator checks run with production behavior under a test caller', async () => {
  const before = process.env.NODE_ENV, beforeSuffix = process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
  process.env.NODE_ENV = 'test';
  process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = 'suite-fixture';
  try {
    assert.equal((await captureRunnerEnv()).NODE_ENV, 'production');
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
    if (beforeSuffix === undefined) delete process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
    else process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = beforeSuffix;
  }
});

test('integrator checks do not inherit the suite host-unit suffix', async () => {
  const beforeMode = process.env.NODE_ENV, beforeSuffix = process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
  process.env.NODE_ENV = 'test';
  process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = 'suite-fixture';
  try {
    assert.equal((await captureRunnerEnv()).DALAN_HOST_CHECK_UNIT_SUFFIX, undefined);
  } finally {
    if (beforeMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = beforeMode;
    if (beforeSuffix === undefined) delete process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
    else process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = beforeSuffix;
  }
});
