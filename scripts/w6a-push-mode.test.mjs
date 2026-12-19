#!/usr/bin/env node
// v3 W6.1 "Push", row W6a-15: push is shown only for a worker that has a verified receiver (its callback answered the bridge's
// challenge, and the subscription is neither expired nor revoked); a hook signal alone, a failed challenge or an expired or
// removed subscription are never push; and "expiry or uncertain stop never creates extra credit": once a subscription has expired
// the bridge sends no wake for work queued after that, and an expired job is not offered or woken.
// A real bridge on a frozen clock (scripts/w6a-clocked-bridge.mjs), a real receiver, real list_pending and subscribe calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { ClockedBridge, MINUTE } from './w6a-clocked-bridge.mjs';

async function receiver({ answer }) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const message = JSON.parse(body); hits.push(message.type ?? message.name ?? 'event');
    res.end(JSON.stringify({ challenge: message.type === 'verification' && answer ? message.challenge : 'not-the-challenge' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { hits, url: `http://127.0.0.1:${server.address().port}/events`, close: () => new Promise(resolve => server.close(resolve)) };
}
const subscribe = (bridge, access, url, ttlMs = 2 * MINUTE) => bridge.rpc(access, 'events/subscribe',
  { name: 'assignment.available', arguments: {}, ttlMs, delivery: { mode: 'webhook', url, secret: `whsec_${randomBytes(32).toString('base64')}` } });
const unsubscribe = (bridge, access, url) => bridge.rpc(access, 'events/unsubscribe', { name: 'assignment.available', arguments: {}, delivery: { mode: 'webhook', url } });
const view = (bridge, worker) => { const w = bridge.status().by_worker[worker]; return { mode: w.wake_mode.evidenced_mode, unattended: w.wake_mode.unattended, push: w.event_subscription.state }; };
const job = id => JSON.stringify({ schema_version: 1, request_id: id, brief: 'Name one colour.', inputs: [], expected_output: 'One word', execution_scope: 'read-only' });
const queue = (bridge, worker, id) => { const r = bridge.cli(['submit', '--stdin', '--json', '--worker', worker, '--consumer', 'owner-digest'], job(id)); assert.equal(r.code, 0, r.stderr + r.stdout); };
const wakesFor = (bridge, id) => bridge.sql("SELECT COUNT(*) AS n FROM notifications WHERE request_id=? AND kind='event'", id)[0].n;

test('push shows only for a verified, unexpired, unrevoked receiver; a hook signal alone is not push; expiry sends no wake', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-push-'));
  const bridge = new ClockedBridge(root, { lark: {}, hook: {} });
  const sinks = [];
  t.after(async () => { await bridge.stop(); for (const s of sinks) await s.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const lark = await bridge.pair('lark');
  await bridge.pair('hook');

  // Nothing supplied: not push, not unattended.
  assert.deepEqual(view(bridge, 'lark'), { mode: 'unknown', unattended: false, push: 'never_verified' });

  // A host trigger alone (an installed wake hook for the worker, no verified receiver) is transport, not push.
  const token = bridge.cli(['connect', 'signal-token', '--worker', 'hook', '--json']);
  assert.equal(token.code, 0, token.stderr + token.stdout);
  assert.deepEqual(view(bridge, 'hook'), { mode: 'unknown', unattended: false, push: 'signal_poll' }, 'a signal hook is not a verified receiver');

  // A receiver that fails the challenge is refused and leaves nothing behind.
  const bad = await receiver({ answer: false }); sinks.push(bad);
  assert.ok((await subscribe(bridge, lark.access, bad.url)).error, 'a failed challenge is refused');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM subscriptions')[0].n, 0);
  assert.deepEqual(view(bridge, 'lark'), { mode: 'unknown', unattended: false, push: 'never_verified' });

  // A receiver that answers the challenge: push, and work queued now is woken.
  const good = await receiver({ answer: true }); sinks.push(good);
  assert.ok(!(await subscribe(bridge, lark.access, good.url)).error);
  assert.deepEqual(view(bridge, 'lark'), { mode: 'push', unattended: false, push: 'live_verified' });
  queue(bridge, 'lark', 'req_push_live');
  assert.ok(wakesFor(bridge, 'req_push_live') > 0, 'a verified receiver is sent a wake for queued work');

  // The subscription expires on the clock. No new call is needed: the next read shows it is no longer push.
  bridge.advance(3);
  assert.deepEqual(view(bridge, 'lark'), { mode: 'unknown', unattended: false, push: 'expired' });
  // The bridge's own sweep then retires it, and the job gate (which wants a verified settlement heartbeat) opens again.
  await bridge.tick();
  assert.deepEqual(view(bridge, 'lark'), { mode: 'unknown', unattended: false, push: 'revoked' });
  // Work queued after expiry sends no wake and is reported as queued without a verified subscription: expiry adds no credit.
  queue(bridge, 'lark', 'req_push_after_expiry');
  assert.equal(wakesFor(bridge, 'req_push_after_expiry'), 0, 'an expired subscription is sent no wake');
  const lane = bridge.status().by_worker.lark;
  assert.equal(lane.queued_without_active_subscription, true);
  assert.equal(lane.event_subscription.alert, 'queued_without_previously_verified_push');

  // A fresh challenge makes it push again; removing the subscription ends push at once.
  assert.ok(!(await subscribe(bridge, lark.access, good.url, 10 * MINUTE)).error);
  assert.deepEqual(view(bridge, 'lark'), { mode: 'push', unattended: false, push: 'live_verified' });
  assert.ok(!(await unsubscribe(bridge, lark.access, good.url)).error);
  const after = view(bridge, 'lark');
  assert.equal(after.mode === 'push', false, 'a removed receiver is not push');
  assert.equal(after.push, 'revoked');

});

test('an offer that expires is withdrawn without adding a lane or a wake', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-push-offer-'));
  const bridge = new ClockedBridge(root, { lark: {} });
  const sinks = [];
  t.after(async () => { await bridge.stop(); for (const s of sinks) await s.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const lark = await bridge.pair('lark');
  const good = await receiver({ answer: true }); sinks.push(good);
  assert.ok(!(await subscribe(bridge, lark.access, good.url, 30 * MINUTE)).error);
  const listing = async () => JSON.parse((await bridge.tool(lark.access, 'list_pending', {})).text);
  const before = await listing();
  assert.deepEqual([before.assignments.length, before.free_lanes], [0, 1]);

  // An offer with a two-minute deadline is listed and woken once.
  const deadline = new Date(bridge.nowMs + 2 * MINUTE).toISOString();
  const sent = bridge.cli(['submit', '--stdin', '--json', '--worker', 'lark', '--consumer', 'owner-digest'],
    JSON.stringify({ schema_version: 1, request_id: 'req_push_offer', brief: 'Name one colour.', inputs: [], expected_output: 'One word', execution_scope: 'read-only', valid_until: deadline }));
  assert.equal(sent.code, 0, sent.stderr + sent.stdout);
  const offered = await listing();
  assert.deepEqual([offered.assignments.map(a => a.request_id), offered.free_lanes], [['req_push_offer'], 1]);
  const wakes = wakesFor(bridge, 'req_push_offer');
  assert.ok(wakes > 0);

  // Nobody claims it. After its deadline it is gone: not listed, not claimable, no further wake, and the worker has no more lanes
  // than before the offer: the lapse of an offer is not capacity.
  bridge.advance(3);
  // Between the deadline and the bridge's own sweep the offer is already gone from the worker's view.
  const between = await listing();
  assert.deepEqual([between.assignments, between.free_lanes], [[], before.free_lanes], 'a lapsed offer is not listed before the sweep either');
  const early = await bridge.tool(lark.access, 'claim', { request_id: 'req_push_offer', claimant: 'lark-agent', acquisition_id: 'acq_before_sweep' });
  assert.ok(early.error, early.text);
  await bridge.tick();
  const lapsed = await listing();
  assert.deepEqual([lapsed.assignments, lapsed.free_lanes], [[], before.free_lanes]);
  const claim = await bridge.tool(lark.access, 'claim', { request_id: 'req_push_offer', claimant: 'lark-agent', acquisition_id: 'acq_after_expiry' });
  assert.ok(claim.error, claim.text);
  assert.equal(wakesFor(bridge, 'req_push_offer'), wakes, 'no wake is sent for an expired offer');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM notifications WHERE request_id=? AND subscription_id IS NOT NULL AND state IN (\'pending\',\'sending\')', 'req_push_offer')[0].n, 0, 'nothing waits to be sent');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM claims')[0].n, 0);
  assert.deepEqual(bridge.sql('SELECT status,cancelled_reason FROM assignments WHERE request_id=?', 'req_push_offer').map(r => ({ ...r })), [{ status: 'cancelled', cancelled_reason: 'expired' }]);
});
