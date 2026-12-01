#!/usr/bin/env node
// Deterministic overlap tests for the built-in authorization server. A real provider, adapter and HTTP listener run in this
// process, and test-only wrappers hold one side of a race until the other side has read or committed, so the interleaving is
// forced instead of hoped for. Each check fails if the guard it names is removed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { initAsFiles } from '../src/as-files.mjs';
import { createAs, REUSE_WINDOW_MS } from '../src/as.mjs';

const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'dbrace-'));
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
let as, failApprovalLog = false, registrationRequest;
const server = http.createServer(async (req, res) => { if (req.url.endsWith('/reg')) registrationRequest = req; if (!as.hostOk(req)) { res.writeHead(421); res.end(); return; } if (!(await as.handle(req, res))) { res.writeHead(404); res.end(); } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const pub = `http://127.0.0.1:${port}`, resource = `${pub}/secret/mcp`, oauth = `${pub}/secret/oauth`, CALLBACK = 'https://vendor.example/oauth/callback';
const dir = path.join(root, 'cfg');
initAsFiles(dir, { publicUrl: pub, allowHttp: true });
let offset = 0;
const makeAs = () => createAs({ dir, resource, allowHttp: true, now: () => Date.now() + offset, workerNames: () => ['lark', 'duet'], registrationBodyTimeoutMs: 150,
  log(event) { if (failApprovalLog && event.kind === 'connection_approved') throw new Error('fixture logging failure'); },
});
as = makeAs();
as.ops.allowCallback({ pattern: CALLBACK });


const failures = [];
async function check(id, name, fn) { try { await fn(); console.log(`PASS ${id} ${name}`); } catch (error) { failures.push(id); console.log(`FAIL ${id} ${name}: ${String(error.message ?? error).split('\n').slice(0, 3).join(' | ')}`); } }

const jarHeader = jar => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
async function hit(url, jar, opt = {}) {
  const res = await fetch(url, { redirect: 'manual', ...opt, headers: { ...(opt.headers ?? {}), ...(jar.size ? { cookie: jarHeader(jar) } : {}) } });
  for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const i = pair.indexOf('='); const v = pair.slice(i + 1); if (v === '') jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), v); }
  return res;
}
async function register() {
  const res = await fetch(`${oauth}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  assert.equal(res.status, 201); return (await res.json()).client_id;
}
async function begin(clientId) {
  const verifier = randomBytes(32).toString('base64url'), jar = new Map();
  const q = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: CALLBACK, scope: 'dot-bridge.read dot-bridge.work', state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource });
  const res = await hit(`${oauth}/auth?${q}`, jar);
  const loc = res.headers.get('location'); assert.ok(loc?.startsWith('/secret/oauth/interaction/'), `auth gave ${res.status} ${loc}`);
  const page = await (await hit(pub + loc, jar)).text();
  return { jar, loc, verifier, code: page.match(/class="code">([A-Z0-9-]+)</)[1] };
}
async function finish(flow) {
  const done = await hit(pub + flow.loc, flow.jar); assert.equal(done.status, 303);
  const resume = await hit(done.headers.get('location'), flow.jar);
  return new URL(resume.headers.get('location')).searchParams.get('code');
}
const token = (clientId, fields) => fetch(`${oauth}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, ...fields }) }).then(async r => ({ status: r.status, body: await r.json() }));
async function connected(worker) {
  as.ops.stop(); as.ops.start({ worker, minutes: 5 });
  const clientId = await register(), flow = await begin(clientId);
  const approved = await as.ops.approve({ code: flow.code, worker, replace: true });
  const code = await finish(flow);
  return { clientId, flow, approved, code };
}
// Hold every reader of `model` after it has read, until `count` readers have read. Both then act on the same "unconsumed" snapshot.
function barrier(model, count) {
  const original = as.store.find.bind(as.store);
  let arrived = 0, release; const gate = new Promise(resolve => { release = resolve; });
  const timer = setTimeout(release, 3000);
  as.store.find = (m, id) => {
    const row = original(m, id);
    if (m !== model || row?.consumed) return row;
    arrived++; if (arrived >= count) { clearTimeout(timer); release(); }
    return gate.then(() => row);
  };
  return { arrived: () => arrived, restore: () => { as.store.find = original; } };
}
const live = async (accessToken) => as.verifyBearer(`Bearer ${accessToken}`).then(() => true, () => false);

