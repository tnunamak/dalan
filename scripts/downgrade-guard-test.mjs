#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dropReturningPollObjects } from '../src/test-support/pre-worker-fixture.mjs';
import { spawnSync } from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {recoverService,snapshotMarker} from '../src/service-update.mjs';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-bridge-downgrade-'));
const snapshot = file => {
  const db = new DatabaseSync(file);
  try {
    return {
      version: db.prepare('PRAGMA user_version').get().user_version,
      schema: db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all(),
      assignments: db.prepare('SELECT * FROM assignments ORDER BY request_id').all(),
      claims: db.prepare('SELECT * FROM claims ORDER BY request_id').all(),
      events: db.prepare('SELECT * FROM lifecycle_events ORDER BY id').all(),
      marker: db.prepare('SELECT value FROM future_marker').all(),
    };
  } finally { db.close(); }
};
const makeFutureDb = file => {
  const store = new Store(file);
  const assignment = { schema_version: 1, request_id: 'req_future', brief: 'future schema fixture', inputs: [], expected_output: 'report', execution_scope: 'read-only' };
  store.submit(assignment, { mode: 'none' }, null, 'owner');
  store.claim(assignment.request_id, 'dot', 'owner', 6);
  store.db.exec("CREATE TABLE future_marker(value TEXT NOT NULL); INSERT INTO future_marker VALUES('preserve'); PRAGMA user_version=93;");
  store.db.close();
};

