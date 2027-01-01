import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as current from '@tnunamak/gozar/testing';
import * as previous from 'gozar-0.7.6/testing';
import installed from '@tnunamak/gozar/package.json' with { type: 'json' };
import old from 'gozar-0.7.6/package.json' with { type: 'json' };
import { buildQuery, ensureDurableRoute, isPublished, observeRetainedRoute, requireExternalRoute } from '../src/gozar-routes.mjs';
import { addressProblem, addressText, readAddress, openServiceAddress } from '../src/service-address.mjs';
import { reservedPort } from '../src/test-support/port.mjs';
import { fixture } from './gozar-upgrade-fixture.mjs';

async function upgrade(t, mode = 'normal') {
  assert.equal(old.version, '0.7.6');
  assert.notEqual(installed.version, old.version, 'the upgrade must use two different Gozar versions');
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'address-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'records');
  const query = buildQuery({ home, target: '127.0.0.1:' + await reservedPort(), address: 'stable',
    usage: { kind: 'durable', routeId: 'dalan-main' }, ...(mode === 'own' && { origin: 'https://own.invalid' }) });
  const child = fork(new URL('./gozar-upgrade-fixture.mjs', import.meta.url), [path.join(root, 'before'), JSON.stringify(query), mode],
    { env: { HOME: root, PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS } });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const result = await Promise.race([once(child, 'message'), exited.then(() => assert.fail('old version exited before saving the route'))]);
  if (mode === 'kill') child.kill('SIGKILL');
  assert.deepEqual(await exited, mode === 'kill' ? [null, 'SIGKILL'] : [0, null]);
  const [{ saved, store }] = result;
  const now = await fixture(current, query, path.join(root, 'after'), store);
  return { ...now, root, query, saved };
}

async function checkSaved({ gozar, query, saved, root }) {
  const { handle, origin, operationId, consentFactsDigest } = saved;
  assert.ok(isPublished(saved));
  assert.ok(consentFactsDigest && operationId);
  const ref = { home: query.home, handle, origin, operationId };
  const view = await readAddress(gozar, ref);
  assert.equal(view.consentChange, undefined);
  assert.equal(view.hostConfiguration.target.value, query.target);
  assert.equal(view.published, origin);
  assert.equal(view.consentFactsDigest, consentFactsDigest);
  assert.deepEqual(view.handle, handle);
  assert.equal((await observeRetainedRoute(gozar, ref)).view.operationId, operationId);
  if (query.origin) return requireExternalRoute(view, query.origin, query.target);
  const human = { interactive: () => true, show: () => assert.fail('asked again') };
  assert.deepEqual(await openServiceAddress({ home: root }, { gozar, env: {}, human, out() {} }),
    { origin, opened: false, published: true });
  const again = await ensureDurableRoute({ gozar, query, consent: () => assert.fail('asked again') });
  assert.deepEqual(again.handle, handle);
  assert.equal(again.published, origin);
}

for (const mode of ['normal', 'kill', 'own']) {
  test(`Gozar 0.7.6 to current keeps the approved address and listener (${mode})`, async t => {
    await checkSaved(await upgrade(t, mode));
  });
}

test('Gozar 0.7.6 can resume after the new version has used the address', async t => {
  const world = await upgrade(t);
  await checkSaved(world);
  const old = await fixture(previous, world.query, path.join(world.root, 'rollback'), world.store);
  await checkSaved({ ...world, ...old });
});

test('the saved approval cannot move the address to a different port or origin', async t => {
  const world = await upgrade(t);
  const { gozar, query, store } = world;
  const before = fs.readFileSync(store);
  let target;
  do { target = '127.0.0.1:' + await reservedPort(); } while (target === query.target);
  await assert.rejects(gozar.ensureRoute({ ...query, target }), { code: 'route_conflict' });
  await assert.rejects(gozar.ensureRoute({ ...query, origin: 'https://different.invalid' }), { code: 'route_conflict' });
  await checkSaved(world);
  assert.deepEqual(fs.readFileSync(store), before);
});

test('another account at the first start cannot spend or replace the saved approval', async t => {
  const world = await upgrade(t);
  const { store, gozar, query, saved } = world;
  const before = fs.readFileSync(store);
  const away = JSON.stringify({ identity: 'other', entries: {}, version: 1 });
  fs.writeFileSync(store, away);
  const view = await readAddress(gozar, { home: query.home, handle: saved.handle, origin: saved.origin });
  assert.equal(view.state, 'unknown');
  assert.equal(view.verification.failure.reason, 'PROVIDER_OTHER_ACCOUNT');
  assert.equal(view.published, null);
  assert.equal(addressProblem(view, query.target), 'account');
  assert.match(addressText({ state: 'account', origin: saved.origin }, world.root), /Switch back to the account/);
  await assert.rejects(openServiceAddress({ home: world.root }, {
    gozar, env: {}, human: { interactive: () => true, show: () => assert.fail('asked in another account') },
  }), /Switch back to the account/);
  await assert.rejects(gozar.ensureRoute(query), { code: 'provider_unavailable', reason: 'other-account' });
  assert.equal(fs.readFileSync(store, 'utf8'), away);
  fs.writeFileSync(store, before);
  await checkSaved(world);
  assert.deepEqual(fs.readFileSync(store), before);
});

test('a home without an address stays private', async t => {
  const { root, gozar, query, store } = await upgrade(t, 'empty');
  await assert.rejects(openServiceAddress({ home: root }, { gozar, env: {} }), /nothing to open/);
  await assert.rejects(ensureDurableRoute({ gozar, query, consent: async () => false }), { code: 'consent_required' });
  assert.deepEqual((await gozar.listRoutes({ home: query.home, owner: query.owner })).routes, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(store)).entries, {});
});
