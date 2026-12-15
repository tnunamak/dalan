// With T3 tools off (the default) the built-in sign-in server never offers or issues t3.read / t3.write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { initAsFiles } from '../src/as-files.mjs';
import { createAs } from '../src/as.mjs';
import { advertisedScopeNames } from '../src/scopes.mjs';
import { protectedResource, challenge } from '../src/auth.mjs';

const scratch = path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
const callback = 'https://vendor.example/oauth/callback';

async function fixture(t3Tools) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(scratch), 't3gate-'));
  let as;
  const asOptions = tools => ({ dir: home, resource, allowHttp: true, workerNames: () => ['lark'], t3Tools: tools });
  const server = http.createServer(async (req, res) => {
    if (!as.hostOk(req)) { res.writeHead(421); res.end(); return; }
    if (!await as.handle(req, res)) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const pub = `http://127.0.0.1:${server.address().port}`, resource = `${pub}/fixture/mcp`;
  initAsFiles(home, { publicUrl: pub, allowHttp: true });
  as = createAs(asOptions(t3Tools));
  as.ops.allowCallback({ pattern: callback });
  const issuer = new URL(as.issuer);
  const discovery = await (await fetch(new URL(`/.well-known/oauth-authorization-server${issuer.pathname}`, issuer.origin))).json();
  let jar = new Map();
  const hit = async (url, options = {}) => {
    const res = await fetch(url, { redirect: 'manual', ...options, headers: { ...(options.headers ?? {}), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
    for (const header of res.headers.getSetCookie()) { const pair = header.split(';')[0], i = pair.indexOf('='); jar.set(pair.slice(0, i), pair.slice(i + 1)); }
    return res;
  };
  // Start a sign-in asking for `scope`. Returns the page, and finishes the approval and token exchange when a code is shown.
  async function signIn(scope, { keep = false } = {}) {
    jar = new Map();
    as.ops.stop(); // a window from an earlier sign-in stays open until it ends
    as.ops.start({ worker: 'lark', minutes: 5 });
    const reg = await fetch(discovery.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [callback], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
    assert.equal(reg.status, 201);
    const clientId = (await reg.json()).client_id;
    const verifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: callback, scope, state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource });
    const auth = await hit(`${discovery.authorization_endpoint}?${query}`);
    if (auth.status !== 303) return { refused: auth.status, body: await auth.text() };
    const location = auth.headers.get('location');
    const page = await hit(pub + location);
    const text = await page.text();
    const code = text.match(/class="code">([A-Z0-9-]+)</)?.[1];
    if (!code) return { refused: page.status, body: text };
    const plan = as.ops.pending().pending.find(p => p.code.replaceAll('-', '') === code.replaceAll('-', ''))?.plan_digest;
    await as.ops.approve({ code, worker: 'lark', plan_digest: plan });
    const resumed = await hit((await hit(pub + location)).headers.get('location'));
    const authorizationCode = new URL(resumed.headers.get('location')).searchParams.get('code');
    const tokens = await fetch(discovery.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, grant_type: 'authorization_code', code: authorizationCode, redirect_uri: callback, code_verifier: verifier, resource }) });
    assert.equal(tokens.status, 200);
    const issued = await tokens.json();
    const principal = await as.verifyBearer(`Bearer ${issued.access_token}`);
    const connection = as.store.activeConnection('lark');
    if (!keep) as.ops.revoke({ worker: 'lark' });
    return { issued: String(issued.scope ?? '').split(' ').sort(), principal: [...principal.scopes].sort(), stored: connection.scopes, refreshToken: issued.refresh_token, clientId };
  }
  // Stop the authorization server and start it again on the same stored state with the other setting; the port and issuer stay.
  const restartWith = tools => { as.close(); as = createAs(asOptions(tools)); return as; };
  const refresh = async (clientId, refreshToken) => {
    const res = await fetch(discovery.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken, resource }) });
    const body = await res.json();
    return { status: res.status, body, principal: res.status === 200 ? [...(await as.verifyBearer(`Bearer ${body.access_token}`)).scopes].sort() : null };
  };
  const close = async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); as.close(); fs.rmSync(home, { recursive: true, force: true }); };
  return { as: () => as, discovery, signIn, restartWith, refresh, close };
}

