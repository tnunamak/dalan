// Dalan reaches the network only through the frozen Gozar route contract. This test pins the contract fixture, checks the fake that stands in for
// the unreleased Gozar runtime against that same fixture, and proves what Dalan sends and does with a route it was never told about.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  FROZEN_CODES as DALAN_CODES, RouteError, approvalFor, buildQuery, canonicalHost, dalanRequirements, describeCandidate, describeDisclosure, describeTemporaryAddress, ensureDurableRoute, explainRouteError,
  closeExactRoute, monitorRoute, normalizeRequestHost, pickCandidate, resolveGozar, startSessionRoute, targetFor,
} from '../src/gozar-routes.mjs';
import { FROZEN_CODES, FakeGozarError, createFakeGozar, requestChecks } from '../src/test-support/gozar-fake.mjs';
import { parseTryArgs } from '../src/try.mjs';
import { runSetup } from '../src/setup.mjs';
import { installService } from '../src/service.mjs';
import { connectCommand, PostApprovalCallbackError } from '../src/connect-cli.mjs';
import * as hostedTry from '../src/try-hosted.mjs';
const { isTrialRevocationAbsent } = hostedTry;

const FIXTURE = new URL('../src/test-support/gozar-contract.json', import.meta.url);
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const tempRoot = process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(tempRoot, { recursive: true });
const tmp = fs.mkdtempSync(path.join(tempRoot, 'gozc-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const HOME = path.join(tmp, 'gozar-state');
const yes = async () => true;
const INVENTED = 'zq-invented-7';

// ---- the pin -------------------------------------------------------------------------------------------------------------------------
test('the contract fixture matches the pinned SDK source byte for byte', () => {
  assert.equal(createHash('sha256').update(fs.readFileSync(FIXTURE)).digest('hex'), '78ecf0e148868b96bfd50e43a2ef1c4a8f63116e9b3c7b7b13d8c017a49fd2c3');
});

test('Dalan knows the same 31 error codes the contract freezes, and no others', () => {
  assert.equal(fixture.frozenErrorCodes.length, 31);
  assert.deepEqual([...DALAN_CODES], fixture.frozenErrorCodes);
  assert.deepEqual(FROZEN_CODES, fixture.frozenErrorCodes);
  assert.throws(() => new FakeGozarError('provider_failed', 'x'), /not a frozen Gozar error code/);
});

// ---- the fake is checked against the fixture ------------------------------------------------------------------------------------------
const checkers = { Query: requestChecks.query, EnsureRouteRequest: requestChecks.ensure, AdoptRouteRequest: requestChecks.adopt, ExposeRequest: requestChecks.expose };
test('the fake refuses every invalid request shape in the fixture, with a frozen code', () => {
  let checked = 0;
  for (const entry of fixture.invalid.filter(e => e.shape in checkers)) {
    assert.throws(() => checkers[entry.shape](entry.value), error => { assert.ok(FROZEN_CODES.includes(error.code), entry.name); return error.code === 'invalid_input'; }, `${entry.shape}: ${entry.name}`);
    checked++;
  }
  assert.ok(checked >= 15, `checked ${checked} invalid cases`);
});

test('the fake accepts every valid request in the fixture', () => {
  for (const entry of fixture.valid.filter(e => e.shape in checkers)) assert.doesNotThrow(() => checkers[entry.shape](entry.value), `${entry.shape}: ${entry.name}`);
});

test('the fake returns the fixture shapes: same keys for a catalog, a candidate and a route view', async () => {
  const gozar = createFakeGozar();
  const catalog = await gozar.catalogRoutes(buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 1000 } }));
  const sample = fixture.valid.find(v => v.shape === 'Catalog').value;
  assert.deepEqual(Object.keys(catalog).sort(), Object.keys(sample).sort());
  assert.deepEqual(Object.keys(catalog.candidates[0]).sort(), Object.keys(sample.candidates[0]).sort());
  const view = await gozar.expose({ ...buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 1000 } }), approval: approvalFor(pickCandidate(catalog)), wait: 'verified' });
  assert.deepEqual(Object.keys(view).sort(), Object.keys(fixture.valid.find(v => v.shape === 'RouteView').value).sort());
});

