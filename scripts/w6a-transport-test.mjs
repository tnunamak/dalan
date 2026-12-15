#!/usr/bin/env node
// W6a-33: outbound qualified transport (v3 W6.3). Every clause is proved through the real bridge server and a local
// receiver, so a replaced sender, a re-resolution, a followed redirect, an environment proxy, a wrong TLS name or an
// unnameable https address each show up as bytes at the wrong place or a wrong delivery state, not as a unit failure.
import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { appendFileSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HTTPS_IP_LITERAL_REASON } from '../src/webhooks.mjs';
import { makeCert, payload, receiver, secretKey, startBridge, waitFor } from './w6a-recipient-harness.mjs';

const APPROVED = 'approved.example.test', OTHER = 'different.example.test';
const preload = './scripts/w6a-recipient-dns-preload.mjs';
const jobs = (bridge, n) => Array.from({ length: n }, (_, i) => { const id = `req_w6a33_${i}_${Math.random().toString(36).slice(2, 10)}`; bridge.side.submit(payload(id), 't', 'e', 'owner'); return id; });
const subscribe = (bridge, id, url) => bridge.side.subscribe(id, url, secretKey(), new Date(bridge.baseMs + 99 * 86400000).toISOString(), 'owner', 'dot', null);
const settled = (bridge, sub, n) => waitFor(() => { const s = bridge.states(sub); return s.length >= n && s.every(x => !['pending', 'sending'].includes(x.state)); }, `events of ${sub} settled`);

// Each scenario gets its own bridge: a new job queues a wake for every active subscription, so scenarios must not share one.
async function scenario(options, run) {
  const dir = mkdtempSync(join(process.env.DOT_BRIDGE_TEST_TMP ?? process.env.HOME + '/.tmp', 'w6a-transport-'));
  const dnsLog = join(dir, 'dns.log'); writeFileSync(dnsLog, '');
  const material = makeCert(dir, APPROVED);
  const tlsRecv = await receiver({ tls: { key: material.key, cert: material.cert }, reply: () => ({ status: 200, body: '{}' }) });
  const bridge = await startBridge({ imports: [preload], env: { NODE_EXTRA_CA_CERTS: material.certPath, W6A_DNS_NAMES: `${APPROVED},${OTHER}`, W6A_DNS_LOG: dnsLog, ...options?.env } });
  try { await run({ bridge, tlsRecv, resolutions: () => readFileSync(dnsLog, 'utf8').split('\n').filter(Boolean) }); }
  finally { await bridge.stop(); await tlsRecv.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('W6a-33 the vetted address is resolved once per send and bound; Host and SNI carry the approved name', { timeout: 60000 }, () => scenario({}, async ({ bridge, tlsRecv, resolutions }) => {
  jobs(bridge, 2);
  subscribe(bridge, 'sub_w6a33_ok', `https://${APPROVED}:${tlsRecv.port}/hook`);
  await bridge.tick(); await settled(bridge, 'sub_w6a33_ok', 2);
  assert.deepEqual(bridge.states('sub_w6a33_ok').map(s => s.state), ['delivered', 'delivered']);
  assert.equal(tlsRecv.hits.length, 2);
  for (const hit of tlsRecv.hits) { assert.equal(hit.headers.host, `${APPROVED}:${tlsRecv.port}`); assert.equal(hit.sni, APPROVED); }
  // One resolution per send: the socket used the vetted address and never asked DNS again.
  assert.deepEqual(resolutions(), [APPROVED, APPROVED]);
}));

test('W6a-33 a name the certificate does not cover is unsupported: nothing sent, suppressed with "inbox only", never retried', { timeout: 60000 }, () => scenario({}, async ({ bridge, tlsRecv }) => {
  jobs(bridge, 1);
  subscribe(bridge, 'sub_w6a33_name', `https://${OTHER}:${tlsRecv.port}/hook`);
  await bridge.tick(); await settled(bridge, 'sub_w6a33_name', 1);
  const [event] = bridge.states('sub_w6a33_name');
  assert.equal(event.state, 'suppressed');
  assert.match(event.last_error, /^unsupported: .+; inbox only$/);
  assert.equal(tlsRecv.hits.length, 0, 'the receiver got no bytes');
  await bridge.tick();
  assert.equal(bridge.states('sub_w6a33_name')[0].state, 'suppressed', 'not retried');
  assert.equal(tlsRecv.hits.length, 0);
}));

test('W6a-33 an https IP literal cannot be name-bound: subscription retired, nothing sent', { timeout: 60000 }, () => scenario({}, async ({ bridge, tlsRecv }) => {
  jobs(bridge, 1);
  subscribe(bridge, 'sub_w6a33_literal', `https://127.0.0.1:${tlsRecv.port}/hook`);
  await bridge.tick(); await settled(bridge, 'sub_w6a33_literal', 1);
  const events = bridge.states('sub_w6a33_literal');
  assert.ok(events.length >= 1 && events.every(e => e.state === 'suppressed' && e.last_error === HTTPS_IP_LITERAL_REASON), JSON.stringify(events));
  assert.equal(bridge.side.db.prepare('SELECT state FROM subscriptions WHERE id=?').get('sub_w6a33_literal').state, 'revoked');
  assert.equal(tlsRecv.hits.length, 0);
}));

test('W6a-33 a 3xx answer is never followed to another origin and never counts as delivery', { timeout: 60000 }, () => scenario({}, async ({ bridge }) => {
  const target = await receiver();
  const statuses = [301, 302, 303, 307, 308];
  const redirecting = await receiver({ reply: (req, body, n) => ({ status: statuses[(n - 1) % statuses.length], headers: { location: `http://127.0.0.1:${target.port}/stolen` } }) });
  try {
    jobs(bridge, statuses.length);
    subscribe(bridge, 'sub_w6a33_redirect', `http://127.0.0.1:${redirecting.port}/hook`);
    await bridge.tick(); await settled(bridge, 'sub_w6a33_redirect', statuses.length);
    assert.equal(redirecting.hits.length, statuses.length, JSON.stringify(bridge.states('sub_w6a33_redirect')));
    assert.equal(target.hits.length, 0, 'the redirect target got no bytes');
    assert.ok(bridge.states('sub_w6a33_redirect').every(s => s.state === 'failed'), JSON.stringify(bridge.states('sub_w6a33_redirect')));
  } finally { await redirecting.close(); await target.close(); }
}));

test('W6a-33 an environment proxy is never used for a send', async () => {
  // NODE_USE_ENV_PROXY makes Node's global agents honour the proxy variables; a dedicated agent must ignore them.
  const proxyConnections = [];
  const proxy = net.createServer(socket => { proxyConnections.push(1); socket.destroy(); });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const target = await receiver({ reply: () => ({ status: 204 }) });
  const url = `http://127.0.0.1:${proxy.address().port}`;
  const bridge = await startBridge({ env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, http_proxy: url, https_proxy: url, all_proxy: url, NO_PROXY: '', no_proxy: '' } });
  try {
    jobs(bridge, 1);
    subscribe(bridge, 'sub_w6a33_proxy', `http://127.0.0.1:${target.port}/hook`);
    await bridge.tick(); await settled(bridge, 'sub_w6a33_proxy', 1);
    assert.equal(bridge.states('sub_w6a33_proxy')[0].state, 'delivered');
    assert.equal(target.hits.length, 1);
    assert.equal(proxyConnections.length, 0, 'the proxy saw no connection');
  } finally { await bridge.stop(); await target.close(); await new Promise(r => proxy.close(r)); }
});