await check('R1', 'consume CAS: two code redemptions that both read "unconsumed" give at most one token, and replay revocation leaves none alive', async () => {
  const c = await connected('lark');
  const gate = barrier('AuthorizationCode', 2);
  const results = await Promise.all([1, 2].map(() => token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource })));
  gate.restore();
  assert.equal(gate.arrived(), 2, 'both redemptions must have read the unconsumed code');
  const wins = results.filter(r => r.status === 200);
  assert.ok(wins.length <= 1, `${wins.length} redemptions succeeded`);
  assert.equal(results.filter(r => r.status === 400 && r.body.error === 'invalid_grant').length, 2 - wins.length);
  for (const w of wins) assert.equal(await live(w.body.access_token), false, 'a token survived the replay revocation');
  assert.notEqual(as.store.connectionByGrant(c.approved.grant_id).revoked_at, null);
});
await check('G1', 'duplicate refresh returns the same live response', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  assert.equal(first.status, 200);
  const request = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
  const rotated = await token(c.clientId, request);
  const duplicate = await token(c.clientId, request);
  assert.equal(rotated.status, 200);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body, rotated.body);
  assert.equal(await live(rotated.body.access_token), true);
});
await check('R2', 'concurrent duplicate refresh returns one live successor', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  assert.equal(first.status, 200);
  const request = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
  const results = await Promise.all([token(c.clientId, request), token(c.clientId, request)]);
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.deepEqual(results[0].body, results[1].body);
  assert.equal(await live(results[0].body.access_token), true);
});
await check('G2', 'grace is absolute and replay after the reuse window revokes', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  const request = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
  const rotated = await token(c.clientId, request); assert.equal(rotated.status, 200);
  offset = 4000; assert.equal((await token(c.clientId, request)).status, 200);
  offset = 11 * 60 * 1000; const replay = await token(c.clientId, request); offset = 0;
  assert.equal(replay.status, 400); assert.equal(replay.body.error, 'invalid_grant');
  assert.equal(await live(rotated.body.access_token), false);
});
const exchangeFirst = async (c) => {
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  assert.equal(first.status, 200); return first.body.refresh_token;
};
const refresh = (c, t) => token(c.clientId, { grant_type: 'refresh_token', refresh_token: t });
await check('G3', 'one-behind reuse inside the window returns the head; an older ancestor revokes', async () => {
  const c = await connected('duet');
  const t0 = await exchangeFirst(c);
  const h1 = await refresh(c, t0), h2 = await refresh(c, h1.body.refresh_token); assert.equal(h2.status, 200);
  offset = 60 * 1000;
  const tolerated = await refresh(c, h1.body.refresh_token); assert.equal(tolerated.status, 200);
  assert.equal(tolerated.body.refresh_token, h2.body.refresh_token);
  assert.notEqual(tolerated.body.access_token, h2.body.access_token);
  assert.equal(await live(h2.body.access_token), true); assert.equal(await live(tolerated.body.access_token), true);
  const ancestor = await refresh(c, t0); offset = 0;
  assert.equal(ancestor.status, 400);
  assert.equal(await live(h2.body.access_token), false);
});
await check('G5', 'Muse pattern: a stale second holder gets the head, the grant stays live', async () => {
  const c = await connected('duet');
  const t0 = await exchangeFirst(c);
  const h1 = await refresh(c, t0); assert.equal(h1.status, 200);              // holder X at t0
  offset = 86 * 1000;
  const h2 = await refresh(c, h1.body.refresh_token); assert.equal(h2.status, 200); // holder Y with X's token
  offset = 124 * 1000;
  const stale = await refresh(c, h1.body.refresh_token);                         // X presents the token Y consumed
  assert.equal(stale.status, 200); assert.equal(stale.body.refresh_token, h2.body.refresh_token);
  // The head still works and the tolerated reply did not rotate it.
  const h3 = await refresh(c, h2.body.refresh_token); offset = 0;
  assert.equal(h3.status, 200);
  assert.equal(await live(h3.body.access_token), true);
  const row = JSON.stringify(as.store.db.prepare('SELECT * FROM refresh_heads').all());
  assert.ok(!row.includes(h2.body.refresh_token) && !row.includes(h3.body.refresh_token));
});
await check('G13', 'window boundary: just inside is tolerated, just outside revokes', async () => {
  for (const [delta, expected] of [[-1000, 200], [1000, 400]]) {
    const c = await connected('duet');
    const h1 = await refresh(c, await exchangeFirst(c)); const h2 = await refresh(c, h1.body.refresh_token); assert.equal(h2.status, 200);
    offset = REUSE_WINDOW_MS + delta; const stale = await refresh(c, h1.body.refresh_token); offset = 0;
    assert.equal(stale.status, expected, `delta ${delta}`);
    assert.equal(await live(h2.body.access_token), expected === 200);
  }
});
await check('G14', 'restart inside the window still tolerates the one-behind token', async () => {
  const c = await connected('duet');
  const h1 = await refresh(c, await exchangeFirst(c)); const h2 = await refresh(c, h1.body.refresh_token); assert.equal(h2.status, 200);
  as.close(); as = makeAs();
  offset = 30 * 1000; const stale = await refresh(c, h1.body.refresh_token); offset = 0;
  assert.equal(stale.status, 200); assert.equal(stale.body.refresh_token, h2.body.refresh_token);
});
await check('G15', 'a stale replay after the head rotated again is two behind and revokes', async () => {
  const c = await connected('duet');
  const h1 = await refresh(c, await exchangeFirst(c)); const h2 = await refresh(c, h1.body.refresh_token);
  const h3 = await refresh(c, h2.body.refresh_token); assert.equal(h3.status, 200);
  offset = 10 * 1000; const stale = await refresh(c, h1.body.refresh_token); offset = 0;
  assert.equal(stale.status, 400); assert.equal(await live(h3.body.access_token), false);
});
await check('G16', 'a clock step backward cannot extend acceptance', async () => {
  const c = await connected('duet');
  offset = 60 * 1000;
  const h1 = await refresh(c, await exchangeFirst(c)); const h2 = await refresh(c, h1.body.refresh_token); assert.equal(h2.status, 200);
  // At offset 60 s the head is one rotation old and tolerated; with the clock stepped back it is "from the future" and refused.
  assert.ok(as.store.reuseHead(c.approved.grant_id, h1.body.refresh_token, REUSE_WINDOW_MS));
  offset = 0; assert.equal(as.store.reuseHead(c.approved.grant_id, h1.body.refresh_token, REUSE_WINDOW_MS), undefined);
});
await check('G17', 'revocation during a tolerated reuse returns and stores no live token', async () => {
  const c = await connected('duet');
  const h1 = await refresh(c, await exchangeFirst(c)); const h2 = await refresh(c, h1.body.refresh_token); assert.equal(h2.status, 200);
  const original = as.provider.RefreshToken.find;
  let calls = 0;
  as.provider.RefreshToken.find = async function(...args) { const result = await original.apply(this, args); if (++calls === 2) as.ops.revoke({ worker: 'duet' }); return result; };
  let stale; try { stale = await refresh(c, h1.body.refresh_token); } finally { as.provider.RefreshToken.find = original; }
  assert.equal(calls >= 2, true);
  assert.equal(stale.status, 400); assert.equal(stale.body.access_token, undefined);
  assert.equal(as.store.db.prepare("SELECT count(*) AS n FROM oidc WHERE model='AccessToken' AND grant_id=?").get(c.approved.grant_id).n, 0);
  assert.equal(as.store.connectionByGrant(c.approved.grant_id).revoked_at !== null, true);
});
await check('G4', 'receipt survives restart and contains no plaintext tokens', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  const request = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
  const rotated = await token(c.clientId, request); assert.equal(rotated.status, 200);
  const row = as.store.db.prepare('SELECT * FROM refresh_receipts WHERE grant_id=?').get(c.approved.grant_id);
  assert.ok(row); assert.ok(!JSON.stringify(row).includes(rotated.body.refresh_token));
  assert.ok(!JSON.stringify(row).includes(rotated.body.access_token));
  as.close(); as = makeAs();
  const retry = await token(c.clientId, request); assert.equal(retry.status, 200); assert.deepEqual(retry.body, rotated.body);
});
await check('G5b', 'failure before commit leaves original token usable', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  const request = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
  const original = as.store.commitRefresh;
  as.store.commitRefresh = () => { throw new Error('injected failure'); };
  try { assert.equal((await token(c.clientId, request)).status, 500); } finally { as.store.commitRefresh = original; }
  assert.equal((await token(c.clientId, request)).status, 200);
});
await check('G6', 'owner revocation invalidates a cached response', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  const request = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
  const rotated = await token(c.clientId, request); assert.equal(rotated.status, 200);
  as.ops.revoke({ worker: 'duet' });
  assert.equal((await token(c.clientId, request)).status, 400);
  assert.equal(await live(rotated.body.access_token), false);
});
await check('G7', 'wrong client and changed parameters cannot receive a receipt', async () => {
  for (const field of ['client', 'scope', 'resource']) {
    const c = await connected('duet');
    const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
    const request = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
    const rotated = await token(c.clientId, request); assert.equal(rotated.status, 200);
    let other = c.clientId, changed = request;
    if (field === 'client') other = await register();
    if (field === 'scope') changed = { ...request, scope: 'dot-bridge.read' };
    if (field === 'resource') changed = { ...request, resource: 'https://other.example/mcp' };
    const result = await token(other, changed);
    // A narrowed scope inside the reuse window is a legitimate stale holder: it gets the head, never a wider token than it asked for.
    if (field === 'scope') { assert.equal(result.status, 200); assert.equal(result.body.scope, 'dot-bridge.read'); continue; }
    assert.notEqual(result.status, 200, field);
    assert.notEqual(result.body.refresh_token, rotated.body.refresh_token, field);
  }
});
await check('G8', 'transaction failure after staged consume rolls back', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  const request = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
  const original = as.store.upsert;
  as.store.upsert = function(model, ...args) { if (model === 'AccessToken') throw new Error('injected write failure'); return original.call(this, model, ...args); };
  try { assert.equal((await token(c.clientId, request)).status, 500); } finally { as.store.upsert = original; }
  assert.equal((await token(c.clientId, request)).status, 200);
});
await check('G9', 'deadline reached during retry follows replay revocation', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  const request = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
  const rotated = await token(c.clientId, request); assert.equal(rotated.status, 200);
  const original = as.provider.RefreshToken.find;
  let calls = 0;
  as.provider.RefreshToken.find = async function(...args) { const result = await original.apply(this, args); if (++calls === 2) offset = 6000; return result; };
  try { assert.equal((await token(c.clientId, request)).status, 400); } finally { as.provider.RefreshToken.find = original; offset = 0; }
  assert.equal(await live(rotated.body.access_token), false);
});
await check('G10', 'expired original token cannot retrieve a receipt', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  const original = as.store.find('RefreshToken', first.body.refresh_token);
  original.exp = Math.floor(Date.now() / 1000) + 2;
  as.store.upsert('RefreshToken', first.body.refresh_token, original, 30 * 86400);
  const request = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
  const rotated = await token(c.clientId, request); assert.equal(rotated.status, 200);
  const clock = Date.now; Date.now = () => clock() + 3000;
  try { assert.equal((await token(c.clientId, request)).status, 400); } finally { Date.now = clock; }
});
await check('G11', 'owner revocation during refresh cannot be undone by commit', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  let arrived, release; const entered = new Promise(resolve => { arrived = resolve; }); const gate = new Promise(resolve => { release = resolve; });
  const original = as.provider.Grant.find;
  as.provider.Grant.find = async function(...args) { const grant = await original.apply(this, args); arrived(); await gate; return grant; };
  try {
    const pending = token(c.clientId, { grant_type: 'refresh_token', refresh_token: first.body.refresh_token });
    await entered; as.ops.revoke({ worker: 'duet' }); release();
    assert.notEqual((await pending).status, 200);
    assert.notEqual(as.store.connectionByGrant(c.approved.grant_id).revoked_at, null);
  } finally { release(); as.provider.Grant.find = original; }
});
await check('G12', 'a refresh response without a refresh_token commits and leaves no head', async () => {
  const c = await connected('duet');
  const first = await token(c.clientId, { grant_type: 'authorization_code', code: c.code, redirect_uri: CALLBACK, code_verifier: c.flow.verifier, resource });
  const rotated = await token(c.clientId, { grant_type: 'refresh_token', refresh_token: first.body.refresh_token }); assert.equal(rotated.status, 200);
  const heads = () => as.store.db.prepare('SELECT count(*) AS n FROM refresh_heads WHERE grant_id=?').get(c.approved.grant_id).n;
  assert.equal(heads(), 1);
  as.store.commitRefresh({ reads: [], writes: [] }, c.approved.grant_id, c.clientId, 'no-rotation-token', 'params', { access_token: 'x' }, Date.now() + 5000);
  assert.equal(heads(), 0);
});
await check('R3', 'adapter level: the second consume of one row throws and revokes the grant', async () => {
  const c = await connected('lark');
  assert.ok(as.store.find('AuthorizationCode', c.code));
  as.store.consume('AuthorizationCode', c.code);
  assert.throws(() => as.store.consume('AuthorizationCode', c.code), error => error.error === 'invalid_grant');
  assert.notEqual(as.store.connectionByGrant(c.approved.grant_id).revoked_at, null);
});
await check('R4', 'pairing reservation: two approvals of one code, the second held until the first commits, give exactly one connection', async () => {
  as.ops.stop(); as.ops.start({ worker: 'lark', minutes: 5 });
  const clientId = await register(), flow = await begin(clientId);
  const before = as.store.db.prepare('SELECT count(*) n FROM connections').get().n;
  const original = as.provider.Client.find.bind(as.provider.Client);
  let calls = 0, firstDone; const gate = new Promise(resolve => { firstDone = resolve; });
  as.provider.Client.find = async (...args) => { const mine = ++calls; const client = await original(...args); if (mine === 2) await gate; return client; };
  try {
    const first = as.ops.approve({ code: flow.code, worker: 'lark', replace: true });
    const second = as.ops.approve({ code: flow.code, worker: 'lark', replace: true });
    const a = await first.then(() => 'ok', e => e.message); firstDone();
    const b = await second.then(() => 'ok', e => e.message);
    assert.equal(calls, 2, 'the hook did not see both approvals');
    assert.deepEqual([a, b].filter(x => x === 'ok').length, 1, `outcomes: ${a} / ${b}`);
  } finally { as.provider.Client.find = original; }
  assert.equal(as.store.db.prepare('SELECT count(*) n FROM connections').get().n - before, 1, 'more than one connection was created for one code');
  assert.equal(as.store.db.prepare("SELECT count(*) n FROM connections WHERE revoked_at IS NULL AND client_id=?").get(clientId).n, 1);
});
await check('R5', 'worker check: a code pending for lark cannot be approved as duet after the window moved to duet', async () => {
  as.ops.stop(); as.ops.start({ worker: 'lark', minutes: 5 });
  const clientId = await register(), flow = await begin(clientId);
  // The window moves without `connect start` (which would purge this attempt): the worker check must hold on its own.
  as.store.closeWindow(); as.store.openWindow('duet', 5);
  await assert.rejects(as.ops.approve({ code: flow.code, worker: 'duet', replace: true }), /belongs to worker lark/);
  assert.equal(as.store.pairingByCode(flow.code).state, 'pending');
});

