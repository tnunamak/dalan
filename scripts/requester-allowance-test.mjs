#!/usr/bin/env node
// v3 W6.2: a requester without the owner key gets one live text job and three independently initiated ones per ten minutes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { ownerIssuerFingerprint } from '../src/w1-retirement.mjs';
import { DEFAULT_REQUESTER_ALLOWANCE, assertRequesterAllowance, isTextJob, loadRequesterAllowance, migrateRequesterAllowance, recordRequesterJob, describeRequesterAllowance } from '../src/requester-allowance.mjs';

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? path.join(os.homedir(), '.tmp'), 'requester-allowance-'));
const file = path.join(dir, 'limits.json');
const write = (value, mode = 0o600) => { fs.writeFileSync(file, JSON.stringify(value), { mode }); fs.chmodSync(file, mode); };
try {
  // The default is the v3 number; the owner approves more, or lifts the cap, in limits.json.
  assert.deepEqual(DEFAULT_REQUESTER_ALLOWANCE, { maxLive: 1, maxPerWindow: 3, windowMs: 600000 });
  assert.deepEqual(loadRequesterAllowance(file), DEFAULT_REQUESTER_ALLOWANCE, 'no file: default cap');
  write({ main_thread_ids: [] }); assert.deepEqual(loadRequesterAllowance(file), DEFAULT_REQUESTER_ALLOWANCE, 'no key: default cap');
  write({ requester_allowance: 'off' }); assert.equal(loadRequesterAllowance(file), null);
  write({ requester_allowance: { max_live: 4, max_per_window: 20, window_minutes: 5 } });
  assert.deepEqual(loadRequesterAllowance(file), { maxLive: 4, maxPerWindow: 20, windowMs: 300000 });
  write({ requester_allowance: { max_live: 2 } });
  assert.deepEqual(loadRequesterAllowance(file), { maxLive: 2, maxPerWindow: 3, windowMs: 600000 }, 'partial approval keeps the other defaults');
  for (const bad of [true, 'ON', 0, [], { max_live: 0 }, { max_live: 1.5 }, { window_minutes: 0 }, { unknown: 1 }, { max_per_window: '3' }]) {
    write({ requester_allowance: bad }); assert.throws(() => loadRequesterAllowance(file), /invalid requester_allowance/, JSON.stringify(bad));
  }
  write({ requester_allowance: 'off' }, 0o644); assert.throws(() => loadRequesterAllowance(file), /mode 0600/);
  // A symlinked limits file is refused, not followed, even when its target is mode 0600.
  const target = path.join(dir, 'real-limits.json');
  fs.writeFileSync(target, JSON.stringify({ requester_allowance: 'off' }), { mode: 0o600 });
  const link = path.join(dir, 'link-limits.json'); fs.symlinkSync(target, link);
  assert.throws(() => loadRequesterAllowance(link), /regular file/);

  // A text job reads no repository.
  assert.equal(isTextJob({ execution_scope: 'read-only', inputs: [] }), true);
  assert.equal(isTextJob({ execution_scope: 'read-only', inputs: [{ github_repo: 'acme/project', base_sha: 'a'.repeat(40) }] }), false);
  assert.equal(isTextJob({ execution_scope: 'implementation', inputs: [] }), false);

  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY, status TEXT NOT NULL)');
  migrateRequesterAllowance(db); migrateRequesterAllowance(db);
  const add = (id, status, at) => { db.prepare('INSERT INTO assignments VALUES(?,?)').run(id, status); recordRequesterJob(db, id, at); };
  const codeOf = (allowance, now) => { try { assertRequesterAllowance(db, allowance, now); return null; } catch (error) { return error; } };
  const T = 1_800_000_000_000, A = DEFAULT_REQUESTER_ALLOWANCE;

  assert.equal(codeOf(A, T), null, 'first job is admitted');
  add('j1', 'queued', T);
  const live = codeOf(A, T + 1000);
  assert.equal(live.code, 'requester_live_text_job', 'a second job while one is live is refused');
  assert.match(live.reasons[0].fix, /requester_allowance in limits\.json/);
  assert.match(live.reasons[0].message, /shared by all requesters without the owner key/, 'M-221: live cap is shared, refusal says so');
  assert.match(describeRequesterAllowance(path.join(dir,'absent.json')), /shared by all requesters without the owner key/, 'M-221: status says shared');
  const serverSrc=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  assert.match(serverSrc,/body\.w2_return!==undefined[^\n]*assertW2OrdinarySubmission\(body\)/, 'M-137: legacy submit with w2_return runs ordinary gate');
  // M-259: failed admission is rolled back, not repaired by a later delete.
  const store = new Store(':memory:', { now: () => T, ownerIssuer: ownerIssuerFingerprint('fixture-operator-key') });
  try {
    const tail = Array(25).fill(undefined);
    tail[24] = 'owner-digest';
    const payload = { schema_version: 1, request_id: 'allowance-rollback-fixture', brief: 'Check atomic allowance admission.', inputs: [], expected_output: 'Result', execution_scope: 'read-only' };
    const submit = () => store.submitWithRequesterAllowance(A, payload, { mode: 'none' }, null, 'owner', ...tail);
    const count = (table, where = '1') => store.db.prepare(`SELECT count(*) n FROM ${table} WHERE ${where}`).get().n;
    const bind = store.w1ConfigWitness.bind;
    store.w1ConfigWitness.bind = () => { throw new Error('fixture binding refused'); };
    try {
      assert.throws(submit, /fixture binding refused/);
    } finally {
      store.w1ConfigWitness.bind = bind;
    }
    assert.equal(store.hasAssignment(payload.request_id), false);
    assert.equal(count('requester_allowance_events'), 0);
    assert.equal(count('w1_config_generations', "source='requester_allowance'"), 0);
    submit();
    submit(); // exact retry must not record another allowance event or edge
    assert.equal(count('requester_allowance_events'), 1);
    assert.equal(count('w1_config_effect_edges', "kind='requester_admission'"), 1);
  } finally { store.db.close(); }
  assert.equal(live.verdict, 'reject');
  assert.equal(codeOf(null, T + 1000), null, 'the owner lifted the cap');
  assert.equal(codeOf({ ...A, maxLive: 5 }, T + 1000), null, 'the owner approved more live jobs');

  db.prepare("UPDATE assignments SET status='finished' WHERE request_id='j1'").run();
  assert.equal(codeOf(A, T + 2000), null, 'finished job frees the live slot');
  add('j2', 'finished', T + 60_000); add('j3', 'finished', T + 120_000);
  const rate = codeOf(A, T + 180_000);
  assert.equal(rate.code, 'requester_rate_limit', 'the fourth job in ten minutes is refused');
  assert.equal(rate.retry_after_seconds, 420, 'retry once the oldest of the three leaves the window');
  assert.match(rate.reasons[0].message, /3 independently initiated text jobs per 10 minutes/);
  assert.match(rate.reasons[0].message, /shared by all requesters without the owner key/, 'M-221: rate cap is shared');
  assert.equal(codeOf(A, T + 600_001), null, 'the window moves on');
  assert.equal(codeOf({ ...A, maxPerWindow: 4 }, T + 180_000), null);

  // Old events are pruned when the next job is recorded (widest window is 1440 minutes), but a live job keeps its event.
  // R-146: the check itself writes nothing, so a dry-run preview that calls it leaves the store as it was.
  const later = T + 25 * 3600_000;
  add('ancient-live', 'claimed', T);
  const rowsBefore = db.prepare('SELECT count(*) n FROM requester_allowance_events').get().n;
  assert.equal(codeOf(null, later), null);
  assert.equal(codeOf({ ...A, maxLive: 9 }, later), null);
  assert.equal(db.prepare('SELECT count(*) n FROM requester_allowance_events').get().n, rowsBefore, 'assertRequesterAllowance deletes nothing');
  recordRequesterJob(db, 'recorded-now', later);
  const kept = db.prepare('SELECT request_id FROM requester_allowance_events ORDER BY request_id').all().map(row => row.request_id);
  assert.deepEqual(kept, ['ancient-live', 'recorded-now'], 'finished events older than 24h are pruned on record, the live one is kept');
  db.prepare("UPDATE assignments SET status='finished' WHERE request_id='ancient-live'").run();
  recordRequesterJob(db, 'recorded-later', later + 1000);
  assert.deepEqual(db.prepare('SELECT request_id FROM requester_allowance_events ORDER BY request_id').all().map(row => row.request_id), ['recorded-later', 'recorded-now'], 'once finished and old, it is pruned too');
  // R-145: a malformed limits file is the typed limits error, not a raw SyntaxError.
  const broken = path.join(dir, 'broken-limits.json');
  fs.writeFileSync(broken, '{not json', { mode: 0o600 });
  assert.throws(() => loadRequesterAllowance(broken), e => e.name === 'LimitsPolicyError' && e.code === 'LIMITS_POLICY_INVALID');
  console.log('requester allowance: ok');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
