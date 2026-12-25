import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { checkPublicIdentity, verifyPublicReady, watchPublicIdentity } from '../src/try-exposure.mjs';
import { ROUTE_CONFIRM_MS, STILL_CONFIRMING, withWaitNotice } from '../src/try-hosted.mjs';

const origin = 'https://trial.example';
const secret = randomBytes(24).toString('hex');
const identity = {
  resource: `${origin}/${secret}/mcp`,
  authorizationServers: [origin],
  issuer: origin,
  authorizationServer: {
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
  },
};
const withTimeout = (promise, ms, message) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
};

const readyFetch = async (input, options) => {
  const url = new URL(input);
  if (options.redirect !== 'manual') throw new Error('redirects must remain manual');
  if (url.pathname.startsWith('/.well-known/oauth-protected-resource/')) return Response.json({ resource: identity.resource, authorization_servers: identity.authorizationServers });
  if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) return Response.json(identity.authorizationServer);
  if (url.pathname.endsWith('/mcp')) return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer' } });
  return new Response('', { status: 404 });
};

test('public trial ends after two answers from somebody else at its address and preserves the first origin', async () => {
  let unavailable = false, active = 0, maxActive = 0, probes = 0;
  const fetchImpl = async (...args) => {
    active++; maxActive = Math.max(maxActive, active); probes++;
    try {
      if (unavailable) return new Response('no such address', { status: 404 });
      return await readyFetch(...args);
    } finally { active--; }
  };
  const notices = [];
  const watcher = await watchPublicIdentity({ origin, secret, identity, fetchImpl, intervalMs: 5, retryMs: 5, timeoutMs: 500, onStatus: status => notices.push(status) });
  try {
    await watcher.ready;
    const before = probes;
    unavailable = true;
    const loss = await withTimeout(watcher.lost, 1000, 'watcher did not stop after repeated 404 responses');
    assert.equal(loss.reason, 'unresponsive');
    assert.equal(loss.origin, origin);
    assert.ok(probes - before >= 2, 'the route was checked twice after its first failure');
    assert.ok(notices.includes('retrying'));
    assert.equal(maxActive, 1, 'identity checks do not overlap');
  } finally { await watcher.stop(); }
});

for (const [part, checks] of [['oauth-protected-resource', 2], ['oauth-authorization-server', 2], ['/mcp', 3]])
  test(`an address that changes hands at the ${part} request of a check is lost after ${checks} checks`, async () => {
    let armed = false, taken = false, failed = 0;
    const watcher = await watchPublicIdentity({ origin, secret, identity, intervalMs: 5, retryMs: 5, timeoutMs: 500, fetchImpl: async (...args) => {
      const path = new URL(args[0]).pathname;
      if (armed && (part === '/mcp' ? !path.startsWith('/.well-known/') : path.includes(part))) taken = true;
      if (!taken) return readyFetch(...args);
      failed++;
      return new Response('', { status: 404 });
    } });
    try {
      await watcher.ready;
      armed = true;
      assert.equal((await withTimeout(watcher.lost, 1000, 'the address was not given up')).reason, 'unresponsive');
      assert.equal(failed, checks);
    } finally { await watcher.stop(); }
  });

test('public trial treats an announced issuer or origin change as immediate identity loss', async () => {
  const changed = async (input, options) => {
    const url = new URL(input);
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource/')) return Response.json({ resource: identity.resource, authorization_servers: ['https://changed.example'] });
    return readyFetch(input, options);
  };
  const watcher = await watchPublicIdentity({ origin, secret, identity, fetchImpl: changed, intervalMs: 5, retryMs: 5, timeoutMs: 500 });
  try {
    const loss = await withTimeout(watcher.lost, 500, 'identity change was not detected');
    assert.equal(loss.reason, 'identity_changed');
    assert.equal(loss.origin, origin);
  } finally { await watcher.stop(); }
});

test('one transient miss recovers without ending the first identity', async () => {
  let missed = false, restored = false;
  const recovered = new Promise(resolve => { restored = resolve; });
  const fetchImpl = async (...args) => {
    const url = new URL(args[0]);
    if (!missed && url.pathname.startsWith('/.well-known/oauth-protected-resource/')) {
      missed = true;
      return new Response('temporary miss', { status: 502 });
    }
    return readyFetch(...args);
  };
  const statuses = [];
  const watcher = await watchPublicIdentity({ origin, secret, identity, fetchImpl, intervalMs: 5, retryMs: 5, timeoutMs: 500, onStatus: status => { statuses.push(status); if (status === 'ready') restored(); } });
  try {
    assert.equal(await withTimeout(watcher.ready, 500, 'watcher did not start'), true);
    await withTimeout(recovered, 500, 'watcher did not recover after a transient failure');
    assert.deepEqual(statuses.slice(0, 2), ['retrying', 'ready']);
  } finally { await watcher.stop(); }
});

test('initial public readiness rejects even a valid final response after the total deadline', async () => {
  let now = 0, misses = 0;
  const lateFetch = async (input, options) => {
    if (new URL(input).pathname === '/connect/list') {
      now = 51;
      return new Response(null, { status: 404 });
    }
    if (['/admin', '/connect/pending'].includes(new URL(input).pathname)) return new Response(null, { status: 404 });
    return readyFetch(input, options);
  };
  const result = await verifyPublicReady({ origin, secret, fetchImpl: lateFetch, timeoutMs: 50,
    clock: { now: () => now, sleep: async () => { misses += 1; now += 50; } } });
  assert.equal(result.ready, false);
  assert.equal(misses, 0, 'no second sweep after expiry');
});

test('identity probes bound slow fetches and bodies to one deadline', {timeout: 5000}, async () => {
  let cancelled = false;
  const fetchImpl = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
    cancel() { cancelled = true; },
  }), { status: 200 });
  const result = await checkPublicIdentity({ origin, secret, fetchImpl, timeoutMs: 40 });
  assert.equal(result.kind, 'unresponsive', JSON.stringify(result));
  assert.equal(cancelled, true, 'the timed out response body is cancelled');
});

test('identity probes cancel oversized metadata without reading an unbounded response', async () => {
  let cancelled = false;
  const fetchImpl = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(65_537)); },
    cancel() { cancelled = true; },
  }), { status: 200 });
  const result = await checkPublicIdentity({ origin, secret, fetchImpl, timeoutMs: 500 });
  assert.equal(result.kind, 'identity_changed');
  assert.equal(cancelled, true, 'the oversized metadata stream is cancelled');
});

test('the wait for a public address covers two checks of Gozar, and a slow one is said once', async t => {
  assert.ok(ROUTE_CONFIRM_MS > 2 * 60_500, 'a second check fits after a first one that failed');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const said = [], say = line => said.push(line);
  // An address that is there in time, and one that fails: nothing is said, also not later.
  assert.equal(await withWaitNotice(async () => 'open', say), 'open');
  await assert.rejects(withWaitNotice(async () => { throw new Error('no address'); }, say), /no address/);
  t.mock.timers.tick(60_000);
  assert.deepEqual(said, []);
  const address = Promise.withResolvers(), wait = withWaitNotice(() => address.promise, say);
  t.mock.timers.tick(19_999);
  assert.deepEqual(said, []);
  t.mock.timers.tick(60_000);
  assert.deepEqual(said, [STILL_CONFIRMING]);
  address.resolve('open');
  assert.equal(await wait, 'open');
});