test('what Dalan sends always passes the fake\'s request checks (a session, a durable create, an adopt, an attached route)', async () => {
  const base = { home: HOME, target: targetFor(8799) };
  requestChecks.query(buildQuery({ ...base, usage: { kind: 'session', lifetimeMs: 3600000 } }));
  requestChecks.query(buildQuery({ ...base, usage: { kind: 'durable', routeId: 'dalan-main' }, route: INVENTED, address: 'stable' }));
  requestChecks.query(buildQuery({ ...base, usage: { kind: 'attached' } }));
  requestChecks.query(buildQuery({ ...base, usage: { kind: 'durable', routeId: 'x' }, intent: 'adopt', origin: 'https://a.example', migrationRef: 'm' }));
  assert.deepEqual(dalanRequirements({ address: 'stable' }).protocols, ['sse', 'streamable-http', 'oauth-dcr']);
});

// ---- exact --route pass-through --------------------------------------------------------------------------------------------------------
test('`dalan try --route NAME` keeps NAME exactly, for a name no list knows; there is no client or route enum', () => {
  for (const name of [INVENTED, 'work', 'Work.Office', 'a_b-c.9']) assert.equal(parseTryArgs(['--public', '--route', name]).route, name);
  assert.equal(parseTryArgs(['--route', INVENTED]).mode, 'public');
  assert.equal(parseTryArgs(['--public']).route, undefined, 'no route means no name is sent');
  assert.throws(() => parseTryArgs(['--public', '--client', 'chatgpt']), /unknown option|--client/);
  assert.throws(() => parseTryArgs(['--local', '--route', INVENTED]), /--local cannot be combined with --route/);
});

test('exact route already absent counts as removed, but other errors do not', async () => {
  const gozar = createFakeGozar();
  const handle = { id: 'fixture-route', owner: 'dalan', generation: 1 };
  const ref = { home: '/fixture-home', handle };
  gozar.closeRoute = async args => {
    assert.equal(args.handle, handle);
    throw Object.assign(new Error('synthetic absent'), { code: 'route_not_found' });
  };
  assert.equal((await closeExactRoute(gozar, ref)).removed, true);
  gozar.closeRoute = async () => { throw Object.assign(new Error('synthetic conflict'), { code: 'route_conflict' }); };
  assert.match((await closeExactRoute(gozar, ref)).detail, /replaced|conflict/i);
  assert.equal((await closeExactRoute(gozar, ref)).removed, false);
});

test('a route observed from its operation but already gone when closed counts as removed', async () => {
  const gozar = createFakeGozar();
  const handle = { id: 'fixture-route', owner: 'dalan', generation: 1 };
  const ref = { home: '/fixture-home', operationId: 'fixture-operation' };
  let lists = 0;
  gozar.listRoutes = async () => ({ routes: lists++ ? [] : [{ operationId: 'fixture-operation', handle, state: 'published', published: 'https://fixture.invalid', cleanup: { state: 'none' } }] });
  gozar.closeRoute = async args => {
    assert.equal(args.handle, handle, 'the observed handle is the one closed');
    throw Object.assign(new Error('synthetic absent'), { code: 'route_not_found' });
  };
  assert.equal((await closeExactRoute(gozar, ref)).removed, true);
  gozar.listRoutes = async () => ({ routes: [] });
  const unseen = await closeExactRoute(gozar, ref);
  assert.equal(unseen.removed, false, 'an operation Gozar never recorded is not proof of removal');
});

test('the name reaches Gozar unchanged and an unknown name is Gozar\'s route_not_found, not a local refusal', async () => {
  const gozar = createFakeGozar();
  const query = buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 1000 }, route: INVENTED });
  assert.equal(query.route, INVENTED);
  await assert.rejects(() => startSessionRoute({ gozar, query, consent: yes }), error => error.code === 'route_not_found');
  assert.equal(gozar.fake.state.effects.length, 0, 'an unknown name exposes nothing');
  const known = buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 1000 }, route: 'work' });
  const route = await startSessionRoute({ gozar: createFakeGozar({ routeNames: { work: 'cand_ephemeral' } }), query: known, consent: yes }).catch(error => error);
  assert.ok(route instanceof RouteError || route.origin, 'a known name is accepted by the same code path');
  assert.throws(() => buildQuery({ home: HOME, target: 't', usage: { kind: 'attached' }, route: '' }), /needs a name/);
});