test('T3 tools off: metadata, consent and tokens carry only dalan.*', async () => {
  const f = await fixture(false);
  try {
    assert.ok(f.discovery.scopes_supported.length > 0);
    assert.ok(!f.discovery.scopes_supported.some(s => s.startsWith('t3.')), `discovery lists ${f.discovery.scopes_supported}`);
    const only = await f.signIn('t3.write');
    assert.equal(only.refused, 400);
    assert.match(only.body, /No usable scope/);
    const mixed = await f.signIn('dalan.work t3.write');
    assert.equal(mixed.stored, 'dalan.work');
    assert.ok(!mixed.issued.concat(mixed.principal).some(s => s.startsWith('t3.')), `issued ${mixed.issued} / ${mixed.principal}`);
    assert.ok(mixed.principal.includes('dalan.work'));
    // A legacy alias still works and maps to its neutral permission.
    const legacy = await f.signIn('dot-bridge.work');
    assert.ok(legacy.principal.includes('dalan.work'));
  } finally { await f.close(); }
});

test('T3 tools on: all four scopes are offered and issued', async () => {
  const f = await fixture(true);
  try {
    for (const scope of ['dalan.read', 'dalan.work', 't3.read', 't3.write']) assert.ok(f.discovery.scopes_supported.includes(scope), `missing ${scope}`);
    const all = await f.signIn('dalan.work t3.read t3.write');
    assert.equal(all.stored, 'dalan.work t3.read t3.write');
    for (const scope of ['dalan.work', 't3.read', 't3.write']) assert.ok(all.principal.includes(scope));
    const only = await f.signIn('t3.write');
    assert.equal(only.stored, 't3.write');
  } finally { await f.close(); }
});

test('protected-resource metadata follows the setting', () => {
  const base = { builtin: true, OAUTH_ISSUER: 'https://i.example/oauth', OAUTH_AUDIENCE: 'https://i.example/s/mcp', OAUTH_CHALLENGE_SCOPE: 'dalan.read dalan.work' };
  assert.deepEqual(protectedResource(base).scopes_supported, ['dalan.read', 'dalan.work']);
  assert.deepEqual(protectedResource({ ...base, t3Tools: false }).scopes_supported, ['dalan.read', 'dalan.work']);
  assert.deepEqual(protectedResource({ ...base, t3Tools: true }).scopes_supported, ['dalan.read', 'dalan.work', 't3.read', 't3.write']);
  assert.deepEqual(advertisedScopeNames({ ...base, builtin: false, t3Tools: false }), ['dot-bridge.read', 'dot-bridge.work']);
  assert.ok(!challenge(base).includes('t3.'));
});

// v3: authority a client already holds is never silently widened or rewritten. The setting only decides what a NEW sign-in is offered.
// Behavior of the code today (src/as.mjs): a refresh keeps the scopes the grant was issued with, t3.read and t3.write included, even
// though T3 tools are now off. The stored connection is not rewritten either.
test('T3 tools turned off later: a refresh keeps the t3.* scopes the grant already held and adds none', async () => {
  const f = await fixture(true);
  try {
    const first = await f.signIn('dalan.work t3.read t3.write', { keep: true });
    assert.deepEqual(first.issued, ['dalan.work', 't3.read', 't3.write']);
    assert.ok(first.refreshToken, 'the grant carries a refresh token');
    const as = f.restartWith(false);
    const refreshed = await f.refresh(first.clientId, first.refreshToken);
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    const granted = String(refreshed.body.scope ?? '').split(' ').filter(Boolean).sort();
    assert.deepEqual(granted, first.issued, 'the refreshed token has exactly the scopes of the grant: nothing dropped, nothing added');
    assert.deepEqual(refreshed.principal, first.principal, 'the bridge reads the same authority from the refreshed token');
    assert.equal(as.store.activeConnection('lark').scopes, first.stored, 'the stored connection is not rewritten');
    // The setting is really off now: a new sign-in asking only for t3.write is refused.
    assert.equal((await f.signIn('t3.write')).refused, 400);
  } finally { await f.close(); }
});
