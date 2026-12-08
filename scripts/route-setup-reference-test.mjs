import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { cancelRouteSetup, runRouteSetup } from '../src/route-setup.mjs';
import { OWNER } from '../src/gozar-routes.mjs';

function fixture(t, saved = {}) {
  const root = fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP ?? os.tmpdir(), 'route-setup-refs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'route-home'), providerId = 'fixture';
  const configDir = path.join(root, 'dalan', 'route-setup');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(JSON.stringify([home, providerId])).digest('hex');
  const file = path.join(configDir, key + '.json');
  const ref = { home, owner: OWNER, providerId, operationId: 'fixture-operation' };
  const options = { home, env: { XDG_CONFIG_HOME: root }, say() {}, ask: async () => 'yes' };
  const candidate = { providerId, setup: { state: 'needs_setup', actions: [{ id: 'init' }] }, configuration: { revision: 2 } };
  fs.writeFileSync(file, JSON.stringify({ ...ref, ...saved }), { mode: 0o600 });
  const view = state => ({ operationId: ref.operationId, scope: { providerId }, revision: 2, state,
    resources: [], nextAction: null, evidence: { known: true, value: { summary: 'fixture' } } });
  return {
    file, ref, view,
    run: gozar => runRouteSetup({ ...options, candidate, gozar }),
    cancel: (gozar, ask = options.ask) => cancelRouteSetup({ ...options, ask, gozar, operationId: ref.operationId }),
  };
}

test('a previously linked reference is synced before starting setup', async t => {
  const { run, view } = fixture(t);
  const fsync = t.mock.method(fs, 'fsyncSync');
  assert.equal(await run({
    async readSetupOperation() { throw Object.assign(new Error('not started yet'), { code: 'route_not_found' }); },
    async runSetupAction() {
      assert.equal(fsync.mock.callCount(), 1);
      return view('complete');
    },
  }), true);
});

test('an unversioned reference forwards only its established scope fields', async t => {
  const { run, ref, view } = fixture(t, { includeBrowserHandoff: true, draftId: 'not part of this reference' });
  assert.equal(await run({ async readSetupOperation(received) {
    assert.deepEqual(received, ref);
    return view('complete');
  } }), true);
});

test('a referenced operation must come from a private regular file', async t => {
  const { file, run } = fixture(t);
  const gozar = { async readSetupOperation() { assert.fail('unsafe reference reached the provider'); } };
  fs.chmodSync(file, 0o644);
  await assert.rejects(run(gozar), /Invalid Gozar setup reference/);
  fs.chmodSync(file, 0o600);
  const target = file + '.target';
  fs.renameSync(file, target);
  fs.symlinkSync(target, file);
  await assert.rejects(run(gozar), /Invalid Gozar setup reference/);
});

test('an unsupported saved reference version is rejected', async t => {
  const { run } = fixture(t, { version: 2 });
  await assert.rejects(run({ async readSetupOperation() {
    assert.fail('unsupported reference reached the provider');
  } }), /Invalid Gozar setup reference/);
});

test('JSON null reports an invalid reference', async t => {
  const { file, run } = fixture(t);
  fs.writeFileSync(file, 'null');
  await assert.rejects(run({}), /Invalid Gozar setup reference/);
});

test('nonterminal cancellation keeps the recovery reference', async t => {
  const { cancel, file, view } = fixture(t);
  assert.equal(await cancel({ async cancelSetupOperation() { return view('reconciling'); } }), false);
  assert.ok(fs.existsSync(file));
});

test('concurrent confirmed cancellations both report settled', async t => {
  const { cancel, file, view } = fixture(t);
  const both = Promise.withResolvers();
  let entered = 0;
  const gozar = { async cancelSetupOperation() {
    if (++entered === 2) both.resolve();
    await both.promise;
    return view('cancelled');
  } };
  assert.deepEqual(await Promise.all([cancel(gozar), cancel(gozar)]), [true, true]);
  assert.ok(!fs.existsSync(file));
});
