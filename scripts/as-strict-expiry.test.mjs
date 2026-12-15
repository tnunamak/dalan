#!/usr/bin/env node
// W6b-49 (v3 W6.6 P2-3, Amendment 7 item 3): strict recorded expiry with no grace, and no fresh authority during a clock fault, on one Store.
// A real provider, store and HTTP listener run in this process; Date.now is frozen so every instant is exact to the millisecond.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { initAsFiles } from '../src/as-files.mjs';
import { createAs } from '../src/as.mjs';

const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'as-strict-expiry-'));
const realNow = Date.now; let t = realNow();
Date.now = () => t;
let as, server, fault = null;
const failures = [];
async function check(id, name, fn) { try { await fn(); console.log(`PASS ${id} ${name}`); } catch (error) { failures.push(id); console.log(`FAIL ${id} ${name}: ${String(error.stack ?? error).split('\n').slice(0, 4).join(' | ')}`); } }
try {
  server = http.createServer(async (req, res) => { if (!as.hostOk(req)) { res.writeHead(421); res.end(); return; } if (!(await as.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const pub = `http://127.0.0.1:${server.address().port}`, resource = `${pub}/secret/mcp`, oauth = `${pub}/secret/oauth`;
  const callback = 'https://vendor.example/oauth/callback', dir = path.join(root, 'cfg');
  initAsFiles(dir, { publicUrl: pub, allowHttp: true });
  as = createAs({ dir, resource, allowHttp: true, now: () => Date.now(), workerNames: () => ['lark'], clockState: () => fault ?? { status: 'verified' } });
  as.ops.allowCallback({ pattern: callback });

  const header = jar => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  async function hit(url, jar = new Map()) {
    const res = await fetch(url, { redirect: 'manual', headers: jar.size ? { cookie: header(jar) } : {} });
    for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const i = pair.indexOf('='); const v = pair.slice(i + 1); if (v === '') jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), v); }
    return res;
  }
  async function register() {
    const res = await fetch(`${oauth}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [callback], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
    assert.equal(res.status, 201); return (await res.json()).client_id;
  }
  async function begin(clientId) {
    const verifier = randomBytes(32).toString('base64url'), jar = new Map();
    const q = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: callback, scope: 'dot-bridge.read dot-bridge.work', state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource });
    const loc = (await hit(`${oauth}/auth?${q}`, jar)).headers.get('location');
    const html = await (await hit(pub + loc, jar)).text();
    return { jar, loc, verifier, pairing: html.match(/class="code">([A-Z0-9-]+)</)?.[1] };
  }
  const digestOf = code => as.ops.pending().pending.find(p => p.code.replaceAll('-', '') === code.replaceAll('-', ''))?.plan_digest;
  async function authorize(clientId) {
    const flow = await begin(clientId);
    await as.ops.approve({ code: flow.pairing, worker: 'lark', replace: true, plan_digest: digestOf(flow.pairing) });
    const done = await hit(pub + flow.loc, flow.jar);
    const resume = await hit(done.headers.get('location'), flow.jar);
    return { code: new URL(resume.headers.get('location')).searchParams.get('code'), verifier: flow.verifier };
  }
  const token = body => fetch(`${oauth}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const bearerOk = value => as.verifyBearer(`Bearer ${value}`).then(() => true, () => false);
  const refusedWith = async (promise, code) => { const error = await promise.then(() => null, e => e); assert.ok(error, 'not refused'); assert.equal(error.code, code, error.message); assert.match(error.message, /^clock_unverified: /); return error; };

  as.ops.start({ worker: 'lark', minutes: 10 });
  const clientId = await register();

  await check('E1', 'v3 W6.6: a stored token or grant is found 1 ms before its recorded expiry and gone at it and 1 ms after (no 15 s grace)', async () => {
    const issued = t;
    for (const [model, ttl] of [['AccessToken', 60], ['RefreshToken', 60], ['Grant', 60], ['Session', 60]]) as.store.upsert(model, `strict-${model}`, { grantId: 'g-strict', uid: `u-${model}`, exp: Math.floor(issued / 1000) + ttl }, ttl);
    for (const model of ['AccessToken', 'RefreshToken', 'Grant', 'Session']) {
      t = issued + 60000 - 1; assert.ok(as.store.find(model, `strict-${model}`), `${model} 1 ms before expiry`);
      t = issued + 60000; assert.equal(as.store.find(model, `strict-${model}`), undefined, `${model} at expiry`);
      t = issued + 60001; assert.equal(as.store.find(model, `strict-${model}`), undefined, `${model} 1 ms after expiry`);
      t = issued + 60000 + 10000; assert.equal(as.store.find(model, `strict-${model}`), undefined, `${model} 10 s after expiry (old grace)`);
    }
    t = issued;
  });

  await check('E2', 'a real access token authenticates until its recorded expiry and is refused at it and 10 s after (provider clockTolerance is 0)', async () => {
    const { code, verifier } = await authorize(clientId);
    const issued = t, out = await token({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: callback, code_verifier: verifier, resource });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const exp = as.store.find('AccessToken', out.body.access_token) ?? (await (async () => { throw new Error('token not stored'); })());
    const expMs = exp.exp * 1000;
    assert.ok(expMs > issued, 'token expiry is in the future');
    t = expMs - 1; assert.equal(await bearerOk(out.body.access_token), true, '1 ms before expiry');
    t = expMs - 1; assert.ok(await as.provider.AccessToken.find(out.body.access_token), 'provider finds it 1 ms before expiry');
    t = expMs; assert.equal(await as.provider.AccessToken.find(out.body.access_token), undefined, 'provider finds it at expiry (its clockTolerance must be 0)');
    t = expMs; assert.equal(await bearerOk(out.body.access_token), false, 'at expiry');
    t = expMs + 1; assert.equal(await bearerOk(out.body.access_token), false, '1 ms after expiry');
    t = expMs + 10000; assert.equal(await bearerOk(out.body.access_token), false, '10 s after expiry (old grace)');
    t = issued;
  });

  await check('E3', 'a pairing window and a pending pairing are refused at their recorded expiry', async () => {
    as.ops.stop(); as.store.db.prepare("DELETE FROM oidc WHERE model='Interaction'").run();
    const opened = t; as.ops.start({ worker: 'lark', minutes: 1 });
    const flow = await begin(await register()), plan = digestOf(flow.pairing), end = as.store.window().expires_at;
    assert.equal(end, opened + 60000);
    const pairingEnd = as.store.pairingByCode(flow.pairing).expires_at;
    assert.ok(pairingEnd <= end);
    t = pairingEnd - 1; assert.ok(as.store.window(), 'window open 1 ms before expiry'); assert.equal(as.store.pendingPairings().length, 1, 'pairing listed 1 ms before expiry');
    t = pairingEnd; assert.equal(as.store.pendingPairings().length, 0, 'pairing listed at expiry');
    const error = await as.ops.approve({ code: flow.pairing, worker: 'lark', replace: true, plan_digest: plan }).then(() => null, e => e);
    assert.match(error?.message ?? '', /expired|no open pairing window/, 'approval at expiry');
    t = end; assert.equal(as.store.window(), null, 'window at expiry');
    t = end + 1; assert.equal(as.store.window(), null, 'window 1 ms after expiry');
    t = opened;
  });

  await check('C1', 'v3 W6.6: while the clock is unverified, a pairing window, a pairing approval and a code exchange are refused as clock_unverified; a refresh of an existing grant and a still-valid token keep working, and a refresh still refuses at its recorded expiry', async () => {
    as.store.db.prepare("DELETE FROM oidc WHERE model='Interaction'").run(); as.ops.stop(); as.ops.start({ worker: 'lark', minutes: 10 });
    const id = await register(), second = await authorize(id), flow = await begin(id), plan = digestOf(flow.pairing);
    const exchange = () => token({ grant_type: 'authorization_code', client_id: id, code: second.code, redirect_uri: callback, code_verifier: second.verifier, resource });
    fault = { status: 'unverified', reason: 'wall_below_high_water' };
    const refused = await exchange();
    assert.equal(refused.status, 503); assert.equal(refused.body.error, 'temporarily_unavailable'); assert.match(refused.body.error_description, /^clock_unverified: /);
    fault = { get status() { throw new Error('SQLITE_BUSY: database is locked (private detail)'); } };
    const unreadable = await exchange();
    assert.equal(unreadable.status, 503); assert.match(unreadable.body.error_description, /^clock_unverified: /); assert.doesNotMatch(unreadable.body.error_description, /SQLITE|private detail/, 'a clock read failure leaked its text');
    fault = null;
    const first = await exchange(); // the refusals did not spend the code
    assert.equal(first.status, 200, JSON.stringify(first.body)); assert.ok(first.body.refresh_token, 'a refresh token was issued'); let head = first.body;
    for (const state of [{ status: 'unverified', reason: 'wall_below_high_water' }, { status: 'draining', reason: 'overdue_draining' }]) {
      fault = state;
      await refusedWith(as.ops.approve({ code: flow.pairing, worker: 'lark', replace: true, plan_digest: plan }), 'clock_unverified');
      assert.equal(as.store.pairingByCode(flow.pairing).state, 'pending', 'the refused approval consumed the pairing');
      const refresh = await token({ grant_type: 'refresh_token', client_id: id, refresh_token: head.refresh_token, resource });
      assert.equal(refresh.status, 200, 'a refresh of an existing grant must proceed during a clock fault: ' + JSON.stringify(refresh.body));
      assert.ok(refresh.body.refresh_token); head = refresh.body;
      assert.equal(await bearerOk(first.body.access_token), true, 'an unexpired token stopped working');
      assert.equal(await bearerOk(refresh.body.access_token), true, 'the refreshed token does not work');
    }
    for (const state of [{ status: 'unverified', reason: 'wall_below_high_water' }, { status: 'draining', reason: 'overdue_draining' }]) {
      as.ops.stop(); const pending = as.store.pendingPairings().length; fault = state;
      await refusedWith((async () => as.ops.start({ worker: 'lark', minutes: 5 }))(), 'clock_unverified'); assert.equal(as.store.window(), null, 'a window opened');
      assert.equal(as.store.pendingPairings().length, pending, 'a refused start removed pending pairings');
    }
    // After its own recorded expiry a refresh token refuses even during a fault: a fault never extends anything.
    const expiry = as.store.find('RefreshToken', head.refresh_token).exp * 1000, issued = t;
    fault = { status: 'unverified', reason: 'boot_changed' };
    for (const at of [expiry, expiry + 1]) { t = at; const late = await token({ grant_type: 'refresh_token', client_id: id, refresh_token: head.refresh_token, resource }); assert.equal(late.status, 400, `refresh at ${at - expiry} ms past expiry: ${JSON.stringify(late.body)}`); }
    t = issued; fault = null;
    assert.equal((await token({ grant_type: 'refresh_token', client_id: id, refresh_token: head.refresh_token, resource })).status, 200, 'refresh after recovery');
  });
} finally {
  Date.now = realNow;
  await new Promise(resolve => server?.close(resolve)); try { as?.close?.(); } catch { /* best effort */ }
  fs.rmSync(root, { recursive: true, force: true });
}
if (failures.length) { console.log(`as-strict-expiry: ${failures.length} failed (${failures.join(', ')})`); process.exit(1); }
console.log('as-strict-expiry: ok'); process.exit(0);
