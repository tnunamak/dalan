#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { openWitnessedDb } from '../src/test-support/witnessed-db.mjs';

const scratch = path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true });
const home = fs.mkdtempSync(path.join(scratch, 'dalan-read-verbs-'));
const data = path.join(home, '.local/share/dalan');
fs.mkdirSync(data, { recursive: true });
const file = path.join(data, 'bridge.db');
const cli = new URL('../bin/dalan.mjs', import.meta.url).pathname;
const run = (verb, ...args) => spawnSync(process.execPath, [cli, verb, '--json', ...args], {
  env: { ...process.env, DALAN_HOME: home, DALAN_NO_FOLLOW: '1' }, encoding: 'utf8', timeout: 10000,
});
const page = (verb, ...args) => {
  const result = run(verb, ...args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
let store;
try {
  const markerHome = path.join(home, 'marker-only');
  const trial = path.join(markerHome, '.local/share/dalan-trial');
  fs.mkdirSync(trial, { recursive: true });
  fs.writeFileSync(path.join(trial, '.dalan-trial'), '');
  for (const verb of ['jobs', 'events']) {
    const result = spawnSync(process.execPath, [cli, verb, '--json'], {
      env: { HOME: markerHome, PATH: process.env.PATH, XDG_CONFIG_HOME: path.join(markerHome, '.config'), DALAN_NO_FOLLOW: '1' },
      encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    const refusal = JSON.parse(result.stderr);
    assert.equal(refusal.schema_version, 1, result.stderr);
    assert.equal(refusal.kind, 'local');
    assert.match(refusal.error, /DALAN_HOME is not set/);
    assert.ok(refusal.error.includes(trial), refusal.error);
  }

  let now = Date.parse('2026-11-01T00:00:00Z');
  store = new Store(file, { now: () => now });
  for (let i = 0; i < 4; i++) {
    // Tie creation times to exercise the ID tiebreaker.
    now = Date.parse(i < 2 ? '2026-11-01T00:00:00Z' : '2026-11-02T00:00:00Z');
    const id = `req_read_000${i}`;
    const payload = { schema_version: 1, request_id: id, brief: `fixture ${i}`, inputs: [{github_repo:'example/repo', base_sha:'b'.repeat(40)}], expected_output: 'report', execution_scope: 'read-only' };
    store.submit(payload, { mode: 'none' }, null, i === 3 ? 'other-owner' : 'fixture-owner', false, null,
      'normal', { source: i === 3 ? 'agent' : 'drainer', task_kind: i === 3 ? 'custom-fixture' : 'review', objective_key: `fixture:${i}` }, payload, null, i === 3 ? 'muse' : 'dot');
  }
  store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id='req_read_0000'").run();
  store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at,worker) VALUES(?,?,?,?,?,?,?,?)")
    .run('req_read_0000', 'fixture-claim', 'completed', 'done', 'report body', 'fixture-receipt', '2026-11-03T00:00:00.000Z', 'dot');
  store.db.prepare("INSERT INTO decisions(request_id,decision,actor,via,at) VALUES(?,?,?,?,?)")
    .run('req_read_0000','accepted','owner','test','2026-11-03T01:00:00Z');
  store.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source,worker) VALUES(?,?,?,?,?,?)")
    .run('req_read_0000','completed','2026-11-03T00:00:00.000Z','worker','live','dot');
  store.db.prepare("UPDATE assignments SET status='claimed',valid_until=?,skipped_at=? WHERE request_id='req_read_0001'").run('2026-11-05T00:00:00Z','2026-11-01T01:00:00Z');
  store.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at,worker,last_claim_activity_at,acquisition_id) VALUES(?,?,?,?,?,?,?)')
    .run('req_read_0001','fixture','active-claim','2026-11-01T01:00:00Z','dot','2026-11-01T02:00:00Z','handoff-fixture');
  store.db.close(); store = null;
  const before = fs.readFileSync(file);
  const all = page('jobs');
  assert.equal(all.schema_version, 1);
  assert.equal(all.jobs.length, 4);
  assert.equal(all.next_cursor, null);
  const job = all.jobs[0];
  assert.equal(job.result, 'report body');
  assert.equal(job.payload.inputs[0].github_repo, 'example/repo');
  assert.equal(job.decision, 'accepted');
  assert.equal(job.finished_at, '2026-11-03T00:00:00.000Z');
  assert.equal(job.claimed_at, null);
  const claimed = all.jobs[1];
  assert.equal(claimed.claim_state, 'active');
  assert.equal(claimed.claim_worker, 'dot');
  assert.equal(claimed.last_claim_activity_at, '2026-11-01T02:00:00Z');
  assert.equal(claimed.acquisition_id, 'handoff-fixture');
  assert.equal(claimed.valid_until, '2026-11-05T00:00:00Z');
  assert.equal(claimed.skipped_at, '2026-11-01T01:00:00Z');
  for (const field of ['cancelled_at','valid_until','skipped_at','claim_worker','claim_state','abandoned_at','last_claim_activity_at','acquisition_id','report_worker']) assert.ok(Object.hasOwn(job, field), field);
  for (const [flag, value, count] of [['worker','dot',3],['status','queued',2],['kind','review',3],['source','drainer',3],['since','2026-11-02T00:00:00Z',2]]) {
    assert.equal(page('jobs', `--${flag}`, value).jobs.length, count, flag);
  }
  assert.equal(page('jobs','--worker','dot','--status','queued','--kind','review','--source','drainer').jobs.length,1);
  assert.ok(!JSON.stringify(all).includes('owner_hash'));
  const first = page('jobs','--limit','1');
  const ids = [...first.jobs.map(j=>j.request_id)];
  let cursor = first.next_cursor;
  while (cursor) { const next = page('jobs','--limit','1','--cursor',cursor); ids.push(...next.jobs.map(j=>j.request_id)); cursor=next.next_cursor; }
  assert.deepEqual(ids, all.jobs.map(j=>j.request_id));
  const events = page('events','--since','2026-11-03T00:00:00Z','--worker','dot','--type','completed');
  assert.equal(events.schema_version,1); assert.equal(events.events.length,1);
  assert.equal(events.events[0].request_id,'req_read_0000');
  const eventPage = page('events','--limit','2');
  const eventNext = page('events','--limit','2','--cursor',eventPage.next_cursor);
  assert.ok(eventNext.events[0].id > eventPage.events.at(-1).id);
  assert.equal(page('events','--worker','absent').events.length,0);
  for (const type of ['detach', 'withdraw_work', 'wake_held']) {
    assert.equal(page('events', '--type', type).events.length, 0);
  }
  assert.equal(page('jobs','--since','all').jobs.length,4);
  assert.equal(page('jobs','--worker=absent').jobs.length,0);
  for (const [verb, flag, expected] of [
    ['jobs', 'status', /allowed values: .*queued/], ['jobs', 'source', /allowed values: .*drainer/],
    ['jobs', 'kind', /allowed values: .*review/], ['events', 'type', /allowed values: .*completed/],
  ]) {
    const result = run(verb, `--${flag}`, 'fixture-typo');
    assert.equal(result.status, 1, flag);
    assert.equal(result.stdout, '');
    assert.match(JSON.parse(result.stderr).error, expected);
  }
  assert.equal(page('jobs', '--kind', 'custom-fixture').jobs.length, 1);
  assert.equal(page('jobs', '--kind', 'build').jobs.length, 0);
  const oldCursor = Buffer.from(JSON.stringify({ schema_version: 2, command: 'jobs',
    at: '2026-11-01T00:00:00Z', id: 'req_read_0000' })).toString('base64url');
  const wrongVersion = run('jobs', '--cursor', oldCursor);
  assert.equal(wrongVersion.status, 1);
  assert.equal(wrongVersion.stdout, '');
  assert.match(JSON.parse(wrongVersion.stderr).error, /jobs cursor schema version 2; expected 1/);

  const missingHome = path.join(home, 'missing');
  fs.mkdirSync(missingHome);
  const missing = spawnSync(process.execPath, [cli,'jobs','--json'], {
    env: { ...process.env, DALAN_HOME: missingHome, DALAN_NO_FOLLOW: '1' }, encoding: 'utf8', timeout: 10000,
  });
  assert.notEqual(missing.status,0);
  assert.equal(JSON.parse(missing.stderr).schema_version,1);
  assert.deepEqual(fs.readdirSync(missingHome), [], 'missing store must not be initialized');
  for (const [verb,args] of [['jobs',['--limit','0']],['jobs',['--since','nonsense']],['jobs',['--cursor','bad']],['events',['--cursor',first.next_cursor]],['events',['--bogus']],['jobs',['--worker']],['jobs',['--owner-key','not-supported']]]) {
    const result=run(verb,...args); assert.notEqual(result.status,0); assert.equal(JSON.parse(result.stderr).schema_version,1); assert.equal(result.stdout,'');
  }
  assert.deepEqual(fs.readFileSync(file), before, 'read verbs must not write the database');
  // Owner-local fixtures: a normal cancelled row is not proof; a supervisor record or
  // owner-bound queued withdrawal must positively establish the narrower fact.
  assert.ok(all.jobs.every(row => !Object.hasOwn(row,'compute_stop_evidence')));
  const evidenceDB = openWitnessedDb(file);
  try {
    const evidenceAt = '2026-11-04T00:00:00.000Z';
    const ids = ['host_done','host_mixed','host_running','claim_only','withdrawn','foreign','no_receipt','prior_claim','invalid_receipt'];
    const add = evidenceDB.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,owner_hash,target_worker,cancelled_at)
      VALUES(?,?,?,'','','cancelled',?,?,?,?)`);
    for (const name of ids) {
      const request = 'evidence_' + name;
      add.run(request, JSON.stringify({ request_id: request }), 'fixture', evidenceAt, 'fixture-local-owner', 'alpha', evidenceAt);
    }
    const checks = evidenceDB.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified)
      VALUES(?,?,?,?,?,?,?,?)`);
    for (const [name,status,verified,ordinal] of [
      ['host_done','completed',1,0],['host_done','failed',1,1],['host_mixed','completed',1,0],
      ['host_mixed','completed',null,1],['host_running','running',1,0],
    ]) checks.run('evidence_check_'+name+ordinal,'evidence_'+name,'fixture-claim','fixture-check','fixture-diff',status,evidenceAt,verified);
    evidenceDB.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at,worker,state) VALUES(?,?,?,?,?,?)')
      .run('evidence_claim_only','fixture','fixture-expired-claim',evidenceAt,'alpha','abandoned');
    const withdraw = evidenceDB.prepare('INSERT INTO offer_withdraw_receipts(request_id,key_digest,owner_digest,receipt) VALUES(?,?,?,?)');
    for (const name of ['withdrawn','foreign','prior_claim','invalid_receipt']) {
      const request = 'evidence_' + name;
      const receipt = {request_id:request,status:'cancelled',cancelled:true,disposition:'withdrawn_while_queued',
        offer_at_decision:{state:'queued',started_at:null,...(name==='prior_claim'?{previous_acceptance_at:evidenceAt}:{})}};
      withdraw.run(request,'fixture-local-key',name==='foreign'?'foreign-owner':'fixture-local-owner',name==='invalid_receipt'?'bad':JSON.stringify(receipt));
    }
  } finally { evidenceDB.close(); }
  const evidenceBytes = fs.readFileSync(file);
  const cancelled = page('jobs','--status','cancelled');
  const state = Object.fromEntries(cancelled.jobs.map(x=>[x.request_id,x.compute_stop_evidence]));
  assert.deepEqual(state.evidence_host_done,{state:'verified_stopped',scope:'bridge_host'});
  assert.deepEqual(state.evidence_withdrawn,{state:'never_started',scope:'bridge_assignment'});
  for (const name of ['host_mixed','host_running','claim_only','foreign','no_receipt','prior_claim','invalid_receipt'])
    assert.deepEqual(state['evidence_'+name],{state:'unverified',scope:'bridge'},name);
  assert.ok(!JSON.stringify(cancelled).includes('fixture-local-owner'));
  assert.ok(!JSON.stringify(cancelled).includes('fixture-local-key'));
  const firstCancelled = page('jobs','--status','cancelled','--limit','1');
  const nextCancelled = page('jobs','--status','cancelled','--limit','1','--cursor',firstCancelled.next_cursor);
  assert.deepEqual([...firstCancelled.jobs,...nextCancelled.jobs],cancelled.jobs.slice(0,2));
  assert.deepEqual(fs.readFileSync(file),evidenceBytes,'compute status must not write the store');
  const old = openWitnessedDb(file);
  try { old.exec('DROP INDEX IF EXISTS check_jobs_pending_stop; ALTER TABLE check_jobs DROP COLUMN stop_verified; DROP TABLE offer_withdraw_receipts;'); }
  finally { old.close(); }
  const oldEvidenceBytes=fs.readFileSync(file);
  assert.ok(page('jobs','--status','cancelled').jobs.every(x=>x.compute_stop_evidence?.state==='unverified'));
  assert.deepEqual(fs.readFileSync(file),oldEvidenceBytes,'compatibility read must not migrate the store');
  // A result stays private while its owner check runs, as `dalan get` keeps it (W5-47-P2b).
  const pendingDB = openWitnessedDb(file);
  try {
    pendingDB.prepare('INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,?)').run('fixture-receipt','req_read_0000','{}');
    pendingDB.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)`).run('fixture-receipt','req_read_0000','verification','open','fixture-receipt:verification',
      '2026-11-03T00:00:00.000Z','2026-11-03T00:00:00.000Z');
  } finally { pendingDB.close(); }
  const checkingPage = page('jobs');
  const checking = checkingPage.jobs.find(row => row.request_id === 'req_read_0000');
  assert.equal(checking.status, 'checking');
  assert.equal(checking.result, null);
  assert.equal(checking.summary, null);
  assert.ok(!JSON.stringify(checkingPage).includes('report body'), 'a pending owner check must not leak the result');
  const settledDB = openWitnessedDb(file);
  try { settledDB.prepare("UPDATE delegated_result_obligations SET state='done' WHERE operation_id='fixture-receipt:verification'").run(); }
  finally { settledDB.close(); }
  const settled = page('jobs').jobs.find(row => row.request_id === 'req_read_0000');
  assert.equal(settled.status, 'finished');
  assert.equal(settled.result, 'report body');
  console.log('PASS read verbs: fields, filters, tied-time cursor, events, schema_version, errors, read-only database and cancelled compute evidence');
} finally {
  store?.db.close();
  fs.rmSync(home, { recursive: true, force: true });
}
