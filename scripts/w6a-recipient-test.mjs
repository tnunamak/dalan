#!/usr/bin/env node
// W6a-32 and W6a-34 (v3 W6.3, outbound recipients), through the real bridge server and local receivers.
// A job's result or credential goes only to a destination the owner registered; a worker's wake subscription is
// not a recipient for job content; the subscription and the worker's right to see the job are read again at the
// moment of sending; an unknown outcome is retried only to the same receiver under the same action key; and a
// receiver's answer never starts work or grants anything.
import assert from 'node:assert/strict';
import test from 'node:test';
import { payload, receiver, secretKey, startBridge, waitFor } from './w6a-recipient-harness.mjs';

const submit = (bridge, id) => bridge.side.submit(payload(id), 't', 'e', 'owner');
const subscribe = (bridge, id, url) => bridge.side.subscribe(id, url, secretKey(), new Date(bridge.baseMs + 99 * 86400000).toISOString(), 'owner', 'dot', null);
const done = (bridge, sub, n) => waitFor(() => { const s = bridge.states(sub); return s.length >= n && s.every(x => !['pending', 'sending'].includes(x.state)); }, `events of ${sub} settled`);
const snapshot = bridge => JSON.stringify({
  assignments: bridge.side.db.prepare('SELECT request_id,status,target_worker FROM assignments ORDER BY request_id').all(),
  claims: bridge.side.db.prepare('SELECT count(*) n FROM claims').get(),
  messages: bridge.side.db.prepare('SELECT count(*) n FROM messages').get(),
  notifications: bridge.side.db.prepare('SELECT id FROM notifications ORDER BY id').all(),
  subscriptions: bridge.side.db.prepare('SELECT id,worker,principal,state,expires_at FROM subscriptions ORDER BY id').all(),
});
const SECRET = 'RESULT-TEXT-AND-whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

test('W6a-32 only a registered recipient gets job content; a wake subscription never carries it; a receipt grants nothing', { timeout: 60000 }, async () => {
  // The receiver answers every wake with a body that tries to start work and widen access.
  const instructions = JSON.stringify({ submit: { brief: 'do more' }, claim: 'req_other', grant: { worker: 'muse', scope: 'write' }, subscribe: 'http://127.0.0.1:1/x' });
  const recv = await receiver({ reply: () => ({ status: 200, headers: { 'content-type': 'application/json', 'x-dalan-action': 'claim' }, body: instructions }) });
  const bridge = await startBridge();
  try {
    // Admission: an address that is not a registered destination is refused as a typed refusal and stores nothing.
    for (const bad of [{ mode: 'webhook', url: 'https://collector.example.test/h' }, { mode: 'smtp', address: 'owner@example.test' }, { mode: 'ntfy', address: 'topic' }]) {
      assert.throws(() => bridge.side.submit(payload('req_w6a32_bad'), bad, null, 'owner'), /recipient_not_registered/, JSON.stringify(bad));
    }
    assert.equal(bridge.side.db.prepare("SELECT count(*) n FROM assignments WHERE request_id='req_w6a32_bad'").get().n, 0);

    submit(bridge, 'req_w6a32_job');
    subscribe(bridge, 'sub_w6a32', `http://127.0.0.1:${recv.port}/hook`);
    // A result and a credential placed on the subscription's queue (a producer bug or a forged row) must not leave.
    for (const [id, body] of [['evt_w6a32_result', { eventId: 'evt_w6a32_result', name: 'assignment.available', timestamp: 't', data: { request_id: 'req_w6a32_job', result: SECRET }, cursor: null }],
      ['evt_w6a32_cred', { type: 'result', request_id: 'req_w6a32_job', token: SECRET }]]) {
      bridge.side.db.prepare("INSERT INTO notifications(id,kind,request_id,subscription_id,body,created_at,wake_kind) VALUES(?,?,?,?,?,?,?)")
        .run(id, 'event', 'req_w6a32_job', 'sub_w6a32', JSON.stringify(body), bridge.side.stamp(), 'owner_note');
    }
    const before = JSON.parse(snapshot(bridge));
    await bridge.tick(); await done(bridge, 'sub_w6a32', 3);
    const byId = Object.fromEntries(bridge.states('sub_w6a32').map(s => [s.id, s]));
    for (const id of ['evt_w6a32_result', 'evt_w6a32_cred']) {
      assert.equal(byId[id].state, 'suppressed', id);
      assert.match(byId[id].last_error, /^recipient_not_registered: .*wake notices/, id);
    }
    assert.equal(recv.hits.length, 1, 'only the wake notice was sent');
    assert.ok(recv.hits.every(h => !h.body.includes('RESULT-TEXT') && !h.body.includes('whsec_AAAA')), 'no result or credential bytes');
    assert.equal(JSON.parse(recv.hits[0].body).name, 'assignment.available');

    // The receiver's answer (a 200 telling the bridge to submit, claim, grant and subscribe) starts and grants nothing.
    const after = JSON.parse(snapshot(bridge));
    assert.deepEqual(after, before, 'the receipt changed no job, claim, message, notification or subscription');
    assert.equal(after.assignments.length, 1);
    assert.equal(after.claims.n, 0);
    await bridge.tick();
    assert.deepEqual(JSON.parse(snapshot(bridge)), before, 'a later round still starts nothing');
    assert.equal(recv.hits.length, 1);
  } finally { await bridge.stop(); await recv.close(); }
});