try {
  const file = path.join(root, 'bridge.db');
  makeFutureDb(file);
  const before = snapshot(file);
  assert.equal(before.version, 93);
  assert.equal(before.claims[0].request_id, 'req_future');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.local/share/dot-bridge'),{recursive:true,mode:0o700});
  fs.mkdirSync(path.join(home, '.config/dot-bridge'), { recursive: true });
  fs.copyFileSync(file, path.join(home, '.local/share/dot-bridge/bridge.db'));
  const server = spawnSync(process.execPath, ['src/server.mjs'], {
    cwd: path.resolve(new URL('..', import.meta.url).pathname),
    env: { ...process.env, HOME: home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_PORT: '0' },
    encoding: 'utf8', timeout: 5000,
  });
  const output = `${server.stdout}\n${server.stderr}`;
  assert.ifError(server.error);
  assert.equal(server.signal, null, 'refusal must complete without a timeout or signal');
  assert.equal(server.status, 1, 'server must refuse startup for a future schema');
  assert.match(output, /schema version 93.*supported version 92/);
  assert.match(output, /install the Dalan version that upgraded this database, or a newer one|dalan restore --list/);
  assert.doesNotMatch(output, /MCP listening|admin socket/);
  assert.deepEqual(snapshot(path.join(home, '.local/share/dot-bridge/bridge.db')), before, 'startup must not alter schema, claims, lifecycle history, or version');
  assert.throws(() => new Store(file), /schema version 93.*supported version 92/);
  assert.deepEqual(snapshot(file), before, 'refusal must leave future database contents unchanged');

  const unknown = path.join(root, 'unknown-schema.db');
  const unknownDb = new DatabaseSync(unknown);
  unknownDb.exec('CREATE TABLE future_only(value TEXT); INSERT INTO future_only VALUES(\'intact\'); PRAGMA user_version=99;');
  unknownDb.close();
  assert.throws(() => new Store(unknown), /schema version 99.*supported version 92.*Do not reset user_version/);
  const unknownAfter = new DatabaseSync(unknown);
  assert.equal(unknownAfter.prepare('PRAGMA user_version').get().user_version, 99);
  assert.equal(unknownAfter.prepare('SELECT value FROM future_only').get().value, 'intact');
  assert.equal(unknownAfter.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='assignments'").get().n, 0, 'guard must run before bootstrap DDL');
  assert.throws(() => Store.prototype.migrate.call({ db: unknownAfter, transaction: fn => fn() }), /schema version 99.*supported version 92/);
  unknownAfter.close();

  // Draft builds may have installed any subset of schema 60 before recording its version.
  for (const objects of ['none', 'tables', 'tables-and-triggers']) for (const column of [false, true]) {
    const file59 = path.join(root, `draft-59-${objects}-${column}.db`);
    const draft = new Store(file59);
    const names = ['destination_approvals', 'destination_blocks', 'destination_approvals_immutable', 'destination_approvals_no_delete'];
    const ddl = names.map(name => draft.db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(name).sql);
    draft.db.exec('DROP TRIGGER IF EXISTS w1_assignments_service_sequence_forward; DROP TABLE policy_work_orders; DROP TABLE destination_approvals; DROP TABLE destination_blocks; ALTER TABLE claims DROP COLUMN destination_revision; PRAGMA user_version=59;');
    if (objects !== 'none') draft.db.exec(ddl.slice(0, objects === 'tables' ? 2 : 4).join(';') + ';');
    if (column) draft.db.exec('ALTER TABLE claims ADD COLUMN destination_revision TEXT;');
    const id = 'req_draft_59';
    draft.db.prepare("INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,created_at) VALUES(?,?,?,'','',?)")
      .run(id, '{}', 'draft-fixture', new Date().toISOString());
    if (objects !== 'none') {
      draft.db.prepare('INSERT INTO destination_approvals VALUES(?,?,?,?,?)').run(id, 'draft-revision', '{}', '{}', 'draft-time');
      draft.db.prepare('INSERT INTO destination_blocks VALUES(?,?)').run(id, '{"draft":true}');
    }
    assert.equal(draft.db.prepare('PRAGMA user_version').get().user_version, 59);
    draft.db.close();
    const migrated = new Store(file59);
    try {
      assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version,92);
      assert.equal(migrated.db.prepare("SELECT count(*) n FROM pragma_table_info('claims') WHERE name='destination_revision'").get().n, 1);
      for (const name of names) assert.ok(migrated.db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name));
      assert.equal(migrated.db.prepare('SELECT payload_hash FROM assignments WHERE request_id=?').get(id).payload_hash, 'draft-fixture');
      if (objects !== 'none') {
        assert.equal(migrated.db.prepare('SELECT revision FROM destination_approvals WHERE request_id=?').get(id).revision, 'draft-revision');
        assert.equal(migrated.db.prepare('SELECT body FROM destination_blocks WHERE request_id=?').get(id).body, '{"draft":true}');
        assert.throws(() => migrated.db.prepare('UPDATE destination_approvals SET revision=? WHERE request_id=?').run('changed', id), /immutable/);
        assert.throws(() => migrated.db.prepare('DELETE FROM destination_approvals WHERE request_id=?').run(id), /immutable/);
      }
    } finally { migrated.db.close(); }
    const again = new Store(file59);
    assert.equal(again.db.prepare('PRAGMA user_version').get().user_version,92);
    again.db.close();
  }

  // Schema 61 adds claims.connection_id. A build that added the column but died before recording the version must migrate too,
  // and a grant made before the column existed keeps NULL: the connection is never inferred.
  for (const column of [false, true]) {
    const file60 = path.join(root, `v60-${column}.db`);
    const old = new Store(file60);
    const id = 'req_v60';
    old.submit({ schema_version: 1, request_id: id, brief: 'v60 fixture', inputs: [], expected_output: 'report', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
    old.claim(id, 'dot', 'owner', 6);
    dropReturningPollObjects(old.db);old.db.exec('DROP TRIGGER IF EXISTS w1_assignments_service_sequence_forward; DROP TABLE policy_work_orders; ALTER TABLE claims DROP COLUMN connection_id; PRAGMA user_version=60;');
    if (column) old.db.exec('ALTER TABLE claims ADD COLUMN connection_id TEXT;');
    old.db.close();
    const migrated61 = new Store(file60);
    try {
      assert.equal(migrated61.db.prepare('PRAGMA user_version').get().user_version,92);
      assert.equal(migrated61.db.prepare("SELECT count(*) n FROM pragma_table_info('claims') WHERE name='connection_id'").get().n, 1);
      assert.equal(migrated61.db.prepare('SELECT connection_id FROM claims WHERE request_id=?').get(id).connection_id, null);
    } finally { migrated61.db.close(); }
  }

  const current = path.join(root, 'current.db');
  const store = new Store(current);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,92);
  store.db.close();
  const reopened = new Store(current);
  assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version,92);
  reopened.db.close();
  {
    // Optional exact previous source is supplied by the offline qualification runner.
    // The ordinary suite never fetches code or changes an installed service.
    const previousRoot=process.env.DALAN_TEST_PREVIOUS_STORE_ROOT?path.resolve(process.env.DALAN_TEST_PREVIOUS_STORE_ROOT):null;
    const PreviousStore=previousRoot?(await import(pathToFileURL(path.join(previousRoot,'src/store.mjs')).href)).Store:null;
    const rollbackHome=path.join(root,'isolated-rollback-home');
    const state=path.join(rollbackHome,'.local/share/dot-bridge');
    fs.mkdirSync(state,{recursive:true,mode:0o700});
    fs.mkdirSync(path.join(rollbackHome,'.config'),{recursive:true});
    const database=path.join(state,'bridge.db');
    const old=PreviousStore?new PreviousStore(database):new Store(database);
    const originalJob={schema_version:1,request_id:'rollback_original_work',brief:'Inert original fixture',
      inputs:[],expected_output:'One result',execution_scope:'read-only'};
    const original=old.submit(originalJob,{mode:'none'},null,'original fixture owner',false,null,
      'normal',null,originalJob,null,undefined,null,'none',null,null,'original command');
    const grant=old.claim(originalJob.request_id,'old host');
    const durable=old.finish(originalJob.request_id,grant.claim_id,'completed','Old summary','Old report preserved.');
    if(!PreviousStore){
      // Construct a historical fixture only, before snapshot/upgrade. The restore
      // path itself never downgrades a live/new database by modifying its pragma.
      old.db.exec('DROP TABLE local_attachment_receipts; DROP TABLE local_attachment_bindings; PRAGMA user_version=75;');
    }
    assert.equal(old.db.prepare('PRAGMA user_version').get().user_version,75);
    const reportBefore=old.db.prepare('SELECT * FROM reports WHERE request_id=?').get(originalJob.request_id);
    const submitBefore=old.db.prepare('SELECT receipt FROM owner_submit_commands WHERE request_id=?').get(originalJob.request_id);
    old.db.close();
    const folder=path.join(rollbackHome,'update-backup','snapshot');
    // The updater makes its backup folder private (privateDir); a refused rollback only keeps a private fallback.
    fs.mkdirSync(path.dirname(folder),{mode:0o700});
    fs.mkdirSync(folder,{recursive:true});
    for(const name of ['.config','.local'])fs.cpSync(path.join(rollbackHome,name),path.join(folder,name),{recursive:true});
    fs.writeFileSync(path.join(folder, '.snapshot-complete.json'), JSON.stringify(snapshotMarker(folder, {'.config':true,'.local':true})));
    const oldBytes=fs.readFileSync(database);
    const candidate=new Store(database);
    assert.equal(candidate.db.prepare('PRAGMA user_version').get().user_version,92);
    assert.deepEqual(candidate.db.prepare('SELECT * FROM reports WHERE request_id=?').get(originalJob.request_id),reportBefore);
    assert.deepEqual(candidate.db.prepare('SELECT receipt FROM owner_submit_commands WHERE request_id=?').get(originalJob.request_id),submitBefore);
    const retry=candidate.submit(originalJob,{mode:'none'},null,'original fixture owner',false,null,
      'normal',null,originalJob,null,undefined,null,'none',null,null,'original command');
    assert.deepEqual(retry,{...original,duplicate:true});
    // The candidate has migrated but holds no new work yet: this is the state a failed update rolls back from.
    candidate.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const migratedOnly=fs.readFileSync(database);
    const newer={...originalJob,request_id:'rollback_candidate_work'};
    candidate.submit(newer,{mode:'none'},null,'candidate fixture owner',false,null,'normal',null,newer,null,
      undefined,null,'none',null,null,'candidate command',null,null,null,null,null,null,null,undefined,
      {id:'sg_'+ 'r'.repeat(24)});
    const thisRun=candidate.claim(newer.request_id,'candidate host');
    const candidateResult=candidate.finish(newer.request_id,thisRun.claim_id,'completed','New summary','New report retained separately.');
    candidate.db.close();

    const candidateBytes=fs.readFileSync(database);
    if(PreviousStore) {
      assert.throws(()=>new PreviousStore(database),/schema version 92.*supported version 75.*Do not reset/);
      assert.deepEqual(fs.readFileSync(database),candidateBytes,'prior executable must not modify the upgraded database');
    }
    const archiveRoot=path.join(root,'candidate-evidence');
    fs.cpSync(path.join(rollbackHome,'.local'),archiveRoot,{recursive:true});
    const oldRepo=previousRoot??path.join(root,'fixture-old-package');
    if(!previousRoot)fs.mkdirSync(oldRepo);
    fs.symlinkSync(path.resolve(import.meta.dirname,'..'),path.join(rollbackHome,'current'));
    const oldReceipt={home:rollbackHome,schema_version:1,unit:'fixture-old',platform:'darwin'};
    const writeJournal=()=>fs.writeFileSync(path.join(rollbackHome,'update-transaction.json'),JSON.stringify({
      phase:'switched',home:rollbackHome,oldReceipt,oldRepo,oldVersion:'0.9.0',snapshot:folder,
      candidate:path.resolve(import.meta.dirname,'..'),
      unitFile:null,oldUnit:null,oldCatalogs:{},
    }),{mode:0o600});
    writeJournal();
    // Work made after the saved copy blocks the rollback (e34d7ed1): the data is not replaced and the candidate history stays.
    const keptSnapshot=path.join(root,'kept-snapshot');
    fs.cpSync(folder,keptSnapshot,{recursive:true});
    // Since a4ce73f9 the refusal does not throw: the service stays on the new release and reports why it rolled forward.
    const refused=recoverService({home:rollbackHome});
    assert.equal(refused.outcome,'rolled_forward');
    assert.equal(refused.code,'rollback_past_new_commit');
    assert.deepEqual(fs.readFileSync(database),candidateBytes,'a refused rollback must leave the live database untouched');
    assert.equal(fs.existsSync(path.join(rollbackHome,'update-transaction.json')),false,'a refused rollback closes the journal');
    // The refusal closes the journal and snapshot; put the saved copy back to continue with the migrated-only state.
    fs.rmSync(folder,{recursive:true,force:true});
    fs.cpSync(keptSnapshot,folder,{recursive:true});
    fs.writeFileSync(database,migratedOnly);
    writeJournal();
    assert.deepEqual(recoverService({home:rollbackHome}),{outcome:'recovered'});
    assert.equal(fs.realpathSync(path.join(rollbackHome,'current')),fs.realpathSync(oldRepo));
    assert.deepEqual(fs.readFileSync(database),oldBytes,'restore must recover the actual pre-upgrade file bytes');
    const recovered=PreviousStore?new PreviousStore(database):null;
    const restored=recovered?.db??new DatabaseSync(database,{readOnly:true});
    try {
      assert.equal(restored.prepare('PRAGMA user_version').get().user_version,75);
      assert.deepEqual(restored.prepare('SELECT * FROM reports WHERE request_id=?').get(originalJob.request_id),reportBefore);
      assert.deepEqual(restored.prepare('SELECT receipt FROM owner_submit_commands WHERE request_id=?').get(originalJob.request_id),submitBefore);
      assert.equal(restored.prepare('SELECT receipt_id FROM reports WHERE request_id=?').get(originalJob.request_id).receipt_id,durable.receipt_id);
      assert.equal(restored.prepare('SELECT 1 FROM assignments WHERE request_id=?').get(newer.request_id),undefined);
    } finally { restored.close(); }
    const archived=new Store(path.join(archiveRoot,'share/dot-bridge/bridge.db'));
    try {
      const history=archived.subagentHistory('sg_'+ 'r'.repeat(24),'candidate fixture owner');
      assert.equal(history.work[0].report.receipt_id,candidateResult.receipt_id);
    } finally { archived.db.close(); }
    console.log('PASS disposable rollback restores old code and byte-identical pre-upgrade receipts; candidate history remains separately readable'+
      (PreviousStore?' (actual earlier executable checked)':' (earlier executable optional; storage fixture checked)'));
  }
  console.log('PASS future schema refusal preserves data before startup recovery; unknown identity gets version guidance; current schema reopens');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
