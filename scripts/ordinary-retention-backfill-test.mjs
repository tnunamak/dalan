#!/usr/bin/env node
// v3 P6 / W2.2: results finished before the floor was declared get one at service start, once; a queued job states the floor.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { ORDINARY_RETENTION_DAYS, backfillOrdinaryRetention, ordinaryRetentionStatement } from '../src/ordinary-retention.mjs';
import { formatGetSummary } from '../src/get-summary.mjs';

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? path.join(os.homedir(), '.tmp'), 'ordinary-backfill-'));
let now = 1_800_000_000_000;
const store = new Store(path.join(dir, 'bridge.db'), { now: () => now });
const DAY = 86_400_000;
try {
  const assignment = id => ({ schema_version: 1, request_id: id, brief: 'Backfill', inputs: [], scope_paths: [], execution_scope: 'read-only', expected_output: 'one answer' });
  const finish = id => {
    store.submit(assignment(id), { mode: 'none' }, null, 'backfill-owner', false, null, 'normal', null, assignment(id), null, 'dot', 'worker');
    const claim = store.claim(id, 'c-' + id, 's-' + id, 20, null, 'dot', 'acq-' + id, 10_000);
    store.finish(id, claim.claim_id, 'completed', 'Answer.', 'Result.', 's-' + id, null, 'dot');
  };
  const policy = id => store.db.prepare('SELECT retain_until FROM job_retention_policy WHERE job=?').get(id)?.retain_until;
  const dropPolicy = id => store.db.prepare('DELETE FROM job_retention_policy WHERE job=?').run(id);

  assert.equal(backfillOrdinaryRetention(store), 0, 'nothing to declare on an empty bridge');
  finish('req_old_a');
  now += 20 * DAY;
  finish('req_recent'); const recentStored = now;
  finish('req_kept'); const keptUntil = policy('req_kept');
  // Results finished before this build have no declaration.
  dropPolicy('req_recent'); dropPolicy('req_old_a');
  now += 20 * DAY + 1000;               // req_old_a was stored 40 days ago, req_recent 20 days ago

  assert.equal(backfillOrdinaryRetention(store), 2, 'two undeclared finished results get a floor');
  assert.equal(policy('req_old_a'), now + ORDINARY_RETENTION_DAYS * DAY, 'a result past the floor is declared from now, never in the past');
  assert.equal(policy('req_recent'), recentStored + ORDINARY_RETENTION_DAYS * DAY, 'a recent result keeps the floor counted from when it was stored');
  assert.equal(policy('req_kept'), keptUntil, 'a job that already has a floor is left alone');
  assert.equal(backfillOrdinaryRetention(store), 0, 'a second start adds nothing');
  assert.equal(store.db.prepare('SELECT count(*) n FROM job_retention_policy').get().n, 3);
  assert.deepEqual(store.get('req_old_a').report.retention.days, 30);

  // A queued job tells the requester how long the result will be kept.
  store.submit(assignment('req_queued'), { mode: 'none' }, null, 'backfill-owner', false, null, 'normal', null, assignment('req_queued'), null, 'dot', 'worker');
  const text = formatGetSummary({ status: 'queued', report: null }, { id: 'req_queued', cli: 'dalan' });
  assert.ok(text.includes(ordinaryRetentionStatement));
  assert.match(ordinaryRetentionStatement, /at least 30 days/);
  assert.ok(!formatGetSummary({ status: 'finished', report: { outcome: 'completed', retention: { retain_until: '2027-01-01T00:00:00.000Z', days: 30 } } }, { id: 'x', cli: 'dalan' }).includes(ordinaryRetentionStatement), 'a finished result shows its date instead');
  console.log('ordinary retention backfill: ok');
} finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
