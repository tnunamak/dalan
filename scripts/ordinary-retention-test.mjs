#!/usr/bin/env node
// v3 P6 / W2.2: an ordinary completed result declares a 30-day floor, `dalan get` shows it, and the tombstone guard refuses early removal.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { ORDINARY_RETENTION_DAYS, ordinaryRetentionBinding, ordinaryRetentionComponent, readOrdinaryRetention } from '../src/ordinary-retention.mjs';
import { formatGetSummary } from '../src/get-summary.mjs';

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? path.join(os.homedir(), '.tmp'), 'ordinary-retention-'));
let now = 1_800_000_000_000;
const store = new Store(path.join(dir, 'bridge.db'), { now: () => now });
const DAY = 86_400_000;
try {
  const assignment = id => ({ schema_version: 1, request_id: id, brief: 'Retention floor', inputs: [], scope_paths: [], execution_scope: 'read-only', expected_output: 'one answer' });
  const id = 'req_ordinary_retention';
  store.submit(assignment(id), { mode: 'none' }, null, 'retention-owner', false, null, 'normal', null, assignment(id), null, 'dot', 'worker');
  assert.equal(store.db.prepare('SELECT count(*) n FROM job_retention_policy').get().n, 0, 'nothing is declared before the result exists');
  assert.equal(readOrdinaryRetention(store, id), null);
  const claim = store.claim(id, 'retention-claimant', 'retention-subject', 20, null, 'dot', 'acq-' + id, 10_000);
  const finishedAt = now;
  store.finish(id, claim.claim_id, 'completed', 'A finished answer.', 'The result text.', 'retention-subject', null, 'dot');

  const policy = store.db.prepare('SELECT * FROM job_retention_policy WHERE job=?').get(id);
  assert.equal(policy.retain_until, finishedAt + ORDINARY_RETENTION_DAYS * DAY, '30 days after the result is stored');
  assert.equal(policy.worker, 'dot');
  const shown = store.get(id).report.retention;
  assert.deepEqual(shown, { kind: 'floor', days: 30, retain_until: new Date(finishedAt + 30 * DAY).toISOString() });
  const text = formatGetSummary({ status: 'finished', report: { outcome: 'completed', summary: 's', result: 'r', retention: shown } }, { id, cli: 'dalan' });
  assert.match(text, /Result kept until: 2027-.*\(30-day floor after completion\)/);

  // The existing guard refuses removal before the declared time and fences access after it.
  const guard = ordinaryRetentionComponent(store, ordinaryRetentionBinding(store, id));
  now = finishedAt + 29 * DAY;
  assert.deepEqual(store.transaction(() => guard.expire(ordinaryRetentionBinding(store, id))), { deleted: false }, 'early removal refused');
  assert.equal(guard.assertAvailable(ordinaryRetentionBinding(store, id)), true, 'the result is readable inside the floor');
  assert.equal(store.get(id).report.result, 'The result text.');

  // A second finish (replay) keeps the one declaration.
  store.finish(id, claim.claim_id, 'completed', 'A finished answer.', 'The result text.', 'retention-subject', null, 'dot');
  assert.equal(store.db.prepare('SELECT count(*) n FROM job_retention_policy WHERE job=?').get(id).n, 1);
  console.log('ordinary retention: ok');
} finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
