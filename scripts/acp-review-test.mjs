#!/usr/bin/env node
// Deterministic review reproductions: isolated adapters and a controllable admin socket, never the live service.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendAdapterStderr, startAdapter } from './acp-client.mjs'; import { answerReceiptProof } from '../src/answer-owner-receipt.mjs';
import { runtimeBlock, envelope } from './acp-t3-fixtures.mjs';
import { Store } from '../src/store.mjs';
import { parseWorkers } from '../src/workers.mjs';
import { competingWrites } from './store-competing-writers.mjs';
import * as bridge from '../src/acp-bridge.mjs';
const { promptText, parsePrompt, adminRequest, repoInputs, NO_REPO_NOTE } = bridge;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function waitFor(test, label, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await test()) return; await sleep(10); }
  throw new Error(`timed out: ${label}`);
}
async function bounded(promise, ms = 5000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('request did not return in time')), ms); })]); }
  finally { clearTimeout(timer); }
}
async function fixture(test) {
  const tempBase = tmpdir();
  const home = await mkdtemp(join(tempBase, 'dalan-acp-review-'));
  const stateDir = join(home, 'state'), cwd = join(home, 'plain');
  const socketName = 'admin.sock', socketPrefix = 'dacp-';
  const proposed = join(tempBase, socketPrefix + 'XXXXXX', socketName);
  const socketBase = Buffer.byteLength(proposed) <= 100 ? tempBase : '/tmp';
  let socketDir;
  const rows = new Map(), adapters = [], sockets = new Set();
  let hook = async () => false;
  const json = (res, value, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      let bytes = ''; for await (const b of req) bytes += b;
      const body = bytes ? JSON.parse(bytes) : {}, rid = url.searchParams.get('id') ?? body.id ?? body.assignment?.request_id;
      if (await hook({ req, res, url, body, rid, json })) return;
      const row = rows.get(rid);
      if (url.pathname === '/get') return row ? json(res, {target_worker:'dot',request_id:rid,...row}) : json(res, { error: 'assignment not found' }, 400);
      if (url.pathname === '/status') return json(res, { default_worker: 'dot', counts: [], throttle: {} });
      if (url.pathname === '/submit-preview') return json(res, { dry_run: true, stored: false, verdict: 'admissible', reasons: [] });
      if (url.pathname === '/submit') { rows.set(rid, { assignment: body.assignment, target_worker: body.worker ?? 'dot', status: 'queued' }); return json(res, { status: 'queued' }); }
      if (url.pathname === '/cancel') {
        if (row?.status === 'queued') row.status = 'cancelled';
        return json(res, { status: row?.status, cancelled: row?.status === 'cancelled' });
      }
      if (url.pathname === '/owner-states') return json(res, { states: body.items.map(i => ({ status: rows.get(i.id)?.status })) });
      if (url.pathname === '/wait') { await sleep(20); return json(res, { status: row?.status === 'queued' ? 'timeout' : row?.status }); }
      json(res, { error: 'unknown route' }, 400);
    } catch (e) { if (!res.destroyed) json(res, { error: e.message }, 500); }
  });
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  try {
    await mkdir(cwd);
    socketDir = mkdtempSync(join(socketBase, socketPrefix));
    chmodSync(socketDir, 0o700);
    const socket = join(socketDir, socketName);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, () => { server.off('error', reject); resolve(); });
    });
    const adapter = async (extra = {}) => {
      const a = startAdapter({ HOME: home, DALAN_HOME: home, DOT_ACP_SOCKET: socket, DOT_ACP_SECRET_FILE: join(home, 'secret'), DOT_ACP_STATE_DIR: stateDir, DOT_ACP_HEARTBEAT_MS: '50', DOT_ACP_CANCEL_BUDGET_MS: '50', ...extra });
      adapters.push(a); await a.init(); return a;
    };
    const state = async id => { try { return JSON.parse(await readFile(join(stateDir, `${id}.json`), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
    // A persisted intent is written before submission: require both the owner row and the admitted session.
    const waitForAdmission = async (sid, rid) => {
      let pending;
      await waitFor(async () => {
        if (!rows.get(rid)?.assignment) return false;
        pending = (await state(sid))?.pending;
        return pending?.rid === rid && pending.submission_pending !== true;
      }, `admitted fixture request ${rid}`);
      return pending;
    };
    const finish = (rid, text) => {
      const row = rows.get(rid);
      assert.ok(row, `cannot finish fixture request ${rid} before submission`);
      row.status = 'finished'; row.report = { outcome: 'completed', result: text };
    };
    await test({ home, socket, cwd, rows, adapter, state, waitForAdmission, finish, hook: fn => { hook = fn; } });
  } finally {
    for (const a of adapters) a.kill('SIGKILL');
    await Promise.all(adapters.map(a => a.exited));
    for (const s of sockets) s.destroy();
    if (server.listening) await new Promise(r => server.close(r));
    try { if (socketDir) await rm(socketDir, { recursive: true, force: true }); }
    finally { await rm(home, { recursive: true, force: true }); }
  }
}
const cases = new Map();
function registerCase(id, run) {
  assert(!cases.has(id), `duplicate ACP review case ${id}`);
  cases.set(id, run);
}
const activeQuestionClaim = { state: 'active', epoch: 3, claim_id: 'fixture-claim', lease_expires_at: '2099-01-01T00:00:00Z' };
const withQuestionClaim = question => ({ epoch: activeQuestionClaim.epoch, claim_id: activeQuestionClaim.claim_id, ...question });
// BEGIN wait batch fixture
registerCase(37, async () => {
  const status = (queued, free_lanes, median = 1) => ({default_worker:'fixture',median_job_minutes:median,
    by_worker:{fixture:{queued_normal:queued,free_lanes}}});
  assert.equal(bridge.expectedWait(status(3,4),'fixture').minutes_estimate,0);
  assert.equal(bridge.expectedWait(status(8,4),'fixture').minutes_estimate,2);
  assert.match(bridge.withExpectedWait('accepted',status(3,4),'fixture'),/Expected wait: 0 minutes/);
  assert.match(bridge.withExpectedWait('accepted',status(8,0),'fixture'),/Expected wait: unknown/);
  // Only the jobs ahead count (M-329): four queued with two open lanes and a median of 3 minutes is two whole waves, 6 minutes.
  assert.equal(bridge.expectedWait(status(4,2,3),'fixture').queued,4,'queued is the jobs ahead, as the estimate counts');
  assert.equal(bridge.expectedWait(status(4,2,3),'fixture').minutes_estimate,6);
  // A post-submit snapshot reads the same: four ahead of the joined job.
  const post = {default_worker:'fixture',median_job_minutes:3,
    dispatch:{by_worker:{fixture:{queued_ahead:4,free_lanes:2}}}};
  assert.equal(bridge.expectedWait(post,'fixture').queued,4);
  assert.equal(bridge.expectedWait(post,'fixture').minutes_estimate,6);
  // Five ahead is a second discriminating shape: two whole waves of three minutes.
  assert.equal(bridge.expectedWait(status(5,2,3),'fixture').minutes_estimate,6);
  assert.match(bridge.withExpectedWait('accepted',status(5,2,3),'fixture'),/Expected wait: about 6 min/);
  // Zero ahead with open lanes is 0 minutes.
  const none = {default_worker:'fixture',median_job_minutes:3,
    dispatch:{by_worker:{fixture:{queued_ahead:0,free_lanes:2}}}};
  assert.equal(bridge.expectedWait(none,'fixture').minutes_estimate,0);
  assert.match(bridge.withExpectedWait('accepted',none,'fixture'),/Expected wait: 0 minutes/);
  // A paused worker is unchanged: no estimate, whatever the count.
  const paused = {default_worker:'fixture',median_job_minutes:3,
    by_worker:{fixture:{queued_normal:4,free_lanes:2,paused:true}}};
  assert.equal(bridge.expectedWait(paused,'fixture').minutes_estimate,null);
  assert.match(bridge.withExpectedWait('accepted',paused,'fixture'),/Expected wait: paused/);
  // The submit line uses the same jobs-ahead count.
  assert.match(bridge.withExpectedWait('accepted',status(4,2,3),'fixture'),/Expected wait: about 6 min/);
});
// END wait batch fixture

registerCase(1, async () => fixture(async f => {
  const held = deferred(), entered = deferred(); let first = true;
  f.hook(async ({ url, rid }) => {
    if (url.pathname === '/get' && rid === 'review_turn_a' && first) { first = false; entered.resolve(); await held.promise; }
    return false;
  });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const pa = a.prompt(sid, '[dot-decision:review_turn_a]\nold brief');
  await entered.promise; a.cancel(sid);
  assert.equal((await bounded(pa)).result?.stopReason, 'cancelled');
  const pb = a.prompt(sid, '[dot-decision:review_turn_b]\nnew brief');
  await f.waitForAdmission(sid, 'review_turn_b');
  held.resolve();
  // A was cancelled before its submit, so its acquire stops there: A is never submitted.
  await sleep(300);
  assert.equal(f.rows.has('review_turn_a'), false, 'cancelled A is never submitted');
  assert.equal((await f.state(sid))?.pending?.rid, 'review_turn_b', 'stale A must not clear B');
  f.finish('review_turn_b', 'B RESULT');
  assert.equal((await bounded(pb)).result?.stopReason, 'end_turn');
  assert.equal(a.text('agent_message_chunk'), 'B RESULT');
}));
registerCase(2, async () => fixture(async f => {
  const shim = join(f.home, 'slowgit'), marker = join(f.home, 'git-started');
  const release = join(f.home, 'release-git');
  const lateSubmit = deferred(), previewEntered = deferred(), releasePreview = deferred(), previewSent = deferred();
  f.hook(async ({ res, url }) => {
    if (url.pathname === '/submit-preview') {
      res.once('finish', previewSent.resolve);
      previewEntered.resolve();
      await releasePreview.promise;
    }
    if (url.pathname === '/submit') lateSubmit.resolve(true);
    return false;
  });
  await mkdir(shim);
  await writeFile(join(shim, 'git'), '#!/bin/sh\nprintf started > "$GIT_STARTED"\nwhile [ ! -e "$GIT_RELEASE" ]; do sleep 0.01; done\nexit 1\n', { mode: 0o755 });
  const a = await f.adapter({ PATH: `${shim}:${process.env.PATH}`, GIT_STARTED: marker, GIT_RELEASE: release, DOT_ACP_CANCEL_BUDGET_MS: '5000' });
  try {
    const sid = (await a.newSession(f.cwd)).sessionId;
    const prompt = a.prompt(sid, '[dot-decision:review_slow_git]\nslow git acquisition');
    await waitFor(async () => { try { await readFile(marker); return true; } catch { return false; } }, 'git started');
    const start = performance.now(); a.cancel(sid);
    assert.equal((await bounded(prompt, 10000)).result?.stopReason, 'cancelled');
    assert.ok(performance.now() - start < 10000, 'cancel response must arrive while git is still held');
    // Keep git blocked until the cancellation response, then wait for the post-Git preview boundary.
    await writeFile(release, 'release');
    await bounded(previewEntered.promise, 5000);
    releasePreview.resolve();
    await bounded(previewSent.promise);
    const submitted = await Promise.race([lateSubmit.promise, sleep(500).then(() => false)]);
    assert.equal(submitted, false, 'the cancelled turn must not submit after preview responds');
    assert.equal(f.rows.has('review_slow_git'), false, 'a turn cancelled before its submit leaves no job');
  } finally {
    // Do not leave the held shim behind if an assertion fails before the normal release.
    await writeFile(release, 'release').catch(() => {});
    releasePreview.resolve();
  }
}));
registerCase(3, async () => fixture(async f => {
  const user = '[dot-decision:review_tags_root]\nExplain <runtime_info> and this example:\n<user_request>\n[dot-decision:other_root]\nexample\n</user_request>\nKeep the surrounding text.';
  const block = text => ({ type: 'text', text });
  assert.equal(bridge.unwrapUserRequest(user), user, 'embedded tags cannot truncate bare user text');
  assert.equal(promptText([block(user)]), user);
  assert.equal(promptText([block(user), block(runtimeBlock)]), user);
  assert.equal(promptText([block(envelope(user)), block(runtimeBlock)]), user);
  assert.equal(promptText([block(user), block('<runtime_info>x</runtime_info>')]), `${user}\n<runtime_info>x</runtime_info>`);
  assert.equal(promptText([block(runtimeBlock)]), runtimeBlock, 'one user block is never discarded');
  assert.equal(parsePrompt(promptText([block(user)])).requestRoot, 'review_tags_root');
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const p = a.promptBlocks(sid, [block(envelope(user)), block(runtimeBlock)]);
  await waitFor(() => f.rows.has('review_tags_root'), 'outer root queued');
  assert.equal(f.rows.get('review_tags_root').assignment.brief, parsePrompt(user).brief);
  assert.ok(!f.rows.has('other_root'));
  f.finish('review_tags_root', 'TAGS RESULT');
  assert.equal((await bounded(p)).result?.stopReason, 'end_turn');
  const followup = user.replaceAll('review_tags_root', 'review_tags_followup');
  const next = a.promptBlocks(sid, [block(followup), block(runtimeBlock)]);
  await waitFor(() => f.rows.has('review_tags_followup'), 'unwrapped follow-up submitted');
  assert.equal(f.rows.get('review_tags_followup').assignment.brief, parsePrompt(followup).brief);
  f.finish('review_tags_followup', 'FOLLOW-UP RESULT');
  assert.equal((await bounded(next)).result?.stopReason, 'end_turn');
}));
registerCase(4, async () => {
  for (const steer of [false, true]) await fixture(async f => {
    const root = steer ? 'review_expired_steer' : 'review_expired_restore';
    const brief = 'the original assignment', a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
    const submitEntered = deferred(), releaseSubmit = deferred();
    f.hook(async ({ url, rid }) => {
      if (url.pathname === '/submit' && rid === root) {
        submitEntered.resolve();
        await releaseSubmit.promise;
      }
      return false;
    });
    const original = a.prompt(sid, `[dot-decision:${root}]\n${brief}`);
    try {
      await bounded(submitEntered.promise);
      const pending = (await f.state(sid))?.pending;
      assert.equal(pending?.rid, root);
      assert.equal(pending?.submission_pending, true);
      assert.equal(f.rows.has(root), false, 'saved intent can exist before its owner row');
    } finally {
      releaseSubmit.resolve();
    }
    await f.waitForAdmission(sid, root);
    let b;
    if (steer) {
      // A failed cancel leaves queued recovery state in the same process; expiry can precede the steer.
      f.hook(async ({ url, res, json }) => {
        if (url.pathname !== '/cancel') return false;
        json(res, { error: 'temporary outage' }, 503); return true;
      });
      a.cancel(sid,{dalanControl:{intent:'interrupt_wait'}}); assert.equal((await bounded(original)).result?.stopReason,'cancelled');
      f.hook(async () => false); b = a;
    } else {
      a.kill('SIGKILL'); await a.exited;
      b = await f.adapter(); await b.loadSession(sid, f.cwd);
    }
    // State files have only the hash; the owner read must supply the original brief without its repository note.
    f.rows.get(root).assignment.brief = `${NO_REPO_NOTE}\n\n${brief}`;
    f.rows.get(root).status = 'cancelled'; f.rows.get(root).cancelled_reason = 'expired';
    const text = steer ? 'also check the follow-up' : 'Continue where you left off.';
    const p = b.prompt(sid, text);
    // Distinguish the two recovery routes if a hosted test stalls, and reject
    // a bogus legacy lookup even when the eventual retry happens to succeed.
    const mode=steer?'same-process steer':'restored child';
    let ended;
    void p.then(value=>{ended=value;},error=>{ended={error};});
    const observed=[];
    f.hook(async ({url,rid})=>{if(url.pathname==='/get')observed.push(rid);return false;});
    await waitFor(()=>{
      if(ended?.error)throw new Error(`${mode}: prompt ended before ordinary expiry retry: ${ended.error.message}`);
      return f.rows.has(`${root}_r2`);
    }, `${mode}: retry of original root`);
    assert(!observed.some(id=>/^undefined(?:_r\d+)?$/.test(id)),`${mode}: no lookup for a missing legacy root`);

    assert.equal(f.rows.get(`${root}_r2`).assignment.brief, brief);
    f.finish(`${root}_r2`, 'RETRIED RESULT');
    assert.equal((await bounded(p)).result?.stopReason, 'end_turn');
    assert.equal(b.text('agent_message_chunk'), steer ? `RETRIED RESULT\n\nnot sent to the worker: ${text}` : 'RETRIED RESULT');
  });
});
registerCase(5, async () => fixture(async f => {
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId, root = 'review_process_old';
  const pa = a.prompt(sid, `[dot-decision:${root}]\nold job`);
  await f.waitForAdmission(sid, root);
  const b = await f.adapter(); await b.loadSession(sid, f.cwd);
  const held = deferred(), entered = deferred(); let first = true;
  f.hook(async ({ url, rid }) => {
    if (url.pathname === '/get' && rid === root && f.rows.get(root).status === 'finished' && first) { first = false; entered.resolve(); await held.promise; }
    return false;
  });
  f.finish(root, 'OLD RESULT'); await bounded(entered.promise);
  const competing = await bounded(b.prompt(sid, 'Continue where you left off.'));
  assert.equal(competing.error?.code, -32000, 'a second process cannot own an active session');
  assert.match(competing.error.message, /session.*another adapter/);
  assert.equal((await f.state(sid)).pending.rid, root);
  held.resolve(); assert.equal((await bounded(pa)).result?.stopReason, 'end_turn');
  // B loaded stale state before A finished. On obtaining ownership it must read the latest state.
  const pb = b.prompt(sid, '[dot-decision:review_process_new]\nnew job');
  await f.waitForAdmission(sid, 'review_process_new');
  f.finish('review_process_new', 'NEW RESULT');
  assert.equal((await bounded(pb)).result?.stopReason, 'end_turn');
  assert.equal(b.text('agent_message_chunk'), 'NEW RESULT');
  // A killed owner must leave a lock that the next adapter takes over and leave the saved assignment recoverable.
  const pc = b.prompt(sid, '[dot-decision:review_process_crash]\nsurvive owner crash');
  await f.waitForAdmission(sid, 'review_process_crash');
  b.kill('SIGKILL'); await b.exited; await pc;
  const c = await f.adapter(); await c.loadSession(sid, f.cwd);
  const pd = c.prompt(sid, 'Continue where you left off.');
  await waitFor(() => c.rawText('agent_message_chunk').includes('re-attached'), 'lock released after crash');
  f.finish('review_process_crash', 'CRASH RESULT');
  assert.equal((await bounded(pd)).result?.stopReason, 'end_turn');
  const earlySid = (await c.newSession(f.cwd)).sessionId;
  const early = c.prompt(earlySid, '[dot-decision:review_cancel_lock]\nstop before ownership');
  c.cancel(earlySid);
  assert.equal((await bounded(early, 2000)).result?.stopReason, 'cancelled');
  // The portable lock is taken in microseconds (the flock helper took a process spawn), so the cancel can arrive after the submit
  // started. Either nothing was submitted, or the row it created was cancelled: no live job may remain.
  assert.ok(!f.rows.has('review_cancel_lock') || f.rows.get('review_cancel_lock').status === 'cancelled', 'cancel around lock acquisition leaves no live job');
}));
registerCase(6, async () => fixture(async f => {
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const p = a.prompt(sid, '[dot-decision:review_external_cancel]\nfirst job');
  await f.waitForAdmission(sid, 'review_external_cancel');
  f.rows.get('review_external_cancel').status = 'cancelled';
  const terminal = await bounded(p);
  assert.equal(terminal.error?.code, -32000); assert.match(terminal.error.message, /was cancelled/);
  assert.equal(await f.state(sid), null, 'terminal cancellation removes matching pending state');
  const next = a.prompt(sid, '[dot-decision:review_after_cancel]\nsecond job');
  await waitFor(() => f.rows.has('review_after_cancel'), 'new root admitted');
  f.finish('review_after_cancel', 'NEXT RESULT');
  assert.equal((await bounded(next)).result?.stopReason, 'end_turn');
}));
registerCase(7, async () => fixture(async f => {
  const file = join(f.home, 'admission.db'), store = new Store(file);
  const payload = id => ({ schema_version: 1, request_id: id, brief: 'admission race', inputs: [], expected_output: 'test', execution_scope: 'read-only' });
  const args = id => [payload(id), { mode: 'none' }, '', 'owner', false, null, 'normal', { source: 'agent' }, payload(id), 10];
  try {
    const operations = Array.from({ length: 20 }, (_, i) => ({ method: 'submit', args: args(`review_cap_${i}`) }));
    operations[0].holdMs = 100;
    const results = await competingWrites(file, operations, { firstHoldsLock: true, busyTimeoutMs: 30000 });
    assert.equal(results.filter(r => r.result?.status === 'queued').length, 10, 'exactly ten competing submissions admitted');
    assert.equal(results.filter(r => /queue is full/.test(r.error)).length, 10);
    assert.equal(store.db.prepare("SELECT count(*) n FROM assignments WHERE status='queued'").get().n, 10);
    // The cap counts only the submission's own priority: ten queued normal jobs do not refuse a capped background job,
    // and queued background jobs do not refuse a capped normal job.
    const bgArgs = id => { const x = args(id); x[6] = 'background'; return x; };
    assert.equal(store.submit(...bgArgs('review_cap_bg')).duplicate, false, 'normal rows do not fill a background cap');
    assert.throws(() => store.submit(...args('review_cap_over')), /queue is full \(10 queued/, 'normal rows still fill a normal cap');
    const existing = store.db.prepare('SELECT request_id FROM assignments LIMIT 1').get().request_id;
    const attaches = await competingWrites(file, Array.from({ length: 4 }, () => ({ method: 'submit', args: args(existing) })), { busyTimeoutMs: 30000 });
    assert.ok(attaches.every(r => r.result?.duplicate), 'duplicates attach at capacity');
    store.submit(payload('review_uncapped'), { mode: 'none' }, '', 'owner'); // existing callers keep their uncapped behavior
    const expired = store.db.prepare('SELECT request_id FROM assignments LIMIT 2').all();
    for (const row of expired) store.db.prepare('UPDATE assignments SET valid_until=? WHERE request_id=?').run('2000-01-01T00:00:00.000Z', row.request_id);
    assert.equal(store.submit(...args('review_live_only')).duplicate, false, 'expired rows do not consume admission');
    assert.throws(() => store.submit(...args('review_bad_cap').slice(0, -1), 0), /invalid max_queued/);
  } finally { store.db.close(); }
  let cap;
  f.hook(async ({ url, body }) => { if (url.pathname === '/submit') cap = body.max_queued; return false; });
  const a = await f.adapter({ DOT_ACP_INFLIGHT_CAP: '3' }), sid = (await a.newSession(f.cwd)).sessionId;
  const p = a.prompt(sid, '[dot-decision:review_cap_forward]\nforward the cap');
  await waitFor(() => f.rows.has('review_cap_forward'), 'adapter submission');
  assert.equal(cap, 3, 'adapter forwards its cap to atomic admission (which counts only same-priority work)');
  a.cancel(sid); await bounded(p);
}));
registerCase(8, async () => fixture(async f => {
  // These requests connect successfully but receive no headers/body. Each route has an absolute deadline.
  f.hook(async () => true);
  for (const route of ['/status', '/get?id=missing', '/submit', '/owner-states', '/wait?id=missing&timeout=1']) {
    await assert.rejects(bounded(adminRequest(f.socket, route, { timeoutMs: 50 }), 500), e => e.kind === 'transport' && /deadline/.test(e.message));
  }
  let waits = 0;
  f.hook(async ({ url }) => { if (url.pathname === '/wait') { waits++; return true; } return false; });
  const a = await f.adapter({ DOT_ACP_OUTAGE_MS: '100', DOT_ACP_RESTART_RETRY_MS: '0', DOT_ACP_HTTP_TIMEOUT_MS: '50', DOT_ACP_HTTP_GRACE_MS: '50' });
  const sid = (await a.newSession(f.cwd)).sessionId;
  const start = Date.now(), p = a.prompt(sid, '[dot-decision:review_stalled_wait]\nbridge accepts but never responds');
  const result = await bounded(p, 4000);
  assert.equal(result.error?.code, -32000); assert.match(result.error.message, /bridge unreachable/);
  assert.ok(waits >= 2, 'deadline feeds the existing outage retry loop');
  assert.ok(Date.now() - start >= 1000, 'long poll gets its requested interval before timing out');
  assert.equal((await f.state(sid))?.pending.rid, 'review_stalled_wait', 'outage retains recovery state');
}));
registerCase(9, async () => fixture(async f => {
  const git = (...args) => {
    const r = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  await writeFile(join(f.cwd, 'a.txt'), 'one'); git('add', '.'); git('commit', '-qm', 'one');
  const head = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', 'https://github.com/example/selected.git');
  git('update-ref', 'refs/remotes/upstream/main', head);
  assert.deepEqual(await repoInputs(f.cwd), { inputs: [], note: NO_REPO_NOTE }, 'upstream cannot prove origin contains HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/upstream/main');
  assert.deepEqual(await repoInputs(f.cwd), { inputs: [], note: NO_REPO_NOTE }, 'symbolic remote HEAD is not an origin branch');
  git('update-ref', 'refs/remotes/origin/main', head);
  assert.deepEqual((await repoInputs(f.cwd)).inputs, [{ github_repo: 'example/selected', base_sha: head, head_sha: head }]);
}));
// bridgeRefusal holds only on evidence: a pause or an owner-confirmed break. An inferred break and reached usage estimates hold nothing.
registerCase(10, async () => {
  const brk = source => ({ active: true, since: '2026-10-11T00:00:00.000Z', source });
  assert.equal(bridge.bridgeRefusal({ counts: [] }, 5), null);
  assert.equal(bridge.bridgeRefusal({ counts: [], worker_break: brk('owner') }, 5), 'worker_break active since 2026-10-11T00:00:00.000Z');
  assert.equal(bridge.bridgeRefusal({ counts: [], worker_break: brk('inferred') }, 5), null, 'an inferred break refused work');
  assert.equal(bridge.bridgeRefusal({ counts: [], worker_break: { active: false, source: 'owner' } }, 5), null);
  assert.equal(bridge.bridgeRefusal({ counts: [], paused: true, pause_reason: 'ops' }, 5), 'worker paused: ops');
  // reached estimates (and the legacy flags an older bridge sent) do not refuse
  assert.equal(bridge.bridgeRefusal({ counts: [], throttle: { over_estimate: ['tool_calls_per_24h'], normal_rewake_throttled: false, rewake_throttled: false, holding: { rewake: [], submit: [] } } }, 5), null, 'a reached estimate refused work');
  assert.match(bridge.bridgeRefusal({ counts: [{ status: 'queued', count: 5 }], worker_break: brk('inferred') }, 5), /queue is full/);
  const counts = [{ status: 'queued', count: 17 }];
  const scoped = (row) => ({ counts, by_worker: { dot: row } });
  assert.equal(bridge.bridgeRefusal(scoped({ queued_live: 12, queued_normal: 2 }), 10, 'dot'), null);
  assert.match(bridge.bridgeRefusal(scoped({ queued_live: 12, queued_normal: 10 }), 10, 'dot'), /queue is full \(10 queued/);
  assert.match(bridge.bridgeRefusal(scoped({ queued_live: 12 }), 10, 'dot'), /queue is full \(12 queued/);
  assert.equal(bridge.bridgeRefusal(scoped({ queued_live: 12, queued_normal: 2 }), 10), null);
  assert.equal(bridge.bridgeRefusal(scoped({ queued_live: 12, queued_normal: 12 }), 10, null, 'background'), null);
  assert.match(bridge.bridgeRefusal(scoped({ queued_normal: 2, queued_background: 10 }), 10, null, 'background'), /queue is full \(10 queued/);
  assert.equal(bridge.bridgeRefusal({ counts, by_worker: {} }, 10, 'missing', 'normal'), null);
  const registered = { by_worker: { 'worker-b': { queued_normal: 0 }, 'worker-a': { queued_normal: 0 } } };
  assert.equal(bridge.bridgeRefusal(registered, 10, 'missing', 'normal'), 'worker_unavailable: no worker missing is registered; registered: worker-a, worker-b');
  assert.equal(bridge.bridgeRefusal(registered, 10, 'constructor', 'normal'), 'worker_unavailable: no worker constructor is registered; registered: worker-a, worker-b');
  assert.equal(bridge.bridgeRefusal(registered, 10, 'worker-a', 'normal'), null);
  assert.equal(bridge.bridgeRefusal({ counts: [] }, 10, 'missing', 'normal'), null);
  const twoWorkers = { counts, by_worker: { dot: { queued_normal: 12 }, muse: { queued_normal: 0 } }, default_worker: 'muse' };
  assert.equal(bridge.bridgeRefusal(twoWorkers, 10, 'muse', 'normal'), null);
  assert.throws(() => bridge.bridgeRefusal(twoWorkers, 10, null, 'normal'), { failure_type: 'worker_unavailable' }, 'with several workers a filing must name one, even when a default exists');
  assert.match(bridge.bridgeRefusal({ counts, by_worker: { muse: { queued_normal: 10 } } }, 10, null, 'normal'), /queue is full \(10 queued/);
  assert.equal(bridge.bridgeRefusal({ counts }, 10, null, 'background'), null);
  assert.equal(bridge.bridgeRefusal(scoped({ queued_live: 12, queued_normal: 0 }), 10, 'dot'), null);
});
// P5: ACP form elicitation mirrors T3's acp_titled_multiselect fixture at 3dbefda28.
registerCase(11, async () => fixture(async f => {
  const rid = 'review_question';
  let answer, answered = false;
  questionFixture(f, rid, () => answered ? [] : [{question_id:'format',text:'Which\u202e format\u001b[2J?',purpose:'clarification'}], {
    onAnswer: async ({res, json, body}) => {
      answer = body; answered = true;
      const journal = JSON.parse(await readFile(join(f.home,'state','answers',`${rid}.answers`,'format.json'),'utf8'));
      assert.equal(journal.state,'prepared');
      assert.equal(body.command_key,'answer:format');
      json(res,answeredReply(body)); return true;
    },
  });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  let settled = false;
  const p = a.prompt(sid,`[dot-decision:${rid}]\npriority: background\nrequires: identified_questions, shell\nAnswer a question`).then(r => {settled=true;return r;});
  await waitFor(() => a.requests.length,'elicitation');
  const req = a.requests[0];
  assert.equal(req.method,'elicitation/create');
  assert.equal(req.params.mode,'form');
  assert.deepEqual(req.params.requestedSchema.required,['answer']);
  assert.ok(req.params.message.endsWith('\n  | Which\\u202e format\\x1b[2J?'),req.params.message);
  assert.doesNotMatch(req.params.requestedSchema.properties.answer.description,/[\u001b\u202e]/);
  assert.match(req.params.message,/"work_id":"review_question".*"question_id":"format".*"expected_respondent":"parent_agent"/);
  assert.equal(settled,false);
  assert.match(a.rawText('agent_message_chunk'),/^Work review_question\. Admission:/);
  a.respond(req.id + 1000,{action:'accept',content:{answer:'wrong id'}});
  await sleep(50); assert.equal(answer,undefined);
  a.respond(req.id,{action:'accept',content:{answer:'JSON'}});
  await waitFor(() => answered,'answer written');
  await waitFor(async () => JSON.parse(await readFile(join(f.home,'state','answers',`${rid}.answers`,'format.json'),'utf8')).state === 'committed','receipt committed');
  assert.equal(answer.text,'JSON'); assert.equal(settled,false);
  assert.equal(a.requests.length,1,'one elicitation for the accepted question');
  f.finish(rid,'ANSWER RESULT');
  assert.equal((await bounded(p)).result.stopReason,'end_turn');
}));
registerCase(12, async () => fixture(async f => {
  let cancelCalls = 0, submitted;
  f.hook(async ({url, body, res, json}) => {
    if (url.pathname === '/submit') submitted=body;
    if (url.pathname !== '/cancel') return false;
    cancelCalls++; json(res,{status:'cancelled',compute_stopped:false}); return true;
  });
  const a=await f.adapter(),sid=(await a.newSession(f.cwd)).sessionId;
  const p=a.prompt(sid,'[dot-decision:review_claimed]\npriority: background\nClaimed task');
  await waitFor(() => f.rows.has('review_claimed'),'submitted');
  assert.equal(submitted.background,true,'the interrupted request was explicitly background work');
  f.rows.get('review_claimed').status='claimed';
  a.cancel(sid, { dalanControl: { intent: 'interrupt_wait' } });
  assert.equal((await bounded(p)).result.stopReason,'cancelled');
  assert.equal(cancelCalls,0,'an explicit wait-only interrupt does not withdraw background work');
  assert.equal(f.rows.get('review_claimed').status,'claimed');
  assert.match(a.rawText('agent_message_chunk'),/requester_interrupted: true; worker_state: still_running; work_id: review_claimed; compute_stopped: unknown/);
}));
registerCase(50, async () => fixture(async f => {
  let cancelBody;
  f.hook(async ({url, body, res, json}) => {
    if (url.pathname !== '/cancel') return false;
    cancelBody=body; json(res,{status:'cancelled',compute_stopped:false}); return true;
  });
  const a=await f.adapter(),sid=(await a.newSession(f.cwd)).sessionId;
  const p=a.prompt(sid,'[dot-decision:review_explicit_withdrawal]\nClaimed task');
  await waitFor(() => f.rows.has('review_explicit_withdrawal'),'submitted');
  f.rows.get('review_explicit_withdrawal').status='claimed';
  a.cancel(sid,{dalanControl:{intent:'withdraw_work',scope:'job:review_explicit_withdrawal'}});
  assert.equal((await bounded(p)).result.stopReason,'cancelled');
  assert.equal(cancelBody.id,'review_explicit_withdrawal');
  assert.match(a.rawText('agent_message_chunk'),/requester_interrupted: true; worker_state: stop_requested; work_id: review_explicit_withdrawal; compute_stopped: false/);
}));
registerCase(13, async () => fixture(async f => {
  let polls=0;
  f.hook(async ({url,res,json}) => {
    if (url.pathname !== '/wait') return false;
    await sleep(30);
    json(res,++polls===1?{status:'worker_break',notice:'usage reset',until:'2099-01-01T00:00:00Z'}:{status:'timeout'}); return true;
  });
  const a=await f.adapter({DOT_ACP_OUTAGE_MS:'50'}),sid=(await a.newSession(f.cwd)).sessionId;
  let settled=false;const p=a.prompt(sid,'[dot-decision:review_long_break]\nWait through break').then(r=>{settled=true;return r;});
  await waitFor(()=>polls>6,'wait beyond old break limit');
  assert.equal(settled,false);assert.match(a.rawText('agent_message_chunk'),/usage reset; expected end: 2099/);
  f.hook(async()=>false);f.finish('review_long_break','AFTER BREAK');
  assert.equal((await bounded(p)).result.stopReason,'end_turn');
}));
registerCase(14, async () => fixture(async f => {
  let submits=0;
  f.hook(async({url})=>{if(url.pathname==='/submit')submits++;return false;});
  const a=await f.adapter(),sid=(await a.newSession(f.cwd)).sessionId;
  a.prompt(sid,'[dot-decision:review_recovery]\nOriginal task');
  const admitted = await f.waitForAdmission(sid, 'review_recovery');
  const original = admitted.original_prompt_request_id;
  assert.ok(original, 'admitted work has its original prompt identity');
  a.kill('SIGKILL');await a.exited;
  f.finish('review_recovery','STORED TERMINAL');
  f.rows.get('review_recovery').delivery=[{id:'terminal-1',kind:'result'}];
  const b=await f.adapter();await b.loadSession(sid,f.cwd);
  assert.equal((await bounded(b.prompt(sid,bridge.CONTINUE_PROMPT))).result.stopReason,'end_turn');
  const saved=(await f.state(sid)).completed[0];
  assert.equal(saved.original_prompt_request_id,original);assert.equal(saved.terminal_event_id,'terminal-1');
  assert.equal(saved.work_id,'review_recovery');
  assert.equal(submits,1);
  const c=await f.adapter();await c.loadSession(sid,f.cwd);
  assert.equal((await bounded(c.prompt(sid,'Retrieve review_recovery'))).result.stopReason,'end_turn');
  assert.equal(c.text('agent_message_chunk'),'STORED TERMINAL');assert.equal(submits,1);
}));
registerCase(15, async () => fixture(async f => {
  const rid = 'review_human';
  let submitted;
  f.hook(async({url,body,res,json})=>{
    if(url.pathname==='/submit')submitted=body;
    if(url.pathname==='/questions'){json(res,{questions:[withQuestionClaim({question_id:'consent',purpose:'human_decision',text:'Approve?'})]});return true;}
    if(url.pathname==='/wait'){
      Object.assign(f.rows.get(rid), {status:'claimed',claim:activeQuestionClaim});
      await sleep(20);json(res,{status:'question'});return true;
    }
    return false;
  });
  const a=await f.adapter(),sid=(await a.newSession(f.cwd)).sessionId;
  const p=a.prompt(sid,`[dot-decision:${rid}]\npriority: background\nrequires: shell, internet\nTask`);
  await waitFor(()=>a.rawText('agent_message_chunk').includes('human owner'),'human message');
  assert.equal(a.requests.length,0);assert.equal(submitted.delivery,'none');
  assert.equal(submitted.background,true);assert.deepEqual(submitted.required_capabilities,['shell','internet']);
  assert.throws(()=>parsePrompt('priority: critical\nTask'),/normal or background/);
  a.cancel(sid);await bounded(p);
}));
registerCase(16, async () => fixture(async f => {
  let polls=0;
  f.hook(async({url,res,json})=>{
    if(url.pathname !== '/wait')return false;
    await sleep(20);
    json(res,++polls===1?{status:'progress',note:'Working now \u001b]0;title\u0007\u202eend'}:polls===2?{status:'ack_message',text:'Read your brief'}:{status:'timeout'});return true;
  });
  const a=await f.adapter(),sid=(await a.newSession(f.cwd)).sessionId;
  // Fake T3 host: session updates extend the child transcript; only end_turn wakes its parent.
  const host={childTranscript:[],parentWakeCount:0,childRunning:true};
  let settled=false;
  const p=a.prompt(sid,'[dot-decision:review_progress]\nTask').then(r=>{
    settled=true;
    if(r.result?.stopReason==='end_turn'&&host.childRunning){host.childRunning=false;host.parentWakeCount++;}
    return r;
  });
  await waitFor(()=>a.rawText('agent_message_chunk').includes('Working now'),'progress relay');
  host.childTranscript.push(...a.updates.filter(u=>u.sessionUpdate==='agent_message_chunk').map(u=>u.content.text));
  assert.match(host.childTranscript.join(''),/Working now/);assert.equal(host.parentWakeCount,0);assert.equal(host.childRunning,true);
  await waitFor(()=>a.rawText('agent_message_chunk').includes('Read your brief'),'ack_message relay');
  host.childTranscript.push(...a.updates.filter(u=>u.sessionUpdate==='agent_message_chunk').map(u=>u.content.text));
  assert.match(host.childTranscript.join(''),/Read your brief/);assert.equal(host.parentWakeCount,0);assert.equal(host.childRunning,true);
  assert.equal(settled,false);
  f.rows.get('review_progress').progress=[{note:'Stored progress',created_at:'2026-01-01T00:00:00Z'}];
  await waitFor(()=>a.rawText('agent_message_chunk').includes('Stored progress'),'stored progress relay');
  const storedProgressPoll=polls;
  await waitFor(()=>polls>storedProgressPoll,'child polls again after stored progress receipt');
  assert.ok(a.rawText('agent_message_chunk').includes('  | Working now \\x1b]0;title\\x07\\u202eend\n'),a.rawText('agent_message_chunk'));
  f.hook(async()=>false);f.finish('review_progress','DONE\r\n\tsecond\u001b[31m line');await bounded(p);
  assert.ok(a.rawText('agent_message_chunk').includes('DONE\n\tsecond\\x1b[31m line'),'line ends and tabs stay, control characters are spelled out');
  assert.doesNotMatch(a.rawText('agent_message_chunk'),/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/);
  assert.equal(a.rawText('agent_message_chunk').match(/Stored progress/g)?.length,1,'one durable progress receipt across the completed child turn');
  if(host.childRunning){host.childRunning=false;host.parentWakeCount++;}
  assert.equal(host.childRunning,false);assert.equal(host.parentWakeCount,1,'completion creates exactly one parent wake');
}));
registerCase(17, async () => fixture(async f => {
  const a=await f.adapter(),sid=(await a.newSession(f.cwd)).sessionId;
  const p=a.send('session/prompt',{sessionId:sid,_meta:{delegatedTaskId:'original-host-task'},prompt:[{type:'text',text:'[dot-decision:review_host_ids]\nTask'}]});
  const admitted = await f.waitForAdmission(sid, 'review_host_ids');
  assert.equal(admitted.original_host_task_id, 'original-host-task');
  f.finish('review_host_ids','TERMINAL');await bounded(p);
  const b=await f.adapter();await b.loadSession(sid,f.cwd);
  assert.equal((await bounded(b.prompt(sid,bridge.CONTINUE_PROMPT))).result.stopReason,'end_turn');
  await bounded(b.send('session/prompt',{sessionId:sid,_meta:{delegatedTaskId:'later-host-task'},prompt:[{type:'text',text:'Read review_host_ids'}]}));
  const saved=(await f.state(sid)).completed[0];
  assert.equal(saved.original_host_task_id,'original-host-task');
  assert.deepEqual(saved.later_host_task_ids,['later-host-task']);
  assert.equal(f.rows.size,1);
}));
registerCase(18, async () => fixture(async f => {
  f.hook(async({url,res,json})=>{
    if(url.pathname!=='/cancel')return false;
    json(res,{error:'temporary outage'},503);return true;
  });
  const a=await f.adapter(),sid=(await a.newSession(f.cwd)).sessionId;
  const p=a.prompt(sid,'[dot-decision:review_cancel_outage]\nTask');
  await f.waitForAdmission(sid, 'review_cancel_outage');
  a.cancel(sid,{dalanControl:{intent:'withdraw_work',scope:'job:review_cancel_outage'}});
  assert.equal((await bounded(p)).result?.stopReason, 'cancelled');
  assert.match(a.rawText('agent_message_chunk'), /withdrawal_confirmed: false; Cancellation requested; bridge withdrawal not yet confirmed/);
  assert.match(a.rawText('agent_message_chunk'),/requester_interrupted: true; worker_state: still_running; work_id: review_cancel_outage; compute_stopped: unknown/);
  assert.equal((await f.state(sid)).pending.rid,'review_cancel_outage');
}));
// Worker questions must never end the child turn, and an answer must reach only a live, unanswered question.
const questionFixture = (f, rid, questions, { onAnswer, onSubmit, onWait, waitStatus = 'question' } = {}) => {
  const answers = [];
  f.hook(async ({ url, res, json, body }) => {
    const row = f.rows.get(rid);
    if (url.pathname === '/submit') { onSubmit?.(body); return false; }
    if (url.pathname === '/questions') { json(res, { questions: questions().map(withQuestionClaim) }); return true; }
    if (url.pathname === '/answer') { answers.push(body); if (onAnswer) return onAnswer({ res, json, body }); json(res, answeredReply(body)); return true; }
    if (url.pathname === '/wait' && row && row.status !== 'finished') {
      if (row.status === 'queued') Object.assign(row, { status: 'claimed', claim: activeQuestionClaim });
      const status = onWait ? await onWait() : (await sleep(20), waitStatus);
      json(res, { status: row.status === 'finished' ? 'finished' : status }); return true;
    }
    return false;
  });
  return answers;
};
// Muse 1127 defect 2: the job finished while the parent deliberated; the late answer is not posted and the result arrives.
registerCase(19, async () => fixture(async f => {
  const rid = 'review_q_late';
  const answers = questionFixture(f, rid, () => f.rows.get(rid)?.status === 'finished' ? [] : [{ question_id: 'late', text: 'Which?', purpose: 'clarification' }]);
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const p = a.prompt(sid, `[dot-decision:${rid}]\nAsk late`);
  await waitFor(() => a.requests.length, 'elicitation');
  f.finish(rid, 'LATE RESULT');
  a.respond(a.requests[0].id, { action: 'accept', content: { answer: 'too late' } });
  assert.equal((await bounded(p)).result.stopReason, 'end_turn');
  assert.equal(answers.length, 0, 'no answer is posted to a finished job');
  assert.match(a.rawText('agent_message_chunk'), /LATE RESULT/);
}));
// Muse 1127 defect 1: a refused answer (the bridge says the question is already answered) does not end the turn.
registerCase(20, async () => fixture(async f => {
  const rid = 'review_q_refused';
  let refused = false;
  questionFixture(f, rid, () => refused ? [] : [{ question_id: 'dup', text: 'Which?', purpose: 'clarification' }],
    { onAnswer: ({ res, json }) => { refused = true; json(res, { error: 'question already has an answer', code: 'ALREADY_ANSWERED' }, 409); return true; } });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  let settled = false;
  const p = a.prompt(sid, `[dot-decision:${rid}]\nAsk refused`).then(r => { settled = true; return r; });
  await waitFor(() => a.requests.length, 'elicitation');
  a.respond(a.requests[0].id, { action: 'accept', content: { answer: 'mine' } });
  await waitFor(() => refused, 'answer refused');
  await sleep(200);
  assert.equal(settled, false, 'the child turn stays held after a refused answer');
  f.finish(rid, 'REFUSED RESULT');
  assert.equal((await bounded(p)).result.stopReason, 'end_turn');
  assert.match(a.rawText('agent_message_chunk'), /REFUSED RESULT/);
  assert.doesNotMatch(a.rawText('agent_message_chunk'), /worker adapter error/);
}));
// Muse 1127 defect 3: a second question answered while the parent deliberates on the first is not asked.
registerCase(21, async () => fixture(async f => {
  const rid = 'review_q_two';
  let firstAsked = false;
  const answers = questionFixture(f, rid, () => [
    { question_id: 'one', text: 'First?', purpose: 'clarification', ...(answers.length ? { answer: 'A', answered_at: 't' } : {}) },
    { question_id: 'two', text: 'Second?', purpose: 'clarification', ...(firstAsked ? { answer: 'other', answered_at: 't' } : {}) },
  ]);
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const p = a.prompt(sid, `[dot-decision:${rid}]\nAsk two`);
  await waitFor(() => a.requests.length, 'first elicitation');
  firstAsked = true;
  a.respond(a.requests[0].id, { action: 'accept', content: { answer: 'A' } });
  await waitFor(() => answers.length, 'first answer');
  await sleep(300);
  assert.equal(a.requests.length, 1, 'the already answered second question is not asked');
  f.finish(rid, 'TWO RESULT');
  assert.equal((await bounded(p)).result.stopReason, 'end_turn');
}));
// Muse 1127 defect 4: after a restart, a saved but unsent answer is re-sent from the journal, not asked again.
registerCase(22, async () => fixture(async f => {
  const rid = 'review_q_saved';
  const dir = join(f.home, 'state', 'answers', `${rid}.answers`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'kept.json'), JSON.stringify({ v: 1, job: rid, question_id: 'kept', key: 'answer:kept', text: 'SAVED', expected_revision: null, state: 'prepared' }) + '\n', { mode: 0o600 });
  let done = false;
  const answers = questionFixture(f, rid, () => done ? [] : [{ question_id: 'kept', text: 'Kept?', purpose: 'clarification' }],
    { onAnswer: ({ res, json, body }) => { done = true; json(res, answeredReply(body)); return true; } });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const p = a.prompt(sid, `[dot-decision:${rid}]\nResume saved`);
  await waitFor(() => answers.length, 'saved answer re-sent');
  assert.equal(answers[0].text, 'SAVED');
  assert.equal(a.requests.length, 0, 'the parent is not asked again');
  f.finish(rid, 'SAVED RESULT');
  assert.equal((await bounded(p)).result.stopReason, 'end_turn');
}));
// Muse 1127 defect 5: a declined question is reported to the parent; the job keeps waiting and the turn stays held.
registerCase(23, async () => fixture(async f => {
  const rid = 'review_q_nope';
  const answers = questionFixture(f, rid, () => [{ question_id: 'nope', text: 'Which?', purpose: 'clarification' }]);
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  let settled = false;
  const p = a.prompt(sid, `[dot-decision:${rid}]\nAsk declined`).then(r => { settled = true; return r; });
  await waitFor(() => a.requests.length, 'elicitation');
  a.respond(a.requests[0].id, { action: 'decline' });
  await waitFor(() => /declined/.test(a.rawText('agent_message_chunk')), 'decline reported');
  assert.match(a.rawText('agent_message_chunk'), /question nope.*still open|still open.*question nope/s);
  assert.equal(settled, false);
  await sleep(150);
  assert.equal(answers.length, 0);
  assert.equal(a.requests.length, 1, 'declining never re-asks in the same turn');
  f.finish(rid, 'DECLINED RESULT');
  assert.equal((await bounded(p)).result.stopReason, 'end_turn');
}));
async function terminalReadFixture(f, persistent) {
  const rid=persistent?'review_terminal_read_outage':'review_terminal_read_once';
  let submitted=0,waits=0,rewaits=0,failedReads=0;
  f.hook(async ({url,rid:found,res,json}) => {
    if(found!==rid) return false;
    if(url.pathname==='/submit') submitted++;
    if(url.pathname==='/wait') { waits++; if(failedReads) rewaits++; }
    // The read that follows the terminal /wait fails: once, or every time.
    if(url.pathname==='/get'&&f.rows.get(rid)?.status==='finished'&&(persistent||failedReads===0)) {
      failedReads++;
      json(res,{error:'temporary fixture read fault'},503);
      return true;
    }
    return false;
  });
  const a=await f.adapter({DOT_ACP_OUTAGE_MS:persistent?'100':'3000'});
  const sid=(await a.newSession(f.cwd)).sessionId;
  const p=a.prompt(sid,'[dot-decision:'+rid+']\nkeep the same child active');
  await waitFor(()=>f.rows.has(rid),'one assignment submitted');
  // Finish only once the child is in its wait loop, so the result arrives through /wait and its follow-up read.
  await waitFor(()=>waits>0,'child waiting');
  f.finish(rid,'TERMINAL READ RESULT');
  const result=await bounded(p);
  assert.equal(submitted,1,'the same child retries reads, not submit');
  assert.ok(rewaits>=1,'the terminal wait was re-read after the failed read');
  if(persistent) {
    assert.ok(failedReads>=2);
    assert.equal(result.error?.code,-32000);
    assert.match(result.error.message,/worker bridge unreachable/);
    assert.equal((await f.state(sid))?.pending.rid,rid);
  } else {
    assert.equal(failedReads,1);
    assert.equal(result.result?.stopReason,'end_turn');
    assert.match(a.text('agent_message_chunk'),/TERMINAL READ RESULT/);
    assert.equal(result.error,undefined);
  }
}
registerCase(24,async()=>fixture(f=>terminalReadFixture(f,false)));
registerCase(25,async()=>fixture(f=>terminalReadFixture(f,true)));
registerCase(26, async () => fixture(async f => {
  const id='review_admission_summary';
  f.hook(async ({url,res,rid,body,json}) => {
    if(url.pathname!=='/submit') return false;
    f.rows.set(rid,{assignment:body.assignment,target_worker:body.worker??'dot',status:'queued'});
    json(res,{status:'queued',admission:{start:'queued',ahead:{count:3,oldest_age_ms:240000},
      latency:{window_days:7,claimed:{n:40,p50_ms:80000,p90_ms:300000},started:{n:2,insufficient_history:true}},worker_state:'live',
      track_record:{kind:'review',window_days:7,n:12,accepted:4,check_passed:3,
        session_length:{source:'bridge_observed_acquisition_runs',n:5,p50_ms:180000,window_days:7},
        outcomes:{landed:2,check_passed:1,checks_failed:2,refused_by_provider:1,unable_to_run:1,owner_cancelled:1,finished_unchecked:4}}}});
    return true;
  });
  const a=await f.adapter(),sid=(await a.newSession(f.cwd)).sessionId;
  const prompt=a.prompt(sid,`[dot-decision:${id}]\nforecast the admission`);
  await waitFor(()=>f.rows.has(id),'forecast work stored');
  f.finish(id,'ADMISSION RESULT');
  assert.equal((await bounded(prompt)).result.stopReason,'end_turn');
  const first=a.rawText('agent_message_chunk').split('\n')[0];
  assert.match(first,/3 jobs ahead/);
  assert.match(first,/not enough history/);
  assert.match(first,/track record for review \(n 12, 7 days\)/);
  assert.match(first,/accepted 4, check passed 3/);
  assert.match(first,/landed 2, checks failed 2/);
  assert.match(first,/typical session estimate ~3 min \(bridge-observed claim-to-final-report per run, n 5, 7 days\)/);
}));
// A request id the bridge holds for another owner is a bridge response, not an admission refusal.
registerCase(27, async () => fixture(async f => {
  const rid='review_other_owner';
  f.hook(async ({url,rid:found,res,json}) => {
    if(found!==rid||url.pathname!=='/get') return false;
    json(res,{error:'The original work is unavailable to this requester.',requester_advice:[{code:'owner_access_unavailable'}]},400); return true;
  });
  const a=await f.adapter(), sid=(await a.newSession(f.cwd)).sessionId;
  const result=await bounded(a.prompt(sid,`[dot-decision:${rid}]\nsomeone else's id`));
  assert.match(result.error?.message ?? '',/original work is unavailable to this requester/i);
  assert.equal(result.error?.data?.failure_type,'adapter_error',JSON.stringify(result.error));
  assert.equal(result.error?.data?.failure_type_source,'dot_acp_bridge_response');
}));
registerCase(28, async () => {
  const outer = await mkdtemp(join(tmpdir(), 'acp-long-tmp-'));
  const previous = process.env.TMPDIR;
  try {
    const longBase = join(outer, 'x'.repeat(92));
    await mkdir(longBase, { mode: 0o700 });
    process.env.TMPDIR = longBase;
    await fixture(async ({ home, socket }) => {
      assert.ok(home.startsWith(longBase), 'fixture state still belongs to the requested temp directory');
      assert.ok(Buffer.byteLength(socket) <= 100, 'Unix socket must stay below the path budget');
      assert.deepEqual(await adminRequest(socket, '/status'), { default_worker: 'dot', counts: [], throttle: {} });
    });
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(outer, { recursive: true, force: true });
  }
});
registerCase(29, async () => fixture(async f => {
  // A wait-only interruption does not withdraw a submission whose reply is still unresolved.
  const finishSubmit = deferred(); let submits = 0;
  f.hook(async ({ url, body, rid, res, json }) => {
    if (url.pathname === '/submit' && rid === 'review_submit_5xx') {
      submits++; await finishSubmit.promise;
      f.rows.set(rid, { assignment: body.assignment, status: 'queued' });
      json(res, { error: 'bridge restarting' }, 503); return true;
    }
    return false;
  });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const prompt = a.prompt(sid, '[dot-decision:review_submit_5xx]\nsubmit then fail');
  await waitFor(() => submits === 1, 'submit reached the bridge');
  a.cancel(sid, { dalanControl: { intent: 'interrupt_wait' } });
  try {
    assert.equal((await bounded(prompt)).result?.stopReason, 'cancelled', 'interrupt is handled while the submit reply is held');
  } finally {
    finishSubmit.resolve();
  }
  await waitFor(() => f.rows.get('review_submit_5xx')?.status === 'queued', 'late submission remains running after local interruption');
  assert.equal(submits, 1, 'no retry after the interrupt');
}));
// Waiting callers have their own bounded admission class, ahead of backlog.
const waitingArgs = (id, waiting = true, priority = 'normal') => {
  const payload = { schema_version: 1, request_id: id, brief: 'waiting caller', inputs: [], expected_output: 'test', execution_scope: 'read-only' };
  return [payload, {mode:'none'}, '', 'owner', false, null, priority, null, payload, 2, undefined, null, 'host', null, null, null, null, null, null, null, null, null, null, waiting];
};
registerCase(30, async () => fixture(async f => {
  const store = new Store(join(f.home, 'waiting.db'), { w1QualifiedReservationWidth: 3 }); // a qualified route: one batch of three
  try {
    store.submit(...waitingArgs('backlog_one', false)); store.submit(...waitingArgs('backlog_two', false));
    assert.equal(store.submit(...waitingArgs('waiting_one')).duplicate, false, 'backlog must not refuse a waiting caller');
    store.submit(...waitingArgs('waiting_two'));
    assert.equal(store.submit(...waitingArgs('waiting_one')).duplicate, true);
    assert.equal(store.submit(...waitingArgs('waiting_one').slice(0, -1)).duplicate, true, 'omitted marker retains the stored class');
    assert.throws(() => store.submit(...waitingArgs('waiting_one', false)), /caller_waiting changed/);
    assert.throws(() => store.submit(...waitingArgs('waiting_over')), /queue is full \(2 queued/);
    assert.throws(() => store.submit(...waitingArgs('backlog_over', false)), /queue is full/);
    assert.equal(store.status().by_worker.dot.queued_waiting, 2);
    assert.throws(() => store.submit(...waitingArgs('invalid_waiting', 'true')), /invalid caller_waiting/);
  } finally { store.db.close(); }
}));
// Caller waiting never changes order, with or without the W1 chooser.
const withW1 = async (on, run) => {
  const saved = process.env.DALAN_W1_LIVE;
  if(on) process.env.DALAN_W1_LIVE = '1'; else delete process.env.DALAN_W1_LIVE;
  try { return await run(); } finally { if(saved === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = saved; }
};
registerCase(31, async () => fixture(async f => {
  for(const on of [false, true]) await withW1(on, async () => {
    const store = new Store(join(f.home, `order-${on ? 'w1' : 'off'}.db`));
    try {
      store.submit(...waitingArgs('older_backlog', false));
      store.submit(...waitingArgs('background_last', true, 'background'));
      store.submit(...waitingArgs('later_waiting'));
      const expected = ['older_backlog', 'later_waiting', 'background_last'];
      assert.deepEqual(store.listPending().map(x => x.request_id), expected, `W1 ${on ? 'on' : 'off'}`);
      assert.deepEqual(store.queuedRows().map(x => x.request_id), expected, `W1 ${on ? 'on' : 'off'}`);
      assert.equal(store.admissionAnswer('dot', 'read-only', 'normal', {excludeIds:['later_waiting']}).ahead.count, 1,
        'the older normal job is ahead of the waiting one');
      const claimed = await store.claimBatch({next:3,available:3,worker:'dot',subject:'local-principal',claimant:'test',acquisitionId:'waiting_order'},
        (id, acquisitionId, mode) => store.claim(id, 'test', 'local-principal', 3, null, 'dot', acquisitionId, undefined, undefined, null, mode));
      // Off: one poll starts every job it asked for. On, v3 W1-03: an unqualified route starts one new job per poll.
      assert.deepEqual(claimed.claims.map(x => x.request_id), on ? expected.slice(0, 1) : expected, `W1 ${on ? 'on' : 'off'}`);
    } finally { store.db.close(); }
  });
}));
registerCase(32, async () => {
  const status = n => ({by_worker:{dot:{queued_normal:12,queued_waiting:n}}});
  assert.equal(bridge.bridgeRefusal(status(0), 10, 'dot', 'normal', true), null);
  assert.match(bridge.bridgeRefusal(status(10), 10, 'dot', 'normal', true), /queue is full \(10 queued/);
});
registerCase(33, async () => fixture(async f => {
  let body;
  f.hook(async request => { if(request.url.pathname === '/submit') body = request.body; return false; });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const p = a.prompt(sid, '[dot-decision:waiting_marker]\nwaiting caller');
  await waitFor(() => f.rows.has('waiting_marker'), 'waiting submit');
  try { assert.equal(body.caller_waiting, true); } finally { a.cancel(sid); await bounded(p); }
}));
registerCase(34, async () => fixture(async f => {
  for(const on of [false, true]) await withW1(on, async () => {
    const file = join(f.home, `migration-${on ? 'w1' : 'off'}.db`);
    let store = new Store(file);
    try {
      store.submit(...waitingArgs('old_row', false));
      store.db.exec('ALTER TABLE assignments DROP COLUMN caller_waiting; PRAGMA user_version=73;');
      store.settlement.drain();store.db.close(); store = new Store(file);
      assert.equal(store.db.prepare('SELECT caller_waiting FROM assignments').get().caller_waiting, null);
      assert.equal(store.status().by_worker.dot.queued_waiting, 0);
      assert.equal(store.submit(...waitingArgs('migrated_waiting')).duplicate, false);
      assert.deepEqual(store.listPending().map(x => x.request_id), ['old_row', 'migrated_waiting'], `W1 ${on ? 'on' : 'off'}`);
    } finally { store.db.close(); }
  });
}));
// A client without this optional request may answer with JSON-RPC method-not-found.
const unsupportedQuestion = (rid, code, label) => async () => fixture(async f => {
  const qid = 'manual', qtext = 'Which format?';
  const laterWait=deferred(), finishWait=deferred();
  let waits=0;
  const answers = questionFixture(f, rid, () => [{ question_id: qid, text: qtext, purpose: 'clarification' }], {
    onWait: code === -32601 ? undefined : async () => {
      if (++waits === 1) return 'question';
      if (waits === 2) return 'timeout';
      laterWait.resolve();
      await finishWait.promise;
      return 'timeout';
    },
  });
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/dot-acp-agent.mjs', import.meta.url))], {
    env: { ...process.env, HOME: f.home, DALAN_HOME: f.home, DOT_ACP_SOCKET: f.socket,
      DOT_ACP_SECRET_FILE: join(f.home,'secret'), DOT_ACP_STATE_DIR: join(f.home,'state'),
      DOT_ACP_HEARTBEAT_MS: '50' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  const messages = [], questions = [];
  const send = frame => child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...frame}) + '\n');
  let rest = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    rest += chunk;
    while (rest.includes('\n')) {
      const at = rest.indexOf('\n'), line = rest.slice(0,at); rest = rest.slice(at+1);
      const msg = JSON.parse(line);
      messages.push(msg);
      if (msg.method === 'elicitation/create') {
        questions.push(msg);
        send({id:msg.id,error:{code,message:label}});
      }
    }
  });
  const result = id => messages.find(m => m.id === id && !m.method);
  try {
    send({id:10,method:'initialize',params:{protocolVersion:1,clientCapabilities:{}}});
    await waitFor(() => result(10), 'fixture initialize');
    send({id:11,method:'session/new',params:{cwd:f.cwd,mcpServers:[]}});
    await waitFor(() => result(11)?.result?.sessionId, 'fixture session');
    send({id:12,method:'session/prompt',params:{sessionId:result(11).result.sessionId,
      prompt:[{type:'text',text:`[dot-decision:${rid}]\nAsk unsupported`}]}});
    const hint = () => messages.filter(m => m.method === 'session/update' &&
      JSON.stringify(m).includes(`dot-worker answer ${rid} ${qid} TEXT`));
    await waitFor(() => hint().length || result(12), 'fallback instruction or premature stop');
    assert.equal(result(12), undefined, 'unsupported elicitation must not end the turn');
    assert.equal(hint().length, 1);
    const wording = JSON.stringify(hint()[0]);
    if (code === -32601) assert.match(wording, /this client cannot ask question/);
    else assert.match(wording, /asking failed \(Internal error\)/);
    assert.match(questions[0].params.message, new RegExp(`${rid}.*manual[\\s\\S]*Which format\\?`));
    if (code === -32601) await sleep(150);
    else await bounded(laterWait.promise);
    assert.equal(questions.length, code === -32601 ? 1 : 2);
    assert.equal(hint().length, 1, 'retry does not repeat fallback advice');
    assert.equal(answers.length, 0);
    f.finish(rid, 'FALLBACK RESULT');
    finishWait.resolve();
    await waitFor(() => result(12), 'terminal prompt result');
    assert.equal(result(12).result?.stopReason, 'end_turn');
  } finally {
    finishWait.resolve();
    child.kill('SIGKILL');
    await bounded(exited);
  }
});
registerCase(35, unsupportedQuestion('review_q_unsupported', -32601, 'Method not found'));
// Any other failure to ask must also hold the turn and show the instruction, not end the child turn in error.
registerCase(44, unsupportedQuestion('review_q_ask_failed', -32603, 'Internal error'));
registerCase(45, async () => {
  const invalidClaims = [
    ['missing claim', null],
    ['inactive claim', { ...activeQuestionClaim, state: 'expired' }],
    ['expired lease', { ...activeQuestionClaim, lease_expires_at: '2000-01-01T00:00:00Z' }],
    ['invalid lease', { ...activeQuestionClaim, lease_expires_at: 'invalid' }],
    ['different epoch', { ...activeQuestionClaim, epoch: 4 }],
    ['different claim ID', { ...activeQuestionClaim, claim_id: 'replacement-claim' }],
  ];
  for (const [reason, claim] of invalidClaims) await fixture(async f => {
    const rid = 'review_q_stale_claim';
    let waits = 0;
    const answers = [];
    f.hook(async ({ url, body, res, json }) => {
      const row = f.rows.get(rid);
      if (url.pathname === '/wait' && row && row.status !== 'finished') {
        waits++;
        if (waits === 1) Object.assign(row, { status: 'claimed', claim });
        if (waits === 2) row.claim = activeQuestionClaim;
        json(res, { status: 'question' });
        return true;
      }
      if (url.pathname === '/questions') {
        const question_id = waits === 1 ? 'stale' : 'current';
        json(res, { questions: [withQuestionClaim({ question_id, text: 'Which format?', purpose: 'clarification' })] });
        return true;
      }
      if (url.pathname === '/answer') {
        answers.push(body);
        json(res, answeredReply(body));
        return true;
      }
      return false;
    });
    const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
    const prompt = a.prompt(sid, `[dot-decision:${rid}]\nAsk about a stale question`);
    await waitFor(() => a.requests.length, `elicitation after ${reason}`);
    assert.match(a.requests[0].params.message, /"question_id":"current"/, reason);
    f.rows.get(rid).claim = null;
    a.respond(a.requests[0].id, { action: 'accept', content: { answer: 'JSON' } });
    await waitFor(() => a.rawText('agent_message_chunk').includes('your answer was not sent'), `refused answer after ${reason}`);
    assert.deepEqual(answers, [], reason);
    f.finish(rid, 'CURRENT RESULT');
    assert.equal((await bounded(prompt)).result?.stopReason, 'end_turn', reason);
    assert.equal(a.requests.length, 1, reason);
  });
});
registerCase(36, async () => fixture(async f => {
  const rid = 'review_q_human';
  const answers = questionFixture(f, rid, () => [
    { question_id:'owner-only', text:'Confirm the scope', purpose:'approval' },
  ]);
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  let settled = false;
  const p = a.prompt(sid, `[dot-decision:${rid}]\nAsk the human`).then(r => { settled = true; return r; });
  await waitFor(() => /requires the human owner/.test(a.rawText('agent_message_chunk')), 'human-only notice');
  await sleep(150);
  assert.equal(a.rawText('agent_message_chunk').match(/requires the human owner/g).length, 1);
  assert.equal(a.requests.length, 0);
  assert.equal(answers.length, 0);
  assert.equal(settled, false);
  f.finish(rid, 'HUMAN RESULT');
  assert.equal((await bounded(p)).result.stopReason, 'end_turn');
}));
registerCase(38, async () => fixture(async f => {
  const rid = 'review_cancel_question_failure';
  const entered = deferred(), cancelled = deferred(), finishCancel = deferred();
  let failures = 0;
  f.hook(async ({url, res, json}) => {
    if (url.pathname === '/wait' && f.rows.has(rid)) {
      json(res, {status:'question'}); return true;
    }
    if (url.pathname === '/questions') {
      if (++failures === 1) {
        entered.resolve();
        await cancelled.promise;
        json(res, {error:'temporary question failure'}, 503);
      } else json(res, {questions:[]});
      return true;
    }
    if (url.pathname === '/cancel') {
      cancelled.resolve();
      await finishCancel.promise;
      return false;
    }
    return false;
  });
  const a = await f.adapter({DOT_ACP_CANCEL_BUDGET_MS:'1000'});
  const sid = (await a.newSession(f.cwd)).sessionId;
  const pending = a.prompt(sid, `[dot-decision:${rid}]\nCancel during a question read`);
  try {
    await bounded(entered.promise);
    a.cancel(sid,{dalanControl:{intent:'withdraw_work',scope:`job:${rid}`}});
    await bounded(cancelled.promise);
    // Keep cancellation cleanup pending while the earlier question read rejects.
    const outcome = await bounded(pending);
    assert.equal(outcome.result?.stopReason, 'cancelled');
    assert.match(a.rawText('agent_message_chunk'), /withdrawal not yet confirmed/);
    assert.equal(failures, 1);
    assert.doesNotMatch(a.rawText('agent_message_chunk'), /could not be handled/);
  } finally {
    cancelled.resolve();
    finishCancel.resolve();
  }
}));
registerCase(39, async () => fixture(async f => {
  let submits = 0;
  f.hook(async ({ url, res, json }) => {
    if (url.pathname !== '/submit') return false;
    submits++;
    json(res, { error: 'request_id conflict' }, 409);
    return true;
  });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const result = await bounded(a.prompt(sid, 'Conflicting request test fixture'), 2500);
  assert.equal(result.error?.code, -32000);
  assert.match(result.error?.message ?? '', /conflict persisted after the submit retry budget/);
  assert.equal(submits, 3, 'one initial submit and two retries');
}));
registerCase(40, async () => fixture(async f => {
  const id = 'review_held_steer';
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const prompt = a.prompt(sid, `[dot-decision:${id}]\noriginal brief`);
  await waitFor(() => a.rawText('agent_message_chunk').includes(`Work ${id}`), 'held prompt admitted');
  const steer = await bounded(a.prompt(sid, 'correct the original brief'));
  assert.match(steer.error?.message, /prompt already active/i);
  assert.ok(steer.error.message.includes(`Correct ${id}`));
  assert.ok(steer.error.message.includes(`dalan correct ${id}`));
  assert.equal(f.rows.size, 1);
  f.finish(id, 'original work');
  assert.equal((await bounded(prompt)).result.stopReason, 'end_turn');
}));

registerCase(41, async () => fixture(async f => {
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const refusal = '  Provider refused this request.\r\n\tPolicy detail — unchanged.  \n\n';
  for (const outcome of ['refused_by_provider', 'blocked']) {
    const id = `review_outcome_${outcome}`;
    const p = a.prompt(sid, `[dot-decision:${id}]\nrun the request`);
    await waitFor(() => f.rows.has(id), 'submit work');
    Object.assign(f.rows.get(id), {request_id:id, status:'finished', report:{outcome, result:refusal, summary:'summary'}});
    assert.equal((await bounded(p)).result.stopReason, 'end_turn');
    const message = a.updates.at(-1).content.text;
    // The provider's words, whole. Only the line ends are the chat's: a bare carriage return could hide the line before it.
    if (outcome === 'refused_by_provider') assert.equal(message, `[worker outcome: refused_by_provider]\n${refusal.replaceAll('\r\n', '\n')}`);
    else assert.match(message, /^\[worker outcome: blocked\]/);
  }
}));

registerCase(42, async () => fixture(async f => {
  const git = (...args) => {
    const r = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {encoding:'utf8'});
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  await writeFile(join(f.cwd, 'tracked.txt'), 'original\n');
  git('add', '.'); git('commit', '-qm', 'pushed');
  const sha = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', 'https://github.com/example/selected.git');
  git('update-ref', 'refs/remotes/origin/main', sha);
  // A configured owner and exclusion list are required before a build of this repository is considered (row r091-harness-repo-resolver).
  const producer = join(f.home, 'producer.json');
  await writeFile(producer, JSON.stringify({repo_selection:{exclude:[]}, deny_path_terms:[]}), {mode:0o600});
  const a = await f.adapter({DALAN_ACP_REPO_CONFIG:producer, DOT_ACP_BUILD_OWNERS:'example'});
  async function review(id, expectedSha = sha) {
    const sid = (await a.newSession(f.cwd)).sessionId;
    const prompt = a.prompt(sid, `[dot-decision:${id}]\nreview the checkout`);
    await waitFor(() => f.rows.has(id), 'repository review submitted');
    const assignment = f.rows.get(id).assignment;
    assert.equal(assignment.inputs[0]?.head_sha ?? null, expectedSha);
    f.finish(id, 'reviewed');
    assert.equal((await bounded(prompt)).result.stopReason, 'end_turn');
    const admission = a.updates.find(update => update.content.text.startsWith(`Work ${id}.`)).content.text;
    return {assignment, admission};
  }
  const clean = await review('review_clean_checkout');
  assert.match(clean.admission, new RegExp(`pushed commit ${sha}`));
  assert.match(clean.admission, /no local diff was included/i);
  await writeFile(join(f.cwd, 'tracked.txt'), 'local edit\n');
  await writeFile(join(f.cwd, 'untracked.txt'), 'local untracked text\n');
  await writeFile(join(f.cwd, 'omitted.bin'), Buffer.from([0, 42, 0]));
  const dirty = await review('review_dirty_checkout');
  assert.match(dirty.assignment.brief, /\+local edit/);
  assert.match(dirty.assignment.brief, /\+local untracked text/);
  assert.match(dirty.assignment.brief, /omitted: omitted\.bin \(binary\)/);
  assert.match(dirty.admission, new RegExp(`pushed commit ${sha}`));
  assert.match(dirty.admission, /packed text diff/i);
  assert.match(dirty.admission, /binary.*sensitive.*symlink.*unseen/i);
  await writeFile(join(f.cwd, 'oversize.txt'), 'é'.repeat(40_000));
  const textOnly = await review('review_text_only_checkout', null);
  assert.match(textOnly.admission, /No repository input was submitted/);
  assert.match(textOnly.admission, new RegExp(`candidate pushed commit was ${sha}`));
  const sid = (await a.newSession(f.cwd)).sessionId;
  const build = await bounded(a.prompt(sid, '[dot-decision:review_dirty_build]\n[dot-build] tracked.txt\nedit the checkout'));
  assert.match(build.error?.message, /needs a clean checkout/);
  assert.equal(f.rows.has('review_dirty_build'), false);
  // Control: with no configured owner list the same build is refused for the repository before the checkout state matters.
  const bare = await f.adapter();
  const bareBuild = await bounded(bare.prompt((await bare.newSession(f.cwd)).sessionId, '[dot-decision:review_unconfigured_build]\n[dot-build] tracked.txt\nedit the checkout'));
  assert.match(bareBuild.error?.message, /outside the configured allowlist/);
  assert.equal(f.rows.has('review_unconfigured_build'), false);
}));

registerCase(43, async () => fixture(async f => {
  const record = {kind:'review', window_days:7, n:17, accepted:9, check_passed:11,
    outcomes:{landed:3, unable_to_run:2, checks_failed:1, host_budget:555}, host_spend:444,
    claim_to_report:{source:'final_claim_to_report',n:8,p50_ms:240000},
    session_length:{source:'worker_reported_sessions',n:6,min_samples:5,window_days:7,p50_ms:540000}};
  for (const worker_state of ['live', 'break', 'no_live_subscription']) {
    const id = `review_admission_${worker_state}`;
    const admission = {status:'queued', worker_state, track_record:record, host_budget:666, host_spend:777,
      submission_warnings:['fixture scope warning', {host_budget:888}],
      ...(worker_state === 'no_live_subscription' ? {claim_to_report:{source:'final_claim_to_report',n:2,p50_ms:null}} : {}),
      ...(worker_state === 'break' ? {until:'2099-01-01T00:00:00Z', until_source:'owner_reported', duration_ms:240000} : {}),
      ...(worker_state === 'no_live_subscription' ? {} : {start:'queued', ahead:{count:3, oldest_age_ms:240000},
        latency:{window_days:7, claimed:{n:40,p50_ms:80000,p90_ms:300000}, started:{n:2,insufficient_history:true},
          censored:{expired_unclaimed:6, claimed_not_started:4}}})};
    f.hook(async ({url, res, rid, body, json}) => {
      if (url.pathname !== '/submit') return false;
      f.rows.set(rid, {assignment:body.assignment, status:'queued'});
      json(res, {status:'queued', admission});
      return true;
    });
    const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
    const prompt = a.prompt(sid, `[dot-decision:${id}]\nforecast the admission`);
    await waitFor(() => a.rawText('agent_message_chunk').includes(`Work ${id}`), 'admitted work');
    const message = a.rawText('agent_message_chunk');
    assert.match(message, new RegExp(`worker ${worker_state.replaceAll('_', ' ')}`));
    assert.match(message, /track record.*review.*n 17.*7 days/i);
    assert.match(message, /accepted 9/);
    assert.match(message, /check passed 11/);
    assert.match(message, /landed 3/);
    assert.doesNotMatch(message, /host[_ ](?:budget|spend)|444|555|666|777|888/);
    assert.match(message, /Submission warning: fixture scope warning/);
    if (worker_state !== 'live') assert.doesNotMatch(message, /Expected wait:/);
    if (worker_state === 'no_live_subscription') assert.match(message, /claim-to-report duration: not enough history \(claim to report, n 2\)/);
    else assert.match(message, /claim-to-report duration ~4 min \(claim to report, n 8\)/);
    assert.match(message, /typical session ~9 min \(worker reported, n 6, 7 days\)/);
    if (worker_state === 'break') assert.match(message, /worker break estimated end 2099-01-01T00:00:00Z \(owner-reported\).*4 min/);
    if (worker_state === 'live') assert.match(message, /expired unclaimed 6.*claimed not started 4/);
    if (worker_state !== 'no_live_subscription') assert.match(message, /3 jobs ahead \(oldest 4 min\)/);
    f.finish(id, 'forecasted');
    assert.equal((await bounded(prompt)).result.stopReason, 'end_turn');
  }
}));

// D1: ACP carries each normalized work field and gives the durable ID in its first child message.
registerCase(46, async () => fixture(async f => {
  const git = (...args) => {
    const result = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  await writeFile(join(f.cwd, 'README.md'), '# Fixture');
  git('add', '.'); git('commit', '-qm', 'pushed base');
  const base = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', 'https://github.com/example/selected.git');
  git('update-ref', 'refs/remotes/origin/main', base);
  let submitted;
  f.hook(async ({ url, body, res, json }) => {
    if (url.pathname !== '/submit') return false;
    submitted = body;
    f.rows.set(rid, { assignment: body.assignment, status: 'queued' });
    json(res, { status: 'queued', admission: { start: 'queued', worker_state: 'no_live_subscription' } });
    return true;
  });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const rid = 'review_d1_fields';
  const prompt = a.prompt(sid, `[dot-decision:${rid}]\npriority: background\nrequires: shell, identified_questions\nRead README.md and report its title.`);
  await waitFor(() => submitted, 'all-field ACP submit');
  assert.deepEqual(submitted.assignment.inputs, [{ github_repo: 'example/selected', base_sha: base, head_sha: base }]);
  assert.match(submitted.assignment.brief, /^Read README\.md and report its title\./);
  assert.equal(submitted.background, true);
  assert.deepEqual(submitted.required_capabilities, ['shell', 'identified_questions']);
  assert.equal(submitted.delivery, 'none');
  await waitFor(() => a.rawText('agent_message_chunk').startsWith(`Work ${rid}. Admission:`), 'first work ID message');
  f.finish(rid, 'README title: Fixture');
  const result = await bounded(prompt);
  assert.equal(result.result.stopReason, 'end_turn');
  assert.equal(a.text('agent_message_chunk'), 'README title: Fixture');
}));

// D3: the child turn returns the result through ACP completion, with a stable host task ID and no bridge chat send.
registerCase(47, async () => fixture(async f => {
  const rid = 'review_d3_completion';
  let submitted, chatSends = 0;
  f.hook(async ({ url, body, res, json }) => {
    if (url.pathname === '/submit') {
      submitted = body;
      f.rows.set(rid, { assignment: body.assignment, status: 'queued' });
      json(res, { status: 'queued' }); return true;
    }
    if (url.pathname === '/message') { chatSends++; json(res, { accepted: true }); return true; }
    return false;
  });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const prompt = a.send('session/prompt', { sessionId: sid, _meta: { delegatedTaskId: 'host-task-d3' },
    prompt: [{ type: 'text', text: `[dot-decision:${rid}]\nComplete this task` }] });
  await waitFor(() => submitted, 'child submission');
  assert.equal(submitted.delivery, 'none');
  f.finish(rid, 'D3 RESULT');
  const completion = await bounded(prompt);
  assert.equal(completion.result.stopReason, 'end_turn');
  assert.equal(a.text('agent_message_chunk'), 'D3 RESULT');
  const state = await f.state(sid);
  assert.equal(state.completed[0].original_host_task_id, 'host-task-d3');
  assert.equal(state.completed[0].work_id, rid);
  assert.equal(chatSends, 0);
}));

// D4: a pending parent question keeps its work/question identity through facade restart and records a typed answer.
registerCase(48, async () => fixture(async f => {
  const rid = 'review_d4_restart';
  let answerBody, submissions = 0;
  const answers = questionFixture(f, rid, () => answerBody ? [{ question_id: 'format', text: 'Which format?', purpose: 'clarification', answer: answerBody.text, answered_at: 'fixture' }] :
    [{ question_id: 'format', text: 'Which format?', purpose: 'clarification' }], {
    onSubmit: () => { submissions++; },
    onAnswer: ({ res, json, body }) => { answerBody = body; json(res, answeredReply(body)); return true; },
  });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const original = a.send('session/prompt', { sessionId: sid, _meta: { delegatedTaskId: 'host-task-d4' },
    prompt: [{ type: 'text', text: `[dot-decision:${rid}]\nAsk about output format` }] });
  await waitFor(() => a.requests.length, 'first parent question');
  await waitFor(() => f.rows.has(rid), 'work submission');
  f.rows.get(rid).protocol_revision = 7;
  const identity = a.requests[0].params.message;
  assert.match(identity, /"work_id":"review_d4_restart".*"question_id":"format".*"purpose":"clarification".*"expected_respondent":"parent_agent"/);
  await waitFor(async () => (await f.state(sid))?.pending?.rid === rid, 'pending identity persisted');
  a.kill('SIGKILL'); await a.exited;
  void original.catch(() => {});

  const b = await f.adapter(); await b.loadSession(sid, f.cwd);
  const resumed = b.prompt(sid, bridge.CONTINUE_PROMPT);
  await waitFor(() => b.requests.length, 'question reattached after restart');
  assert.equal(b.requests[0].params.message, identity, 'the same identified question is presented after restart');
  b.respond(b.requests[0].id, { action: 'accept', content: { answer: 'JSON' } });
  await waitFor(() => answerBody, 'typed answer posted');
  assert.equal(answerBody.id, rid);
  assert.equal(answerBody.question_id, 'format');
  assert.equal(answerBody.text, 'JSON');
  assert.equal(answerBody.command_key, 'answer:format');
  assert.equal(answerBody.expected_revision, 7);
  f.finish(rid, 'JSON RESULT');
  assert.equal((await bounded(resumed)).result.stopReason, 'end_turn');
  assert.equal(submissions, 1, 'restart did not create a second child job');
  assert.equal(answers.length, 1);
  const journal = JSON.parse(await readFile(join(f.home, 'state', 'answers', `${rid}.answers`, 'format.json'), 'utf8'));
  assert.equal(Object.hasOwn(journal, 'text'), false, 'a committed receipt does not retain the answer');
  assert.deepEqual({ job: journal.job, question_id: journal.question_id, key: journal.key, text_sha256: journal.text_sha256,
    expected_revision: journal.expected_revision, state: journal.state },
  { job: rid, question_id: 'format', key: 'answer:format', text_sha256: createHash('sha256').update('JSON').digest('hex'),
    expected_revision: 7, state: 'committed' });
}));

// D4: a lost answer receipt followed by a facade restart reuses the original keyed envelope byte for byte.
registerCase(49, async () => fixture(async f => {
  const rid = 'review_d4_lost_receipt';
  let answer, firstArrivedResolve, releaseFirst, submissions = 0;
  const firstArrived = new Promise(resolve => { firstArrivedResolve = resolve; });
  const envelopes = [];
  questionFixture(f, rid, () => answer ? [{ question_id: 'format', text: 'Which format?', purpose: 'clarification', answer, answered_at: 'fixture' }] :
    [{ question_id: 'format', text: 'Which format?', purpose: 'clarification' }], {
    onSubmit: () => { submissions++; },
    onAnswer: async ({ res, json, body }) => {
      envelopes.push(body);
      if (envelopes.length === 1) {
        firstArrivedResolve();
        await new Promise(resolve => { releaseFirst = () => { json(res, { error: 'simulated lost receipt' }, 503); resolve(); }; });
      } else {
        answer = body.text;
        json(res, answeredReply(body));
      }
      return true;
    },
  });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const original = a.send('session/prompt', { sessionId: sid, _meta: { delegatedTaskId: 'host-task-d4-retry' },
    prompt: [{ type: 'text', text: `[dot-decision:${rid}]\nAsk about output format` }] });
  await waitFor(() => a.requests.length, 'parent question');
  await waitFor(() => f.rows.has(rid), 'work submission');
  f.rows.get(rid).protocol_revision = 7;
  await waitFor(async () => (await f.state(sid))?.pending?.rid === rid, 'pending identity persisted');
  a.respond(a.requests[0].id, { action: 'accept', content: { answer: 'JSON' } });
  await firstArrived;
  releaseFirst();
  a.kill('SIGKILL'); await a.exited;
  void original.catch(() => {});

  const b = await f.adapter(); await b.loadSession(sid, f.cwd);
  const resumed = b.prompt(sid, bridge.CONTINUE_PROMPT);
  await waitFor(() => envelopes.length === 2, 'saved answer resent after restart');
  assert.deepEqual(envelopes[1], envelopes[0]);
  assert.equal(envelopes[1].command_key, 'answer:format');
  assert.equal(envelopes[1].expected_revision, 7);
  assert.equal(b.requests.length, 0, 'the saved answer is not asked for again');
  f.finish(rid, 'JSON RESULT');
  assert.equal((await bounded(resumed)).result.stopReason, 'end_turn');
  assert.equal(submissions, 1);
  const journal = JSON.parse(await readFile(join(f.home, 'state', 'answers', `${rid}.answers`, 'format.json'), 'utf8'));
  assert.equal(Object.hasOwn(journal, 'text'), false, 'after the exact retry settles, the receipt retains no answer');
  assert.deepEqual({ text_sha256: journal.text_sha256, expected_revision: journal.expected_revision, state: journal.state },
    { text_sha256: createHash('sha256').update('JSON').digest('hex'), expected_revision: 7, state: 'committed' });
}));

async function storedAdapterFixture(worker, test) {
  await fixture(async f => {
    const workers = parseWorkers({ workers: { [worker]: {
      connections: [{ issuer: 'https://fixture.invalid', subject: 'worker-owner', client_id: 'fixture' }],
    } } });
    const store = new Store(join(f.home, 'claimed-control.db'), { workers });
    f.hook(async ({ url, body, rid, req, res, json }) => {
      if (url.pathname === '/submit') {
        const args = [body.assignment, { mode: 'none' }, null, body.owner_token];
        args[10] = worker; args[21] = body.revises ?? null;
        json(res, store.submit(...args)); return true;
      }
      if (url.pathname === '/get') {
        if (!store.hasAssignment(rid)) json(res, { error: 'assignment not found' }, 400);
        else { store.owner(rid, req.headers['x-owner-capability']); json(res, store.get(rid)); }
        return true;
      }
      if (url.pathname === '/wait') { json(res, { status: 'timeout' }); return true; }
      if (url.pathname === '/cancel') {
        store.owner(rid, req.headers['x-owner-capability']);
        json(res, store.cancel(rid, null, null, req.headers['x-owner-capability'])); return true;
      }
      if (url.pathname === '/note') {
        store.owner(rid, req.headers['x-owner-capability']); json(res, store.note(rid, body.text)); return true;
      }
      if (url.pathname === '/questions') { json(res, store.questions(rid)); return true; }
      return false;
    });
    try { await test({ ...f, store }); } finally { store.db.close(); }
  });
}

registerCase(95, async () => {
  for (const worker of ['dot', 'muse']) await storedAdapterFixture(worker, async f => {
    const rid = `review_claimed_cancel_${worker}`;
    const adapter = await f.adapter({ DOT_ACP_WORKER: worker });
    const session = (await adapter.newSession(f.cwd)).sessionId;
    const pending = adapter.prompt(session, `[dot-decision:${rid}]\nA synthetic claimed task.`);
    await waitFor(() => f.store.hasAssignment(rid), 'task admitted before claim');
    const claim = f.store.claim(rid, 'fixture-worker', 'worker-owner', 2, null, worker);
    adapter.cancel(session);
    assert.equal((await bounded(pending)).result.stopReason, 'cancelled');
    await waitFor(()=>f.store.get(rid).status==='cancelled','claim authority withdrawn after grace');
    assert.equal(f.store.get(rid).status, 'cancelled', `${worker} claim authority is withdrawn`);
    assert.throws(() => f.store.finish(rid, claim.claim_id, 'completed', 'late', 'LATE ORIGINAL RESULT', 'worker-owner', null, worker),
      /cancelled/, 'a late worker result cannot become an accepted report');
    assert.equal(f.store.get(rid).report, null);
    assert.doesNotMatch(adapter.rawText('agent_message_chunk'), /LATE ORIGINAL RESULT/);
    assert.doesNotMatch(adapter.rawText('agent_message_chunk'), /compute_stopped: true/);
  });
});

registerCase(92, async () => fixture(async f => {
  const rid = 'review_default_cancel_withdraws';
  const adapter = await f.adapter();
  const session = (await adapter.newSession(f.cwd)).sessionId;
  const pending = adapter.prompt(session, `[dot-decision:${rid}]\nA synthetic queued task.`);
  await waitFor(() => f.rows.has(rid), 'queued task before native cancel');
  adapter.cancel(session);
  assert.equal((await bounded(pending)).result.stopReason, 'cancelled');
  await waitFor(()=>f.rows.get(rid).status==='cancelled','queued withdrawal after grace');
  assert.equal(f.rows.get(rid).status, 'cancelled', 'native cancel without a follow-up withdraws queued work');
  assert.doesNotMatch(adapter.rawText('agent_message_chunk'), /compute_stopped: true/,
    'withdrawing queued authority must not invent a physical-stop observation');
}));

registerCase(90, async () => fixture(async f => {
  const repo='example-owner/example-project', base='a'.repeat(40);
  const brief = `priority: background\nrequires: shell, pinned-review\nReview ${repo}@${base}.`;
  const producer=join(f.home,'producer.json'), submissions=new Map();
  await writeFile(producer,JSON.stringify({repo_selection:{exclude:[]},deny_path_terms:[]}),{mode:0o600});
  const repoConfig={DALAN_ACP_REPO_CONFIG:producer,DOT_ACP_BUILD_OWNERS:'example-owner'};
  f.hook(async ({url,body,rid})=>{
    if(url.pathname==='/submit') submissions.set(rid,body);
    return false;
  });
  const primaryAdapter = await f.adapter({ ...repoConfig,DOT_ACP_WORKER: 'dot' });
  const muse = await f.adapter({ ...repoConfig,DOT_ACP_WORKER: 'muse' });
  const dotSession = (await primaryAdapter.newSession(f.cwd)).sessionId;
  const museSession = (await muse.newSession(f.cwd)).sessionId;
  const dotResult = primaryAdapter.prompt(dotSession, brief);
  const museResult = muse.prompt(museSession, brief);
  void dotResult.catch(() => {}); void museResult.catch(() => {});
  await waitFor(() => f.rows.size === 2, 'distinct work for the same brief on two workers');
  const entries = [...f.rows.entries()];
  assert.deepEqual(entries.map(([, row]) => row.target_worker).sort(), ['dot', 'muse']);
  for (const [id, row] of entries) {
    const submitted=submissions.get(id);
    assert.equal(submitted.worker,row.target_worker);
    assert.equal(submitted.background,true);
    assert.deepEqual(submitted.required_capabilities,['shell','pinned-review']);
    assert.deepEqual(row.assignment.inputs,[{github_repo:repo,base_sha:base,head_sha:base}]);
    assert.equal(row.assignment.brief,`Review ${repo}@${base}.`);
    const [child,session]=row.target_worker==='dot'?[primaryAdapter,dotSession]:[muse,museSession];
    await waitFor(()=>child.rawText('agent_message_chunk').length>0,'first native message');
    assert.ok(child.rawText('agent_message_chunk').startsWith(`Work ${id}.`));
    assert.equal((await f.state(session)).pending.work_id,id);
    f.finish(id, row.target_worker === 'dot' ? 'PRIMARY ONLY' : 'SECONDARY ONLY');
  }
  assert.equal((await bounded(dotResult)).result.stopReason, 'end_turn');
  assert.equal((await bounded(museResult)).result.stopReason, 'end_turn');
  assert.match(primaryAdapter.text('agent_message_chunk'), /PRIMARY ONLY/);
  assert.doesNotMatch(primaryAdapter.text('agent_message_chunk'), /SECONDARY ONLY/);
  assert.match(muse.text('agent_message_chunk'), /SECONDARY ONLY/);
  const retry = await f.adapter({ ...repoConfig,DOT_ACP_WORKER: 'dot' });
  const retrySession = (await retry.newSession(f.cwd)).sessionId;
  assert.equal((await bounded(retry.prompt(retrySession, brief))).result.stopReason, 'end_turn');
  assert.equal(f.rows.size, 2, 'same-worker retry attaches to its existing work');
}));

registerCase(91, async () => fixture(async f => {
  const rid = 'review_cross_worker_explicit';
  const brief = 'One explicitly identified synthetic task.';
  f.rows.set(rid, { target_worker: 'dot', assignment: { brief }, status: 'finished',
    report: { outcome: 'completed', result: 'OTHER WORKER RESULT' } });
  const muse = await f.adapter({ DOT_ACP_WORKER: 'muse' });
  const session = (await muse.newSession(f.cwd)).sessionId;
  const result = await bounded(muse.prompt(session, `[dot-decision:${rid}]\n${brief}`));
  assert.match(result.error?.message ?? '', /different worker/);
  assert.doesNotMatch(muse.text('agent_message_chunk'), /OTHER WORKER RESULT/);
  assert.equal(f.rows.size, 1, 'worker mismatch does not submit or attach');
}));

registerCase(96, async () => fixture(async f => {
  const brief = 'Retry anonymous work admitted before the upgrade.';
  const legacy = parsePrompt(brief).requestRoot;
  f.rows.set(legacy+'_r2', { target_worker: 'dot', assignment: { brief }, status: 'finished',
    report: { outcome: 'completed', result: 'LEGACY-PRIMARY-RESULT' } });
  f.rows.set(legacy, { target_worker:'muse', assignment:{brief}, status:'cancelled' });
  const primaryAdapter = await f.adapter({ DOT_ACP_WORKER: 'dot' });
  const sid = (await primaryAdapter.newSession(f.cwd)).sessionId;
  assert.equal((await bounded(primaryAdapter.prompt(sid, brief))).result.stopReason, 'end_turn');
  assert.match(primaryAdapter.text('agent_message_chunk'), /LEGACY-PRIMARY-RESULT/);
  assert.equal(f.rows.size, 2, 'upgrade retry attaches without resubmission');
  const muse = await f.adapter({ DOT_ACP_WORKER: 'muse' });
  const msid = (await muse.newSession(f.cwd)).sessionId;
  const running = muse.prompt(msid, brief);
  const current = parsePrompt(brief, {worker:'muse'}).requestRoot;
  await waitFor(() => f.rows.has(current), 'separate Muse work');
  f.rows.get(current).status = 'finished';
  f.rows.get(current).report = {outcome:'completed',result:'MUSE-RESULT'};
  await bounded(running);
  assert.doesNotMatch(muse.text('agent_message_chunk'), /LEGACY-PRIMARY-RESULT/);
  assert.equal(f.rows.size,3);
  const implicit = await f.adapter({DOT_ACP_WORKER:undefined});
  const implicitSession = (await implicit.newSession(f.cwd)).sessionId;
  await bounded(implicit.prompt(implicitSession,brief));
  assert.match(implicit.text('agent_message_chunk'),/LEGACY-PRIMARY-RESULT/);
  assert.equal(f.rows.size,3,'implicit and explicit default worker share identity');
}));

registerCase(97, async () => fixture(async f => {
  const rid='review_cancel_revision_race'; let attempts=0;
  f.hook(async ({url,body,res,json}) => {
    if(url.pathname!=='/cancel') return false;
    const row=f.rows.get(rid); attempts++;
    if(attempts===1) { row.status='claimed'; row.protocol_revision=2;
      json(res,{error:'revision_conflict'},409); return true; }
    assert.equal(body.expected_revision,2);
    row.status='cancelled'; json(res,{status:'cancelled',compute_stopped:false}); return true;
  });
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nCancel despite a concurrent claim.`);
  await waitFor(()=>f.rows.has(rid),'original work');
  f.rows.get(rid).protocol_revision=1;
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result.stopReason,'cancelled');
  await waitFor(()=>f.rows.get(rid).status==='cancelled','concurrent claim withdrawal');
  assert.equal(f.rows.get(rid).status,'cancelled','retry withdraws the newly claimed work');
  assert.equal(attempts,2);
}));

registerCase(98, async () => fixture(async f => {
  const brief='Implicit worker must not attach another worker result.';
  f.rows.set(parsePrompt(brief).requestRoot,{target_worker:'muse',assignment:{brief},status:'finished',report:{outcome:'completed',result:'OTHER RESULT'}});
  const implicit=await f.adapter({DOT_ACP_WORKER:undefined});
  const sid=(await implicit.newSession(f.cwd)).sessionId;
  const running=implicit.prompt(sid,brief); void running.catch(()=>{});
  const id=parsePrompt(brief,{worker:'dot'}).requestRoot;
  await waitFor(()=>f.rows.has(id),'default worker submission');
  f.finish(id,'PRIMARY RESULT'); await bounded(running);
  assert.doesNotMatch(implicit.text('agent_message_chunk'),/OTHER RESULT/);
  const explicit=await f.adapter({DOT_ACP_WORKER:'dot'});
  const esid=(await explicit.newSession(f.cwd)).sessionId;
  await bounded(explicit.prompt(esid,brief));
  assert.equal(f.rows.size,2,'changing configuration does not submit again');
}));

registerCase(100, async () => fixture(async f => {
  const rid='review_cancel_finished_conflict'; let attempts = 0;
  f.hook(async ({url,res,json}) => {
    if(url.pathname!=='/cancel')return false;
    attempts++;
    f.finish(rid,'LATE-RESULT-MUST-NOT-RETURN');
    json(res,{error:'revision_conflict'},409); return true;
  });
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nSuppress the result after withdrawal starts.`);
  await f.waitForAdmission(sid, rid);
  f.rows.get(rid).protocol_revision=1;
  // Test the withdrawal conflict, not which side of the separate grace timer Continue lands on.
  adapter.cancel(sid, { dalanControl: { intent: 'withdraw_work', scope: `job:${rid}` } });
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  assert.equal(attempts, 1, 'withdrawal observed exactly one conflict with the finished row');
  const resumed=await bounded(adapter.prompt(sid,bridge.CONTINUE_PROMPT));
  assert.equal(resumed.result.stopReason,'cancelled');
  assert.doesNotMatch(adapter.rawText('agent_message_chunk'),/LATE-RESULT-MUST-NOT-RETURN/);
}));

registerCase(101, async () => fixture(async f => {
  const rid='review_cancel_background_retry'; let attempts=0;
  f.hook(async ({url,res,json}) => {
    if(url.pathname!=='/cancel')return false;
    const row=f.rows.get(rid); attempts++;
    if(attempts<=3) { row.protocol_revision++;json(res,{error:'revision_conflict'},409);return true; }
    row.status='cancelled';json(res,{status:'cancelled'});return true;
  });
  const adapter=await f.adapter();const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nKeep withdrawal pending until the bridge confirms it.`);
  await waitFor(()=>f.rows.has(rid),'original work');f.rows.get(rid).protocol_revision=1;
  adapter.cancel(sid,{dalanControl:{intent:'withdraw_work',scope:`job:${rid}`}});
  const interrupted=await bounded(running);
  assert.equal(interrupted.result?.stopReason,'cancelled');
  assert.match(adapter.rawText('agent_message_chunk'),/withdrawal not yet confirmed/);
  await waitFor(()=>f.rows.get(rid).status==='cancelled','background withdrawal');
  assert(attempts>=4);
}));

registerCase(102, async () => fixture(async f => {
  const rid='review_native_steer_keeps_original';let cancels=0;
  f.hook(async({url})=>{if(url.pathname==='/cancel')cancels++;return false;});
  const adapter=await f.adapter();const sid=(await adapter.newSession(f.cwd)).sessionId;
  const first=adapter.prompt(sid,`[dot-decision:${rid}]\nOriginal objective must remain attached.`);
  await waitFor(()=>f.rows.has(rid),'original task');
  adapter.cancel(sid);await bounded(first);
  const steered=adapter.prompt(sid,'A follow-up correction.');void steered.catch(()=>{});
  await waitFor(async()=> (await f.state(sid))?.pending?.notes?.includes('A follow-up correction.'),'steer reattachment');
  // The original row remains queued and no cancellation reached the fixture:
  // this is the outcome of steering before the grace withdrawal, not a CPU deadline.
  assert.equal(f.rows.size,1);assert.equal(cancels,0);assert.equal(f.rows.get(rid).status,'queued');
  f.finish(rid,'ORIGINAL WORK RESULT');await bounded(steered);
  assert.equal(cancels,0);
}));

registerCase(103, async () => fixture(async f => {
  const rid='review_late_steer_no_new_job';
  const adapter=await f.adapter();const sid=(await adapter.newSession(f.cwd)).sessionId;
  const first=adapter.prompt(sid,`[dot-decision:${rid}]\nOriginal full task.`);
  await waitFor(()=>f.rows.has(rid),'original task');adapter.cancel(sid);await bounded(first);
  await waitFor(()=>f.rows.get(rid).status==='cancelled','grace-window withdrawal');
  await waitFor(async()=> (await f.state(sid))?.cancelledByGrace===true,'durable grace withdrawal');
  const late=await bounded(adapter.prompt(sid,'Use only CORRECTED-BLUE.'));
  assert.equal(late.result.stopReason,'end_turn');
  const text=adapter.rawText('agent_message_chunk');
  assert.match(text,/Your earlier work review_late_steer_no_new_job was cancelled at .*no follow-up within 2 s/);
  assert.match(text,/This message was not submitted. Resend the full task/);
  assert.equal(f.rows.size,1,'late steer never becomes an unrelated task');
  const fresh=adapter.prompt(sid,'[dot-decision:review_full_resubmitted]\nA complete independent task.');
  await waitFor(()=>f.rows.has('review_full_resubmitted'),'explicit full-task retry');
  assert.doesNotMatch(f.rows.get('review_full_resubmitted').assignment.brief,/Original full task|CORRECTED-BLUE/);
  f.finish('review_full_resubmitted','FRESH RESULT');await bounded(fresh);
}));

registerCase(104, async () => fixture(async f => {
  const repo='example-owner/example-project', base='a'.repeat(40), rid='review_pinned_typed_scope';
  const scope=['a.mjs','b.mjs','c.mjs','d.mjs','e.mjs','f.mjs'];
  const body=`[dalan-read] ${repo}@${base} ${scope.join(' ')}\nReview the selected files.`;
  const prompt=`[dot-decision:${rid}]\n${body}`;
  const producer=join(f.home,'producer.json');
  await writeFile(producer,JSON.stringify({repo_selection:{exclude:[]},deny_path_terms:[]}),{mode:0o600});
  const env={DALAN_ACP_REPO_CONFIG:producer,DOT_ACP_BUILD_OWNERS:'example-owner'};
  let submitted=0;
  f.hook(async ({url,body:request,rid:id,res,json})=>{
    if(url.pathname!=='/submit') return false;
    submitted++;
    const assignment=request.assignment;
    f.rows.set(id,{assignment,status:'queued'});
    json(res,{status:'queued',repository_scope:{github_repo:repo,base_sha:base,scope_paths:assignment.scope_paths}});
    return true;
  });
  const first=await f.adapter(env), session=(await first.newSession(f.cwd)).sessionId;
  const pending=first.prompt(session,prompt);
  await waitFor(()=>first.rawText('agent_message_chunk').includes('Accepted read scope:'),'accepted scope in first message');
  const stored=f.rows.get(rid).assignment;
  assert.deepEqual(stored.inputs,[{github_repo:repo,base_sha:base,head_sha:base}]);
  assert.deepEqual(stored.scope_paths,scope);
  assert.deepEqual(stored.read_paths,scope);
  f.finish(rid,'SCOPED RESULT');
  assert.equal((await bounded(pending)).result.stopReason,'end_turn');
  const next=await f.adapter(env), nextSession=(await next.newSession(f.cwd)).sessionId;
  assert.equal((await bounded(next.prompt(nextSession,prompt))).result.stopReason,'end_turn');
  assert.equal(submitted,1,'an identical scoped retry attaches across adapter processes');
  for(const changed of [prompt.replace(base,'b'.repeat(40)),prompt.replace('f.mjs','g.mjs')]) {
    const retrySession=(await next.newSession(f.cwd)).sessionId;
    assert.match((await bounded(next.prompt(retrySession,changed))).error?.message??'',/different brief/);
  }
  // The same prompt may already exist under an adapter version that submitted broad scope.
  f.rows.get(rid).assignment={...stored,scope_paths:['.'],read_paths:undefined};
  const oldSession=(await next.newSession(f.cwd)).sessionId;
  assert.match((await bounded(next.prompt(oldSession,prompt))).error?.message??'',/does not match.*read scope/);
  assert.equal(submitted,1,'a changed or legacy broad row is never reused or resubmitted');
}));

function scopedAdmissionRecovery(restart) {
  return fixture(async f => {
    const repo = 'example-owner/example-project', base = 'a'.repeat(40);
    const rid = 'review_pinned_scope_lost_submit';
    const scope = ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs', 'e.mjs', 'f.mjs'];
    const prompt = `[dot-decision:${rid}]\n[dalan-read] ${repo}@${base} ${scope.join(' ')}\nReview the selected files.`;
    const producer = join(f.home, 'producer.json');
    await writeFile(producer, JSON.stringify({repo_selection:{exclude:[]}, deny_path_terms:[]}), {mode:0o600});
    const env = {DALAN_ACP_REPO_CONFIG:producer, DOT_ACP_BUILD_OWNERS:'example-owner'};
    const reply = deferred();
    let submitted = 0;
    f.hook(async ({url, body, rid:id, res, json}) => {
      if (url.pathname !== '/submit') return false;
      submitted++;
      f.rows.set(id, {assignment:body.assignment, status:'queued'});
      if (restart) await reply.promise;
      if (!res.destroyed) json(res, {error:'simulated lost submit receipt'}, 503);
      return true;
    });

    let adapter = await f.adapter(env);
    const sid = (await adapter.newSession(f.cwd)).sessionId;
    let result = adapter.prompt(sid, prompt);
    void result.catch(() => {});
    try {
      await waitFor(() => f.rows.has(rid), 'persisted scoped assignment');
      if (restart) {
        assert.equal((await f.state(sid)).pending.submission_pending, true);
        assert.equal(adapter.rawText('agent_message_chunk'), '');
        adapter.kill('SIGKILL');
        await adapter.exited;
        reply.resolve();
        adapter = await f.adapter(env);
        await adapter.loadSession(sid, f.cwd);
        result = adapter.prompt(sid, bridge.CONTINUE_PROMPT);
        void result.catch(() => {});
      }
      await waitFor(() => adapter.rawText('agent_message_chunk').startsWith(`Work ${rid}`), 'first work receipt after lost submit reply');
      assert.ok(adapter.rawText('agent_message_chunk').includes(`Accepted read scope: ${JSON.stringify(scope)}.`),
        'recovery reports the stored six-file scope');
      assert.equal(submitted, 1, 'recovery does not submit a second assignment');
      f.finish(rid, 'SCOPED RESULT');
      assert.equal((await bounded(result)).result.stopReason, 'end_turn');
    } finally {
      reply.resolve();
    }
  });
}
registerCase(105, () => scopedAdmissionRecovery(false));
registerCase(106, () => scopedAdmissionRecovery(true));

// Normal caller-waiting requests keep their selected worker, pinned file and requirements;
// case 90 separately controls explicit background positioning.
registerCase(107, async () => fixture(async f => {
  const repo='example-owner/example-project', base='a'.repeat(40), scope=['README.md'];
  const producer=join(f.home,'producer.json'), submitted=new Map();
  await writeFile(producer,JSON.stringify({repo_selection:{exclude:[]},deny_path_terms:[]}),{mode:0o600});
  f.hook(async ({url,body,rid,res,json})=>{
    if(url.pathname!=='/submit') return false;
    submitted.set(rid,body);
    f.rows.set(rid,{assignment:body.assignment,status:'queued',target_worker:body.worker});
    json(res,{status:'queued',repository_scope:{github_repo:repo,base_sha:base,scope_paths:body.assignment.scope_paths}});
    return true;
  });
  const verify=(body,worker)=>{
    assert.equal(body.worker,worker);
    assert.equal(body.caller_waiting,true,'normal callers must retain their waiting class');
    assert.equal(body.background??false,false,'normal is not background');
    assert.deepEqual(body.required_capabilities,['identified_questions']);
    assert.equal(body.assignment.execution_scope,'read-only');
    assert.deepEqual(body.assignment.read_paths,scope);
    assert.deepEqual(body.assignment.scope_paths,scope);
    assert.deepEqual(body.assignment.inputs,[{github_repo:repo,base_sha:base,head_sha:base}]);
  };
  const turns=await Promise.all(['dot','muse'].map(async worker=>{
    const child=await f.adapter({DALAN_ACP_REPO_CONFIG:producer,DOT_ACP_BUILD_OWNERS:'example-owner',DOT_ACP_WORKER:worker});
    const session=(await child.newSession(f.cwd)).sessionId;
    const rid=`review_d1_normal_${worker}`;
    const decisionTag=worker==='muse'?'muse-decision':'dot-decision';
    const prompt=`[${decisionTag}:${rid}]\npriority: normal\nrequires: identified_questions\n[dalan-read] ${repo}@${base} README.md\nRead README.md and report its heading.`;
    const parsed=parsePrompt(prompt,{worker});
    assert.equal(parsed.requestRoot,rid,'the selected worker must keep its routed decision identity');
    assert.ok(parsed.brief.startsWith('[dalan-read] '));
    const running=child.prompt(session,prompt);
    void running.catch(()=>{});
    return {child,session,rid,worker,running};
  }));
  await waitFor(()=>submitted.size===2,'paired pinned normal submissions');
  assert.notEqual(turns[0].rid,turns[1].rid);
  const [first]=turns;
  assert.throws(()=>verify({...submitted.get(first.rid),background:true},first.worker),/normal is not background/);
  for(const {child,session,rid,worker} of turns) {
    verify(submitted.get(rid),worker);
    await waitFor(()=>child.rawText('agent_message_chunk').startsWith(`Work ${rid}`),'durable first work message');
    assert.equal((await f.state(session)).pending.work_id,rid);
    f.finish(rid,`Result only for ${worker}`);
  }
  for(const {child,worker,running} of turns) {
    assert.equal((await bounded(running)).result.stopReason,'end_turn');
    assert.equal(child.text('agent_message_chunk'),`Result only for ${worker}`);
  }
}));

registerCase(116, async () => fixture(async f => {
  const repo = 'example-owner/example-project', rid = 'review_local_changes';
  const git = (...args) => {
    const result = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {encoding:'utf8'});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', `https://github.com/${repo}.git`);
  await writeFile(join(f.cwd, 'README.md'), 'base\n');
  git('add', 'README.md');
  git('commit', '-qm', 'base');
  const sha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', sha);
  await writeFile(join(f.cwd, 'committed.txt'), 'unpublished commit content\n');
  git('add', 'committed.txt');
  git('commit', '-qm', 'local commit');
  await writeFile(join(f.cwd, 'README.md'), 'unpublished worktree content\n');
  await mkdir(join(f.cwd, 'scratch'));
  for (let i = 0; i < 12; i++) await writeFile(join(f.cwd, 'scratch', `note-${String(i).padStart(2,'0')}.txt`), 'untracked content\n');

  const config = join(f.home, 'producer.json');
  await writeFile(config, JSON.stringify({repo_selection:{exclude:[]},deny_path_terms:[]}));
  const child = await f.adapter({DALAN_ACP_REPO_CONFIG:config,DOT_ACP_BUILD_OWNERS:'example-owner'});
  const sid = (await child.newSession(f.cwd)).sessionId;
  const pending = child.prompt(sid, `[dot-decision:${rid}]\n[dalan-read] ${repo}@${sha} README.md\nReview its heading.`);
  await waitFor(() => child.rawText('agent_message_chunk').includes('Admission:'), 'admission with local changes');
  const message = child.rawText('agent_message_chunk');
  assert.ok(message.includes(sha));
  assert.match(message, /1 uncommitted file: "README\.md"/);
  assert.match(message, /12 untracked files: "scratch\/note-00\.txt".*2 more/);
  assert.doesNotMatch(message, /note-10\.txt|note-11\.txt|unpublished worktree content/);
  assert.match(message, /1 unpushed commit touching 1 path: "committed\.txt"/);
  assert.doesNotMatch(f.rows.get(rid).assignment.brief, /unpublished|committed\.txt|scratch/);
  f.finish(rid, 'PINNED RESULT');
  assert.equal((await bounded(pending)).result.stopReason, 'end_turn');
}));

cases.set(108, () => import('./acp-malformed-clarification-accept-test.mjs'));

registerCase(111, async () => fixture(async f => {
  const rid = 'review_q_saved_during_timeout';
  const dir = join(f.home, 'state', 'answers', rid + '.answers');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'kept.json'), JSON.stringify({ v: 1, job: rid, question_id: 'kept', key: 'answer:kept', text: 'SAVED', expected_revision: null, state: 'prepared' }) + '\n', { mode: 0o600 });
  let confirmed = false, a = null, asksBeforeSaved = null;
  const answers = questionFixture(f, rid, () => [
    { question_id: 'kept', text: 'Kept?', purpose: 'clarification', ...(confirmed ? { answer: 'SAVED', answered_at: 'fixture' } : {}) },
    { question_id: 'fresh', text: 'Not yet presented?', purpose: 'clarification' },
  ], {
    waitStatus: 'timeout',
    // The fresh question may be asked later in the turn; the saved answer must go out before anything is asked.
    onAnswer: ({ res, json, body }) => { asksBeforeSaved ??= a.requests.length; confirmed = true; json(res, answeredReply(body)); return true; },
  });
  a = await f.adapter(); const sid = (await a.newSession(f.cwd)).sessionId;
  const pending = a.prompt(sid, '[dot-decision:' + rid + ']\nRecover a saved answer during a quiet wait.');
  await waitFor(() => answers.length === 1, 'saved answer delivered without a question event');
  assert.equal(answers[0].text, 'SAVED');
  assert.equal(asksBeforeSaved, 0, 'quiet recovery never elicits a new answer');
  f.finish(rid, 'SAVED RESULT');
  // The fresh question may already have been put to the parent; decline it so the turn can end.
  const declined = new Set(), decline = setInterval(() => {
    for (const r of a.requests) if (!declined.has(r.id)) { declined.add(r.id); a.respond(r.id, { action: 'decline' }); }
  }, 20);
  try { assert.equal((await bounded(pending)).result?.stopReason, 'end_turn'); } finally { clearInterval(decline); }
}));

for (const [finding, shape] of [[109, 'missing'], [110, 'cancelled']]) {
  registerCase(finding, async () => fixture(async f => {
    let submits = 0, allowSubmit = false;
    f.hook(async ({url, res, json, body, rid}) => {
      if (url.pathname !== '/submit') return false;
      submits++;
      if (allowSubmit) return false;
      if (shape === 'cancelled' && submits === 3)
        f.rows.set(rid, {assignment: body.assignment, status:'cancelled'});
      json(res, {error:'request_id conflict'}, 409);
      return true;
    });
    const root = 'review_definite_conflict_' + shape;
    const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
    const brief = '[dot-decision:' + root + ']\nKnown no live work after submit conflict.';
    const first = await bounded(a.prompt(sid, brief));
    assert.match(first.error?.message ?? '', /conflict persisted after the submit retry budget/);
    assert.equal(submits, 3);
    assert.equal((await f.state(sid))?.pending ?? null, null);
    allowSubmit = true;
    const second = a.prompt(sid, brief);
    const next = bridge.attemptId(root, shape === 'cancelled' ? 2 : 1);
    await waitFor(() => f.rows.has(next), 'fresh submit after definitive conflict');
    assert.equal(submits, 4);
    f.finish(next, 'AFRESH RESULT');
    assert.equal((await bounded(second)).result?.stopReason, 'end_turn');
  }));
}

registerCase(117, async () => fixture(async f => {
  const rid = 'review_conflicting_owner_row';
  const next = 'review_after_owner_conflict';
  const winnerBrief = 'The other session won this request ID.';
  f.hook(async ({url, res, json, body, rid: requestId}) => {
    if (url.pathname !== '/submit' || requestId !== rid) return false;
    // The owner's competing row is committed after our empty read and before this submit.
    const {acp_brief_hash: _loserHash, ...assignment} = body.assignment;
    f.rows.set(rid, {assignment: {...assignment, brief: winnerBrief}, status:'queued'});
    json(res, {error:'request_id conflict'}, 409);
    return true;
  });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const first = await bounded(a.prompt(sid, '[dot-decision:' + rid + ']\nLosing brief.'));
  assert.match(first.error?.message ?? '', /already used with a different brief/);
  assert.equal((await f.state(sid))?.pending ?? null, null,
    'a definitive competing row does not leave the losing intent in the session');
  assert.equal(f.rows.get(rid).assignment.brief, winnerBrief);
  const follow = a.prompt(sid, '[dot-decision:' + next + ']\nIndependent work.');
  await waitFor(() => f.rows.has(next), 'new unrelated submission');
  f.finish(next, 'NEXT RESULT');
  assert.equal((await bounded(follow)).result?.stopReason, 'end_turn');
  assert.equal(f.rows.get(rid).status, 'queued', 'the competing row remains untouched');
}));

registerCase(118, async () => fixture(async f => {
  const rid = 'review_observation_build', artifactId = 'art_review_observation';
  const interrupted = 'review_observation_interrupted', next = 'review_observation_next';
  const target = 'review-patch.txt';
  const patch = Buffer.from('diff --git a/' + target + ' b/' + target + '\n--- a/' + target +
    '\n+++ b/' + target + '\n@@ -1 +1 @@\n-before\n+after\n');
  const hex = createHash('sha256').update(patch).digest('hex');
  const initialized = spawnSync('git', ['-C', f.cwd, 'init', '-q'], { encoding:'utf8' });
  assert.equal(initialized.status, 0, initialized.stderr);
  await writeFile(join(f.cwd, target), 'after\n');
  const alreadyPresent = spawnSync('git', ['-C', f.cwd, 'apply', '--reverse', '--check'], {input:patch, encoding:'utf8'});
  assert.equal(alreadyPresent.status, 0, alreadyPresent.stderr);
  const entered = deferred(), release = deferred();
  let artifactReads = 0;
  f.hook(async ({url, res, rid: requestId}) => {
    if (url.pathname.includes('artifact')) {
      artifactReads++;
      res.writeHead(200, {'content-type':'application/octet-stream', 'x-artifact-sha256':hex});
      res.end(patch);
      return true;
    }
    if (url.pathname === '/get' && requestId === interrupted) {
      entered.resolve();
      await release.promise;
    }
    return false;
  });
  const a = await f.adapter(), sid = (await a.newSession(f.cwd)).sessionId;
  const stateDir = join(f.home, 'state');
  await mkdir(stateDir, { recursive:true });
  await writeFile(join(stateDir, sid + '.json'), JSON.stringify({
    id:sid, cwd:f.cwd, pending:null, builds:[{ rid, artifact_id:artifactId, observed:false }], completed:[],
  }), {mode:0o600});
  const first = a.prompt(sid, '[dot-decision:' + interrupted + ']\nPause before the observation flush.');
  const notice = 'patch for ' + rid + ' matches the working tree';
  try {
    await bounded(entered.promise);
    assert.equal(artifactReads, 1, 'exact patch was fetched before the blocked acquire');
    a.cancel(sid, {dalanControl:{intent:'interrupt_wait'}});
    assert.equal((await bounded(first)).result?.stopReason, 'cancelled');
    assert.ok(!a.rawText('agent_message_chunk').includes(notice));
    assert.deepEqual((await f.state(sid))?.builds.map(item => item.rid), [rid],
      'interrupted turn must not retire an unobserved notice');
  } finally {
    release.resolve();
  }
  const following = a.prompt(sid, '[dot-decision:' + next + ']\nResume after interruption.');
  await waitFor(() => f.rows.has(next), 'next acquisition');
  f.finish(next, 'FOLLOWING RESULT');
  assert.equal((await bounded(following)).result?.stopReason, 'end_turn');
  assert.equal(a.rawText('agent_message_chunk').split(notice).length - 1, 1);
  assert.equal(artifactReads, 2, 'the next turn rediscovered the pending notice');
  assert.deepEqual((await f.state(sid))?.builds, []);
}));

registerCase(313, async () => fixture(async f => {
  let submits = 0, allowSubmit = false;
  f.hook(async ({ url, res, json }) => {
    if (url.pathname !== '/submit') return false;
    submits++;
    if (allowSubmit) return false;
    json(res, { error: 'request_id conflict' }, 409);
    return true;
  });
  const a = await f.adapter({ DOT_ACP_RESTART_RETRY_MS: '0' });
  const sid = (await a.newSession(f.cwd)).sessionId;
  const rid = 'review_conflict_norow';
  const first = await bounded(a.prompt(sid, `[dot-decision:${rid}]\nConflicting request, no row`), 5000);
  assert.equal(first.error?.code, -32000);
  assert.match(first.error?.message ?? '', /conflict persisted after the submit retry budget/);
  assert.equal(submits, 3, 'one initial submit and two retries');
  allowSubmit = true;
  const second = a.prompt(sid, `[dot-decision:${rid}]\nConflicting request, no row`);
  await waitFor(() => f.rows.has(rid), 'second prompt submits afresh');
  assert.equal(submits, 4, 'second prompt submits once more');
  f.finish(rid, 'AFRESH RESULT');
  assert.equal((await bounded(second)).result?.stopReason, 'end_turn');
}));
registerCase(314, async () => fixture(async f => {
  let submits = 0, allowSubmit = false;
  f.hook(async ({ url, res, json, body, rid }) => {
    if (url.pathname !== '/submit') return false;
    submits++;
    if (allowSubmit) return false;
    if (submits === 3) {
      // The submit landed server-side and was then cancelled, while this side saw only conflicts.
      f.rows.set(rid, { assignment: body.assignment, status: 'cancelled' });
    }
    json(res, { error: 'request_id conflict' }, 409);
    return true;
  });
  const a = await f.adapter({ DOT_ACP_RESTART_RETRY_MS: '0' });
  const sid = (await a.newSession(f.cwd)).sessionId;
  const root = 'review_conflict_cancelled';
  const first = await bounded(a.prompt(sid, `[dot-decision:${root}]\nConflicting request, cancelled row`), 5000);
  assert.equal(first.error?.code, -32000);
  assert.match(first.error?.message ?? '', /conflict persisted after the submit retry budget/);
  assert.equal(submits, 3, 'one initial submit and two retries');
  allowSubmit = true;
  const second = a.prompt(sid, `[dot-decision:${root}]\nConflicting request, cancelled row`);
  await waitFor(() => f.rows.has(`${root}_r2`), 'second prompt submits a fresh attempt');
  assert.equal(submits, 4, 'second prompt submits once more');
  f.finish(`${root}_r2`, 'AFRESH RESULT');
  assert.equal((await bounded(second)).result?.stopReason, 'end_turn');
}));
registerCase(315, async () => fixture(async f => {
  let submits = 0;
  f.hook(async ({ url }) => { if (url.pathname === '/submit') submits++; return false; });
  const a = await f.adapter({ DOT_ACP_RESTART_RETRY_MS: '0' });
  const sid = (await a.newSession(f.cwd)).sessionId;
  const rid = 'review_conflict_landed';
  const first = a.prompt(sid, `[dot-decision:${rid}]\nLanded submit keeps its intent`);
  await waitFor(() => f.rows.has(rid), 'submit lands');
  assert.equal(submits, 1);
  f.finish(rid, 'LANDED RESULT');
  assert.equal((await bounded(first)).result?.stopReason, 'end_turn');
  const second = await bounded(a.prompt(sid, `[dot-decision:${rid}]\nLanded submit keeps its intent`), 5000);
  assert.equal(second.result?.stopReason, 'end_turn');
  assert.equal(submits, 1, 'follow-up prompt must not submit again');
}));
registerCase(317, async () => fixture(async f => {
  const id = 'review_conflict_other_brief';
  const nextId = 'review_after_other_brief';
  let sid;
  let conflicts = 0;
  f.hook(async ({ url, body, rid, res, json }) => {
    if (url.pathname !== '/submit' || rid !== id) return false;
    assert.equal((await f.state(sid))?.pending?.rid, id);
    const other = { ...body.assignment, brief: 'Different work owned by the existing result' };
    delete other.acp_brief_hash;
    f.rows.set(id, { assignment: other, status: 'queued' });
    conflicts++;
    json(res, { error: 'request_id conflict' }, 409);
    return true;
  });
  const adapter = await f.adapter({ DOT_ACP_RESTART_RETRY_MS: '0' });
  sid = (await adapter.newSession(f.cwd)).sessionId;
  const refusal = await bounded(adapter.prompt(sid, `[dot-decision:${id}]\nConflicting work from this session`));
  assert.match(refusal.error?.message ?? '', /already used with a different brief/);
  assert.equal(conflicts, 1);
  assert.equal((await f.state(sid))?.pending ?? null, null, 'definitive conflict must clear the durable pending intent');
  assert.equal(f.rows.get(id)?.status, 'queued', 'the winning request is not adopted or cancelled');
  const second = adapter.prompt(sid, `[dot-decision:${nextId}]\nUnrelated work from this same session`);
  await waitFor(() => f.rows.has(nextId), 'the same session submits unrelated work after the conflict');
  f.finish(nextId, 'UNRELATED RESULT');
  assert.equal((await bounded(second)).result?.stopReason, 'end_turn');
}));

registerCase(411, async () => fixture(async f => {
  const rid = 'review_cancel_observations';
  f.hook(async ({ url, body, res, json }) => {
    if (url.pathname !== '/submit') return false;
    f.rows.set(rid, { assignment: body.assignment, status: 'queued' });
    json(res, { status: 'queued', admission: { start: 'queued', ahead: { count: 3, oldest_age_ms: 240000 } } }); return true;
  });
  const a = await f.adapter({ DOT_ACP_CANCEL_BUDGET_MS: '5000' }), sid = (await a.newSession(f.cwd)).sessionId;
  const prompt = a.prompt(sid, `[dot-decision:${rid}]\nCancel during the admission notice`);
  await waitFor(() => f.rows.has(rid), 'submitted');
  await waitFor(() => a.rawText('agent_message_chunk').includes('Admission:'), 'admission notice emitted');
  a.cancel(sid);
  assert.equal((await bounded(prompt)).result?.stopReason, 'cancelled');
  assert.doesNotMatch(a.rawText('agent_message_chunk'), /patch for .* matches the working tree/,
    'no observation notice after the cancel');
}));
registerCase(412, async () => fixture(async f => {
  const rid = 'review_cancel_expired', entered = deferred(), release = deferred();
  f.hook(async ({ url, rid: requested }) => {
    if (requested !== rid || url.pathname !== '/get' || f.rows.get(rid)?.status !== 'cancelled') return false;
    entered.resolve();
    await release.promise; return false;
  });
  const a = await f.adapter({ DOT_ACP_CANCEL_BUDGET_MS: '5000' }), sid = (await a.newSession(f.cwd)).sessionId;
  const prompt = a.prompt(sid, `[dot-decision:${rid}]\nCancel as the work expires`);
  try {
    await f.waitForAdmission(sid, rid);
    const row = f.rows.get(rid); row.status = 'cancelled'; row.cancelled_reason = 'expired';
    await bounded(entered.promise);
    a.cancel(sid);
    assert.equal((await bounded(prompt, 8000)).result?.stopReason, 'cancelled', 'cancel is handled while the expiry reply is held');
  } finally {
    release.resolve();
  }
  assert.doesNotMatch(a.rawText('agent_thought_chunk'), /expired unclaimed; resubmitting/,
    'no expiry notice after the cancel');
  assert.equal(f.rows.has(`${rid}_r2`), false, 'cancelled work is not resubmitted');
}));

registerCase(413, async () => fixture(async f => {
  const rid = 'review_claimed_not_queue';
  f.hook(async ({url,body,res,json}) => {
    if (url.pathname !== '/submit') return false;
    f.rows.set(rid,{assignment:body.assignment,status:'claimed'});
    json(res,{status:'claimed',execution:'worker',admission:{status:'queued',start:'now',reserved_until:'2099-01-01T00:00:00Z',ahead:{count:8}}});
    return true;
  });
  const a=await f.adapter(), sid=(await a.newSession(f.cwd)).sessionId;
  const prompt=a.prompt(sid,`[dot-decision:${rid}]\nReview one fixture.`);
  await waitFor(()=>a.rawText('agent_message_chunk').includes('Admission:'),'work admission');
  const notice=a.rawText('agent_message_chunk');
  assert.match(notice,/Admission: claimed; execution worker/);
  assert.doesNotMatch(notice,/slot reserved|8 jobs ahead/);
  f.finish(rid,'fixture complete');
  assert.equal((await bounded(prompt)).result?.stopReason,'end_turn');
}));

// A bridge that reads a different ACP secret refuses every id, even a fresh one: name the configuration fault, and
// never call it someone else's work. The verdict is not cached: once the secrets match, a held id reads as foreign.
registerCase(415, async () => fixture(async f => {
  let submits=0, mode='all';
  const peeks=[];
  f.hook(async ({url,rid,res,json}) => {
    if(url.pathname==='/submit'||url.pathname==='/submit-preview') submits++;
    if(url.pathname!=='/get') return false;
    peeks.push({rid,peek:url.searchParams.get('peek'),admission:url.searchParams.get('admission')});
    const deny=()=>json(res,{error:'The original work is unavailable to this requester.',requester_advice:[{code:'owner_access_unavailable'}]},400);
    if(mode==='all'||rid==='review_held_elsewhere') { deny(); return true; }
    if(mode==='unverified') { json(res,{code:'unknown_request',error:`no job "${rid}" in this bridge home`},404); return true; }
    return false;
  });
  const a=await f.adapter(), sid=(await a.newSession(f.cwd)).sessionId;
  const result=await bounded(a.prompt(sid,'[dot-decision:review_fresh_secret]\na new offer'));
  const message=result.error?.message ?? '';
  assert.match(message,/does not recognize this adapter's owner secret/);
  assert.match(message,/DOT_ACP_SECRET_FILE/);
  assert.doesNotMatch(message,/original work is unavailable/i);
  assert.equal(result.error?.data?.failure_type,'adapter_error',JSON.stringify(result.error));
  assert.equal(result.error?.data?.failure_type_source,'dot_acp_config');
  const probe=peeks.find(p=>p.rid!=='review_fresh_secret');
  assert.ok(probe&&/^acp-[a-f0-9]{24}$/.test(probe.rid),JSON.stringify(peeks));
  assert.deepEqual([probe.peek,probe.admission],['1','1'],'the probe is an owner admission peek of a fresh ACP id');
  assert.equal(submits,0,'nothing is submitted under a secret the bridge does not recognize');
  // A bridge that knows this home's credentials but cannot verify the ACP secret answers unknown_request: same fault.
  mode='unverified';
  const s2=(await a.newSession(f.cwd)).sessionId;
  const unverified=await bounded(a.prompt(s2,'[dot-decision:review_held_elsewhere]\nan id the bridge holds'));
  assert.equal(unverified.error?.data?.failure_type_source,'dot_acp_config',JSON.stringify(unverified.error));
  // Secrets now match: fresh ids read as absent, so a denied id is someone else's work, with no stale verdict.
  mode='matched';
  const s3=(await a.newSession(f.cwd)).sessionId;
  const foreign=await bounded(a.prompt(s3,'[dot-decision:review_held_elsewhere]\nan id the bridge holds'));
  assert.match(foreign.error?.message ?? '',/original work is unavailable to this requester/i);
  assert.equal(foreign.error?.data?.failure_type_source,'dot_acp_bridge_response');
  assert.equal(submits,0);
}));

registerCase(414, async () => {
  const empty=Buffer.alloc(0);
  const large=Buffer.from('discarded-'+ 'a'.repeat(5000));
  const afterLarge=appendAdapterStderr(empty,large);
  assert.equal(afterLarge.length,4096);
  assert.equal(afterLarge.toString(),'a'.repeat(4096));
  const tail=Buffer.from('latest fixture line');
  const afterTail=appendAdapterStderr(afterLarge,tail);
  assert.equal(afterTail.length,4096);
  assert.deepEqual(afterTail.subarray(-tail.length),tail);
});

// A job that finishes after its withdrawal started stays cancelled for Continue, and Recover returns its result.
registerCase(600, async () => fixture(async f => {
  const rid='review_finished_after_withdrawal_recover';
  f.hook(async ({url,res,json}) => {
    if(url.pathname!=='/cancel')return false;
    f.finish(rid,'RESULT KEPT AFTER WITHDRAWAL');
    json(res,{error:'revision_conflict'},409); return true;
  });
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nRecover the result after withdrawal starts.`);
  await f.waitForAdmission(sid, rid);
  f.rows.get(rid).protocol_revision=1;
  adapter.cancel(sid, { dalanControl: { intent: 'withdraw_work', scope: `job:${rid}` } });
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  const resumed=await bounded(adapter.prompt(sid,bridge.CONTINUE_PROMPT));
  assert.equal(resumed.result?.stopReason,'cancelled');
  assert.doesNotMatch(adapter.rawText('agent_message_chunk'),/RESULT KEPT AFTER WITHDRAWAL/);
  const recovered=await bounded(adapter.prompt(sid,`Recover ${rid}`));
  assert.equal(recovered.result?.stopReason,'end_turn',recovered.error?.message);
  assert.match(adapter.rawText('agent_message_chunk'),/RESULT KEPT AFTER WITHDRAWAL/);
  assert.equal(f.rows.size,1,'recovery submits no new work');
}));
registerCase(601, async () => fixture(async f => {
  const rid='review_finished_in_grace_recover';
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nRecover the result that finished during the grace window.`);
  await f.waitForAdmission(sid, rid);
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  f.finish(rid,'RESULT FINISHED IN GRACE');
  f.rows.get(rid).report.created_at=new Date().toISOString();
  await waitFor(async()=>(await f.state(sid))?.cancelledRid===rid,'background withdrawal settles the finished job');
  const recovered=await bounded(adapter.prompt(sid,`Recover ${rid}`));
  assert.equal(recovered.result?.stopReason,'end_turn',recovered.error?.message);
  assert.match(adapter.rawText('agent_message_chunk'),/RESULT FINISHED IN GRACE/);
  assert.doesNotMatch(adapter.rawText('agent_message_chunk'),/This message was not submitted/);
  assert.equal(f.rows.size,1,'recovery submits no new work');
}));
// A cancellation state file the adapter cannot read is logged; it must not end the adapter process.
registerCase(602, async () => fixture(async f => {
  const rid='review_grace_unreadable_intent';
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nKeep the adapter alive when the cancel file is unreadable.`);
  await f.waitForAdmission(sid, rid);
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  chmodSync(join(f.home,'state',`${sid}.json.cancel`),0o644);
  adapter.cancel(sid);
  await sleep(1500);
  assert.equal(adapter.child.exitCode,null,`adapter exited: ${adapter.stderr().slice(-400)}`);
  assert.ok((await bounded(adapter.newSession(f.cwd)))?.sessionId,'adapter still answers requests');
}));
// Refusals before the worker turn starts still carry a failure type.
registerCase(603, async () => fixture(async f => {
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  await mkdir(join(f.home,'state'),{recursive:true,mode:0o700});
  await writeFile(join(f.home,'state',`${sid}.json`),'{not json',{mode:0o600});
  const reply=await bounded(adapter.prompt(sid,'[dot-decision:review_unreadable_session]\nTask'));
  assert.equal(reply.error?.code,-32000,JSON.stringify(reply.error));
  assert.equal(reply.error?.data?.failure_type,'adapter_error');
  assert.equal(reply.error?.data?.failure_type_source,'dot_acp_adapter');
  assert.equal(f.rows.size,0);
}));
// A new prompt answered by a saved result says that it was not submitted.
registerCase(604, async () => fixture(async f => {
  const rid='review_saved_cancel_replay_new_prompt';
  const a=await f.adapter(); const sid=(await a.newSession(f.cwd)).sessionId;
  const running=a.prompt(sid,`[dot-decision:${rid}]\nOriginal task.`);
  await f.waitForAdmission(sid, rid);
  a.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  a.kill('SIGKILL'); await a.exited;
  const intent=JSON.parse(await readFile(join(f.home,'state',`${sid}.json.cancel`),'utf8'));
  await waitFor(()=>Date.now()>=intent.not_before,'grace window ends',4000);
  f.finish(rid,'ORIGINAL RESULT');
  const b=await f.adapter(); await b.loadSession(sid,f.cwd);
  const reply=await bounded(b.prompt(sid,'A completely different new task.'));
  assert.equal(reply.result?.stopReason,'end_turn');
  const text=b.rawText('agent_message_chunk');
  assert.match(text,/ORIGINAL RESULT/);
  assert.match(text,/This message was not submitted\. Resend the full task/);
  assert.equal(f.rows.size,1);
}));

// R-100: showing a result with Recover consumes it, so the bridge stops listing the job as unread.
registerCase(605, async () => fixture(async f => {
  const rid='review_recover_takes_result_in';
  const gets=[];
  f.hook(async ({url,res,json}) => { if(url.pathname==='/get')gets.push(url.searchParams.get('receive')); return false; });
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nRecover takes the result in.`);
  await f.waitForAdmission(sid, rid);
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  f.finish(rid,'RESULT TO TAKE IN');
  f.rows.get(rid).report.created_at=new Date().toISOString();
  await waitFor(async()=>(await f.state(sid))?.cancelledRid===rid,'background withdrawal settles the finished job');
  assert.ok(!gets.includes('recover'),'keeping a finished job reads no receipt');
  const recovered=await bounded(adapter.prompt(sid,`Recover ${rid}`));
  assert.equal(recovered.result?.stopReason,'end_turn',recovered.error?.message);
  assert.match(adapter.rawText('agent_message_chunk'),/RESULT TO TAKE IN/);
  assert.ok(gets.includes('recover'),'the Recover replay reads the result in with receive=recover');
}));
// R-101: a result whose text cannot be built is not taken in, so it is not marked consumed without ever being shown.
registerCase(606, async () => fixture(async f => {
  const rid='review_text_build_fails';
  const gets=[];
  f.hook(async ({url}) => { if(url.pathname==='/get')gets.push(url.searchParams.get('receive')); return false; });
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nA result whose text cannot be built.`);
  await f.waitForAdmission(sid, rid);
  // A build result builds its text from the row's evidence. Since a build returns a patch only (row fxl2-v3-w3-publication-source),
  // an unreadable patch artifact no longer fails the build of the text, so the fixture carries evidence the text cannot be built from.
  const row=f.rows.get(rid);
  row.assignment={...row.assignment,brief:'[dot-build]\nFix the fixture.'};
  f.finish(rid,'RESULT NEVER SHOWN');
  row.report.workspace_evidence={checks:'not a list of checks'};
  const outcome=await bounded(running);
  assert.ok(outcome.error,`the turn fails when its text cannot be built: ${JSON.stringify(outcome)}`);
  assert.ok(!gets.includes('recover'),`a result that was never shown must not be consumed: ${JSON.stringify(gets)}`);
  assert.doesNotMatch(adapter.rawText('agent_message_chunk'),/RESULT NEVER SHOWN/);
}));
// R-102: a follow-up of work kept after a withdrawal names Recover, not a bare ownership refusal.
registerCase(607, async () => fixture(async f => {
  const a=await f.adapter(); const sid=(await a.newSession(f.cwd)).sessionId;
  const rid='review_kept_finished_job';
  const first=a.prompt(sid,`[dot-decision:${rid}]\nOriginal task.`);
  await f.waitForAdmission(sid, rid);
  a.cancel(sid);
  assert.equal((await bounded(first)).result?.stopReason, 'cancelled');
  const saved=await f.state(sid);
  saved.pending=null; saved.cancelledRid=null;
  rmSync(join(f.home,'state',`${sid}.json.cancel`),{force:true});
  f.hook(async ({url,res,json}) => {
    if(url.pathname!=='/status')return false;
    json(res,{default_worker:'dot',counts:[],throttle:{},owner_features:{continuing_subagents:1}}); return true;
  });
  saved.continuing={id:'sub_review_fixture'};
  saved.completed=[{rid,work_id:rid,continuing:{id:'sub_review_fixture'},preserved_on_cancel:true,finished_after_withdrawal:true,terminal:null}];
  a.kill('SIGKILL'); await a.exited;
  await writeFile(join(f.home,'state',`${sid}.json`),JSON.stringify(saved),{mode:0o600});
  const b=await f.adapter(); await b.loadSession(sid,f.cwd);
  const reply=await bounded(b.prompt(sid,`Follow-up ${rid}\nNext step.`));
  assert.match(reply.error?.message??'',new RegExp(`Recover ${rid}`),JSON.stringify(reply));
  assert.doesNotMatch(reply.error?.message??'',/does not own the named completed work/);
  assert.equal(f.rows.size,1,'no new work was submitted');
}));
// R-103: when the cancellation cannot be recorded, the turn says no withdrawal is running instead of promising a retry.
registerCase(608, async () => fixture(async f => {
  const rid='review_grace_not_recorded';
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nCancel with an unreadable intent file.`);
  await f.waitForAdmission(sid, rid);
  const unreadable = join(f.home,'state',`${sid}.json.cancel`);
  await writeFile(unreadable, '{}', {mode:0o600});
  // Explicitly set the wrong mode; a restrictive host umask otherwise makes this fixture private.
  chmodSync(unreadable, 0o644);
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  const text=adapter.rawText('agent_message_chunk');
  assert.match(text,/withdrawal_confirmed: false; the cancellation could not be recorded, so no withdrawal is running/);
  assert.doesNotMatch(text,/Retrying in the background/);
}));
// R-207: a first cancellation record that cannot be written is reported as not recorded; no background retry is claimed.
registerCase(609, async () => fixture(async f => {
  const rid='review_grace_write_fails';
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nCancel when the cancellation record cannot be written.`);
  await f.waitForAdmission(sid, rid);
  // The adapter writes the record through <file>.<pid>.tmp; a directory there makes only that write fail.
  await mkdir(join(f.home,'state',`${sid}.json.cancel.${adapter.pid}.tmp`));
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  const text=adapter.rawText('agent_message_chunk');
  assert.doesNotMatch(text,/Retrying in the background/);
  assert.match(text,/withdrawal_confirmed: false; the cancellation could not be recorded, so no withdrawal is running/);
  assert.match(text,new RegExp(`dalan cancel ${rid}`),'the notice names the job and how to cancel it');
  // R-208: the caller also gets a machine-readable signal that does not depend on the chunk arriving.
  assert.equal((await bounded(running)).result?._meta?.dalan?.withdrawal_confirmed,false);
}));
// R-206: a later prompt that meets an unreadable cancellation record says which file and how to fix it.
registerCase(610, async () => fixture(async f => {
  const rid='review_grace_unreadable_next_prompt';
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nCancel with an unreadable intent file.`);
  await f.waitForAdmission(sid, rid);
  const unreadable = join(f.home,'state',`${sid}.json.cancel`);
  await writeFile(unreadable, '{}', {mode:0o600});
  // Explicitly set the wrong mode; a restrictive host umask otherwise makes this fixture private.
  chmodSync(unreadable, 0o644);
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  const reply=await bounded(adapter.prompt(sid,'Continue.'));
  const message=reply.error?.message??'';
  assert.match(message,/\.json\.cancel/,message);
  assert.match(message,/delete it|remove it|restore/i,message);
  assert.doesNotMatch(message,/worker adapter error/,message);
  assert.equal(f.rows.size,1,'no new work was submitted');
}));
// R-209: an error that ends a cancelled prompt before the turn starts still ends with the interrupted notice.
registerCase(611, async () => fixture(async f => {
  const rid='review_cancel_before_turn';
  let stalled=false;
  f.hook(async ({url}) => { if(url.pathname==='/status'){stalled=true; await new Promise(()=>{});} return false; });
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nCancel while the bridge status is slow.`);
  await waitFor(()=>stalled,'the status read stalls');
  adapter.cancel(sid);
  const reply=await bounded(running);
  assert.equal(reply.result?.stopReason,'cancelled',JSON.stringify(reply));
  assert.match(adapter.rawText('agent_message_chunk'),/requester_interrupted: true/);
}));
// R-210: a transient failure to read the saved cancellation does not stop the background withdrawal.
registerCase(612, async () => fixture(async f => {
  const rid='review_withdrawal_state_read_blip';
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nCancel, then a state read fails once.`);
  await f.waitForAdmission(sid, rid);
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  const intentFile=join(f.home,'state',`${sid}.json.cancel`);
  await waitFor(async()=>{ try { const i=JSON.parse(await readFile(intentFile,'utf8')); return i.rid===rid&&!i.bridge; } catch { return false; } },'compat intent written');
  chmodSync(intentFile,0o644);
  await sleep(1200);
  chmodSync(intentFile,0o600);
  await waitFor(()=>f.rows.get(rid).status==='cancelled','the withdrawal resumes after the read recovers',9000);
}));
// R-211, R-215, R-216: Recover delivers a kept result once with its fix lines; a later Continue replays it instead of submitting work.
registerCase(613, async () => fixture(async f => {
  const rid='review_recover_then_continue';
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nRecover, then continue.`);
  await f.waitForAdmission(sid, rid);
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  f.finish(rid,'KEPT RESULT');
  const row=f.rows.get(rid);
  row.report.created_at=new Date().toISOString(); row.report.receipt_id='receipt_fixture';
  row.requester_advice=[{code:'owner_access_unavailable'}];
  row.delivery=[{id:'event_fixture_result',kind:'result',state:'delivered'}];
  await waitFor(async()=>(await f.state(sid))?.cancelledRid===rid,'background withdrawal keeps the finished job');
  const recovered=await bounded(adapter.prompt(sid,`Recover ${rid}`));
  assert.equal(recovered.result?.stopReason,'end_turn',recovered.error?.message);
  assert.match(adapter.rawText('agent_message_chunk'),/KEPT RESULT[\s\S]*Next: /,'Recover carries the requester advice the first delivery would');
  const stored=(await f.state(sid)).completed.find(item=>item.rid===rid);
  assert.equal(stored.terminal_event_id,'event_fixture_result');
  assert.ok(!stored.finished_after_withdrawal,'a delivered result is no longer marked as undelivered');
  const before=adapter.rawText('agent_message_chunk').length;
  const again=await bounded(adapter.prompt(sid,'Continue where you left off.'));
  assert.equal(again.result?.stopReason,'end_turn',again.error?.message);
  assert.match(adapter.rawText('agent_message_chunk').slice(before),/KEPT RESULT/);
  assert.equal(f.rows.size,1,'Continue submitted no new work');
}));
// R-213: a cancel during a slow result rebuild ends the prompt as cancelled and saves nothing.
registerCase(614, async () => fixture(async f => {
  const rid='review_cancel_during_rebuild';
  let stalled=false;
  f.hook(async ({url}) => { if(url.pathname==='/artifact'){stalled=true; await new Promise(()=>{});} return false; });
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nA build whose result rebuild is slow.`);
  await f.waitForAdmission(sid, rid);
  const row=f.rows.get(rid);
  row.assignment={...row.assignment,brief:'[dot-build]\nFix the fixture.'}; row.request_id=rid;
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  f.finish(rid,'SLOW BUILD RESULT');
  row.report.created_at=new Date().toISOString();
  row.report.workspace_evidence={patch_artifact:{artifact_id:'artifact_slow_fixture',size:5}};
  await waitFor(async()=>(await f.state(sid))?.cancelledRid===rid,'background withdrawal keeps the finished job');
  const recovering=adapter.prompt(sid,`Recover ${rid}`);
  await waitFor(()=>stalled,'the artifact read stalls');
  adapter.cancel(sid);
  const reply=await bounded(recovering,3000);
  assert.equal(reply.result?.stopReason,'cancelled',JSON.stringify(reply));
  assert.equal((await f.state(sid)).completed.find(item=>item.rid===rid).terminal,null,'nothing was saved from the cancelled rebuild');
}));
// R-214: when the compatibility rewrite of the cancellation record fails, retries stop asking a bridge that lacks the route.
registerCase(615, async () => fixture(async f => {
  const rid='review_compat_rewrite_fails';
  let graceCalls=0;
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const tmpDir=join(f.home,'state',`${sid}.json.cancel.${adapter.pid}.tmp`);
  f.hook(async ({url,res,json}) => {
    if(url.pathname!=='/cancel-grace')return false;
    graceCalls++;
    if(graceCalls===1){ await mkdir(tmpDir); setTimeout(()=>{ rm(tmpDir,{recursive:true,force:true}).catch(()=>{}); },300); }
    json(res,{error:'unknown route'},400); return true;
  });
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nCancel against a bridge without the grace route.`);
  await f.waitForAdmission(sid, rid);
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  await waitFor(()=>f.rows.get(rid).status==='cancelled','the withdrawal completes without the grace route',9000);
  assert.ok(graceCalls<=2,`the old bridge was asked ${graceCalls} times`);
}));
// R-217: a refusal raised before the turn keeps its own words; only the worker's refusals say "worker refused".
registerCase(616, async () => fixture(async f => {
  const rid='review_pre_turn_refusal_wording';
  const adapter=await f.adapter(); const sid=(await adapter.newSession(f.cwd)).sessionId;
  const running=adapter.prompt(sid,`[dot-decision:${rid}]\nKeep a result, then lose it on the bridge.`);
  await f.waitForAdmission(sid, rid);
  adapter.cancel(sid);
  assert.equal((await bounded(running)).result?.stopReason, 'cancelled');
  f.finish(rid,'KEPT');
  f.rows.get(rid).report.created_at=new Date().toISOString();
  await waitFor(async()=>(await f.state(sid))?.cancelledRid===rid,'background withdrawal keeps the finished job');
  f.rows.get(rid).status='queued';
  const reply=await bounded(adapter.prompt(sid,`Recover ${rid}`));
  assert.match(reply.error?.message??'',/could not confirm the original result/,JSON.stringify(reply));
  assert.doesNotMatch(reply.error?.message??'',/^worker refused/);
}));

const only = process.argv[2] ? Number(process.argv[2]) : null;
for (const [finding, test] of cases) {
  if (only && finding !== only) continue;
  try { await test(); }
  catch (cause) { throw new Error(`ACP review finding ${finding} failed: ${cause.message}`, { cause }); }
  console.log(`PASS ACP review finding ${finding}`);
}

// The bridge names the exact answer it took and proves it with the receipt the answer journal checks before it commits.
function answeredReply(body) { return { request_id: body.id, question_id: body.question_id, answered: true, answer_receipt: answerReceiptProof(body) }; }