test('`dalan setup --route NAME` sends NAME to Gozar and saves it as an opaque name', async () => {
  const gozar = createFakeGozar();
  const env = { XDG_CONFIG_HOME: path.join(tmp, 'cfg-setup'), HOME: path.join(tmp, 'h1') };
  const out = []; const input = new PassThrough();
  await runSetup({ argv: ['--route', 'work'], env, out: { write: text => out.push(text) }, input, interactive: true, gozar, gozarHome: HOME, answers: ['y'] });
  const seen = gozar.fake.state.calls;
  assert.ok(seen.includes('catalogRoutes'));
  const saved = JSON.parse(fs.readFileSync(path.join(env.XDG_CONFIG_HOME, 'dalan', 'route.json'), 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(saved.routeName, 'work');
  assert.deepEqual(Object.keys(saved).sort(), ['bridgeHome', 'gozarHome', 'origin', 'requirements', 'routeId', 'routeName', 'version']);
});

test('`dalan service install --route NAME` forwards NAME to a durable ensure; without it the origin is an external service', async () => {
  const seam = gozar => ({ gozar, platform: 'linux', env: { HOME: path.join(tmp, 'h2'), XDG_CONFIG_HOME: path.join(tmp, 'x2'), GOZAR_HOME: HOME }, spawn: () => ({ status: 0, stdout: '' }), waitForSocket: async () => true, consent: yes, proxy: null });
  fs.mkdirSync(path.join(tmp, 'x2', 'systemd', 'user'), { recursive: true, mode: 0o700 });
  const base = { gozar: true, origin: 'https://own.example', port: 8789, target: '127.0.0.1:8789', workers: ['dot'] };
  const unknown = createFakeGozar();
  await assert.rejects(() => installService({ ...base, home: path.join(tmp, 'svc1'), route: INVENTED }, seam(unknown)), error => error.code === 'route_not_found');
  assert.equal(unknown.fake.state.effects.length, 0, 'the unknown name was forwarded verbatim and Gozar refused it');
  const external = createFakeGozar();
  const result = await installService({ ...base, home: path.join(tmp, 'svc2') }, seam(external));
  assert.equal(result.started, true);
  assert.equal(result.route.origin, 'https://own.example');
  assert.ok(external.fake.state.calls.includes('ensureRoute'));
  assert.deepEqual(external.fake.state.effects, [{ type: 'ensure-external', origin: base.origin, target: base.target }]);
});

// ---- sessions end with the trial; durable routes outlive it -------------------------------------------------------------------------
test('session stop closes exactly its handle once; a durable route is never closed by the same stop', async () => {
  const gozar = createFakeGozar();
  const durable = await ensureDurableRoute({ gozar, query: buildQuery({ home: HOME, target: targetFor(8789), usage: { kind: 'durable', routeId: 'dalan-main' }, address: 'stable' }), consent: yes });
  const route = await startSessionRoute({ gozar, query: buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 5000 } }), consent: yes });
  assert.equal(route.handle.kind, 'session');
  assert.deepEqual(await route.stop(), { removed: true });
  assert.deepEqual(await route.stop(), { removed: true }, 'stop is idempotent');
  const closes = gozar.fake.state.effects.filter(e => e.type.startsWith('close'));
  assert.deepEqual(closes.map(e => e.type), ['close']);
  assert.equal(gozar.fake.state.pins.has('dalan-main'), true, 'the durable route is still there');
  assert.equal((await gozar.routeStatus({ home: HOME, handle: durable.handle })).state, 'usable');
});

test('without consent nothing is exposed; consent shows the disclosure Gozar returned', async () => {
  const gozar = createFakeGozar();
  let shown = null;
  const query = buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 5000 } });
  await assert.rejects(() => startSessionRoute({ gozar, query, consent: async c => { shown = c.disclosure.text; return false; } }), error => error.tryKind === 'consent');
  assert.match(shown, /disclosure/i);
  assert.equal(gozar.fake.state.effects.length, 0);
});

