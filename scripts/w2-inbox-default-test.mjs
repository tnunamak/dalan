#!/usr/bin/env node
// v3 W2: every admitted job seals a return record (inbox_only by default), states its 30-day horizon, settles in the same
// transaction as finish/cancel, and tells the owner 7 days and 24 hours before an unread result's kept-until time.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { parseWorkers } from '../src/workers.mjs';
import { routingPolicy } from '../src/pull-queue.mjs';
import * as journal from '../src/w2-return-journal.mjs';
import { continuingPage } from '../src/continuing-events.mjs';
import { reasonsFromError } from '../src/work-order.mjs';

// consumer, action, requester route: the admission arguments between the W2 horizon and the return request.
const RETURN_TAIL = ['owner-digest', 'Read the fixture result.', null];

const DAY = 86_400_000;
const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? path.join(os.homedir(), '.tmp'), 'w2-inbox-default-'));
let now = 1_800_000_000_000;
const profile = parseWorkers({ workers: { alpha: { repos: ['acme/repo'] } }, default_execution: 'worker' }, { builtin: true });
const store = new Store(path.join(dir, 'bridge.db'), { now: () => now });
const assignment = id => ({ schema_version: 1, request_id: id, brief: 'Inbox default', inputs: [], scope_paths: [], execution_scope: 'read-only', expected_output: 'one answer' });
const owner = 'inbox-default-owner';
// Positional admission arguments, named once: command key, W2 horizon, return request (after the optional consumer).
const admit = (id, { key = null, w2 = null, ret = null } = {}) => store.submit(assignment(id), { mode: 'none' }, null, owner, false, null, 'normal', null,
  assignment(id), null, 'dot', 'worker', 'worker', null, null, key, null, null, null, null, null, null, null, undefined, undefined, false, undefined, w2, ...RETURN_TAIL, ret);
const submit = (id, key = null) => admit(id, { key });
const binding = id => { const row = store.db.prepare('SELECT mode,explicit,seconds,minimum_seconds FROM w2_return_binding WHERE request_id=?').get(id); return row && { ...row }; };
const finish = id => {
  const claim = store.claim(id, 'c-' + id, 's-' + id, 20, null, 'dot', 'acq-' + id, 10_000);
  store.finish(id, claim.claim_id, 'completed', 'Answer.', 'Result.', 's-' + id, null, 'dot');
};
const events = id => continuingPage(store.db, id, { limit: 100 }).events;
const expiring = id => events(id).filter(e => e.kind === 'result_expiring').map(e => e.expires_within);
const floor = 30 * DAY / 1000;


