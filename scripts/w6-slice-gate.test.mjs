import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAs } from '../src/as.mjs';
import { initAsFiles } from '../src/as-files.mjs';
import { observeHomeStorage, homeStorageRefusal } from '../src/home-storage.mjs';
import { acquirePrivateLock } from '../src/service-update-lock.mjs';
import { createEnrollmentFixture } from '../src/w6-enrollment.mjs';
import { createIntentFixture } from '../src/w6-direct-intent.mjs';
import { createComposerFixture } from '../src/w6-requester-composer.mjs';
import { createOriginFixture } from '../src/w6-origin-proof.mjs';
import { createCutoverFixture } from '../src/w6-cutover-journal.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const record = JSON.parse(readFileSync(join(root, 'docs/design/w6-slices.json'), 'utf8'));
const fixtureModules = record.slices.flatMap(s => s.modules);

// Amendment 7 item 4: a deferred slice may be wired in only once its implementer is named and its mutant tests exist.
function wiringRefusals(slices, imports, exists) {
  const open = new Map();
  for (const s of slices) {
    const named = typeof s.implementer === 'string' && s.implementer.length > 0;
    const mutants = Array.isArray(s.mutants) && s.mutants.length > 0 && s.mutants.every(m => exists(m));
    if (named && mutants) for (const m of s.modules) open.set(m, true);
  }
  return imports.filter(i => !open.has(i.module)).map(i =>
    `${i.file} imports ${i.module}: Amendment 7 item 4 refuses building or enabling a deferred slice until its implementer is named and its mutant tests exist; name both in docs/design/w6-slices.json first`);
}

