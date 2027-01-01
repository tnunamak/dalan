// The lasting address of a service, with the real Gozar package and its own test provider. The first state is saved by Gozar 0.7.2,
// the version that Dalan had until 0.9.134.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as current from '@tnunamak/gozar/testing';
import { buildQuery, approvalFor, ensureDurableRoute } from './gozar-routes.mjs';
import { addressProblem, addressText, openAddressCommand, openServiceAddress, readAddress, stopAddressCommand } from './service-address.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';

const target = '127.0.0.1:18765';

async function world(t, initial) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'service-address-'));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gozarHome = path.join(root, 'g'), home = path.join(root, 'dalan');
  // Each Gozar has its provider in a folder of its own: Node loads a provider file once per path.
  let store = null;
  const open = async (name, testing, traffic = {}) => {
    const registry = await testing.fakeRegistry({ id: 'edge', kinds: ['durable'], reach: 'internet', dir: path.join(root, name) });
    const folder = path.join(root, name, 'providers', 'edge'), definition = path.join(folder, 'definition.json'), saved = JSON.parse(fs.readFileSync(definition, 'utf8'));
    // As Gozar's own providers: an approval holds what the provider does, not the text of its files, so it outlives an update.
    fs.writeFileSync(definition, JSON.stringify({ ...saved, adapter: { ...saved.adapter, operationalRevision: 1, capabilities: { ...saved.adapter.capabilities, traffic: { ...saved.adapter.capabilities.traffic, ...traffic } } } }));
    if (store) fs.copyFileSync(store, path.join(folder, 'store.json'));
    store = path.join(folder, 'store.json');
    return testing.createRouteApi({ manifest: registry.manifest, root: registry.root, registryLineage: { id: 'dalan-test', replaces: [] }, readContext: testing.fakeReadContext({ home: gozarHome }) });
  };
  const query = buildQuery({ home: gozarHome, target, usage: { kind: 'durable', routeId: 'dalan-main' }, address: 'stable' });
  const first = await open('before', initial ?? await import('gozar-0.7.2/testing'));
  const approved = (await first.catalogRoutes(query)).candidates[0];
  const saved = await first.ensureRoute({ ...query, approval: approvalFor(approved) });
  let gozar = await open('now', current);
  const config = path.join(home, '.config', 'dot-bridge'), receipt = path.join(config, 'service-install.json');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.writeFileSync(receipt, JSON.stringify({ schema_version: 1, home, origin: saved.origin, target, gozar_home: gozarHome, route_handle: saved.handle }), { mode: 0o600 });
  const rules = () => Object.keys(JSON.parse(fs.readFileSync(store, 'utf8')).entries);
  // What another program does at the provider, without Gozar.
  const atProvider = change => { const s = JSON.parse(fs.readFileSync(store, 'utf8')); change(s); s.version++; fs.writeFileSync(store, JSON.stringify(s)); };
  const closeOutside = () => atProvider(s => { s.entries = {}; });
  const newTerms = async () => { gozar = await open('terms', current, { providerCanReadPayload: true, readers: ['Fake edge'] }); };
  // Every write at the provider fails while this folder stands in its way.
  const refuseWrites = on => on ? fs.mkdirSync(`${store}.tmp`) : fs.rmdirSync(`${store}.tmp`);
  // From the next write on the provider does what it is told, but nobody hears from it any more, until the returned function is called.
  const loseAnswer = code => {
    const mock = t.mock.method(fs, 'renameSync', function rename(from, to) {
      mock.mock.restore(); syncBuiltinESMExports();
      fs.renameSync(from, to); fs.chmodSync(store, 0);
      throw Object.assign(new Error('no answer from the provider'), code && { code });
    });
    syncBuiltinESMExports();
    return () => fs.chmodSync(store, 0o600);
  };
  const asked = [], said = [];
  const human = (answer = expected => expected, interactive = true) => ({ interactive: () => interactive, show: text => asked.push(text), typed: async (_prompt, expected) => answer(expected) });
  const run = (person = human(), env = {}) => openServiceAddress({ home }, { env, gozar, human: person, out: line => said.push(line) });
  const handle = () => JSON.parse(fs.readFileSync(receipt, 'utf8')).route_handle, status = () => gozar.routeStatus({ home: gozarHome, handle: handle() });
  const read = () => readAddress(gozar, { home: gozarHome, handle: handle(), origin: saved.origin });
  return { gozar, api: () => gozar, query, saved, home, receipt, rules, atProvider, newTerms, refuseWrites, loseAnswer, read, closeOutside, asked, said, human, run, status };
}