test('a durable route asks once; later ensures reuse the pin and need no new approval', async () => {
  const gozar = createFakeGozar();
  let asked = 0;
  const query = buildQuery({ home: HOME, target: targetFor(8789), usage: { kind: 'durable', routeId: 'dalan-main' }, address: 'stable' });
  const consent = async () => { asked++; return true; };
  const first = await ensureDurableRoute({ gozar, query, consent });
  const second = await ensureDurableRoute({ gozar, query, consent });
  assert.equal(asked, 1);
  assert.equal(first.origin, second.origin, 'a stable route never silently rotates');
});

test('a stopped-by-user route needs fresh consent: reconsent alone is not enough', async () => {
  const gozar = createFakeGozar();
  const query = buildQuery({ home: HOME, target: targetFor(8789), usage: { kind: 'durable', routeId: 'dalan-main' }, address: 'stable' });
  await ensureDurableRoute({ gozar, query, consent: yes });
  gozar.fake.tombstone('dalan-main');
  await assert.rejects(() => ensureDurableRoute({ gozar, query, consent: yes }), error => error.code === 'stopped_by_user');
  await assert.rejects(() => gozar.ensureRoute({ ...query, reconsent: true }), error => error.code === 'consent_required');
  const view = await ensureDurableRoute({ gozar, query, consent: yes, reconsent: true });
  assert.equal(view.state, 'usable');
});

test('the route watch reports a changed address as rotated and a lost route as lost, and ends the trial\'s wait', async () => {
  for (const [patch, reason] of [
    [{ state: 'address_changed', published: 'https://other.route.invalid' }, 'rotated'],
    [{ state: 'lost', published: null }, 'lost'],
    [{ state: 'unverified', published: null, routeState: 'expired' }, 'lost'],
  ]) {
    const gozar = createFakeGozar();
    const route = await startSessionRoute({ gozar, query: buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 5000 } }), consent: yes });
    gozar.fake.change(route.handle.id, patch);
    assert.equal(await route.exited, reason);
    assert.equal(route.endedBecause(), reason);
    await route.stop();
  }
});

test('a local clock jump does not end a route the provider still reports active', async t => {
  const origin = 'https://fixture.route.invalid';
  const handle = { kind: 'session', id: 'fixture', generation: 1 };
  const route = { origin, handle, state: 'usable', published: origin, verification: { status: 'verified' },
    expiresAt: { known: true, value: '2030-01-01T00:00:00Z' } };
  t.mock.method(Date, 'now', () => Date.parse('2031-01-01T00:00:00Z'));
  const gozar = { async *watchRoutes() {
    yield { type: 'snapshot', route };
    yield { type: 'terminal', route: { ...route, routeState: 'expired' } };
  } };
  const observed = monitorRoute({ gozar, home: HOME, view: route, remove: false });
  const published = [];
  await observed.watchPublished(value => published.push(value));
  assert.deepEqual(published, [true], 'the provider snapshot remained active until it reported expiry');
  assert.equal(await observed.exited, 'lost');
});

test('a nonterminal first watch snapshot can reprove the same route before a terminal release', async () => {
  const gozar = createFakeGozar();
  const events = [];
  gozar.watchRoutes = async function* ({ home, handle }) {
    const original = await gozar.routeStatus({ home, handle });
    events.push('unverified snapshot');
    yield { type: 'snapshot', route: { ...original, state: 'unverified', published: null, verification: { status: 'unverified' } } };
    events.push('reproved');
    yield { type: 'changed', route: original };
    events.push('released');
    yield { type: 'terminal', route: { ...original, state: 'released', published: null } };
  };
  const route = await startSessionRoute({ gozar, query: buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 5000 } }), consent: yes });
  assert.equal(await route.exited, 'lost');
  assert.deepEqual(events, ['unverified snapshot', 'reproved', 'released']);
  assert.equal(gozar.fake.state.effects.filter(effect => effect.type === 'expose').length, 1);
  await route.stop();
});

test('a handle-less retry refused before allocation returns to prepared', async () => {
  const gozar = createFakeGozar();
  const query = buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 5000 } });
  const remembered = [];
  const recovery = { home: HOME, operationId: 'fixture-operation', phase: 'dispatching' };
  gozar.expose = async request => {
    assert.equal(request.operationId, recovery.operationId);
    throw new FakeGozarError('consent_expired', 'The fixture consent expired before reservation.');
  };
  await assert.rejects(startSessionRoute({ gozar, query, recovery, consent: yes,
    remember: ref => remembered.push(ref) }), { code: 'consent_expired' });
  assert.deepEqual(remembered, [recovery, { home: HOME, operationId: recovery.operationId, phase: 'prepared' }]);
});

