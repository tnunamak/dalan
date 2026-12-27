// The lasting address of a service, with the real Gozar package and its own test provider. The first state is saved by Gozar 0.7.2,
// the version that Dalan had until 0.9.134.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as current from '@tnunamak/gozar/testing';
import { buildQuery, approvalFor, ensureDurableRoute } from './gozar-routes.mjs';
import { closedAddressText, isClosedAddress, openAddressCommand, openServiceAddress } from './service-address.mjs';

const target = '127.0.0.1:18765';

async function world(t, { old = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'service-address-'));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gozarHome = path.join(root, 'g'), home = path.join(root, 'dalan');
  // Each Gozar has its provider in a folder of its own: Node loads a provider file once per path.
  let store = null;
  const open = async (name, testing) => {
    const registry = await testing.fakeRegistry({ id: 'edge', kinds: ['durable'], reach: 'internet', dir: path.join(root, name) });
    const folder = path.join(root, name, 'providers', 'edge'), definition = path.join(folder, 'definition.json'), saved = JSON.parse(fs.readFileSync(definition, 'utf8'));
    // As Gozar's own providers: an approval holds what the provider does, not the text of its files, so it outlives an update.
    fs.writeFileSync(definition, JSON.stringify({ ...saved, adapter: { ...saved.adapter, operationalRevision: 1 } }));
    if (store) fs.copyFileSync(store, path.join(folder, 'store.json'));
    store = path.join(folder, 'store.json');
    return testing.createRouteApi({ manifest: registry.manifest, root: registry.root, registryLineage: { id: 'dalan-test', replaces: [] }, readContext: testing.fakeReadContext({ home: gozarHome }) });
  };
  const query = buildQuery({ home: gozarHome, target, usage: { kind: 'durable', routeId: 'dalan-main' }, address: 'stable' });
  const first = await open('before', old ? await import('gozar-0.7.2/testing') : current);
  const approved = (await first.catalogRoutes(query)).candidates[0];
  const saved = await first.ensureRoute({ ...query, approval: approvalFor(approved) });
  const gozar = await open('now', current);
  const config = path.join(home, '.config', 'dot-bridge'), receipt = path.join(config, 'service-install.json');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.writeFileSync(receipt, JSON.stringify({ schema_version: 1, home, origin: saved.origin, target, gozar_home: gozarHome, route_handle: saved.handle }), { mode: 0o600 });
  const rules = () => Object.keys(JSON.parse(fs.readFileSync(store, 'utf8')).entries);
  // What another program does at the provider, without Gozar.
  const closeOutside = () => { const s = JSON.parse(fs.readFileSync(store, 'utf8')); s.entries = {}; s.version++; fs.writeFileSync(store, JSON.stringify(s)); };
  const asked = [], said = [];
  const human = (answer = expected => expected, interactive = true) => ({ interactive: () => interactive, show: text => asked.push(text), typed: async (_prompt, expected) => answer(expected) });
  const run = (person = human(), env = {}) => openServiceAddress({ home }, { env, gozar, human: person, out: line => said.push(line) });
  const handle = () => JSON.parse(fs.readFileSync(receipt, 'utf8')).route_handle, status = () => gozar.routeStatus({ home: gozarHome, handle: handle() });
  return { gozar, query, saved, home, receipt, rules, closeOutside, asked, said, human, run, status };
}

test('an address approved with Gozar 0.7.2 opens with the new Gozar without a question', async t => {
  const w = await world(t);
  const view = await w.gozar.ensureRoute(w.query);
  assert.equal(view.origin, w.saved.origin);
  assert.deepEqual(view.handle, w.saved.handle);
  assert.equal(isClosedAddress(await w.status()), false);
  assert.deepEqual(await w.run(), { origin: w.saved.origin, opened: false, published: true });
  assert.deepEqual(w.asked, []);
});