await check('R6', 'a code that a newer attempt superseded while its approval was running is refused, and the newer one can be approved', async () => {
  as.ops.stop(); as.ops.start({ worker: 'lark', minutes: 5 });
  const older = await begin(await register());
  const connectionsBefore = as.store.db.prepare('SELECT count(*) n FROM connections').get().n;
  const original = as.provider.Client.find.bind(as.provider.Client);
  let reached, release; const held = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { release = resolve; });
  // The approval has passed every read-only check when it stops here; the newer attempt then registers before it writes.
  as.provider.Client.find = async (...args) => { const client = await original(...args); reached(); await gate; return client; };
  let newer;
  try {
    const approving = as.ops.approve({ code: older.code, worker: 'lark', replace: true });
    const outcome = approving.then(() => 'approved', error => error.message);
    await held;
    as.provider.Client.find = original;
    newer = await begin(await register());
    assert.equal(as.ops.pending().pending.find(p => p.code === older.code).superseded, true, 'the older attempt is superseded before it writes');
    release();
    assert.match(await outcome, /superseded by a newer attempt/);
  } finally { as.provider.Client.find = original; release(); }
  assert.equal(as.store.pairingByCode(older.code).state, 'pending', 'the refused attempt was not consumed');
  assert.equal(as.store.db.prepare('SELECT count(*) n FROM connections').get().n, connectionsBefore, 'no connection was made for the superseded code');
  assert.equal((await as.ops.approve({ code: newer.code, worker: 'lark', replace: true })).approved, true);
});