try {
  // 1. Every admission path seals inbox_only with the 30-day horizon, in the admission transaction, and says so.
  const plain = submit('req_plain_default');
  assert.deepEqual(binding('req_plain_default'), { mode: 'inbox_only', explicit: 0, seconds: floor, minimum_seconds: floor });
  // M-358: the record also names the owner (by hash), the relationship and the separate byte and metadata floors.
  const { owner_hash: ownerHash, ...plainRecord } = plain.return_record;
  assert.match(ownerHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(plainRecord, { mode: 'inbox_only', retention_seconds: floor, byte_retention_seconds: floor, metadata_retention_seconds: floor, relationship: 'owner_inbox', retention_from: 'terminal_settlement', inbox: 'owner_inbox' });
  assert.match(journal.w2ReturnStatement(plain.return_record), /waits in your inbox.* 30 days after the job finishes/);
  const keyed = submit('req_keyed_default', 'key-keyed-default');
  assert.equal(keyed.return_record.mode, 'inbox_only');
  assert.equal(binding('req_keyed_default').mode, 'inbox_only');

  // The policy (pull queue) path admits its child through the same method.
  {
    const policyStore = new Store(path.join(dir, 'policy.db'), { now: () => now, workers: profile, capacity: 50, destinationProfile: () => profile });
    try {
      const options = { delivery: { mode: 'none' }, environmentId: '', execution: 'worker', review: false, priority: 'normal', meta: null, consumer: 'owner-digest' };
      const policyJob = { ...assignment('req_policy_default'), valid_until: new Date(now + 3_600_000).toISOString() };
      policyStore.pullQueue.submit(policyJob, policyJob, options, routingPolicy({ version: 1, allowed_workers: ['alpha'], fan_out: 1 }, policyJob), {}, owner);
      policyStore.pullQueue.acquire('req_policy_default', { worker: 'alpha', subject: 'alpha', connectionId: null, claimant: 'alpha', acquisitionId: 'acq_policy', capacity: 50, preflight: null, admit: () => {} });
      const row = policyStore.db.prepare('SELECT mode,explicit FROM w2_return_binding WHERE request_id=?').get('req_policy_default');
      assert.deepEqual({ ...row }, { mode: 'inbox_only', explicit: 0 }, 'a job admitted by the pull queue gets the same record');
    } finally { policyStore.db.close(); }
  }

  // A job admitted through the opt-in W2 submit keeps its declared horizon and is marked explicit.
  const horizon = { kind: 'owner-report', seconds: 3 * DAY / 1000, minimum_seconds: 3 * DAY / 1000 };
  const optIn = admit('req_opt_in', { key: 'key-opt-in', w2: horizon });
  assert.deepEqual(optIn.w2_return, { state: 'pending', horizon }, 'the opt-in W2 submit keeps its own receipt');
  assert.deepEqual(binding('req_opt_in'), { mode: 'inbox_only', explicit: 1, seconds: 3 * DAY / 1000, minimum_seconds: 3 * DAY / 1000 });

  // 2. Replay: same job, same mode, never a downgrade; another mode is refused with a typed reason and stores nothing.
  const again = submit('req_plain_default');
  assert.equal(again.duplicate, true);
  assert.equal(again.return_record.mode, 'inbox_only');
  assert.equal(submit('req_keyed_default', 'key-keyed-default').return_record.mode, 'inbox_only');
  const refuseWith = (id, request, code) => {
    assert.throws(() => admit(id, { ret: request }), error => {
      assert.equal(error.code, code, error.message);
      assert.equal(reasonsFromError(error)[0].code, code, 'the refusal is a typed submit reason');
      return true;
    });
    assert.equal(store.hasAssignment(id), false, 'a refused mode stores no job');
  };
  refuseWith('req_receiver_actuated', { mode: 'receiver_actuated' }, 'return_mode_unsupported');
  refuseWith('req_made_up_mode', { mode: 'carrier_pigeon' }, 'return_mode_invalid');
  refuseWith('req_native_without_route', { mode: 'native_followed' }, 'return_mode_requires_native_tasks');
  refuseWith('req_native_wrong_route', { mode: 'native_followed', route: 'cli' }, 'return_mode_requires_native_tasks');

  // Only the MCP Tasks route seals native_followed; replays cannot change it either way.
  const tasks = { mode: 'native_followed', route: 'mcp-tasks' };
  const submitMode = (id, request) => admit(id, { ret: request });
  assert.equal(submitMode('req_native_tasks', tasks).return_record.mode, 'native_followed');
  assert.equal(binding('req_native_tasks').mode, 'native_followed');
  assert.equal(submitMode('req_native_tasks', tasks).return_record.mode, 'native_followed');
  assert.equal(submitMode('req_native_tasks', null).return_record.mode, 'native_followed', 'a replay that names no mode returns the sealed one');
  assert.throws(() => submitMode('req_native_tasks', { mode: 'inbox_only' }), { code: 'return_mode_conflict' });
  assert.throws(() => submitMode('req_plain_default', tasks), { code: 'return_mode_conflict' });
  assert.equal(binding('req_native_tasks').mode, 'native_followed');
  assert.equal(binding('req_plain_default').mode, 'inbox_only');

  // 3. Terminal: finish and cancel write the journal row in their own transaction, for ordinary jobs.
  finish('req_plain_default');
  const terminal = store.readW2Inbox('req_plain_default', owner);
  assert.equal(terminal.state, 'terminal');
  assert.equal(terminal.mode, 'inbox_only');
  assert.equal(terminal.outcome, 'completed');
  assert.deepEqual(terminal.artifact, { state: 'not_applicable' }, 'no byte promise was made for a result with no stored report artifact');
  assert.deepEqual(terminal.horizon, { kind: 'owner-report', seconds: floor, minimum_seconds: floor });
  assert.equal(store.readW2Inbox('req_keyed_default', owner).state, 'pending');
  store.cancel('req_keyed_default');
  assert.equal(store.readW2Inbox('req_keyed_default', owner).outcome, 'cancelled');
  assert.equal(store.continuingEvents('req_plain_default', owner, {}).w2_return.mode, 'inbox_only');

  // 4. A promised archive whose bytes cannot be verified never wedges finish: the typed broken recovery contract is what a read says.
  {
    const db = new DatabaseSync(':memory:');
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'queued',owner_hash TEXT,cancelled_at TEXT,consumer TEXT);
      CREATE TABLE consumption_receipts(request_id TEXT,consumer TEXT,at TEXT,result_digest TEXT,path TEXT);
      CREATE TABLE continuing_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,request_id TEXT NOT NULL,claim_id TEXT,epoch INTEGER,kind TEXT NOT NULL,at TEXT NOT NULL,source TEXT NOT NULL,reason TEXT,lifecycle_id INTEGER UNIQUE);
      CREATE UNIQUE INDEX continuing_events_expiry_once ON continuing_events(request_id,reason) WHERE kind='result_expiring';
      CREATE TABLE owner_submit_commands(request_id TEXT PRIMARY KEY,key_digest TEXT,owner_hash TEXT,receipt TEXT);
      CREATE TABLE artifacts(id TEXT PRIMARY KEY,request_id TEXT,kind TEXT,path TEXT,size INTEGER,sha256 TEXT,sealed INTEGER,retention_until TEXT);
      CREATE TABLE reports(request_id TEXT PRIMARY KEY REFERENCES assignments(request_id),receipt_id TEXT NOT NULL UNIQUE,
        outcome TEXT NOT NULL,created_at TEXT NOT NULL,late INTEGER NOT NULL DEFAULT 0,workspace_evidence TEXT);`);
    journal.migrateW2ReturnJournal(db);
    const at = Date.UTC(2034, 0, 1); let n = 0, id = '';
    const body = Buffer.from('bytes\n'), sha = createHash('sha256').update(body).digest('hex');
    const ref = () => ({ artifact_id: 'art_fixture_' + n, kind: 'owner-report', size: body.length, sha256: sha });
    const run = (explicit, reader, { withArtifact = true } = {}) => {
      id = 'fixture_broken_' + (++n);
      const ref_ = ref();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("INSERT INTO assignments(request_id,status,owner_hash) VALUES(?,'finished','o')").run(id);
        journal.bindW2Return(db, id, journal.defaultW2Horizon(), { explicit });
        if (withArtifact) db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?,1,?)').run(ref_.artifact_id, id, 'owner-report', '/synthetic', ref_.size, sha, new Date(at + DAY).toISOString());
        db.prepare('INSERT INTO reports VALUES(?,?,?,?,0,?)').run(id, 'receipt_fixture_'+n, 'completed', new Date(at).toISOString(), JSON.stringify({ owner_report_artifact: ref_ }));
        journal.recordW2Terminal(db, { requestId: id, receiptId: 'receipt_fixture_'+n, outcome: 'completed', archive: ref_, at, reader });
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    };
    const lost = () => { throw new Error('ENOENT'); };
    assert.throws(() => run(true, lost), /w2_artifact_unavailable/, 'an opt-in job still refuses to settle with an unverifiable promise');
    run(false, lost, { withArtifact: false });
    const read = journal.readW2Return(db, id, { at: at + 1000, reader: lost });
    assert.equal(read.state, 'terminal');
    assert.equal(read.artifact.state, 'broken_recovery_contract', 'inside the horizon a missing promised artifact is the typed broken recovery contract');
    run(false, () => body);
    assert.equal(journal.readW2Return(db, id, { at: at + 1000, reader: () => body }).artifact.state, 'ready');
    assert.equal(journal.readW2Return(db, id, { at: at + floor * 1000 + 1, reader: () => body }).artifact.state, 'expired', 'a read after the horizon is the typed expired state');
    // W2a-60, in order: the expiry notice (issued before the bytes expire) comes first, the fetch it names still works, and a fetch
    // after the expiry is the typed expired state, never an empty success.
    run(false, () => body);
    const promised = id;
    const noticeAt = at + 23 * DAY + 1000;
    db.exec('BEGIN IMMEDIATE'); journal.appendW2ExpiryNotices(db, noticeAt); db.exec('COMMIT');
    const notice = db.prepare("SELECT kind,reason,at FROM continuing_events WHERE request_id=?").get(promised);
    assert.deepEqual({ kind: notice.kind, reason: notice.reason }, { kind: 'result_expiring', reason: '7d' });
    assert.ok(Date.parse(notice.at) < at + floor * 1000, 'the notice is issued before the bytes expire');
    const fetched = journal.readW2Return(db, promised, { at: noticeAt + 1000, reader: () => body });
    assert.equal(fetched.artifact.state, 'ready', 'the fetch the notice names works before the expiry');
    const late = journal.readW2Return(db, promised, { at: at + floor * 1000 + 1, reader: () => body });
    assert.equal(late.artifact.state, 'expired');
    assert.notEqual(late.state, 'pending');
    db.close();
  }

  // 5. Notices: one at 7 days and one at 24 hours before the kept-until time, only while no consumption receipt exists.
  // Earlier admission fixtures still wait in the queue; clear them so the notice jobs are next in service order.
  for (const id of ['req_opt_in', 'req_native_tasks']) store.cancel(id);
  for (const id of ['req_unread', 'req_read', 'req_late_sweep']) { submit(id); finish(id); }
  const finishedAt = now;
  const consumer = store.db.prepare('SELECT consumer FROM assignments WHERE request_id=?').get('req_read').consumer;
  store.db.prepare('INSERT INTO consumption_receipts(request_id,consumer,at,result_digest,path) VALUES(?,?,?,?,?)').run('req_read', consumer, new Date(now).toISOString(), 'd'.repeat(64), 'get');
  now = finishedAt + 22 * DAY;
  assert.equal(store.sweepW2ExpiryNotices(), 0, 'nothing is due before 7 days remain');
  now = finishedAt + 23 * DAY + 1000;
  const first = store.sweepW2ExpiryNotices();
  assert.ok(first >= 2);
  assert.deepEqual(expiring('req_unread'), ['7d']);
  assert.deepEqual(expiring('req_read'), [], 'a result its consumer took in owes no notice');
  assert.equal(store.sweepW2ExpiryNotices(), 0, 'the 7-day notice is appended once');
  assert.equal(events('req_unread').find(e => e.kind === 'result_expiring').source, 'live');
  now = finishedAt + 29 * DAY + 1000;
  store.sweepW2ExpiryNotices();
  assert.deepEqual(expiring('req_unread'), ['7d', '24h']);
  assert.equal(store.sweepW2ExpiryNotices(), 0, 'the 24-hour notice is appended once');
  assert.deepEqual(expiring('req_read'), []);
  now = finishedAt + 30 * DAY + 1000;
  store.sweepW2ExpiryNotices();
  assert.deepEqual(expiring('req_unread'), ['7d', '24h'], 'no notice after the result has expired');
  // A sweep that first sees a result inside its last day records only the 24-hour notice.
  submit('req_first_seen_late'); finish('req_first_seen_late');
  now += 29 * DAY + 3_600_000;
  store.sweepW2ExpiryNotices();
  assert.deepEqual(expiring('req_first_seen_late'), ['24h']);
  assert.deepEqual(events('req_unread').find(e => e.kind === 'result_expiring').fetch,
    { cli: 'dalan get req_unread --json', mcp: 'dalan_result', artifacts: 'dalan artifact ARTIFACT_ID --output PATH' }, 'the notice names the fetch');
  // Jobs admitted before this existed are untouched: no binding, no notice, no backfill.
  assert.equal(binding('req_old_job'), undefined);
  console.log('w2 inbox default: ok');
} finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
