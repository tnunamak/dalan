#!/usr/bin/env node
// v3 W6, Default and worker modes: "Setup merely records the qualified mode ... If asleep, quota-held, stopped or unable to
// schedule, show the evidenced state or unknown; manual-only cannot earn unattended W7." A real bridge, a paired worker:
//   - with no evidence the mode is 'unknown' and not unattended;
//   - a verified subscription (challenge answered) gives evidenced 'push'; a failed challenge gives nothing;
//   - `connect start --mode manual` is recorded as declared manual, evidence never upgrades it, and it is never unattended;
//   - 'poll' needs POLL_MIN_PULLS (3) list_pending calls in distinct minutes at most 10 minutes apart, the latest within 30
//     minutes; one pull, a burst in one minute, or old pulls give 'unknown'.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Bridge } from './w6a-bridge-fixture.mjs';
import { POLL_MIN_PULLS } from '../src/worker-mode.mjs';
import { formatStatusSummary } from '../src/status-summary.mjs';

async function receiver({ answer }) {
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    res.end(JSON.stringify({ challenge: message.type === 'verification' && answer ? message.challenge : 'not-the-challenge' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/events`, close: () => new Promise(resolve => server.close(resolve)) };
}
const subscribe = (bridge, access, url) => bridge.rpc(access, 'events/subscribe',
  { name: 'assignment.available', arguments: {}, delivery: { mode: 'webhook', url, secret: `whsec_${randomBytes(32).toString('base64')}` } });
const modeOf = (bridge, worker) => bridge.status().by_worker[worker].wake_mode;
const listed = (bridge, worker) => bridge.cli(['worker', 'list', worker, '--json']).json().workers[0].wake_mode;
// Pulls the bridge recorded, written directly so the test need not wait minutes. The bridge reads them on its next status.
function recordPulls(bridge, worker, minutesAgo) {
  const db = new DatabaseSync(path.join(bridge.data, 'bridge.db'));
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const now = Math.floor(Date.now() / 60000);
    for (const ago of minutesAgo) db.prepare("INSERT OR IGNORE INTO worker_calls(worker,subject,minute,tool,count,bytes) VALUES(?,?,?,'list_pending',1,0)").run(worker, 'fixture', now - ago);
  } finally { db.close(); }
}

test('a worker mode is recorded with its evidence; manual and unknown are never unattended', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-mode-'));
  const bridge = new Bridge(root, { lark: {}, duet: {}, tide: {}, pulse: {} });
  const sinks = [];
  t.after(async () => { await bridge.stop(); for (const s of sinks) await s.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();

  // No evidence: unknown, and the owner-facing text says it is not unattended.
  const lark = await bridge.pair('lark');
  let mode = modeOf(bridge, 'lark');
  assert.deepEqual([mode.declared_mode, mode.evidenced_mode, mode.unattended], [null, 'unknown', false]);
  assert.match(mode.evidence, /no verified subscription/);
  assert.deepEqual(listed(bridge, 'lark'), mode, 'worker list shows what status shows');
  assert.match(formatStatusSummary(bridge.status(), { home: bridge.home }), /Worker lark wake mode: unknown, not unattended\./);
  assert.match(bridge.cli(['worker', 'list', 'lark']).stdout, /wake unknown, not unattended/);

  // A failed challenge leaves the mode unknown; a verified subscription makes it push, with the evidence and a time.
  const bad = await receiver({ answer: false }); sinks.push(bad);
  const refused = await subscribe(bridge, lark.access, bad.url);
  assert.ok(refused.error, 'a callback that fails its challenge is refused');
  assert.equal(modeOf(bridge, 'lark').evidenced_mode, 'unknown');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM subscriptions')[0].n, 0);
  const good = await receiver({ answer: true }); sinks.push(good);
  const accepted = await subscribe(bridge, lark.access, good.url);
  assert.ok(!accepted.error, JSON.stringify(accepted));
  mode = modeOf(bridge, 'lark');
  assert.deepEqual([mode.declared_mode, mode.evidenced_mode, mode.unattended], [null, 'push', false]);
  assert.match(mode.evidence, /answered its callback challenge at \d{4}-/);
  assert.ok(Date.parse(mode.since) <= Date.now());
  assert.deepEqual(listed(bridge, 'lark'), mode);

  // Declared manual: recorded as declared, and a verified subscription does not upgrade it.
  const duet = await bridge.pair('duet', { startArgs: ['--mode', 'manual'] });
  mode = modeOf(bridge, 'duet');
  assert.deepEqual([mode.declared_mode, mode.evidenced_mode, mode.unattended], ['manual', 'manual', false]);
  assert.match(mode.evidence, /owner declared/);
  assert.match(mode.unattended_note, /not unattended/);
  const second = await receiver({ answer: true }); sinks.push(second);
  assert.ok(!(await subscribe(bridge, duet.access, second.url)).error);
  mode = modeOf(bridge, 'duet');
  assert.deepEqual([mode.evidenced_mode, mode.unattended], ['manual', false], 'evidence never upgrades manual to unattended');
  assert.match(formatStatusSummary(bridge.status(), { home: bridge.home }), /Worker duet wake mode: manual \(owner declared manual\), not unattended\./);

  // A bad --mode is refused before any window opens.
  const badMode = bridge.cli(['connect', 'start', '--worker', 'tide', '--mode', 'always']);
  assert.notEqual(badMode.code, 0);
  assert.match(badMode.stderr + badMode.stdout, /--mode must be push, poll or manual/);

  // Poll: repeated pulls spaced over minutes. One pull, a one-minute burst and stale pulls are not enough.
  assert.equal(POLL_MIN_PULLS, 3);
  recordPulls(bridge, 'tide', [0]);
  assert.equal(modeOf(bridge, 'tide').evidenced_mode, 'unknown', 'one pull is not a timer');
  recordPulls(bridge, 'tide', [0, 0, 0]);
  assert.equal(modeOf(bridge, 'tide').evidenced_mode, 'unknown', 'a burst inside one minute is not spaced');
  recordPulls(bridge, 'tide', [3, 6]);
  mode = modeOf(bridge, 'tide');
  assert.deepEqual([mode.evidenced_mode, mode.unattended], ['poll', false]);
  assert.match(mode.evidence, /3 list_pending calls in distinct minutes/);
  recordPulls(bridge, 'pulse', [90, 93, 96]);
  mode = modeOf(bridge, 'pulse');
  assert.deepEqual([mode.evidenced_mode, mode.unattended], ['unknown', false], 'pulls that stopped long ago show unknown');
  assert.match(mode.evidence, /pulls stopped/);
});
