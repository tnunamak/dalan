import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../store.mjs';
import {fullSnapshot} from './full-snapshot.mjs';

test('worker rewake observations do not belong to any work snapshot',()=>{
  const store=new Store(':memory:',{now:()=>1000});
  try {
    const id='fixture_snapshot_job';
    store.submit({schema_version:1,request_id:id,brief:'inert',inputs:[],expected_output:'one report',execution_scope:'read-only'},
      {mode:'none'},null,'fixture-owner');
    const before=fullSnapshot(store.db,id);
    store.recordOrdinaryRewakeCapacity({worker:'dot',subject:'inert',connectionId:'fixture',freeLanes:2,accepting:true});
    assert.equal(store.db.prepare('SELECT count(*) n FROM ordinary_rewake_capacity').get().n,1);
    assert.deepEqual(fullSnapshot(store.db,id),before);
    store.db.exec('CREATE TABLE unknown_fixture_scope(id INTEGER PRIMARY KEY)');
    assert.throws(()=>fullSnapshot(store.db,id),/cannot scope table unknown_fixture_scope/);
  } finally { store.db.close(); }
});

test('work snapshots track only attributable artifact retirements and stage owners',()=>{
  const store=new Store(':memory:',{now:()=>1000}),db=store.db;
  try {
    const own='fixture_snapshot_own',peer='fixture_snapshot_peer';
    for(const id of [own,peer])store.submit({
      schema_version:1,request_id:id,brief:'inert artifact metadata',inputs:[],
      expected_output:'one report',execution_scope:'read-only',
    },{mode:'none'},null,'fixture-owner');

    const live=db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sealed,created_at)
      VALUES(?,?,?,'upload',?,4,0,?)`);
    live.run('art_fixture_own',own,'fixture-claim','/fixture/owned',store.stamp());
    live.run('art_fixture_peer',peer,'fixture-claim','/fixture/peer',store.stamp());
    const stage=db.prepare('INSERT INTO workspace_upload_stage_owners VALUES(?,?)');
    stage.run('art_fixture_own','fixture-principal');
    stage.run('art_fixture_peer','fixture-peer-principal');

    const retire=db.prepare('INSERT INTO workspace_artifact_retirements VALUES(?,?,?)');
    const charged=db.prepare('INSERT INTO workspace_upload_retirement_charges VALUES(?,?,?,?,?,?)');
    const orphan=db.prepare('INSERT INTO workspace_orphan_retirement_charges VALUES(?,?,?,?)');
    const tracked=['art_fixture_own','/fixture/owned','tracked'];
    const mismatch=['art_fixture_own','/fixture/foreign-path','wrong-path'];
    const ambiguous=['art_fixture_own','/fixture/owned','conflicting'];
    const retired=['art_fixture_removed','/fixture/retired','own-generation'];
    const successor=['art_fixture_removed','/fixture/retired','peer-generation'];
    const unknown=['art_fixture_orphan','/fixture/unattributed','orphaned'];
    for(const args of [tracked,mismatch,ambiguous,retired,successor,unknown])retire.run(...args);
    charged.run(...retired,own,'fixture-principal',4);
    charged.run(...successor,peer,'fixture-peer-principal',4);
    charged.run(...ambiguous,peer,'fixture-peer-principal',4);
    orphan.run(...tracked,4);
    orphan.run(...unknown,4);

    const before=fullSnapshot(db,own);
    const identities=snapshot=>snapshot.workspace_artifact_retirements.map(r=>r.file_identity).sort();
    assert.deepEqual(identities(before),['conflicting','own-generation','tracked'],
      'include durable generations without a live row and inconsistent rows with a known job binding');
    assert.deepEqual(identities(fullSnapshot(db,peer)),['conflicting','peer-generation']);
    assert.deepEqual(before.workspace_orphan_retirement_charges.map(r=>r.file_identity),['tracked']);
    assert.deepEqual(before.workspace_upload_stage_owners.map(r=>r.artifact_id),['art_fixture_own']);
    assert.deepEqual(before.workspace_upload_retirement_charges.map(r=>r.file_identity),['own-generation']);

    db.prepare('UPDATE workspace_upload_stage_owners SET principal=? WHERE artifact_id=?').run('changed-peer','art_fixture_peer');
    db.prepare("UPDATE workspace_upload_retirement_charges SET byte_charge=5 WHERE file_identity='peer-generation'").run();
    db.prepare("UPDATE workspace_orphan_retirement_charges SET byte_charge=5 WHERE file_identity='orphaned'").run();
    assert.deepEqual(fullSnapshot(db,own),before,'another job or unattributed maintenance cannot change the snapshot');
    db.prepare("UPDATE workspace_orphan_retirement_charges SET byte_charge=5 WHERE file_identity='tracked'").run();
    assert.notDeepEqual(fullSnapshot(db,own),before,'a known orphan charge for the same job must not disappear');
    db.prepare("DELETE FROM workspace_artifact_retirements WHERE file_identity='own-generation'").run();
    assert.ok(!identities(fullSnapshot(db,own)).includes('own-generation'),'removing a known retirement is observable');
  } finally { store.db.close(); }
});