function walk(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(e => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}
function liveImports() {
  const names = fixtureModules.map(m => m.replace(/^src\//, '').replace(/\.mjs$/, ''));
  const re = new RegExp(`(?:from|import|require)\\s*\\(?\\s*['"][^'"]*\\b(${names.join('|')})(?:\\.mjs)?['"]`, 'g');
  const found = [];
  for (const file of [...walk('src'), ...walk('bin')]) {
    if (fixtureModules.includes(file) || file.endsWith('.test.mjs')) continue;
    for (const m of readFileSync(join(root, file), 'utf8').matchAll(re)) found.push({ file, module: `src/${m[1]}.mjs` });
  }
  return found;
}

test('SliceGateRefusesLiveImportOfDeferredSlice', () => {
  const refusals = wiringRefusals(record.slices, liveImports(), p => existsSync(join(root, p)));
  assert.deepEqual(refusals, []);
});

test('SliceGateRecordNamesEveryFixtureModuleAndNoOneIsImplemented', () => {
  const onDisk = readdirSync(join(root, 'src')).filter(f => /^w6-.*\.mjs$/.test(f) && !f.endsWith('.test.mjs')).map(f => `src/${f}`).sort();
  assert.deepEqual([...fixtureModules].sort(), onDisk);
  for (const s of record.slices) assert.equal(s.implementer, null, `${s.slice} has no implementer today`);
});

test('SliceGateRule: an import is refused until implementer and mutants exist', () => {
  const imp = [{ file: 'src/server.mjs', module: 'src/w6-enrollment.mjs' }];
  const slice = (implementer, mutants) => [{ slice: 's', modules: ['src/w6-enrollment.mjs'], implementer, mutants }];
  const all = () => true, none = () => false;
  assert.equal(wiringRefusals(slice(null, []), imp, all).length, 1);
  assert.equal(wiringRefusals(slice('owner-x', []), imp, all).length, 1, 'implementer without mutants');
  assert.equal(wiringRefusals(slice(null, ['scripts/m.test.mjs']), imp, all).length, 1, 'mutants without implementer');
  assert.equal(wiringRefusals(slice('owner-x', ['scripts/m.test.mjs']), imp, none).length, 1, 'mutant file missing');
  assert.deepEqual(wiringRefusals(slice('owner-x', ['scripts/m.test.mjs']), imp, all), []);
  assert.match(wiringRefusals(slice(null, []), imp, all)[0], /src\/server\.mjs imports src\/w6-enrollment\.mjs.*Amendment 7 item 4/);
});

const refusedOrDisabled = r => ['disabled', 'refused'].includes(r?.status);
// Default (no options) instances report disabled and change nothing: every method refuses and the journal is unchanged.
const defaults = {
  enrollment: () => createEnrollmentFixture({ homes: [], actors: [], invitations: [] }),
  intent: () => createIntentFixture(() => true),
  composer: () => createComposerFixture({}),
  origin: () => createOriginFixture({}),
  cutover: () => createCutoverFixture({ release: 'r1', fragment: 'f1' }),
};
for (const [name, make] of Object.entries(defaults)) {
  test(`SliceDefaultIsDisabledAndInert: ${name}`, () => {
    const f = make();
    for (const [method, fn] of Object.entries(f)) {
      if (method === 'exportKey' || method === 'count' || method === 'verify') continue;
      const out = fn.call(f, {}, {}, {}, {});
      assert.ok(refusedOrDisabled(out) || out?.status === 'not-found', `${name}.${method} returned ${JSON.stringify(out)}`);
    }
    assert.equal(f.count?.() ?? 0, 0);
    assert.equal(f.verify?.({}) ?? false, false);
    if (name === 'enrollment') assert.equal(f.status({}, 'a').status, 'disabled');
    if (name === 'cutover') assert.equal(f.status().status, 'disabled');
  });
}

test('SliceDefaultLeavesItsJournalUntouched', () => {
  let touched = 0;
  const spy = { view: () => (touched++, { operations: new Map(), rows: new Map() }), transact: () => (touched++, {}), transaction: () => (touched++, {}), update: () => (touched++, {}) };
  const cut = createCutoverFixture({ release: 'r1', fragment: 'f1' }, { journal: spy });
  cut.transition({ approved: true }, 'prepare', {});
  createIntentFixture(() => true, { journal: spy }).admit({}, {}, {});
  const o = createOriginFixture({}, { journal: spy });
  o.issue({}, {}); o.serve('x', 'y', {}); o.observe({}, {}); o.historical('x');
  assert.equal(touched, 0, 'a disabled fixture never opens its journal');
});

// Mandatory-now controls use the shipped primitives, never the deferred W6 fixtures above.
// Full entry-point controls: w4-restore.test.mjs (matching/stale history),
// doctor-snapshot-test.mjs (Store-open tripwire), w6a-one-owner-per-home.test.mjs
// (startup), and as-strict-expiry.test.mjs (provider expiry and clock).
function privateFixture(t, close) {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-w6-matrix-'));
  t.after(() => { try { close?.(); } finally { rmSync(dir, { recursive: true, force: true }); } });
  return dir;
}

test('ServeSharedHomeTwice: lock holds across a same-home alias, not a distinct home, and is reusable after release', t => {
  const home = privateFixture(t), otherHome = privateFixture(t);
  const alias = join(otherHome, 'same-home');
  symlinkSync(home, alias, 'dir');
  const name = 'home-owner.sqlite', busy = 'fixture home already owned';
  const lock = dir => acquirePrivateLock(join(dir, name), busy);
  const release = lock(home);
  try {
    assert.throws(() => lock(alias), { message: busy });
    const unrelated = lock(otherHome);
    unrelated();
    assert.throws(() => lock(home), { message: busy });
  } finally { release(); }
  lock(alias)();
});

test('a lock that its holder deletes never leaves a second caller with the deleted file', t => {
  const file = join(privateFixture(t), 'lock.sqlite'), busy = 'fixture busy', lock = () => acquirePrivateLock(file, busy, { removable: true });
  const release = lock();
  assert.throws(lock, { message: busy });
  unlinkSync(file); release();
  lock()();
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // The holder deletes it after the caller saw it: before the caller opens it, or after, alone or with a successor's new file.
  const { lstatSync } = fs;
  for (const [step, successor] of [['before', false], ['after', false], ['after', true]]) {
    let looks = 0;
    const seen = t.mock.method(fs, 'lstatSync', (...args) => {
      if (args[0] !== file) return lstatSync(...args);
      const remove = () => { unlinkSync(file); if (successor) fs.writeFileSync(file, '', { mode: 0o600 }); };
      if (++looks === 2 && step === 'after') remove();
      const info = lstatSync(...args);
      if (looks === 1 && step === 'before') remove();
      return info;
    });
    assert.throws(lock, { message: busy }, `${step} ${successor}`);
    seen.mock.restore();
    assert.equal(existsSync(file), successor, 'no file is made again with other permissions');
    lock()();
  }
});

test('ServeSharedHomeTwice: supported local, observed shared and unknown storage stay distinct', t => {
  const home = realpathSync(privateFixture(t));
  for (const [type, synced, expected] of [
    [0xef53, false, true], [0xef53, true, false], [0x6969, false, false], [0x794c7630, false, 'unknown'],
  ]) {
    const observed = observeHomeStorage(home, { platform: 'linux', statfs: () => ({ type }),
      exists: file => synced && file === join(home, '.stfolder') });
    assert.equal(observed.supported, expected);
    if (expected === false) assert.match(homeStorageRefusal(observed), /^home_storage_unsupported: /);
    else assert.equal(homeStorageRefusal(observed), null, 'unknown is not proof, but not a known unsupported mount');
  }
});

function pairingFixture(t, readClock) {
  let as;
  const dir = privateFixture(t, () => as?.close()), publicUrl = 'https://fixture.invalid', resource = publicUrl + '/fixture/mcp';
  let now = Date.parse('2026-01-01T00:00:00Z');
  initAsFiles(dir, { publicUrl });
  as = createAs({ dir, resource, workerNames: () => ['fixture'], now: () => now, clockState: readClock });
  const { store } = as;
  const start = () => as.ops.start({ worker: 'fixture', minutes: 1 });
  const pending = () => store.pairingFor('fixture-interaction', { client_id: 'fixture-client', client_name: 'fixture',
    redirect_uri: publicUrl + '/callback', resource, scopes: 'dalan.read', interaction_expires_at: now + 600_000 }, store.window());
  return { as, store, start, pending, at: instant => { now = instant; } };
}

test('RecordedExpiry: token, pairing and window are valid 1 ms before expiry, not at or after it', async t => {
  const { as, store, start, pending, at } = pairingFixture(t, () => ({ status: 'verified' }));
  start();
  const pairing = pending();
  const end = store.window().expires_at;
  assert.equal(pairing.expires_at, end, 'the opening window is the shorter bound');
  store.upsert('AccessToken', 'fixture-token', { grantId: 'fixture-grant' }, 60);
  at(end - 1);
  assert.ok(store.find('AccessToken', 'fixture-token'));
  assert.equal(store.pendingPairings()[0]?.code, pairing.code);
  assert.equal(store.window()?.expires_at, end);
  const plan = as.ops.pending().pending[0].plan_digest;
  for (const instant of [end, end + 1]) {
    at(instant);
    assert.equal(store.find('AccessToken', 'fixture-token'), undefined);
    assert.deepEqual(store.pendingPairings(), []);
    assert.equal(store.window(), null);
    await assert.rejects(as.ops.approve({ code: pairing.code, worker: 'fixture', plan_digest: plan }), /pairing code expired/);
  }
  assert.equal(store.pairingByCode(pairing.code).state, 'pending', 'expiry refusal did not consume the record');
});

test('UnknownClockRefusesFreshAuthority: a failed clock read is typed, leaves the pairing intact, and never opens a window', async t => {
  let readClock = () => ({ status: 'verified' });
  const { as, store, start, pending } = pairingFixture(t, () => readClock());
  assert.equal(start().window_open, true);
  const pairing = pending();
  const plan = as.ops.pending().pending[0].plan_digest;
  const approve = () => as.ops.approve({ code: pairing.code, worker: 'fixture', plan_digest: plan });
  const typed = (expectedReason) => error => {
    assert.equal(error.code, 'clock_unverified');
    assert.equal(error.reason, expectedReason);
    assert.doesNotMatch(error.message, /private fixture detail/);
    return true;
  };
  const controls = [
    [() => ({ status: 'unverified', reason: 'wall_below_high_water' }), 'wall_below_high_water'],
    [() => undefined, null],
    [() => { throw new Error('private fixture detail'); }, null],
  ];
  for (const [source, reason] of controls) {
    readClock = source;
    await assert.rejects(approve(), typed(reason));
    assert.equal(store.pairingByCode(pairing.code).state, 'pending');
    assert.equal(store.db.prepare('SELECT count(*) n FROM connections').get().n, 0);
  }
  assert.equal(as.ops.stop().closed, 1);
  for (const [source, reason] of controls) {
    readClock = source;
    assert.throws(start, typed(reason));
    assert.equal(store.window(), null);
    assert.equal(store.pairingByCode(pairing.code).state, 'pending', 'failed start did not purge the earlier pairing');
  }
  readClock = () => ({ status: 'verified' });
  assert.equal(start().window_open, true);
});
