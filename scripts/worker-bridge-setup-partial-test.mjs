import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishWorkerRoute } from './worker-bridge-setup.mjs';

const scratch = await mkdtemp(join(tmpdir(), 'worker-bridge-partial-'));
const home = join(scratch, 'worker');
const configDir = join(home, 'config');
const urlFile = join(home, 'resource-url');
const env = { XDG_CONFIG_HOME: join(scratch, 'xdg') };
const unitDir = join(env.XDG_CONFIG_HOME, 'systemd', 'user');
const unit = join(unitDir, 'dot-bridge-fixture.service');
const retained = { home: join(scratch, 'routes'), handle: { kind: 'local' }, custody: 'fixture' };
const gozar = {};

async function verifyFailure(platform, expected, beforeFailure = async () => {}, phase = 'public_verification') {
  const writes = [];
  let observed = false;
  await assert.rejects(publishWorkerRoute({
    o: { home, worker: 'fixture', port: 8901 }, platform, env, gozar,
    url: 'https://worker.example.invalid', secret: 'synthetic',
    urlFile, configDir, log() {},
    readReference: () => retained,
    observeRoute: async (supplied, reference) => {
      assert.equal(supplied, gozar);
      assert.equal(reference, retained);
      observed = true;
      await beforeFailure();
      return { state: 'recorded', view: { published: null } };
    },
    write: (file, text) => writes.push([file, text]),
    consent: () => assert.fail('recorded route should not need provider consent'),
  }), error => {
    assert.deepEqual(error.partialSetup, {
      phase, ...expected, resourceUrlRewritten: false,
    });
    return true;
  });
  assert.equal(observed, true);
  assert.equal(writes.some(([file]) => file === urlFile), false);
}

try {
  await mkdir(configDir, { recursive: true });
  await mkdir(unitDir, { recursive: true });
  await writeFile(unit, 'synthetic service unit');
  await verifyFailure('linux', { homeRetained: true, serviceRetained: true });
  const preparationError = new Error('synthetic route preparation failed');
  await verifyFailure('linux', { homeRetained: true, serviceRetained: true }, async () => { throw preparationError; }, 'route_preparation');
  assert.equal(preparationError.message, 'synthetic route preparation failed');
  await verifyFailure('freebsd', { homeRetained: true, serviceRetained: false });
  await verifyFailure('linux', { homeRetained: false, serviceRetained: false }, async () => {
    await rm(home, { recursive: true });
    await rm(unit);
  });
} finally {
  await rm(scratch, { recursive: true, force: true });
}
console.log('PASS public verification reports measured home and service retention without rewriting the resource URL');