test('invalid session startup removes the exact allocation only when no caller remembers it', async () => {
  const query = buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 5000 } });
  for (const mode of ['no-reference', 'retained', 'cleanup-debt']) {
    const gozar = createFakeGozar();
    const expose = gozar.expose, closeRoute = gozar.closeRoute;
    let handle;
    gozar.expose = async req => {
      const view = await expose(req);
      handle = view.handle;
      return { ...view, state: 'unverified', published: null };
    };
    gozar.closeRoute = async req => {
      assert.deepEqual(req, { home: HOME, handle, mode: 'remove' });
      return closeRoute(req);
    };
    const references = [];
    if (mode === 'cleanup-debt') gozar.fake.setCleanupDebt('route is still present');
    await assert.rejects(startSessionRoute({ gozar, query, consent: yes,
      ...(mode === 'retained' && { remember: ref => references.push(ref) }) }), error => {
      if (mode !== 'cleanup-debt') return error.code === 'verification_failed';
      assert.deepEqual(error.handle, handle);
      return error.code === 'cleanup_debt';
    });
    assert.equal(gozar.fake.state.effects.filter(effect => effect.type === 'close').length, mode === 'retained' ? 0 : 1);
    if (mode === 'retained') assert.deepEqual(references.at(-1).handle, handle);
  }
});

test('stop reports cleanup debt and a replaced route honestly, and offers no provider command', async () => {
  const gozar = createFakeGozar();
  gozar.fake.setCleanupDebt('relay entry remains');
  const route = await startSessionRoute({ gozar, query: buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 5000 } }), consent: yes });
  const result = await route.stop();
  assert.equal(result.removed, false);
  assert.match(result.detail, /cleanup debt/);
  assert.equal(result.command, undefined);
});

test('a Ctrl-C during startup closes the route that was just made', async () => {
  const gozar = createFakeGozar();
  const controller = new AbortController();
  const original = gozar.expose;
  gozar.expose = async request => { const view = await original(request); controller.abort(); return view; };
  await assert.rejects(() => startSessionRoute({ gozar, query: buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 5000 } }), consent: yes, signal: controller.signal }), error => error.name === 'AbortError' || error.code === 'ABORT_ERR');
  assert.equal(gozar.fake.state.effects.filter(e => e.type === 'close').length, 1);
});

test('only a scoped external offer can be reviewed for an existing HTTPS origin', async () => {
  const gozar = createFakeGozar();
  const query = buildQuery({ home: HOME, origin: 'https://own.example', target: '127.0.0.1:8789',
    usage: { kind: 'durable', routeId: 'own' }, address: 'stable' });
  const view = await ensureDurableRoute({ gozar, query, external: true, consent: async candidate => {
    assert.equal(candidate.ownership, 'external-owned');
    assert.equal(candidate.consent.disclosures.ownership, 'external-owned');
    assert.equal(candidate.consent.scope.query.expectedOrigin, query.origin);
    assert.equal(candidate.consent.scope.query.target, query.target);
    return true;
  } });
  assert.equal(view.ownership, 'external-owned');
  assert.equal(view.handle.kind, 'external');
  const catalog = gozar.catalogRoutes;
  for (const change of [
    consent => ({ ...consent, scope: { ...consent.scope, query: { ...consent.scope.query, target: '127.0.0.1:1' } } }),
    consent => ({ ...consent, disclosures: { ...consent.disclosures, ownership: 'gozar-owned' } }),
  ]) {
    gozar.catalogRoutes = async request => {
      const result = await catalog(request);
      return { ...result, candidates: result.candidates.map(candidate => candidate.ownership === 'external-owned'
        ? { ...candidate, consent: change(candidate.consent) } : candidate) };
    };
    await assert.rejects(ensureDurableRoute({ gozar, query, external: true, consent: async () => assert.fail('no matching offer') }),
      { code: 'requirements_unsatisfied' });
  }
  assert.equal(gozar.fake.state.effects.length, 1, 'an exact origin without the exact listener grants no effect');
});

