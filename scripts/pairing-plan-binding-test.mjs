#!/usr/bin/env node
// W6a: the owner's approval of a worker pairing is bound to a digest of the exact pairing facts (v3 line 628), and the owner-opened
// pairing window is the v1 invitation (v3 lines 630 and 632). A real provider, store and HTTP listener run in this process.
// Each check names the v3 sentence it proves and fails if the guard it names is removed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { initAsFiles, PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH, PAIRING_WINDOW_MAX_MINUTES } from '../src/as-files.mjs';
import { createAs } from '../src/as.mjs';
import { AsStore, newPairingCode, showCode } from '../src/as-store.mjs';
import { pairingPlanDigest } from '../src/service-plan-binding.mjs';

const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'pairing-plan-'));
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
let as, clock = Date.now(), repos = ['org/alpha'], logs = [];
const server = http.createServer(async (req, res) => { if (!as.hostOk(req)) { res.writeHead(421); res.end(); return; } if (!(await as.handle(req, res))) { res.writeHead(404); res.end(); } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const pub = `http://127.0.0.1:${port}`, resource = `${pub}/secret/mcp`, oauth = `${pub}/secret/oauth`;
const CALLBACK = 'https://vendor.example/oauth/callback', OTHER = 'https://other.example/oauth/callback';
const dir = path.join(root, 'cfg');
initAsFiles(dir, { publicUrl: pub, allowHttp: true });
const makeAs = () => createAs({ dir, resource, allowHttp: true, now: () => clock, workerNames: () => ['lark', 'duet', 'wren'], workerRepos: () => repos, log: entry => logs.push(entry) });
as = makeAs();
as.ops.allowCallback({ pattern: CALLBACK }); as.ops.allowCallback({ pattern: OTHER });

const failures = [];
async function check(id, name, fn) { try { await fn(); console.log(`PASS ${id} ${name}`); } catch (error) { failures.push(id); console.log(`FAIL ${id} ${name}: ${String(error.stack ?? error).split('\n').slice(0, 4).join(' | ')} ${error.cause ?? ''}`); } }

const header = jar => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
async function hit(url, jar = new Map()) {
  const res = await fetch(url, { redirect: 'manual', headers: jar.size ? { cookie: header(jar) } : {} });
  for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const i = pair.indexOf('='); const v = pair.slice(i + 1); if (v === '') jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), v); }
  return res;
}
async function register(redirect = CALLBACK) {
  const res = await fetch(`${oauth}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  return { status: res.status, clientId: res.status === 201 ? (await res.json()).client_id : null };
}
async function begin(clientId, redirect = CALLBACK) {
  const verifier = randomBytes(32).toString('base64url'), jar = new Map();
  const q = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: redirect, scope: 'dot-bridge.read dot-bridge.work', state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource });
  const res = await hit(`${oauth}/auth?${q}`, jar);
  const loc = res.headers.get('location'); assert.ok(loc?.startsWith('/secret/oauth/interaction/'), `auth gave ${res.status} ${loc}`);
  const page = await (await hit(pub + loc, jar)).text();
  return { jar, loc, page, code: page.match(/class="code">([A-Z0-9-]+)</)?.[1] };
}
const newFlow = async (worker = 'lark', redirect = CALLBACK) => {
  as.ops.stop(); as.ops.start({ worker, minutes: 5 });
  as.store.db.prepare("DELETE FROM oidc WHERE model='Interaction'").run(); // finished flows keep their interaction; only five may be live
  const { clientId } = await register(redirect);
  return { clientId, ...(await begin(clientId, redirect)) };
};
const entry = (code) => as.ops.pending().pending.find(p => p.code.replaceAll('-', '') === code.replaceAll('-', ''));
const connectionCount = () => as.store.db.prepare('SELECT count(*) n FROM connections').get().n;
const refusedWith = async (promise, code) => { const error = await promise.then(() => null, e => e); assert.ok(error, 'the approval was not refused'); assert.equal(error.code, code, error.message); assert.match(error.message, new RegExp(`^${code}: `)); return error; };

await check('W1', 'v3 628: an approval carrying the previewed digest connects, and the preview shows the digest and the exact facts', async () => {
  const flow = await newFlow('lark');
  const view = entry(flow.code);
  assert.match(view.plan_digest, /^[0-9a-f]{64}$/); assert.equal(view.plan_digest_short.replaceAll('-', ''), view.plan_digest.slice(0, 12));
  assert.deepEqual(Object.keys(view.plan_facts).sort(), ['client_id', 'pairing_expires_at', 'pairing_ref', 'redirect_origin', 'redirect_uri', 'replaces_connection', 'repos', 'resource', 'scopes', 'window_expires_at', 'window_id', 'worker', 'worker_generation']);
  assert.equal(view.plan_facts.redirect_origin, new URL(CALLBACK).origin); assert.deepEqual(view.plan_facts.repos, ['org/alpha']);
  assert.ok(flow.page.includes(view.plan_digest_short), 'the approval page does not show the short digest');
  // An AS that was not told what a worker holds says it does not know, never that it holds nothing.
  assert.equal(view.approval.access, null);
  // The shown facts redact the resource's path secret; the digest still binds the raw resource.
  assert.equal(view.plan_facts.resource, `${pub}/<secret>/mcp`);
  assert.ok(!JSON.stringify(as.ops.pending()).includes('/secret/'), 'pending discloses the resource path secret');
  const bound = { ...view.plan_facts, resource, pairing_expires_at: Date.parse(view.plan_facts.pairing_expires_at), window_expires_at: Date.parse(view.plan_facts.window_expires_at) };
  assert.equal(pairingPlanDigest(bound), view.plan_digest, 'the digest does not bind the raw resource');
  assert.notEqual(pairingPlanDigest({ ...bound, resource: view.plan_facts.resource }), view.plan_digest);
  const before = connectionCount();
  const approved = await as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: view.plan_digest, replace: true });
  assert.equal(approved.approved, true); assert.equal(connectionCount(), before + 1);
});

await check('W2', 'v3 628: a changed worker repository policy between preview and approval is a typed refusal and a new preview, never an approval of the changed request', async () => {
  repos = ['org/alpha'];
  const flow = await newFlow('lark'), previewed = entry(flow.code).plan_digest, before = connectionCount();
  repos = ['org/alpha', 'org/beta']; // the owner widens the worker's repositories after the preview
  await refusedWith(as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: previewed, replace: true }), 'pairing_plan_changed');
  assert.equal(connectionCount(), before, 'a connection was created for a changed request');
  assert.equal(as.store.pairingByCode(flow.code).state, 'pending', 'the refused approval consumed the pairing');
  const fresh = entry(flow.code); assert.notEqual(fresh.plan_digest, previewed); assert.deepEqual(fresh.plan_facts.repos, ['org/alpha', 'org/beta']);
  assert.equal((await as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: fresh.plan_digest, replace: true })).approved, true, 'the new preview cannot be approved');
  repos = ['org/alpha'];
});

await check('W2b', 'v3 628: a plan that changes while the grant is saved commits nothing and leaves the pairing pending for a new preview', async () => {
  repos = ['org/alpha'];
  const flow = await newFlow('lark'), previewed = entry(flow.code).plan_digest, before = connectionCount();
  const original = as.store.commitApproval;
  as.store.commitApproval = function (args) { repos = ['org/alpha', 'org/beta']; return original.call(this, args); }; // the change lands between reserve and commit
  try { await refusedWith(as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: previewed, replace: true }), 'pairing_plan_changed'); }
  finally { as.store.commitApproval = original; }
  assert.equal(connectionCount(), before, 'a connection was created for a changed request');
  assert.equal(as.store.pairingByCode(flow.code).state, 'pending', 'a commit-time plan change destroyed the pairing');
  const fresh = entry(flow.code); assert.notEqual(fresh.plan_digest, previewed);
  assert.equal((await as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: fresh.plan_digest, replace: true })).approved, true);
  repos = ['org/alpha'];
});

await check('W3', 'v3 628: every material fact is in the digest, and the digest of another pairing (client, redirect, scope, window) cannot approve this one', async () => {
  const facts = { worker: 'lark', pairing_ref: 'p1', client_id: 'c1', redirect_uri: CALLBACK, redirect_origin: new URL(CALLBACK).origin, resource: 'https://r.example/mcp', scopes: 'a b',
    pairing_expires_at: 900, window_id: 'w1', window_expires_at: 1000, worker_generation: 1, replaces_connection: '', repos: ['x'] };
  const base = pairingPlanDigest(facts);
  for (const [key, value] of Object.entries({ worker: 'duet', pairing_ref: 'p2', client_id: 'c2', redirect_uri: CALLBACK + '?other=1', redirect_origin: new URL(OTHER).origin,
    resource: 'https://r.example/other', scopes: 'a', pairing_expires_at: 901, window_id: 'w2', window_expires_at: 1001, worker_generation: 2, replaces_connection: 'conn-1', repos: ['x', 'y'] }))
    assert.notEqual(pairingPlanDigest({ ...facts, [key]: value }), base, `${key} is not bound by the digest`);
  assert.equal(pairingPlanDigest({ ...facts, scopes: 'b a', repos: ['x', 'x'] }), base, 'order and repeats must not change the digest');
  const first = await newFlow('lark', CALLBACK), firstDigest = entry(first.code).plan_digest;
  // A second client at another origin pairs in a new window: its digest differs in client, redirect, window and generation.
  const second = await newFlow('lark', OTHER), secondDigest = entry(second.code).plan_digest;
  assert.notEqual(firstDigest, secondDigest);
  const before = connectionCount();
  await refusedWith(as.ops.approve({ code: second.code, worker: 'lark', plan_digest: firstDigest, replace: true }), 'pairing_plan_changed');
  assert.equal(connectionCount(), before);
});

await check('W3b', 'v3 628: two pairings in one window never share a digest, and ending an active connection is part of the plan the owner approves', async () => {
  as.ops.stop(); as.store.db.prepare('UPDATE connections SET revoked_at=?,revoked_reason=? WHERE worker=? AND revoked_at IS NULL').run(clock, 'test', 'wren');
  as.ops.start({ worker: 'wren', minutes: 5 });
  as.store.db.prepare("DELETE FROM oidc WHERE model='Interaction'").run();
  const { clientId } = await register(CALLBACK);
  const a = await begin(clientId), b = await begin(clientId);
  const da = entry(a.code).plan_digest, db = entry(b.code).plan_digest;
  assert.notEqual(da, db, 'two pairings of one client in one window share a digest');
  assert.equal(entry(a.code).plan_facts.replaces_connection, '');
  const before = connectionCount();
  await refusedWith(as.ops.approve({ code: b.code, worker: 'wren', plan_digest: da, replace: true }), 'pairing_plan_changed');
  assert.equal(connectionCount(), before);
  const first = await as.ops.approve({ code: b.code, worker: 'wren', plan_digest: db, replace: false });
  // The approval rotated the worker, so a new window and code are needed; the new plan names the connection it would end.
  const next = await newFlow('wren'), view = entry(next.code);
  assert.equal(view.plan_facts.replaces_connection, first.connection_id, 'the plan does not name the connection the approval ends');
  as.ops.stop();
});

await check('W4', 'v3 628: an approval with no digest, or a malformed one, consumes nothing', async () => {
  const flow = await newFlow('lark'), before = connectionCount();
  for (const plan_digest of [undefined, '', 'abc', 'Z'.repeat(64)]) await refusedWith(as.ops.approve({ code: flow.code, worker: 'lark', replace: true, plan_digest }), 'pairing_plan_changed');
  assert.equal(connectionCount(), before); assert.equal(as.store.pairingByCode(flow.code).state, 'pending');
});

await check('W5', 'v3 630 (f): expiry uses the Store clock; approval at exactly expires_at is refused, one millisecond earlier it is allowed, no grace', async () => {
  const late = await newFlow('lark'), lateDigest = entry(late.code).plan_digest, expires = as.store.window().expires_at, before = connectionCount();
  clock = expires; // now == expires_at is not now < expires_at
  const error = await as.ops.approve({ code: late.code, worker: 'lark', plan_digest: lateDigest, replace: true }).then(() => null, e => e);
  assert.ok(error, 'an approval at the window expiry was accepted'); assert.equal(connectionCount(), before);
  clock = Date.now();
  const live = await newFlow('lark'), liveDigest = entry(live.code).plan_digest;
  clock = as.store.window().expires_at - 1;
  assert.equal((await as.ops.approve({ code: live.code, worker: 'lark', plan_digest: liveDigest, replace: true })).approved, true);
  clock = Date.now();
});

await check('W6', 'v3 630 (f): a window cannot be extended; start on an open window is refused and the expiry does not move', async () => {
  as.ops.stop(); const first = as.ops.start({ worker: 'lark', minutes: 5 });
  clock += 60_000;
  const error = (() => { try { as.ops.start({ worker: 'lark', minutes: 10 }); } catch (e) { return e; } })();
  assert.match(error?.message ?? '', /^pairing_window_open: /); assert.equal(new Date(as.store.window().expires_at).toISOString(), first.expires_at);
  clock = Date.now(); as.ops.stop();
});

await check('W7', 'v3 630 (g): a repeated approval, also after a restart, returns the original connection and creates no second connection or grant', async () => {
  const flow = await newFlow('lark'), digest = entry(flow.code).plan_digest;
  const first = await as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: digest, replace: true });
  const grants = () => as.store.db.prepare("SELECT count(*) n FROM oidc WHERE model='Grant'").get().n;
  const before = [connectionCount(), grants()];
  const again = await as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: digest, replace: true });
  assert.equal(again.connection_id, first.connection_id); assert.equal(again.grant_id, first.grant_id); assert.equal(again.already_approved, true);
  assert.deepEqual([connectionCount(), grants()], before);
  as.close(); as = makeAs(); // the reply was lost and the bridge restarted
  const restarted = await as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: digest, replace: true });
  assert.equal(restarted.connection_id, first.connection_id); assert.deepEqual([connectionCount(), grants()], before);
  as.ops.allowCallback({ pattern: CALLBACK });
  // The same code with other facts is not a repeat: it is refused.
  await refusedWith(as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: '0'.repeat(64), replace: true }), 'pairing_plan_changed');
  assert.equal(connectionCount(), before[0]);
});

await check('W8', 'v3 630 (a): the pairing code has at least 128 bits from crypto randomness', async () => {
  assert.ok(PAIRING_CODE_LENGTH * Math.log2(PAIRING_CODE_ALPHABET.length) >= 128, 'generator is narrower than 128 bits');
  assert.equal(new Set(PAIRING_CODE_ALPHABET).size, PAIRING_CODE_ALPHABET.length); assert.equal(PAIRING_CODE_ALPHABET.length, 32);
  const codes = Array.from({ length: 200 }, newPairingCode);
  assert.ok(codes.every(code => code.length === PAIRING_CODE_LENGTH && [...code].every(c => PAIRING_CODE_ALPHABET.includes(c))));
  assert.equal(new Set(codes).size, codes.length); assert.equal(showCode(codes[0]).replaceAll('-', ''), codes[0]);
  const flow = await newFlow('lark'); assert.equal(flow.code.replaceAll('-', '').length, PAIRING_CODE_LENGTH);
  const src = fs.readFileSync(new URL('../src/as-store.mjs', import.meta.url), 'utf8');
  assert.ok(/\brandomInt\b/.test(src.slice(src.indexOf('export const newPairingCode'))) && !/Math\.random/.test(src), 'the generator must use crypto randomness');
});

await check('W9', 'v3 630 (b): a window lasts at most 10 minutes whatever --minutes asks; a longer request is refused, not clamped', async () => {
  as.ops.stop();
  for (const minutes of [11, 30, 60, 600]) {
    const error = (() => { try { as.ops.start({ worker: 'lark', minutes }); } catch (e) { return e; } })();
    assert.ok(error, `${minutes} minutes was accepted`); assert.ok(!as.store.window(), `a window opened after the refusal of ${minutes}`);
  }
  assert.match((() => { try { as.ops.start({ worker: 'lark', minutes: 11 }); } catch (e) { return e.message; } })(), /^pairing_window_too_long: /);
  assert.throws(() => as.store.openWindow('lark', PAIRING_WINDOW_MAX_MINUTES + 1), /pairing_window_too_long/);
  const ok = as.ops.start({ worker: 'lark', minutes: PAIRING_WINDOW_MAX_MINUTES });
  assert.equal(Date.parse(ok.expires_at) - clock, PAIRING_WINDOW_MAX_MINUTES * 60_000); as.ops.stop();
});

await check('W10', 'v3 630 (c): a window is bound to one worker plus a generation that grows on open, rotation and revocation; an older generation is refused', async () => {
  as.ops.stop();
  const gen = () => as.store.workerGeneration('lark');
  const g0 = gen(); as.ops.start({ worker: 'lark', minutes: 5 }); assert.equal(gen(), g0 + 1, 'opening a window did not bump the generation');
  const { clientId } = await register(), flow = await begin(clientId), digest = entry(flow.code).plan_digest;
  assert.equal(as.store.pairingByCode(flow.code).worker_generation, gen());
  const wrongWorker = await as.ops.approve({ code: flow.code, worker: 'duet', plan_digest: digest }).then(() => null, e => e); assert.match(wrongWorker?.message ?? '', /belongs to worker lark/);
  // A revocation before approval makes this code stale. The window stays open, and the old code is refused.
  const other = await newFlow('lark'); await as.ops.approve({ code: other.code, worker: 'lark', plan_digest: entry(other.code).plan_digest, replace: true });
  const gRotated = gen();
  const stale = await begin((await register()).clientId), staleDigest = entry(stale.code).plan_digest;
  as.ops.revoke({ worker: 'lark' }); assert.equal(gen(), gRotated + 1, 'a revocation did not bump the generation');
  const before = connectionCount();
  await refusedWith(as.ops.approve({ code: stale.code, worker: 'lark', plan_digest: staleDigest, replace: true }), 'pairing_plan_changed');
  assert.equal(connectionCount(), before);
  // A code from the previous window of the same worker is refused even when the new window is open and the facts line up.
  const old = await newFlow('lark'), oldPairing = as.store.pairingByCode(old.code);
  as.store.closeWindow(); as.store.openWindow('lark', 5); // a replacement window, without the purge that `connect start` does
  assert.notEqual(oldPairing.worker_generation, gen());
  const oldDigest = pairingPlanDigest({ worker: 'lark', client_id: oldPairing.client_id, redirect_origin: CALLBACK, scopes: oldPairing.scopes, window_id: as.store.window().generation, window_expires_at: as.store.window().expires_at, worker_generation: gen(), repos });
  await refusedWith(as.ops.approve({ code: old.code, worker: 'lark', plan_digest: oldDigest, replace: true }), 'pairing_plan_changed');
  // Rotation: approving with replace ends the old connection, so every older code of that worker is stale.
  as.ops.stop(); as.ops.start({ worker: 'lark', minutes: 5 });
  const first = await begin((await register()).clientId); await as.ops.approve({ code: first.code, worker: 'lark', plan_digest: entry(first.code).plan_digest, replace: true });
  const pendingOld = await begin((await register()).clientId), pendingDigest = entry(pendingOld.code).plan_digest, g1 = gen();
  const second = await begin((await register()).clientId); await as.ops.approve({ code: second.code, worker: 'lark', plan_digest: entry(second.code).plan_digest, replace: true });
  assert.equal(gen(), g1 + 1, 'a rotation did not bump the generation');
  await refusedWith(as.ops.approve({ code: pendingOld.code, worker: 'lark', plan_digest: pendingDigest, replace: true }), 'pairing_plan_changed');
  as.ops.stop();
});

await check('W11', 'v3 630 (d): unknown, expired, finished and closed-window references get one uniform answer, with the same status and text', async () => {
  const bodies = [];
  const record = async res => { bodies.push([res.status, await res.text()]); };
  await record(await hit(`${oauth}/interaction/not-a-real-session`));
  const expired = await newFlow('lark'); clock += 11 * 60_000; await record(await hit(pub + expired.loc, expired.jar)); clock = Date.now();
  const finished = await newFlow('lark');
  await as.ops.approve({ code: finished.code, worker: 'lark', plan_digest: entry(finished.code).plan_digest, replace: true });
  const done = await hit(pub + finished.loc, finished.jar); assert.equal(done.status, 303); await hit(done.headers.get('location'), finished.jar);
  await record(await hit(pub + finished.loc, finished.jar));
  const closed = await newFlow('lark'); as.ops.stop(); await record(await hit(pub + closed.loc, closed.jar));
  const wrongPath = await newFlow('lark'); await record(await hit(`${oauth}/interaction/${'A'.repeat(22)}`, wrongPath.jar));
  assert.equal(bodies.length, 5);
  for (const [status, body] of bodies) { assert.equal(status, bodies[0][0]); assert.equal(body, bodies[0][1]); }
  assert.doesNotMatch(bodies[0][1], /expired|finished|invalid|minutes/i, 'the page names a reason');
  as.ops.stop();
});

await check('W14', 'v3 630 (h): the code never appears in logs, URLs or server-side error text', async () => {
  logs = [];
  const flow = await newFlow('lark'), view = entry(flow.code), raw = flow.code.replaceAll('-', '');
  const errors = [];
  const attempt = async (digest, code = flow.code) => { try { await as.ops.approve({ code, worker: 'lark', plan_digest: digest, replace: true }); } catch (e) { errors.push(e.message); } };
  await attempt('0'.repeat(64)); await attempt('bad'); await attempt(view.plan_digest, 'A'.repeat(PAIRING_CODE_LENGTH));
  await attempt(view.plan_digest); await attempt(view.plan_digest);
  const done = await hit(pub + flow.loc, flow.jar); const location = done.headers.get('location'); await hit(location, flow.jar);
  await hit(`${oauth}/interaction/${raw}`);
  const seen = JSON.stringify(logs) + errors.join('\n') + flow.loc + location;
  for (const form of [raw, flow.code, raw.toLowerCase()]) assert.ok(!seen.includes(form), 'the pairing code leaked into a log, URL or error');
  assert.ok(logs.some(l => l.kind === 'connection_approved'), 'the log capture saw no approval');
  as.ops.stop();
});

// These two run last: they make hundreds of fsynced writes, long enough for the HTTP keep-alive socket to idle out.
const freshStore = name => {
  const home = path.join(root, name); fs.mkdirSync(home, { mode: 0o700 });
  let at = Date.now(); const store = new AsStore(path.join(home, 'as.sqlite'), { now: () => at });
  return { store, advance: ms => { at += ms; } };
};
await check('W12', 'v3 632 (e): registrations are limited per window, per worker over an hour, and once for the whole service', async () => {
  const { store, advance } = freshStore('limits-registration');
  const burst = worker => { store.closeWindow(); store.openWindow(worker, 5); const out = []; for (let i = 0; i < 6; i++) out.push(store.reserveRegistration()); return out.filter(Boolean).length; };
  assert.equal(burst('wren'), 5, 'the per-window limit moved');
  let wren = 5; for (let n = 5; n === 5;) { n = burst('wren'); wren += n; }
  assert.equal(wren, 50, 'the per-worker ceiling is not 10 windows of 5 over the hour');
  assert.equal(burst('wren'), 0, 'a new window gave the worker a fresh budget');
  let duet = 0; for (let n = 5; n === 5;) { n = burst('duet'); duet += n; }
  assert.equal(wren + duet, 100, 'the service-wide ceiling is not 100 attempts over the hour');
  assert.equal(burst('lark'), 0, 'a worker with no attempts of its own passed the service-wide ceiling');
  advance(61 * 60_000); assert.equal(burst('lark'), 5, 'the budget did not come back an hour later');
  store.close();
});

await check('W13', 'v3 632 (e): interaction attempts have the same per-worker and service-wide ceilings, with the usual busy text', async () => {
  const { store } = freshStore('limits-interaction');
  let n = 0;
  const attempt = worker => {
    store.closeWindow(); const window = store.openWindow(worker, 5);
    try { store.admission.run(window.generation, () => store.upsert('Interaction', `i${n++}`, { uid: `u${n}` }, 600)); return true; }
    catch (error) { assert.match(error.error_description ?? error.message, /Too many connection attempts/); return false; }
    finally { store.db.prepare("DELETE FROM oidc WHERE model='Interaction'").run(); }
  };
  let wren = 0; while (attempt('wren')) wren++;
  assert.equal(wren, 50, 'the per-worker interaction ceiling is not 50 an hour');
  let duet = 0; while (attempt('duet')) duet++;
  assert.equal(wren + duet, 100, 'the service-wide interaction ceiling is not 100 an hour');
  assert.equal(attempt('lark'), false); store.close();
});

server.close(); as.close();
if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1); }
console.log('RESULT PASS');
process.exit(0);
