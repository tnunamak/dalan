#!/usr/bin/env node
// The live trial's public route is a Gozar session route recorded in the manifest and removed by teardown. The fake Gozar stands in for the
// unreleased runtime (see src/test-support/gozar-fake.mjs); real integration is proven separately.
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { REPO } from './common.mjs';
import { closeAndVerifyRoute, exposureRecord, validateExposure } from './exposure.mjs';
import { buildQuery, startSessionRoute, targetFor } from '../../src/gozar-routes.mjs';
import { createFakeGozar } from '../../src/test-support/gozar-fake.mjs';

import { checkPublicIdentity, verifyPublicReady, watchPublicIdentity } from '../../src/try-exposure.mjs';

for (const stage of ['protected resource', 'authorization server']) {
  test(`hosted readiness reports an HTML answer from the ${stage} discovery endpoint`, async () => {
    const origin = 'https://trial.example.invalid';
    const secret = 'synthetic-fixture';
    let calls = 0;
    const html = () => new Response('<html>tunnel error</html>', { status: 200 });
    let now = 0;
    const clock = { now: () => now, sleep: async ms => { now += ms; } };
    const result = await verifyPublicReady({
      origin, secret, clock, timeoutMs: 1000,
      fetchImpl: async () => {
        calls++;
        if (stage === 'protected resource' || calls === 2) return html();
        return Response.json({ resource: `${origin}/${secret}/mcp`, authorization_servers: [origin] });
      },
    });
    assert.deepEqual(result, { ready: false, last: stage === 'protected resource' ? 'protected-resource metadata returned invalid JSON' : 'authorization-server metadata returned invalid JSON' });
    assert.equal(calls, stage === 'protected resource' ? 1 : 2);
  });
}

test('live identity watch retries a tunnel error but stops on a different identity', async () => {
  const origin = 'https://trial.example.invalid', secret = 'synthetic-fixture';
  const resource = `${origin}/${secret}/mcp`;
  const authorizationServer = { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register` };
  const identity = { resource, authorizationServers: [origin], issuer: origin, authorizationServer };
  for (const phase of ['recover', 'changed']) {
    let probes = 0;
    const events = [];
    const watcher = await watchPublicIdentity({
      origin, secret, identity, intervalMs: 1, retryMs: 1, timeoutMs: 2000,
      onStatus: status => events.push(status),
      fetchImpl: async (url, init) => {
        if (url.includes('oauth-protected-resource')) {
          probes++;
          if (probes === 2 && phase === 'recover') return new Response('<html>tunnel unavailable</html>');
          return Response.json({ resource: probes === (phase === 'recover' ? 4 : 2) ? `${origin}/different/mcp` : resource, authorization_servers: [origin] });
        }
        if (init.method === 'POST') return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
        return Response.json(authorizationServer);
      },
    });
    try {
      assert.equal(await watcher.ready, true);
      const lost = await watcher.lost;
      assert.equal(lost.reason, 'identity_changed');
      assert.equal(lost.detail, 'protected-resource identity changed');
      assert.equal(probes, phase === 'recover' ? 4 : 2);
      assert.deepEqual(events, phase === 'recover' ? ['retrying', 'ready'] : []);
    } finally { await watcher.stop(); }
  }
});

test('non-JSON discovery is transient, but a parsed different identity is not', async () => {
  const origin = 'https://example.invalid', segment = 'synthetic-fixture';
  const resource = origin + '/' + segment + '/mcp';
  for (const stage of ['resource','issuer']) {
    let seen = 0;
    const result = await checkPublicIdentity({origin, secret:segment, fetchImpl: async () =>
      stage === 'resource' || ++seen === 2 ? new Response('<html>temporary error</html>') :
        Response.json({resource, authorization_servers:[origin]})});
    assert.equal(result.kind, 'unresponsive');
  }
  const changed = await checkPublicIdentity({origin, secret:segment, fetchImpl: async () =>
    Response.json({resource:origin + '/different/mcp', authorization_servers:[origin]})});
  assert.equal(changed.kind,'identity_changed');
});

const HOME = path.join(os.tmpdir(), 'unused-gozar-home-for-fake');
const started = async gozar => {
  const route = await startSessionRoute({ gozar, consent: async () => true, query: buildQuery({ home: HOME, target: targetFor(8787), route: undefined, usage: { kind: 'session', lifetimeMs: 60_000 } }) });
  return { route, record: exposureRecord({ view: route.view, home: HOME }) };
};

test('new manifests retain the exact route handle and Gozar home', async () => {
  const { record } = await started(createFakeGozar());
  assert.equal(validateExposure(record, 8787), record);
  assert.deepEqual(Object.keys(record).sort(), ['gozar_home', 'handle', 'kind']);
  const legacy = { ...record, origin: 'https://known.example', local_port: 8787, deadline_at: new Date(60_000).toISOString() };
  assert.equal(validateExposure(legacy, 8787), legacy);
  for (const bad of [null, [], { ...record, kind: 'x' }, { ...record, handle: { kind: 'session', id: '', generation: 1 } }, { ...record, handle: { ...record.handle, generation: 0 } },
    { ...record, gozar_home: 'relative' }, { ...record, origin: 'http://insecure.invalid' }, { ...record, local_port: 9 }, { ...record, deadline_at: 'soon' }]) assert.throws(() => validateExposure(bad, 8787));
});

test('teardown closes exactly the recorded handle and reads it back', async () => {
  const gozar = createFakeGozar();
  const { record } = await started(gozar);
  assert.deepEqual(await closeAndVerifyRoute(record, '/trial', { gozar }), { state: 'released' });
  assert.equal(gozar.fake.state.effects.filter(e => e.type === 'close').length, 1);
  assert.equal((await closeAndVerifyRoute(record, '/trial', { gozar })).state, 'released', 'a second teardown is safe');
  // A route Gozar no longer has, closed by its recorded handle, is already removed.
  const missing = { ...gozar, closeRoute: async () => { throw Object.assign(new Error('x'), { code: 'route_not_found' }); } };
  assert.deepEqual(await closeAndVerifyRoute(record, '/trial', { gozar: missing }), { state: 'released' });
  // Any other refusal still stops teardown.
  const conflict = { ...gozar, closeRoute: async () => { throw Object.assign(new Error('x'), { code: 'route_conflict' }); } };
  await assert.rejects(closeAndVerifyRoute(record, '/trial', { gozar: conflict }), /shutdown was not verified/);
});

test('unconfirmed removal stops teardown with instructions that name no provider command', async () => {
  const gozar = createFakeGozar();
  gozar.fake.setCleanupDebt('relay entry remains');
  const { record } = await started(gozar);
  await assert.rejects(() => closeAndVerifyRoute(record, '/trial', { gozar }), error => /not verified/.test(error.message) && /cleanup debt/.test(error.message) && /Gozar/.test(error.message) && !/gozar (expose|stop|route)\b/.test(error.message));
  const broken = { ...createFakeGozar(), closeRoute: async () => { throw Object.assign(new Error('x'), { code: 'busy' }); } };
  await assert.rejects(() => closeAndVerifyRoute(record, '/trial', { gozar: broken }), /Gozar is busy/);
});

test('setup refuses an HTTPS public URL without --route, and --lifetime-seconds without --route', () => {
  for (const args of [['--public-url', 'https://trial.example.invalid'], ['--public-url', 'http://127.0.0.1:8787', '--lifetime-seconds', '60']]) {
    const result = spawnSync(process.execPath, [path.join(REPO, 'scripts/live-trial/setup.mjs'), ...args], { cwd: REPO, encoding: 'utf8', timeout: 15_000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--route/);
  }
});