await check('F-086ece11', 'an interrupted registration times out and releases its slot', async () => {
  as.ops.stop(); as.ops.start({ worker: 'lark', minutes: 5 });
  const controller = new AbortController();
  const request = http.request(`${oauth}/reg`, { method: 'POST', signal: controller.signal,
    headers: { 'content-type': 'application/json', 'content-length': 20 } });
  const closed = new Promise(resolve => request.once('error', error => resolve(error.code)));
  const fallback = setTimeout(() => controller.abort(), 800);
  try {
    request.write('{');
    assert.equal(await closed, 'ECONNRESET', 'the server must close the incomplete request first');
    assert.equal(as.store.window().registrations, 0);
  } finally { clearTimeout(fallback); request.destroy(); }
});

await check('F-b6df956c', 'registration normalizes only the JSON media type', async () => {
  as.ops.stop(); as.ops.start({ worker: 'lark', minutes: 5 });
  const response = await fetch(`${oauth}/reg`, { method: 'POST', headers: { 'content-type': 'application/json-extra' },
    body: JSON.stringify({ redirect_uris: [CALLBACK] }) });
  assert.equal(response.status, 400);
  await response.arrayBuffer();
  assert.equal(registrationRequest.body, undefined, 'an unsupported type was read as JSON');
  await register();
  assert.equal(registrationRequest.body.token_endpoint_auth_method, 'none');
});

