import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSelfCheck, SELFCHECK_REDIRECT } from '../src/try-selfcheck.mjs';

const origin = 'https://trial.example';
const url = origin + '/fixture/mcp';
const reply = (status, location) => new Response(null, { status, headers: location ? { location } : {} });

function fixture(options = {}) {
  const lines = [], requests = [];
  let callback, holdsApproval = false;
  const fetchImpl = async (address, init) => {
    const target = new URL(address);
    requests.push(target.pathname);
    switch (target.pathname) {
      case '/fixture/mcp': {
        const { method } = JSON.parse(init.body);
        if (method === 'initialize') return Response.json({ result: { protocolVersion: '2025-11-25' } });
        if (method === 'notifications/initialized') return reply(202);
        if (method === 'tools/list') return Response.json({ result: { tools: [{ name: 'list_pending' }] } });
        if (method === 'tools/call') return Response.json({ result: { content: ['fixture'] } });
        return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="' + origin + '/resource"' } });
      }
      case '/resource':
        if (options.resource) return options.resource(init);
        return Response.json({ resource: url, authorization_servers: [origin] });
      case '/.well-known/oauth-authorization-server':
        return Response.json({ issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
          registration_endpoint: origin + '/register', code_challenge_methods_supported: ['S256'] });
      case '/register':
        return Response.json({ client_id: 'fixture-client', token_endpoint_auth_method: 'none' }, { status: 201 });
      case '/authorize':
        callback = new URL(target.searchParams.get('redirect_uri'));
        callback.searchParams.set('state', target.searchParams.get('state'));
        callback.searchParams.set('code', 'fixture-code');
        return reply(303, '/interaction');
      case '/interaction':
        if (!holdsApproval) {
          holdsApproval = true;
          return new Response('<span class="code">FIXTURE</span>');
        }
        options.beforeApproved?.();
        return reply(303, '/resume');
      case '/resume':
        return reply(303, callback.href);
      case '/token':
        return Response.json({ access_token: 'fixture-access', token_type: 'Bearer', scope: 'sample scope', expires_in: 120 });
      default:
        throw new Error('unexpected fixture request');
    }
  };
  return { lines, requests, run: extra => runSelfCheck({ url, fetchImpl, say: line => lines.push(line), approve: async () => {}, ...extra }) };
}

test('resource metadata enforces a byte limit before parsing', async () => {
  const h = fixture({ resource: () => Response.json({ resource: url, authorization_servers: [origin], padding: 'x'.repeat(300_000) }) });
  const result = await h.run({ discoveryOnly: true });
  assert.equal(result.ok, false);
  assert.match(result.results[1].detail, /too large/);
});

test('a fixed query survives callback registration and verification', async () => {
  const h = fixture();
  assert.equal((await h.run({ redirect: SELFCHECK_REDIRECT + '?theme=day%20light&tag=a&tag=b' })).ok, true, h.lines.join('\n'));
});

test('token diagnostics report the outcome and expiration without echoing scope text', async () => {
  const h = fixture();
  assert.equal((await h.run()).ok, true);
  assert.match(h.lines.find(line => line.startsWith('PASS token')), /opaque token.*120/);
  assert.ok(!h.lines.some(line => line.includes('sample scope')));
});

test('body reads cancel after headers when the request budget expires', async () => {
  let cancelled = false, stream;
  const h = fixture({ resource: () => new Response(new ReadableStream({
    start: controller => { stream = controller; },
    cancel: () => { cancelled = true; }
  })) });
  const deadline = AbortSignal.timeout(100);
  const watchdog = new Promise(resolve => deadline.addEventListener('abort', () => resolve(null), { once: true }));
  const lifeline = setTimeout(() => {}, 150);
  try {
    const result = await Promise.race([h.run({ requestMs: 15, discoveryOnly: true }), watchdog]);
    assert.equal(cancelled, true);
    assert.match(result?.results[1]?.detail ?? '', /cancelled or timed out/);
  } finally {
    clearTimeout(lifeline);
    if (!cancelled) stream.close();
  }
});

test('standalone registration reports how long a check client can remain', async () => {
  const h = fixture();
  assert.equal((await h.run({ approve: undefined })).ok, true);
  assert.match(h.lines.find(line => line.startsWith('PASS registration')), /unapproved.*one day.*approved.*revoke/i);
});

test('a broken progress sink cannot change a successful discovery', async () => {
  const h = fixture();
  const result = await h.run({ discoveryOnly: true, say: () => { throw new Error('output unavailable'); } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.results.map(x => x.status), ['PASS', 'PASS', 'PASS']);
});

test('approval arriving after the monotonic deadline fails before callback', async t => {
  let now = 10;
  t.mock.method(performance, 'now', () => now);
  const h = fixture({ beforeApproved: () => { now = 200; } });
  const result = await h.run({ approveWaitMs: 100 });
  assert.equal(result.ok, false);
  assert.match(h.lines.find(line => line.startsWith('FAIL approval')), /not approved in time/);
  assert.ok(!h.requests.includes('/resume'));
});