test('an address approved with Gozar 0.7.2 opens with the new Gozar without a question', async t => {
  const w = await world(t);
  const view = await w.gozar.ensureRoute(w.query);
  assert.equal(view.origin, w.saved.origin);
  assert.deepEqual(view.handle, w.saved.handle);
  assert.equal(addressProblem(await w.status()), null);
  assert.deepEqual(await w.run(), { origin: w.saved.origin, opened: false, published: true });
  assert.deepEqual(w.asked, []);
});

test('an address closed from outside opens again only after a person typed the characters shown', async t => {
  const w = await world(t);
  w.closeOutside();
  assert.equal(addressProblem(await w.status()), 'closed');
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
  assert.equal(addressProblem(await w.status()), 'closed');
});

test('a trial with a lasting address asks once more instead of refusing, and a no keeps it closed', async t => {
  const w = await world(t);
  w.closeOutside();
  const asks = [], ask = answer => ensureDurableRoute({ gozar: w.gozar, query: { ...w.query, origin: w.saved.origin }, askAgain: () => asks.push('closed'), consent: async () => { asks.push(answer); return answer; } });
  await assert.rejects(ask(false), { code: 'consent_required' });
  assert.deepEqual(w.rules(), []);
  assert.equal((await ask(true)).origin, w.saved.origin);
  assert.deepEqual(asks, ['closed', false, 'closed', true]);
});