// ---- Host --------------------------------------------------------------------------------------------------------------------------------
test('Host: the default port written out is the same authority; every other host stays refused', () => {
  const origin = 'https://name.route.invalid';
  assert.equal(canonicalHost('name.route.invalid:443', origin), 'name.route.invalid');
  assert.equal(canonicalHost('NAME.route.invalid:443', origin), 'name.route.invalid');
  assert.equal(canonicalHost('name.route.invalid', origin), 'name.route.invalid');
  for (const bad of ['name.route.invalid:444', 'name.route.invalid:80', 'xname.route.invalid:443', 'name.route.invalid.evil:443', 'localhost:443', '127.0.0.1:443', 'name.route.invalid:4430']) {
    assert.equal(canonicalHost(bad, origin), bad, bad);
  }
  assert.equal(canonicalHost('own.example:443', 'https://own.example:8443'), 'own.example:443', 'an explicit non-default port stays exact');
  assert.equal(canonicalHost('own.example:8443', 'https://own.example:8443'), 'own.example:8443');
  const req = { headers: { host: 'name.route.invalid:443' } };
  normalizeRequestHost(req, origin);
  assert.equal(req.headers.host, 'name.route.invalid');
  const loopback = { headers: { host: '127.0.0.1:8799' } };
  normalizeRequestHost(loopback, origin);
  assert.equal(loopback.headers.host, '127.0.0.1:8799');
});

// ---- the bundled package -----------------------------------------------------------------------------------------------------------------
test('installed bundled resolution: the package inside Dalan\'s own tree wins; a Gozar without the contract is runtime_missing with its version', async () => {
  const good = await resolveGozar({ env: { HOME: tmp } });
  assert.equal(typeof good.catalogRoutes, 'function');
  await assert.rejects(() => resolveGozar({ importer: async () => ({ createServiceVerifier() {} }), resolvePackage: () => path.join(tmp, 'gozar-old-package.json') }), error => error.code === 'runtime_missing' && /missing catalogRoutes/.test(error.message));
  fs.writeFileSync(path.join(tmp, 'gozar-old-package.json'), JSON.stringify({ version: '0.1.0' }));
  await assert.rejects(() => resolveGozar({ importer: async () => ({}), resolvePackage: () => path.join(tmp, 'gozar-old-package.json') }), error => /Gozar \(0\.1\.0\)/.test(error.message));
  await assert.rejects(() => resolveGozar({ importer: async () => { throw Object.assign(new Error('nope'), { code: 'ERR_MODULE_NOT_FOUND' }); } }), error => error.code === 'runtime_missing');
});

test('missing hand-back contract is refused before creating Gozar', async () => {
  let createCalls = 0;
  const module = Object.fromEntries([
    'catalogRoutes', 'ensureRoute', 'adoptRoute', 'expose', 'routeStatus', 'closeRoute',
    'watchRoutes', 'inspectLegacyRoute', 'runSetupAction', 'readSetupOperation',
    'cancelSetupOperation', 'listRoutes', 'releaseRoute',
  ].map(name => [name, () => {}]));
  module.createGozar = () => { createCalls += 1; return {}; };
  await assert.rejects(
    resolveGozar({ env: { HOME: tmp }, importer: async () => module }),
    error => error.code === 'runtime_missing' && /confirmHandBack/.test(error.message),
  );
  assert.equal(createCalls, 0);
});

// ---- errors and display -------------------------------------------------------------------------------------------------------------------
test('every frozen code has an explanation; Gozar\'s next action is shown; no provider text is added', () => {
  for (const code of FROZEN_CODES) {
    const explained = explainRouteError({ code, message: '' });
    assert.equal(explained.code, code);
    assert.ok(explained.line.length > 10, code);
  }
  const action = fixture.valid.find(v => v.shape === 'Action' && v.name === 'instructions').value;
  assert.match(explainRouteError({ code: 'setup_required', message: '', nextAction: action }).fix, new RegExp(action.label));
  assert.equal(explainRouteError(new Error('plain')).code, null);
});

