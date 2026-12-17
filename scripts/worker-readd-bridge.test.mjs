#!/usr/bin/env node
// R-29 through a real bridge process: the owner removes a worker (`dalan relationships end`), and its jobs are refused,
// also after a bridge restart. Then the owner pairs it again (connect start, then the owner's approval), and new jobs are
// admitted under a NEW relationship. The ended one stays ended and unchanged. scripts/worker-readd-test.mjs holds the Store
// half; this file holds the wiring of /connect/approve and server-start enrollment.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Bridge } from './w6a-bridge-fixture.mjs';

const job = id => ({ schema_version: 1, request_id: id, brief: 'Pick a label.', inputs: [], expected_output: 'One label', execution_scope: 'read-only' });

test('a removed worker stays refused across a restart, and pairing it again admits new jobs under a new relationship', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6b-r29-bridge-'));
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  // Keep each pairing code the owner approved, so the test can repeat an old approval below.
  const approvedCodes = [];
  const approve = bridge.approve.bind(bridge);
  bridge.approve = (code, worker, replace) => { approvedCodes.push(code); return approve(code, worker, replace); };
  await bridge.pair('lark');
  const submit = id => bridge.cli(['submit', '--stdin', '--json', '--worker', 'lark'], JSON.stringify(job(id)));
  const rows = () => bridge.sql('SELECT relationship_id,ended_at,created_at FROM relationships WHERE counterpart_ref=? ORDER BY created_at, rowid', 'lark').map(r => ({ ...r }));
  const admitted = id => bridge.sql('SELECT COUNT(*) AS n FROM assignments WHERE request_id=?', id)[0].n;

  assert.equal(submit('req_r29_before').code, 0, 'fixture: the paired worker takes jobs');
  const [first] = rows();
  assert.ok(first && !first.ended_at);

  // The owner removes the worker.
  const ended = bridge.cli(['relationships', 'end', first.relationship_id, '--json']);
  assert.equal(ended.code, 0, ended.stderr + ended.stdout);
  const endedRow = rows()[0];
  assert.ok(endedRow.ended_at);
  const refused = submit('req_r29_removed');
  assert.notEqual(refused.code, 0);
  assert.match(refused.stdout + refused.stderr, /relationship_ended/);
  assert.equal(admitted('req_r29_removed'), 0);

  // Repeating the old approval (the CLI does this after a lost reply) gets the old answer back. It is not a new
  // confirmation, so it must not pair the removed worker again.
  const replay = bridge.approve(approvedCodes[0], 'lark', false);
  assert.equal(replay.code, 0, replay.stderr + replay.stdout);
  assert.equal(replay.json().already_approved, true, 'fixture: the CLI repeated the earlier approval');
  assert.deepEqual(rows(), [endedRow], 'a repeated approval paired the removed worker again');
  assert.match(submit('req_r29_replayed').stdout + submit('req_r29_replayed').stderr, /relationship_ended/);

  // A restart re-runs worker enrollment; it must not revive the removed worker.
  await bridge.stop();
  // The fixture binds a new port on each start; the old pairing server's address record has to go (this test pairs again below).
  fs.rmSync(path.join(bridge.config, 'as.json'));
  await bridge.start();
  const afterRestart = submit('req_r29_restart');
  assert.notEqual(afterRestart.code, 0, 'a restart revived a removed worker');
  assert.match(afterRestart.stdout + afterRestart.stderr, /relationship_ended/);
  assert.deepEqual(rows(), [endedRow], 'enrollment changed the relationships');

  // The owner pairs it again: the approval starts a new relationship, and new work is admitted under it.
  await bridge.pair('lark');
  const now = rows();
  assert.equal(now.length, 2, 'the approval did not start a new relationship');
  assert.deepEqual(now[0], endedRow, 'the ended relationship was changed or reused');
  assert.notEqual(now[1].relationship_id, endedRow.relationship_id);
  assert.equal(now[1].ended_at, null);
  const again = submit('req_r29_after');
  assert.equal(again.code, 0, again.stderr + again.stdout);
  assert.equal(bridge.sql('SELECT relationship_id FROM assignments WHERE request_id=?', 'req_r29_after')[0].relationship_id, now[1].relationship_id);
  // A job refused while the worker was removed stays refused; it was never stored.
  assert.equal(admitted('req_r29_removed'), 0);
});