test('a cut between opening the address and saving its handle is repaired by the same command, without a question', async t => {
  const w = await world(t), before = fs.readFileSync(w.receipt);
  w.closeOutside();
  await w.run();
  fs.writeFileSync(w.receipt, before);
  await assert.rejects(w.status(), { code: 'route_conflict' });
  // The service and a new install read the address all the same.
  assert.equal((await w.read()).state, 'usable');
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
  const w = await world(t, current);
  fs.writeFileSync(w.receipt, JSON.stringify({ schema_version: 1, home: w.home }));
  await assert.rejects(w.run(), /nothing to open/);
  assert.match(addressText({ state: 'closed', origin: 'https://a.invalid' }, "/tmp/it's"), /open-address --home '/);
});

test('an opening that the provider refuses leaves an address that is still seen as closed, and the next yes opens it', async t => {
  const w = await world(t);
  w.closeOutside();
  await assert.rejects(w.run(w.human(expected => { w.refuseWrites(true); return expected; })), /did not open the public address/);
  w.refuseWrites(false);
  assert.deepEqual(w.rules(), []);
  assert.equal(addressProblem(await w.read()), 'closed');
  assert.equal((await w.run()).published, true);
  assert.equal(w.asked.length, 2);
});

test('an opening whose answer never came is told apart, and the same command finishes it with one more yes', async t => {
  const w = await world(t);
  w.closeOutside();
  let hear;
  // While the provider is silent nobody can say that the address is closed.
  await assert.rejects(w.run(w.human(expected => { hear = w.loseAnswer(); return expected; })), /cannot tell whether the public address/);
  hear();
  // The entry stands at the provider, but Gozar does not know it as its own finished work.
  assert.equal(w.rules().length, 1);
  assert.equal(addressProblem(await w.read()), 'unfinished');
  assert.deepEqual(await w.run(), { origin: w.saved.origin, opened: true, published: true });
  assert.equal(w.asked.length, 2);
  assert.equal(addressProblem(await w.status()), null);
});

test('an opening that is cut off during its last check is finished by the same command with one more yes', async t => {
  const w = await world(t);
  w.closeOutside();
  // The process ends before Gozar takes back its note that the address was ended.
  const { unlink } = fs.promises;
  const cut = t.mock.method(fs.promises, 'unlink', async file => { if (String(file).endsWith('.stopped')) throw new Error('cut off'); return unlink(file); });
  syncBuiltinESMExports();
  await assert.rejects(w.run());
  cut.mock.restore(); syncBuiltinESMExports();
  assert.equal(w.rules().length, 1);
  assert.equal((await w.read()).state, 'unverified');
  assert.equal(addressProblem(await w.read()), null);
  await assert.rejects(w.run(w.human(() => 'n')), { code: 'human_confirmation_mismatch' });
  assert.deepEqual(await w.run(), { origin: w.saved.origin, opened: true, published: true });
  assert.equal(w.asked.length, 3);
  assert.equal((await w.status()).state, 'usable');
});

test('after a lost answer Gozar confirms the exact rule it restored from a pause without a new approval', async t => {
  const w = await world(t);
  await w.gozar.suspendRoute({ home: w.query.home, handle: w.saved.handle });
  const hear = w.loseAnswer('provider_failed');
  await assert.rejects(w.run());
  hear();
  assert.equal(addressProblem(await w.read()), 'unfinished');
  const before = w.rules();
  assert.deepEqual(await w.run(), { origin: w.saved.origin, opened: true, published: true });
  assert.deepEqual(w.rules(), before);
  assert.equal((await w.status()).state, 'usable');
  assert.deepEqual(w.asked, []);
});

test('the command that removes an address runs as it is printed, in a terminal that knows no gozar', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "it's-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.chmodSync(home, 0o700);
  const { stdout, stderr } = spawnSync('/bin/sh', ['-c', stopAddressCommand({ home, handle: { id: 'dalan-main' } })], { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin', NODE_OPTIONS: process.env.NODE_OPTIONS } });
  assert.match(stdout, /Durable route dalan-main was not removed\. No record exists\./, stderr);
});

test('an address that needs a new approval says so instead of asking for patience', () => {
  const view = { handle: { kind: 'durable' }, state: 'unverified' };
  assert.equal(addressProblem(view), null);
  assert.equal(addressProblem({ ...view, consentChange: { reason: 'review-requested' } }), 'terms');
  assert.ok(addressText({ state: 'terms', origin: 'https://a.invalid' }, '/h').endsWith(openAddressCommand('/h')));
});

test('a command that is needed to help is the end of the text, so that it can be copied', () => {
  for (const state of ['renamed', 'elsewhere', 'blocked', 'removing', 'refused_approved']) assert.match(addressText({ state, origin: 'https://a.invalid', stop: 'STOP' }, '/h'), / STOP$/, state);
  for (const state of ['taken', 'unfinished', 'pausing', 'unconfirmed', 'terms', 'terms_while_asking', 'closed']) assert.match(addressText({ state, origin: 'https://a.invalid' }, '/h'), / service open-address --home '?\/h'?$/, state);
});

test('a pause that the provider did not finish is told, and the command opens the address without a question', async t => {
  const w = await world(t);
  w.refuseWrites(true);
  await assert.rejects(w.gozar.suspendRoute({ home: w.query.home, handle: w.saved.handle }));
  w.refuseWrites(false);
  assert.equal((await w.read()).state, 'suspending');
  assert.equal(addressProblem(await w.read()), 'pausing');
  assert.equal((await w.run()).published, true);
  assert.deepEqual(w.asked, []);
  assert.equal(addressProblem(await w.status()), null);
});

for (const state of ['open', 'paused', 'pausing']) {
  test(`changed traffic readers require fresh approval in open-address when ${state}`, async t => {
    const w = await world(t, await import('gozar-0.7.6/testing'));
    if (state !== 'open') {
      if (state === 'pausing') w.refuseWrites(true);
      const pause = w.gozar.suspendRoute({ home: w.query.home, handle: w.saved.handle });
      if (state === 'paused') await pause; else await assert.rejects(pause);
      if (state === 'pausing') w.refuseWrites(false);
    }
    await w.newTerms();
    await assert.rejects(w.run(w.human(() => 'no')), { code: 'human_confirmation_mismatch' });
    assert.equal((await w.read()).published, null);
    assert.ok(w.asked[0].includes(w.saved.origin) && w.asked[0].includes(target));
    assert.match(w.asked[0], /provider can read traffic.*Fake edge/);
    assert.doesNotMatch(w.asked[0], /approvalToken|candidateToken/);
    assert.equal((await w.run()).published, true);
    assert.equal(w.asked.length, 2);
    assert.equal((await w.status()).published, w.saved.origin);
    assert.equal((await w.run()).opened, false);
    assert.equal(w.asked.length, 2);
  });
}

test('a review for a different listener is refused before asking or approving', async t => {
  const w = await world(t);
  await w.newTerms();
  const api = w.api(), review = api.reviewRouteConsent;
  api.reviewRouteConsent = async ref => {
    const offer = await review(ref);
    offer.scope.query.target = '127.0.0.1:1';
    return offer;
  };
  api.approveRouteConsent = () => assert.fail('approved a different listener');
  await assert.rejects(w.run(), { code: 'route_conflict' });
  assert.deepEqual(w.asked, []);
  assert.equal((await w.read()).published, null);
});

test('an opening that is cut off, and whose repair the provider refuses, is finished by the same command with one more yes', async t => {
  const w = await world(t);
  w.closeOutside();
  const { unlink } = fs.promises;
  const cut = t.mock.method(fs.promises, 'unlink', async file => { if (String(file).endsWith('.stopped')) throw new Error('cut off'); return unlink(file); });
  syncBuiltinESMExports();
  await assert.rejects(w.run());
  cut.mock.restore(); syncBuiltinESMExports();
  w.refuseWrites(true);
  await assert.rejects(w.run(), error => /^Dalan did not open the public address\. \S.*was being closed and that was cut off/.test(error.message) && error.message.endsWith(openAddressCommand(w.home)));
  w.refuseWrites(false);
  assert.equal(addressProblem(await w.read()), 'pausing');
  assert.equal(w.rules().length, 1);
  const before = w.asked.length;
  await assert.rejects(w.run(w.human(() => 'n')), { code: 'human_confirmation_mismatch' });
  assert.equal((await w.run()).published, true);
  assert.equal(w.asked.length, before + 2);
  assert.equal(addressProblem(await w.status()), null);
});

test('the address of another install is not taken over, also with the same reference', async t => {
  const w = await world(t), before = fs.readFileSync(w.receipt, 'utf8');
  await w.gozar.closeRoute({ home: w.query.home, handle: w.saved.handle, mode: 'remove' });
  const other = { ...w.query, target: '127.0.0.1:18999' };
  const candidate = (await w.gozar.catalogRoutes(other)).candidates[0];
  const theirs = await w.gozar.ensureRoute({ ...other, approval: approvalFor(candidate), reconsent: true });
  assert.equal(theirs.origin, w.saved.origin);
  const problem = async () => addressProblem(await w.read(), target);
  assert.equal(await problem(), 'elsewhere');
  await assert.rejects(w.run(), /Nothing was changed\..*another program on this computer/);
  // Closed at the provider it is still theirs: no question here, and nothing opened.
  w.closeOutside();
  assert.equal(await problem(), 'elsewhere');
  await assert.rejects(w.run(), /Nothing was changed\./);
  assert.deepEqual([w.asked, w.rules(), fs.readFileSync(w.receipt, 'utf8')], [[], [], before]);
});

test('a removal that did not come to its end says how to finish it', async t => {
  const w = await world(t);
  w.refuseWrites(true);
  await w.gozar.closeRoute({ home: w.query.home, handle: w.saved.handle, mode: 'remove' }).catch(() => {});
  w.refuseWrites(false);
  assert.equal(addressProblem(await w.read()), 'removing');
  await assert.rejects(w.run(), /Nothing was changed\..*Run the command below again until .* stop --route dalan-main$/);
  assert.deepEqual(w.asked, []);
});

test('while an update holds its lock the address opens, and the reference is saved by the next run', async t => {
  const w = await world(t), before = fs.readFileSync(w.receipt, 'utf8');
  w.closeOutside();
  let release;
  await w.run(w.human(expected => { release = acquireUpdateLock(w.home); return expected; }));
  assert.equal(fs.readFileSync(w.receipt, 'utf8'), before);
  assert.match(w.said[0], /could not save.*already running.*open-address/);
  assert.equal((await w.read()).state, 'usable');
  release();
  await w.run();
  assert.equal((await w.status()).state, 'usable');
  assert.equal(w.asked.length, 1);
});

test('a computer with another name at the provider is not called closed or open', async t => {
  const w = await world(t);
  let name;
  w.atProvider(s => { name = s.identity; s.identity = 'other.invalid'; });
  assert.equal(addressProblem(await w.read()), 'renamed');
  await assert.rejects(w.run(), /Nothing was changed\..*another name.*old name or account back/);
  assert.deepEqual(w.asked, []);
  w.atProvider(s => { s.identity = name; });
  assert.equal(addressProblem(await w.read()), null);
});

test('another entry at the address is left alone and is not called closed', async t => {
  const w = await world(t);
  w.atProvider(s => { for (const slot of Object.keys(s.entries)) s.entries[slot] = { rule: { forward: '127.0.0.1:1' } }; });
  assert.equal(addressProblem(await w.read()), 'taken');
  await assert.rejects(w.run(), /Nothing was changed\..*cannot say whether/);
  // The same entry as before, put back by hand after Gozar noted that the address was closed: open again, but not by Gozar.
  const again = await world(t);
  let entries;
  again.atProvider(s => { entries = s.entries; s.entries = {}; });
  await assert.rejects(again.run(again.human(() => 'n')), { code: 'human_confirmation_mismatch' });
  again.atProvider(s => { s.entries = entries; });
  assert.equal(addressProblem(await again.read()), 'taken');
  await assert.rejects(again.run(), /cannot say whether/);
  again.closeOutside();
  assert.equal((await again.run()).published, true);
});

// The rest is the real Gozar; `ensure` stands in for its answer to the command.
const withEnsure = (w, ensure) => new Proxy(w.api(), { get: (api, name) => name === 'ensureRoute' ? query => ensure(query, api) : typeof api[name] === 'function' ? api[name].bind(api) : api[name] });

test('an address that Gozar refuses also with a fresh approval ends with the command that removes it', async t => {
  const w = await world(t, current);
  w.closeOutside(); await w.status();
  const gozar = withEnsure(w, () => { throw Object.assign(new Error('the entry differs'), { code: 'route_conflict' }); });
  await assert.rejects(openServiceAddress({ home: w.home }, { env: {}, gozar, human: w.human(), out: () => {} }), error => {
    assert.equal(error.code, 'route_conflict');
    assert.doesNotMatch(error.message, /[Aa]nother owner/);
    assert.match(error.message, /stays closed[^]*Remove the address[^]* stop --route \S+$/);
    return true;
  });
  assert.equal(w.asked.length, 1);
});

test('terms that change while the question is on the screen ask for the same command again', async t => {
  const w = await world(t, current);
  w.closeOutside(); await w.status();
  const change = w.human();
  const typed = change.typed; change.typed = async (...a) => { await w.newTerms(); return typed(...a); };
  const gozar = withEnsure(w, query => w.api().ensureRoute(query));
  await assert.rejects(openServiceAddress({ home: w.home }, { env: {}, gozar, human: change, out: () => {} }), error => {
    assert.equal(error.code, 'consent_mismatch');
    assert.ok(error.message.endsWith(openAddressCommand(w.home)), error.message);
    assert.doesNotMatch(error.message, /Remove the address/);
    return true;
  });
  assert.deepEqual(w.rules(), [], 'nothing was opened');
  // The advice is enough: the same command shows the new terms and opens the address.
  assert.equal((await w.run()).opened, true);
  assert.equal(w.asked.length, 2);
});