test('an error code Dalan does not know keeps Gozar\'s next step as text', () => {
  const explained = explainRouteError(Object.assign(new Error('Choose another plan'), { code: 'account_plan_required', nextAction: { label: 'Account plan', instructions: 'Choose a supported plan' } }));
  assert.equal(explained.code, null);
  assert.equal(explained.fix, 'Account plan - Choose a supported plan');
});

test('Gozar next-action text is sanitized for known and unknown codes', () => {
  const token = `ghp_${'a'.repeat(36)}`;
  for (const code of ['setup_required', 'account_plan_required']) {
    const explained = explainRouteError({ code, message: 'Choose another plan', nextAction: {
      label: 'Account\u0000 plan', instructions: `Choose a supported plan ${token}`, href: `https://example.test/${'x'.repeat(300)}`,
    } });
    assert.ok(explained.fix.startsWith('Account plan - Choose a supported plan '));
    assert.ok(!explained.fix.includes(token), 'action text must not expose a token');
    assert.doesNotMatch(explained.fix, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
    assert.match(explained.fix, /\[truncated\]/, 'each field has a bounded diagnostic length');
    assert.equal(explainRouteError({ code, nextAction: { label: {}, instructions: null, href: 42 } }).fix, null, 'non-string action fields are ignored');
  }
});

test('a candidate is described from returned data only: reach, readers, stability, cost, account, setup', async () => {
  const gozar = createFakeGozar();
  const catalog = await gozar.catalogRoutes(buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 1 } }));
  const text = catalog.candidates.flatMap((c, i) => describeCandidate(c, i)).join('\n');
  for (const word of ['reach:', 'traffic readers:', 'address:', 'cost:', 'account needed:', 'lifetimes:', 'setup:']) assert.match(text, new RegExp(word));
});

test('the question before a temporary address says who can read it, the cost and the end first, and leaves out no consent fact', async () => {
  const gozar = createFakeGozar();
  const { candidates } = await gozar.catalogRoutes(buildQuery({ home: HOME, target: targetFor(8799), usage: { kind: 'session', lifetimeMs: 1 } }));
  const shown = (candidate, change = {}) => describeTemporaryAddress({ ...candidate, properties: { ...candidate.properties, ...change } }, { ends: 'press Ctrl-C here.' });
  for (const candidate of candidates) {
    const lines = shown(candidate), text = lines.join('\n');
    assert.match(lines[0], /this computer can be reached from the internet/);
    assert.ok(['- Who can read it: ', '- Cost: ', '- How to end it: press Ctrl-C here.'].every(start => lines.slice(1, 5).some(line => line.startsWith(start))), text);
    for (const line of describeDisclosure(candidate)) assert.ok(text.includes(line), line);
    for (const condition of candidate.properties.address.conditions) assert.ok(text.includes(condition), condition);
    for (const fact of [...candidate.properties.traffic.readers, `lifetimes: ${candidate.properties.lifetimes.join(', ')}`]) assert.ok(text.includes(fact), fact);
    // Gozar asks its host to show every typed disclosure, so a new one has to be added to the text and to this list.
    const terms = candidate.consent.disclosures;
    assert.deepEqual(Object.keys(terms).sort(), ['address', 'cost', 'disclosure', 'lifetimes', 'ownership', 'protocols', 'reach', 'supervision', 'traffic', 'transport']);
    for (const fact of [`connection details, such as times and amounts: ${terms.traffic.metadataVisibleTo.join(', ') || 'none listed'}`, `transport ${terms.transport}`,
      `ports ${terms.address.ports?.join(', ') ?? 'chosen by the provider'}`, `supervision ${terms.supervision}`, `ownership ${terms.ownership}`,
      ...Object.entries(terms.protocols).map(([name, has]) => `${name} ${has ? 'yes' : 'no'}`)]) assert.ok(text.includes(fact), fact);
    assert.ok(text.includes(`ends TLS at: ${candidate.properties.traffic.tlsTermination}`), 'the release walk looks for these words');
  }
  const [candidate] = candidates, traffic = candidate.properties.traffic;
  const reads = providerCanReadPayload => shown(candidate, { traffic: { ...traffic, providerCanReadPayload } })[1];
  assert.match(reads(true), /can read and change/);
  assert.match(reads(undefined), /not known/);
  assert.match(reads(false), /cannot read/);
});