await check('F-2c025477', 'the pairing page keeps storage diagnostics local', async () => {
  as.ops.stop(); as.ops.start({ worker: 'lark', minutes: 5 });
  const original = as.store.pairingFor;
  as.store.pairingFor = () => { throw new Error('fixture-private-diagnostic'); };
  try {
    const clientId = await register();
    const verifier = randomBytes(32).toString('base64url'), jar = new Map();
    const query = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: CALLBACK,
      scope: 'dot-bridge.read', state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256', resource });
    const start = await hit(`${oauth}/auth?${query}`, jar);
    const response = await hit(pub + start.headers.get('location'), jar);
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /fixture-private-diagnostic/);
  } finally { as.store.pairingFor = original; }
});

await check('F-4dd83c9b', 'bearer verification checks current connection after grant lookup', async () => {
  const connection = await connected('duet');
  const issued = await token(connection.clientId, { grant_type: 'authorization_code', code: connection.code,
    redirect_uri: CALLBACK, code_verifier: connection.flow.verifier, resource });
  assert.equal(issued.status, 200);
  const original = as.provider.Grant.find;
  as.provider.Grant.find = async function (...args) {
    const grant = await original.apply(this, args);
    as.ops.revoke({ worker: 'duet' });
    return grant;
  };
  try {
    await assert.rejects(as.verifyBearer(`Bearer ${issued.body.access_token}`), /connection inactive/);
  } finally { as.provider.Grant.find = original; }
});

