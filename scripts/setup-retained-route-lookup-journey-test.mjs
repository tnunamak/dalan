import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishWorkerRoute } from './worker-bridge-setup.mjs';

test('a lost retained-route lookup leaves previous setup intact and can be retried', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-retained-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'worker'), configDir = path.join(home, 'config');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const handle = { kind: 'durable', id: 'fixture', generation: 4 };
  const operationId = 'retained-operation';
  const reference = path.join(configDir, 'route-reference.json');
  const urlFile = path.join(home, 'resource-url');
  const ref = { home: path.join(dir, 'gozar'), custody: path.join(dir, 'custody'), handle, operationId };
  fs.writeFileSync(reference, JSON.stringify(ref), { mode: 0o600 });
  fs.writeFileSync(urlFile, 'previous-value\n', { mode: 0o600 });
  const url = 'https://worker.invalid';
  let status = 'failed', identity = operationId, lookups = 0;
  const forbidden = () => assert.fail('a retry must not change retained route ownership');
  const gozar = {
    routeStatus: async () => {
      lookups++;
      return {
        handle, operationId: identity, state: status === 'failed' ? 'declined' : 'usable',
        origin: url, published: status === 'failed' ? null : url, verification: { status },
      };
    },
    ensureRoute: forbidden, catalogRoutes: forbidden, listRoutes: forbidden,
    releaseRoute: forbidden, deleteRoute: forbidden,
  };
  const args = { o: { home, repo: dir, worker: 'fixture', port: 8888 },
    env: {}, url, secret: 'synthetic-value', urlFile, configDir, log: () => {}, gozar };
  const snapshot = () => [fs.readFileSync(reference, 'utf8'), fs.readFileSync(urlFile, 'utf8')];
  const before = snapshot();
  await assert.rejects(publishWorkerRoute(args), error => error.partialSetup?.phase === 'public_verification');
  assert.deepEqual(snapshot(), before);
  const lost = Object.assign(new Error('fixture transport loss'), { code: 'ECONNRESET' });
  await assert.rejects(publishWorkerRoute({ ...args, observeRoute: async (_g, seen) => {
    assert.deepEqual(seen, ref);
    throw lost;
  } }), error => {
    assert.equal(error.cause, lost);
    assert.equal(error.code, 'ECONNRESET');
    assert.equal(error.partialSetup?.phase, 'retained_lookup');
    assert.equal(error.partialSetup?.resourceUrlRewritten, false);
    assert.match(error.message, /could not confirm the retained route.*Retry/i);
    return true;
  });
  assert.deepEqual(snapshot(), before);
  status = 'verified';
  identity = 'different-operation';
  await assert.rejects(publishWorkerRoute(args), { code: 'route_conflict' });
  assert.deepEqual(snapshot(), before);
  identity = operationId;
  await publishWorkerRoute(args);
  assert.equal(lookups, 3);
  assert.equal(fs.readFileSync(reference, 'utf8'), before[0]);
  assert.equal(fs.readFileSync(urlFile, 'utf8'), url + '/synthetic-value/mcp\n');
});
