#!/usr/bin/env node
// W6a-12 (v3 line 632 and Amendment 4: "the refusal to give fresh authority during a clock fault or a rolled-back clock
// (lines 232 and 632) stay mandatory now"). A real provider and HTTP listener run over the real Store and its W4 authority
// clock (src/w4-clock.mjs). When the clock is rolled back below its recorded high-water, or the wall clock jumps ahead of
// the elapsed clock, `connect start` and `connect approve` refuse with the typed reason `clock_unverified`, open no window
// and consume no pairing. When the clock is right again the same calls succeed. The 30-second cross-Store bound is not
// built: there is one Store.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { initAsFiles } from '../src/as-files.mjs';
import { createAs } from '../src/as.mjs';
import { Store } from '../src/store.mjs';

const MIN = 60_000, U = 2000;
const CALLBACK = 'https://vendor.example/oauth/callback';
const quiet = { intervalMs: 0, horizonMs: 10 * MIN, maxDrainAgeMs: 1_000_000, maxOldestDueAgeMs: 1_000_000, clockUncertaintyMs: U };

async function rig(t, { wired = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pair-clock-'));
  const c = { mono: 1_000_000, wall: Date.now(), boot: 'boot-a' };
  const store = new Store(path.join(root, 'bridge.db'), { elapsedNow: () => c.mono, wallNow: () => c.wall, bootId: c.boot, capacity: 8, settlement: quiet });
  let as;
  const server = http.createServer(async (req, res) => { if (!as.hostOk(req)) { res.writeHead(421); res.end(); return; } if (!(await as.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const pub = `http://127.0.0.1:${server.address().port}`, resource = `${pub}/secret/mcp`, oauth = `${pub}/secret/oauth`;
  const dir = path.join(root, 'cfg');
  initAsFiles(dir, { publicUrl: pub, allowHttp: true });
  // The same wiring src/server.mjs uses: the AS reads the Store's one authority clock.
  as = createAs({ dir, resource, allowHttp: true, now: () => c.wall, workerNames: () => ['lark'], workerRepos: () => ['org/alpha'], log: () => {},
    ...(wired ? { clockState: () => store.settlement.readClock() } : {}) });
  as.ops.allowCallback({ pattern: CALLBACK });
  t.after(async () => { as.close(); await new Promise(r => server.close(r)); store.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const pending = async () => {
    const reg = await (await fetch(`${oauth}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) })).json();
    const verifier = randomBytes(32).toString('base64url');
    const q = new URLSearchParams({ client_id: reg.client_id, response_type: 'code', redirect_uri: CALLBACK, scope: 'dot-bridge.read dot-bridge.work', state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource });
    const jar = new Map(), get = async url => {
      const res = await fetch(url, { redirect: 'manual', headers: jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {} });
      for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const i = pair.indexOf('='); jar.set(pair.slice(0, i), pair.slice(i + 1)); }
      return res;
    };
    const loc = (await get(`${oauth}/auth?${q}`)).headers.get('location');
    const code = (await (await get(pub + loc)).text()).match(/class="code">([A-Z0-9-]+)</)?.[1];
    assert.ok(code, 'no pairing code was shown');
    const entry = as.ops.pending().pending.find(p => p.code.replaceAll('-', '') === code.replaceAll('-', ''));
    return { code, digest: entry.plan_digest };
  };
  const connections = () => as.store.db.prepare('SELECT count(*) n FROM connections').get().n;
  return { as, store, c, pending, connections };
}
const refusal = async fn => { try { await fn(); } catch (error) { return error; } return null; };

for (const [name, fault, reason] of [
  ['a clock rolled back below its recorded time', c => { c.wall -= 10 * MIN; }, 'wall_below_high_water'],
  ['a wall clock that jumped ahead of the elapsed clock', c => { c.wall += 60 * MIN; }, 'wall_ahead_elapsed'],
]) {
  test(`W6a-12: ${name} refuses to open or approve a pairing window with clock_unverified`, async t => {
    const { as, store, c, pending, connections } = await rig(t);
    assert.equal(store.settlement.drain().status, 'verified');
    // A good clock: a window opens and a pairing waits for the owner.
    as.ops.start({ worker: 'lark', minutes: 5 });
    const flow = await pending();
    const good = { wall: c.wall };
    fault(c);
    // Approving gives fresh authority: refused with the typed reason, nothing consumed.
    const approve = await refusal(() => as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: flow.digest, replace: true }));
    assert.equal(approve?.code, 'clock_unverified', approve?.message);
    assert.equal(approve.reason, reason);
    assert.match(approve.message, /^clock_unverified: /);
    assert.equal(connections(), 0);
    assert.equal(as.store.pairingByCode(flow.code).state, 'pending');
    // Opening a window is fresh authority too: refused, and no window is opened.
    as.ops.stop();
    const start = await refusal(() => as.ops.start({ worker: 'lark', minutes: 5 }));
    assert.equal(start?.code, 'clock_unverified', start?.message);
    assert.equal(as.store.window(), null);
    // The clock is right again: the same calls succeed.
    c.wall = good.wall; c.mono += 0;
    as.ops.start({ worker: 'lark', minutes: 5 });
    const again = await pending();
    assert.equal((await as.ops.approve({ code: again.code, worker: 'lark', plan_digest: again.digest, replace: true })).approved, true);
    assert.equal(connections(), 1);
  });
}

test('W6a-12: clock verification lost across the approval wait refuses at commit and consumes nothing', async t => {
  const { as, store, c, pending, connections } = await rig(t);
  assert.equal(store.settlement.drain().status, 'verified');
  as.ops.start({ worker: 'lark', minutes: 5 });
  const flow = await pending();
  const goodWall = c.wall;
  // The clock was verified when approve began; it is lost while approve awaits (client lookup / grant save), landing
  // exactly at the commit. The commit must re-prove the clock instead of trusting raw time and the pairing expiry.
  const original = as.store.commitApproval;
  as.store.commitApproval = function (args) { c.wall -= 10 * MIN; return original.call(this, args); };
  let approve;
  try { approve = await refusal(() => as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: flow.digest, replace: true })); }
  finally { as.store.commitApproval = original; }
  assert.equal(approve?.code, 'clock_unverified', approve?.message);
  assert.equal(approve.reason, 'wall_below_high_water');
  assert.equal(connections(), 0, 'a connection was committed on an unverified clock');
  assert.equal(as.store.pairingByCode(flow.code).state, 'pending', 'the pairing was consumed by the refused commit');
  // The clock is right again: the same approval succeeds.
  c.wall = goodWall;
  assert.equal((await as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: flow.digest, replace: true })).approved, true);
  assert.equal(connections(), 1);
});

test('W6a-12: a repeated approval that returns an existing connection gives no fresh authority and is still answered', async t => {
  const { as, store, c, pending } = await rig(t);
  store.settlement.drain();
  as.ops.start({ worker: 'lark', minutes: 5 });
  const flow = await pending();
  const first = await as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: flow.digest, replace: true });
  c.wall -= 10 * MIN;
  const again = await as.ops.approve({ code: flow.code, worker: 'lark', plan_digest: flow.digest, replace: true });
  assert.equal(again.connection_id, first.connection_id);
  assert.equal(again.already_approved, true);
});

test('W6a-12: the running bridge hands the Store authority clock to the authorization server', () => {
  const server = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  assert.match(server, /createAs\(\{[^]*?clockState:\(\)=>store\.settlement\.readClock\(\)/, 'src/server.mjs does not pass the Store clock to createAs');
});