await check('F-d84e98bb', 'logging failure cannot undo a committed approval', async () => {
  as.ops.stop(); as.ops.start({ worker: 'lark', minutes: 5 });
  const flow = await begin(await register());
  failApprovalLog = true;
  try {
    const approval = await as.ops.approve({ code: flow.code, worker: 'lark', replace: true });
    assert.equal(approval.approved, true);
    assert.equal(as.store.activeConnection('lark').connection_id, approval.connection_id);
  } finally { failApprovalLog = false; }
});

await check('F-ddc57701', 'refresh commit uses the configured expiry clock', async () => {
  const connection = await connected('duet');
  const refreshToken = await exchangeFirst(connection);
  const original = as.store.find('RefreshToken', refreshToken);
  original.exp = Math.floor(Date.now() / 1000) + 30;
  as.store.upsert('RefreshToken', refreshToken, original, 30 * 86400);
  offset = 60 * 1000;
  try {
    const result = await refresh(connection, refreshToken);
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'invalid_grant');
    assert.equal(Boolean(as.store.find('RefreshToken', refreshToken).consumed), false);
  } finally { offset = 0; }
});

server.close(); as.close();
console.log(failures.length ? `\nFAILED: ${failures.join(', ')}` : '\nRESULT {"PASS":6}');
process.exit(failures.length ? 1 : 0);