test('an address closed from outside opens again only after a person typed the characters shown', async t => {
  const w = await world(t);
  w.closeOutside();
  assert.equal(isClosedAddress(await w.status()), true);
  await assert.rejects(w.gozar.ensureRoute(w.query), { code: 'stopped_by_user' });
  assert.deepEqual(w.rules(), []);
  const result = await w.run();
  assert.deepEqual(result, { origin: w.saved.origin, opened: true, published: true });
  assert.equal(w.asked.length, 1);
  assert.ok(w.asked[0].includes(w.saved.origin));
  assert.equal(w.rules().length, 1);
  // The address has a new handle, and the receipt that the running service reads holds it.
  const view = await w.status();
  assert.equal(view.state, 'usable');
  assert.notDeepEqual(view.handle, w.saved.handle);
  // Closed a second time, the old answer opens nothing: another digest is shown.
  w.closeOutside();
  await assert.rejects(w.run(w.human(() => /Digest: (.{6})/.exec(w.asked[0])[1])), { code: 'human_confirmation_mismatch' });
  assert.deepEqual(w.rules(), []);
});

test('a wrong answer, no terminal and an agent session leave it closed', async t => {
  const w = await world(t);
  w.closeOutside();
  await assert.rejects(w.run(w.human(() => 'n')), { code: 'human_confirmation_mismatch' });
  const refusal = error => error.code === 'human_confirmation_required' && /^Not approved\./.test(error.message) &&
    error.message.includes('Ask the person to run this command in their own terminal') && error.message.includes(openAddressCommand(w.home));
  await assert.rejects(w.run(w.human(undefined, false)), refusal);
  for (const env of [{ CLAUDECODE: '1' }, { CODEX_THREAD_ID: 'x' }, { GEMINI_CLI: '1' }]) await assert.rejects(w.run(w.human(), env), refusal);
  assert.equal(w.asked.length, 1);
  assert.deepEqual(w.rules(), []);
  assert.equal(isClosedAddress(await w.status()), true);
});

test('a trial with a lasting address asks once more instead of refusing, and a no keeps it closed', async t => {
  const w = await world(t);
  w.closeOutside();
  const asks = [], ask = answer => ensureDurableRoute({ gozar: w.gozar, query: { ...w.query, origin: w.saved.origin }, askAgain: true, consent: async () => { asks.push(answer); return answer; } });
  await assert.rejects(ask(false), { code: 'consent_required' });
  assert.deepEqual(w.rules(), []);
  assert.equal((await ask(true)).origin, w.saved.origin);
  assert.deepEqual(asks, [false, true]);
});

test('a cut between opening the address and saving its handle is repaired by the same command, without a question', async t => {
  const w = await world(t), before = fs.readFileSync(w.receipt);
  w.closeOutside();
  await w.run();
  fs.writeFileSync(w.receipt, before);
  await assert.rejects(w.status(), { code: 'route_conflict' });
  await w.run();
  assert.equal(w.asked.length, 1);
  assert.equal((await w.status()).state, 'usable');
});

test('an address that the user removed with Gozar opens again at the same place after a yes', async t => {
  const w = await world(t);
  await w.gozar.closeRoute({ home: w.query.home, handle: w.saved.handle, mode: 'remove' });
  await assert.rejects(w.status(), { code: 'route_not_found' });
  await assert.rejects(w.run(w.human(() => '')), { code: 'human_confirmation_mismatch' });
  assert.deepEqual(w.rules(), []);
  assert.equal((await w.run()).origin, w.saved.origin);
  assert.equal(w.asked.length, 2);
  assert.equal((await w.status()).state, 'usable');
});

test('an install without such an address has nothing to open', async t => {
  const w = await world(t, { old: false });
  fs.writeFileSync(w.receipt, JSON.stringify({ schema_version: 1, home: w.home }));
  await assert.rejects(w.run(), /nothing to open/);
  assert.match(closedAddressText('https://a.invalid', "/tmp/it's"), /open-address --home '/);
});
