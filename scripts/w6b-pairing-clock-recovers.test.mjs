#!/usr/bin/env node
// Pairing refuses unverified time. After a same-boot suspend, automatic recovery requires
// an independent suspend-inclusive witness. After reboot, steady samples alone are insufficient.
// Exercise both with a real Store, injected clocks and the local pairing provider.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { initAsFiles } from '../src/as-files.mjs';
import { createAs } from '../src/as.mjs';
import { Store } from '../src/store.mjs';
import { W4_CLOCK_REQUALIFY_MS, W4_CLOCK_STEP_MS } from '../src/w4-clock.mjs';

const SEC = 1000, MIN = 60 * SEC, ROUND = 20 * SEC, JUMP = 599 * SEC;
const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6b-pairing-clock-'));
const realNow = Date.now;
const c = { mono: 1_000_000, suspend: 1_000_000, wall: realNow(), boot: 'boot-a' };
Date.now = () => c.wall;
const quiet = { intervalMs: 0, horizonMs: 60 * MIN, maxDrainAgeMs: 1_000_000, maxOldestDueAgeMs: 1_000_000, clockUncertaintyMs: 2000 };
const payload = id => ({ schema_version: 1, request_id: id, brief: `clock test ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' });
let as, store, server;
const failures = [];
async function check(id, name, fn) { try { await fn(); console.log(`PASS ${id} ${name}`); } catch (error) { failures.push(id); console.log(`FAIL ${id} ${name}: ${String(error.stack ?? error).split('\n').slice(0, 4).join(' | ')}`); } }

try {
  server = http.createServer(async (req, res) => { if (!as.hostOk(req)) { res.writeHead(421); res.end(); return; } if (!(await as.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const pub = `http://127.0.0.1:${server.address().port}`, resource = `${pub}/secret/mcp`, oauth = `${pub}/secret/oauth`;
  const callback = 'https://vendor.example/oauth/callback', dir = path.join(root, 'cfg');
  let dbFile;
  initAsFiles(dir, { publicUrl: pub, allowHttp: true });
  // One bridge lifetime: the Store owns the one W4 clock and the AS reads it, as src/server.mjs wires them.
  function boot() {
    store = new Store(dbFile, { elapsedNow: () => c.mono, wallNow: () => c.wall, suspendNow: () => c.suspend, bootId: c.boot, capacity: 8, settlement: quiet });
    as = createAs({ dir, resource, allowHttp: true, now: () => Date.now(), workerNames: () => ['lark'], clockState: () => store.settlement.readClock() });
    as.ops.allowCallback({ pattern: callback });
  }
  function shutdown() { as.close?.(); store.db.close(); }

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
  const token = body => fetch(`${oauth}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const bearerOk = value => as.verifyBearer(`Bearer ${value}`).then(() => true, () => false);
  // The whole pairing: window, browser request, owner approval, code exchange. Each step throws if it is refused.
  async function pair() {
    as.ops.start({ worker: 'lark', minutes: 10 });
    const clientId = await register(), verifier = randomBytes(32).toString('base64url'), jar = new Map();
    const q = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: callback, scope: 'dot-bridge.read dot-bridge.work', state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource });
    const loc = (await hit(`${oauth}/auth?${q}`, jar)).headers.get('location');
    const code = (await (await hit(pub + loc, jar)).text()).match(/class="code">([A-Z0-9-]+)</)?.[1];
    const plan = as.ops.pending().pending.find(p => p.code.replaceAll('-', '') === code.replaceAll('-', ''))?.plan_digest;
    await as.ops.approve({ code, worker: 'lark', replace: true, plan_digest: plan });
    const done = await hit(pub + loc, jar);
    const resume = await hit(done.headers.get('location'), jar);
    const authCode = new URL(resume.headers.get('location')).searchParams.get('code');
    const out = await token({ grant_type: 'authorization_code', client_id: clientId, code: authCode, redirect_uri: callback, code_verifier: verifier, resource });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    return out.body;
  }
  const refusal = async fn => { try { await fn(); } catch (error) { return error; } return null; };
  const due = id => store.db.prepare("SELECT due_ms FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id).due_ms;

  // Restart with the clock jumped forward; then wait with ordinary drain rounds (the server runs one every 500 ms) and
  // try to open a pairing window after each one. Returns the steady time it took to accept again.
  async function restartAndRecover(id, jumpAcross, needsAttestation = false) {
    // Each case has its own bridge database, so neither inherits the other's clock state.
    dbFile = path.join(root, `${id}.db`); boot();
    try { return await jumpAndWait(id, jumpAcross, needsAttestation); } finally { if (store.db.open) shutdown(); }
  }
  async function jumpAndWait(id, jumpAcross, needsAttestation) {
    assert.equal(store.settlement.drain().status, 'verified'); as.ops.stop();
    // Before: one connection that the owner then revoked, and one job with a recorded deadline.
    const old = await pair();
    as.ops.revoke({ worker: 'lark' });
    assert.equal(await bearerOk(old.access_token), false, 'revoke took effect');
    store.submit(payload(id), { mode: 'none' }, '', 'owner');
    store.settlement.drain();
    const dueBefore = due(id);
    shutdown();
    jumpAcross();
    boot();
    const first = await refusal(() => as.ops.start({ worker: 'lark', minutes: 10 }));
    assert.equal(first?.code, 'clock_unverified', `pairing is refused at first: ${first?.message}`);
    let waited = 0;
    while (await refusal(() => as.ops.start({ worker: 'lark', minutes: 10 }))) {
      assert.ok(waited <= W4_CLOCK_REQUALIFY_MS + 2 * ROUND, `still refusing after ${waited / SEC} s of steady time: ${JSON.stringify(store.settlement.readClock())}`);
      c.mono += ROUND; c.suspend += ROUND; c.wall += ROUND; waited += ROUND;
      store.settlement.drain();
      if (needsAttestation && waited === W4_CLOCK_REQUALIFY_MS + 2 * ROUND) {
        assert.equal(store.settlement.readClock().reason, 'boot_changed');
        assert.equal((await refusal(() => as.ops.start({worker:'lark',minutes:10})))?.code,'clock_unverified');
        assert.equal(store.settlement.attestClock('fixture-operator').status,'draining');
        store.settlement.drain();
      }
    }
    as.ops.stop();
    const fresh = await pair();
    assert.equal(await bearerOk(fresh.access_token), true, 'the new connection works');
    assert.equal(await bearerOk(old.access_token), false, 'the revoked connection did not come back');
    const stale = await token({ grant_type: 'refresh_token', client_id: 'x', refresh_token: old.refresh_token, resource });
    assert.notEqual(stale.status, 200, 'the revoked refresh token did not come back');
    assert.equal(due(id), dueBefore, 'no deadline moved');
    assert.equal(store.db.prepare("SELECT count(*) n FROM settlement_incidents WHERE kind='clock' AND closed_at IS NULL").get().n, 0, 'the clock incident closed by itself');
    return waited;
  }

  assert.ok(JUMP > W4_CLOCK_STEP_MS);

  await check('R1', 'laptop sleep across a restart (same boot, wall +599 s, elapsed clock stopped): pairing is refused, then accepted again by itself within one requalification interval', async () => {
    const waited = await restartAndRecover('sleep', () => { c.mono += 2 * SEC; c.suspend += 2 * SEC + JUMP; c.wall += 2 * SEC + JUMP; });
    assert.ok(waited >= W4_CLOCK_REQUALIFY_MS, `accepted after only ${waited} ms: the jump was not treated as a fault`);
  });

  await check('R2', 'new boot: pairing stays refused until explicit clock attestation and drain', async () => {
    const waited = await restartAndRecover('reboot', () => { Object.assign(c, { boot: 'boot-b', mono: 5_000, suspend: 5_000 }); c.wall += 30 * SEC + JUMP; }, true);
    assert.equal(waited,W4_CLOCK_REQUALIFY_MS+2*ROUND,'steady samples did not bypass attestation');
  });
} finally {
  Date.now = realNow;
  await new Promise(resolve => server?.close(resolve));
  try { if (store?.db.open) shutdown(); } catch { /* best effort */ }
  fs.rmSync(root, { recursive: true, force: true });
}
if (failures.length) { console.log(`w6b-pairing-clock-recovers: ${failures.length} failed (${failures.join(', ')})`); process.exit(1); }
console.log('w6b-pairing-clock-recovers: ok'); process.exit(0);
