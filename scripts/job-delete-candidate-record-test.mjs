#!/usr/bin/env node
// r091-b6: a job delete records its materialized candidate directory in the delete transaction (schema 90). A crash between
// the commit and the directory removal leaves a pending record; the next start completes it after verifying the recorded
// identity, and never removes a path that no longer holds the recorded tree.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { completeDeletedCandidates, removeJobBytesInTransaction } from '../src/job-delete.mjs';
import { materializeDelegatedCandidate, recheckDelegatedCandidate, removeDelegatedCandidate } from '../src/delegated-materialized-candidate.mjs';

// This fixture models namespace responses without creating or deleting files.
{
  const root='/fixture/candidates', file=root+'/candidate-fixture';
  const calls=[];
  const parent={isDirectory:()=>true,mode:0o700n,uid:BigInt(process.getuid?.()??0),dev:1n,ino:2n};
  let exists=true, phase='pending', failSync=true, drift=false, outcome;
  const db={prepare(sql){return sql.startsWith('SELECT')?
    {all:()=>phase==='pending'?[{request_id:'fixture',candidate:JSON.stringify({materialized_path:file})}]:[]}:
    {run:state=>{calls.push('complete');phase='complete';outcome=state;}};}};
  const namespace={constants:fs.constants,realpathSync:()=>root,
    lstatSync:p=>p===root?(drift?{...parent,ino:3n}:parent):exists?{}:undefined,
    openSync:(p,flags)=>{assert.equal(p,root);assert(flags&fs.constants.O_NOFOLLOW);assert(flags&fs.constants.O_DIRECTORY);return 7;},
    fstatSync:fd=>{assert.equal(fd,7);return parent;},closeSync:fd=>assert.equal(fd,7),
    fsyncSync:fd=>{assert.equal(fd,7);calls.push('sync');if(failSync) throw Error('fixture sync failure');},
  };
  const complete=()=>completeDeletedCandidates(db,{root,namespace,
    recheck:()=>({ok:true}),remove:()=>{calls.push('remove');exists=false;return true;}});
  assert.deepEqual(complete().pending,['fixture']);
  assert.deepEqual(calls,['remove','sync']);
  assert.equal(phase,'pending');
  failSync=false;
  drift=true;
  assert.deepEqual(complete().pending,['fixture']);
  assert.deepEqual(calls,['remove','sync']);
  drift=false;
  assert.equal(complete().absent,1,'replay re-verifies and syncs the absent namespace');
  assert.deepEqual(calls,['remove','sync','sync','complete']);
  assert.equal(outcome,'absent');
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'job-delete-candidate-'));
const workspaceRoot=path.join(home,'workspace');
process.env.DALAN_WORKSPACE_ROOT=workspaceRoot;
const {Workspace}=await import('../src/workspace.mjs');
const {Store}=await import('../src/store.mjs');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
const git = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
let store;
try {
  const mirror = path.join(home, 'mirror'), work = path.join(home, 'work'), root = path.join(workspaceRoot, 'materialized-candidates');
  fs.mkdirSync(mirror); fs.mkdirSync(work); fs.mkdirSync(root, { recursive:true,mode:0o700 }); fs.chmodSync(root, 0o700);
  git(mirror, 'init', '-q'); fs.writeFileSync(path.join(mirror, 'a.txt'), 'one\n'); git(mirror, 'add', 'a.txt'); git(mirror, 'commit', '-qm', 'base');
  const base = git(mirror, 'rev-parse', 'HEAD');
  const patch = Buffer.from('diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n');
  const file = path.join(home, 'bridge.db');
  store = new Store(file);
  const owner = 'owner';
  // A finished job whose stored result names a real materialized candidate under the private root.
  const finishedWithCandidate = requestId => {
    store.submit({ schema_version: 1, request_id: requestId, brief: 'candidate delete fixture', inputs: [], expected_output: 'report', execution_scope: 'read-only' }, { mode: 'none' }, null, owner);
    const claim = store.claim(requestId, 'dot');
    store.finish(requestId, claim.claim_id, 'completed', 'the summary', 'the result text');
    const { receipt_id: receipt } = store.db.prepare('SELECT receipt_id FROM reports WHERE request_id=?').get(requestId);
    const made = materializeDelegatedCandidate({ root, mirror, workerWorkspace: work, request_id: requestId, report_id: receipt, base_sha: base, patch_sha256: sha(patch), patch });
    assert.ok(made.candidate, `fixture candidate materialized: ${made.reason}`);
    store.db.prepare('INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,?) ON CONFLICT(report_id) DO UPDATE SET fields=excluded.fields')
      .run(receipt, requestId, JSON.stringify({ candidate: { state: 'materialized', ...made.candidate, artifact_id: 'art_fixturepatch01' } }));
    return made.candidate.materialized_path;
  };
  const record = requestId => store.db.prepare('SELECT state,outcome,candidate FROM job_deleted_candidates WHERE request_id=?').get(requestId);
  const complete = (options = {}) => completeDeletedCandidates(store.db, { root, recheck: recheckDelegatedCandidate, remove: removeDelegatedCandidate, ...options });

  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 90, 'a new store is at schema 90');

  // A delete that rolls back leaves no record: the record is written inside the delete transaction.
  const rolledBack = finishedWithCandidate('cand-rollback');
  assert.throws(() => store.transaction(() => {
    store.db.prepare('INSERT INTO job_deletions(request_id,deleted_at,status_before) VALUES(?,?,?)').run('cand-rollback', new Date().toISOString(), 'finished');
    removeJobBytesInTransaction(store.db, 'cand-rollback');
    assert.equal(record('cand-rollback')?.state, 'pending', 'the record is written in the tombstone transaction');
    throw new Error('crash inside the delete transaction');
  }), /crash inside the delete transaction/);
  assert.equal(record('cand-rollback'), undefined, 'a rolled back delete leaves no record');
  assert.ok(fs.existsSync(rolledBack));

  // The delete commits and the process stops before anything removes the directory: the record is pending and names it,
  // although the stored result that named it is blank.
  const crashed = finishedWithCandidate('cand-crash');
  const deleted = store.deleteJob('cand-crash', owner);
  assert.equal(deleted.deleted, true, JSON.stringify(deleted));
  assert.deepEqual(JSON.parse(store.db.prepare('SELECT fields FROM delegated_results WHERE request_id=?').get('cand-crash').fields), {}, 'the stored result is blank');
  assert.equal(record('cand-crash').state, 'pending');
  assert.equal(JSON.parse(record('cand-crash').candidate).materialized_path, crashed);
  assert.ok(fs.existsSync(crashed), 'nothing removed the directory before the crash');
  // A tampered directory at a recorded path, and a job whose build still runs.
  const stale = finishedWithCandidate('cand-stale');
  assert.equal(store.deleteJob('cand-stale', owner).deleted, true);
  fs.writeFileSync(path.join(stale, 'a.txt'), 'not the recorded tree\n');
  const busy = finishedWithCandidate('cand-busy');
  assert.equal(store.deleteJob('cand-busy', owner).deleted, true);
  store.db.exec('DROP INDEX job_deleted_candidates_path'); // An already-migrated schema 90 may not have the additive index.
  store.db.close(); store = null;

  // The next start completes the pending records, verifying each identity first.
  store = new Store(file);
  assert.match(store.db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM job_deleted_candidates
    WHERE json_extract(candidate,'$.materialized_path')=? LIMIT 1`).get(stale).detail,/USING (?:COVERING )?INDEX job_deleted_candidates_path/);
  const unrelated=path.join(root,'candidate-unrelated');
  fs.mkdirSync(unrelated,{mode:0o700});
  fs.writeFileSync(path.join(unrelated,'fixture.txt'),'unrelated orphan');
  const workspace=Object.assign(Object.create(Workspace.prototype),{store,verificationInFlight:new Set(['cand-busy'])});
  await workspace.sweepMaterializedOrphans();
  assert.ok(!fs.existsSync(crashed), 'the exact recorded directory is removed after the restart');
  assert.deepEqual([record('cand-crash').state, record('cand-crash').outcome], ['complete','removed']);
  assert.ok(fs.existsSync(stale), 'a changed recorded path must survive the composed orphan sweep');
  assert.deepEqual([record('cand-stale').state, record('cand-stale').outcome], ['complete','identity_changed']);
  assert.equal(record('cand-busy').state,'pending');
  assert.ok(fs.existsSync(busy), 'the generic sweep must not remove work skipped by record cleanup as busy');
  assert.ok(!fs.existsSync(unrelated), 'the generic pass still removes an unrelated owned orphan');
  workspace.verificationInFlight.clear();
  await workspace.sweepMaterializedOrphans();
  assert.ok(!fs.existsSync(busy), 'the exact busy candidate goes once record cleanup can check it');
  assert.deepEqual([record('cand-busy').state, record('cand-busy').outcome], ['complete','removed']);
  assert.ok(fs.existsSync(stale), 'a later sweep respects the same completed refusal');
  fs.mkdirSync(crashed,{mode:0o700});
  fs.writeFileSync(path.join(crashed,'replacement.txt'),'unrelated newer directory');
  await workspace.sweepMaterializedOrphans();
  assert.ok(fs.existsSync(crashed), 'the old removed tombstone does not authorize deleting a replacement directory');
  assert.deepEqual(complete(), { removed: 0, absent: 0, identity_changed: 0, pending: [] }, 'a completed record is never replayed');
  // A record whose directory another cleanup already took completes as absent.
  const gone = finishedWithCandidate('cand-gone');
  assert.equal(store.deleteJob('cand-gone', owner).deleted, true);
  fs.rmSync(gone, { recursive: true, force: true });
  assert.equal(complete({ requestId: 'cand-gone' }).absent, 1);
  assert.equal(record('cand-gone').outcome, 'absent');
  // A replayed delete writes no second record.
  assert.equal(store.deleteJob('cand-crash', owner).replayed, true);
  assert.equal(store.db.prepare("SELECT count(*) n FROM job_deleted_candidates WHERE request_id='cand-crash'").get().n, 1);
  store.db.close(); store = null;

  // Migration 89 -> 90 takes the sealed pre-upgrade copy, then creates the table.
  const legacy = new DatabaseSync(file);
  legacy.exec('DROP TABLE job_deleted_candidates; PRAGMA user_version=89;');
  legacy.close();
  const witness = fs.mkdtempSync(path.join(home, 'witness-')), config = fs.mkdtempSync(path.join(home, 'config-'));
  store = new Store(file, { upgradeSnapshot: { witnessDir: witness, configDir: config } });
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 90);
  assert.ok(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='job_deleted_candidates'").get(), 'the migration creates the record table');
  assert.ok(fs.readdirSync(home).some(name => /^bridge\.db\.pre-v89-\d{8}T\d{6}Z(?:-\d+)?\.bak$/.test(name)), 'the upgrade kept a pre-upgrade copy of schema 89');
  console.log('PASS durable candidate cleanup: exact and unrelated removed, changed/busy/replacement retained by the composed sweep, schema 90 index reopens, and pre-upgrade copy kept');
} finally {
  store?.db.close();
  fs.rmSync(home, { recursive: true, force: true });
}