test('approval displays typed cost, including paid zero and known free or unknown terms', () => {
  for (const [cost, text] of [
    [{ kind: 'paid', summary: 'Introductory price', amount: 0, currency: 'USD', period: 'month' }, 'Introductory price (0 USD per month)'],
    [{ kind: 'free', summary: 'Included' }, 'free, Included'],
    [{ kind: 'unknown', summary: 'Provider has not reported the price' }, 'unknown, Provider has not reported the price'],
  ]) {
    const candidate = { disclosure: { text: 'Terms', links: [] }, consent: { disclosures: { cost } } };
    assert.equal(describeDisclosure(candidate)[0], `Cost for this approval: ${text}`);
  }
});

test('not-found cleanup requires a successful same-home list and retains a conflicting route', async () => {
  const handle = { kind: 'session', id: 'fixture-route', owner: 'dalan', generation: 1 };
  const ref = { home: '/fixture-home', operationId: 'fixture-operation', handle };
  let lists = 0;
  const gozar = {
    closeRoute: async () => { throw Object.assign(new Error('synthetic not found'), { code: 'route_not_found' }); },
    listRoutes: async ({ home, owner }) => {
      assert.equal(home, ref.home);
      assert.equal(owner, 'dalan');
      lists++;
      return { routes: [{ handle: { ...handle, generation: 2 }, operationId: ref.operationId, state: 'ready' }] };
    },
  };
  assert.equal((await closeExactRoute(gozar, ref)).removed, false);
  assert.equal(lists, 1);
  gozar.listRoutes = async () => { throw new Error('synthetic inventory unavailable'); };
  assert.equal((await closeExactRoute(gozar, ref)).removed, false);
  gozar.listRoutes = async () => ({ routes: [] });
  assert.deepEqual(await closeExactRoute(gozar, ref), { removed: true });
});

test('cleanup only accepts exact hosted credential absence, not an embedded phrase', () => {
  assert.equal(isTrialRevocationAbsent(new Error('Worker hosted has no active connection')), true);
  assert.equal(isTrialRevocationAbsent(new Error('dalan connect revoke failed: dalan: worker hosted has no active connection')), true);
  assert.equal(isTrialRevocationAbsent(new Error('worker hosted has no active connection; storage write failed')), false);
  assert.equal(isTrialRevocationAbsent(new Error('worker another has no active connection')), false);
});

test('a committed approval with no callback reports its connection without approving again', async t => {
  const issuer = 'https://bridge.example.invalid/fixture';
  const uid = 'fixture-interaction';
  const interaction = issuer + '/interaction/' + uid;
  const callback = 'http://127.0.0.1:45678/callback';
  const auth = new URL(issuer + '/auth');
  auth.searchParams.set('redirect_uri', callback);
  auth.searchParams.set('state', 'fixture-state');
  let approved = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url) === auth.href) return new Response(null, { status: 302, headers: { location: interaction } });
    assert.equal(String(url), interaction);
    return new Response(null, { status: 200 }); // No callback redirect when already approved.
  });
  const request = async route => {
    if (route === '/connect/approve') {
      approved++;
      return { connection_id: 'fixture-connection' };
    }
    assert.equal(route, '/connect/pending');
    const digest = value => createHash('sha256').update(value).digest('base64url');
    return {
      window: { worker: 'hosted' },
      authorization_endpoint_fingerprint: digest(issuer + '/auth'),
      pending: [{ worker: 'hosted', interaction_fingerprint: digest(uid), native: true, redirect_uri: callback, code: 'fixture-code', scopes: ['dot-bridge.read'], plan_digest: 'a'.repeat(64) }],
    };
  };
  await assert.rejects(connectCommand(['complete', auth.href, '--worker', 'hosted'], {
    request, operator: () => 'fixture-only', option: name => name === '--worker' ? 'hosted' : null,
    human: { interactive: () => true, show() {}, typed: async (_prompt, expected) => expected }, // the owner types the digest shown
  }), error => error instanceof PostApprovalCallbackError && error.code === 'post_approval_callback_failed' &&
    error.connection_id === 'fixture-connection' && /do not approve again/.test(error.message));
  assert.equal(approved, 1);
});
