import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrateJobDeletion, removeJobBytesInTransaction, unlinkTombstonedFiles } from '../src/job-delete.mjs';

const root = '/disposable-fixture/artifacts', id = 'art_fixture0001', file = path.join(root,id);
const stageName='.stage-'+id+'-12345678';
const linuxOnly={skip:process.platform!=='linux' && 'descriptor-relative cleanup requires Linux'};
const error = code => Object.assign(new Error('fixture observation error'), {code});
function fixture(t, {record=true, registerLegacy=false}={}) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  migrateJobDeletion(db);
  db.exec(`CREATE TABLE artifacts(id TEXT,request_id TEXT,path TEXT);
    CREATE TABLE reports(request_id TEXT,summary TEXT,result TEXT,workspace_evidence TEXT,receipt_id TEXT,late INTEGER);
    CREATE TABLE notifications(request_id TEXT,body TEXT,argv TEXT);
    CREATE TABLE late_evidence(request_id TEXT);
    CREATE TABLE integration_candidates(request_id TEXT,patch BLOB);
    CREATE TABLE delegated_results(request_id TEXT,fields TEXT,report_id TEXT);
    CREATE TABLE delegated_result_receipts(request_id TEXT,body TEXT);
    CREATE TABLE delegated_result_obligations(request_id TEXT,kind TEXT,receipt TEXT);
    CREATE TABLE delegated_verification_attempts(request_id TEXT);`);
  let rootIno=1n, generation=2n, fault=null, rootFault=null, syncFault=null;
  const calls=[];
  const dir = () => ({dev:1n,ino:rootIno,birthtimeNs:6n,uid:BigInt(process.getuid()),mode:0o40700n,isDirectory:()=>true});
  const io = {
    realpathSync: p=>{ if(p!==root) throw error('ENOENT'); if(rootFault)throw error(rootFault); return root; },
    openSync: p=>{ assert.equal(p,root); return 5; },
    closeSync: ()=>{},
    fstatSync: ()=>dir(),
    lstatSync: p=>{
      if(p===root || p==='/proc/self/fd/5/.') return dir();
      assert.ok([file,'/proc/self/fd/5/'+id,'/proc/self/fd/5/'+stageName].includes(p),p);
      if(fault) throw error(fault);
      if(generation===null) throw error('ENOENT');
      return {dev:1n,ino:generation,size:3n,mtimeNs:3n,ctimeNs:4n,birthtimeNs:5n,nlink:1n,isFile:()=>true};
    },
    unlinkSync: p=>{calls.push(['unlink',p]);generation=null;},
    fsyncSync: fd=>{calls.push(['sync',fd]);if(syncFault)throw error(syncFault);},
  };
  db.prepare('INSERT INTO artifacts VALUES(?,?,?)').run(id,'job',file);
  const commit = ()=>{
    db.exec('BEGIN IMMEDIATE');
    try {removeJobBytesInTransaction(db,'job',{root,io});db.exec('COMMIT');}
    catch(e){db.exec('ROLLBACK');throw e;}
  };
  if(record)commit();
  if(registerLegacy) {
    db.prepare('DELETE FROM artifacts WHERE id=?').run(id);
    db.prepare('INSERT INTO job_deleted_artifacts(artifact_id,request_id,path) VALUES(?,?,?)').run(id,'job',file);
  }
  const retry=()=>unlinkTombstonedFiles(db,{root,io,rm:()=>{calls.push(['legacy unlink']);generation=null;},sync:()=>{if(syncFault)throw error(syncFault);}});
  const pending=()=>db.prepare('SELECT path FROM job_deleted_artifacts WHERE artifact_id=?').get(id)?.path;
  return {db,io,calls,retry,pending,commit,generation:n=>{generation=n;},rootIno:n=>{rootIno=n;},fault:s=>{fault=s;},rootFault:s=>{rootFault=s;},index:()=>db.prepare('INSERT INTO artifacts VALUES(?,?,?)').run(id,'new-job',file),syncFault:s=>{syncFault=s;}};
}

test('a new file tombstone binds its generation and persists until the pinned directory syncs', linuxOnly, t=>{
  const f=fixture(t);
  f.syncFault('EIO');
  assert.equal(f.retry().failed.length,1);
  assert.equal(f.pending(),file);
  assert.deepEqual(f.calls,[['unlink','/proc/self/fd/5/'+id],['sync',5]]);
  f.syncFault(null);
  assert.equal(f.retry().removed,1);
  assert.equal(f.pending(),null);
  assert.deepEqual(f.calls,[['unlink','/proc/self/fd/5/'+id],['sync',5],['sync',5]]);
});

test('legacy and changed generations stay pending without unlink or sync', linuxOnly, t=>{
  for(const change of ['legacy','file','root']) {
    const f=fixture(t,{record:change!=='legacy',registerLegacy:change==='legacy'});
    if(change==='file')f.generation(17n);
    if(change==='root')f.rootIno(18n);
    assert.deepEqual(f.retry().refused,[file]);
    assert.equal(f.pending(),file);
    assert.deepEqual(f.calls,[]);
  }
});

test('unknown observation is not absence, including before the record captures custody', linuxOnly, t=>{
  const f=fixture(t);
  for(const code of ['EMFILE','ENFILE','ENOMEM','EIO','ESTALE','ENOTDIR']) {
    f.fault(code);
    assert.equal(f.retry().failed[0]?.code,code);
    assert.equal(f.pending(),file);
  }
  assert.deepEqual(f.calls,[]);
  const unknown=fixture(t,{record:false});
  unknown.fault('EMFILE');unknown.commit();unknown.fault(null);
  assert.deepEqual(unknown.retry().refused,[file]);
  assert.equal(unknown.pending(),file);
  assert.deepEqual(unknown.calls,[]);
});

test('proven absence under the recorded root still requires durability before acknowledgment', linuxOnly, t=>{
  const f=fixture(t,{record:false});
  f.generation(null);f.commit();
  assert.equal(f.retry().removed,1);
  assert.deepEqual(f.calls,[['sync',5]]);
  assert.equal(f.pending(),null);
});

test('a missing root or a live index leaves the tombstone pending and does not call unlink', linuxOnly, t=>{
  const f=fixture(t);
  f.rootFault('ENOENT');
  assert.equal(f.retry().failed[0]?.code,'ENOENT');
  assert.equal(f.pending(),file);
  f.rootFault(null);f.index();
  assert.deepEqual(f.retry().refused,[file]);
  assert.equal(f.pending(),file);
  assert.deepEqual(f.calls,[]);
});

test('generic cleanup retains tombstone custody by exact id or held path', linuxOnly, async t=>{
  const f=fixture(t,{record:false,registerLegacy:true});
  const {pendingArtifactDeletion}=await import('../src/job-delete.mjs');
  const protectedBy=pendingArtifactDeletion(f.db);
  assert.ok(protectedBy.get(id,file));
  assert.ok(protectedBy.get('art_other0001',file));
  assert.ok(protectedBy.get(id,path.join(root,'art_other0001')));
  assert.equal(protectedBy.get('art_other0001',path.join(root,'art_other0001')),undefined);
  assert.deepEqual(f.calls,[]);
});

test('generic cleanup requires its original anchored generation, including after restart', linuxOnly, async t=>{
  const f=fixture(t,{record:false});
  const {observeArtifactCleanup, retireArtifactGeneration}=await import('../src/job-delete.mjs');
  const old=observeArtifactCleanup(root,id,file,f.io);
  assert.ok(old?.generation);
  assert.equal(retireArtifactGeneration(root,id,file,'1:2:3:3:4',f.io),false,'legacy unpinned tuple is not upgraded');
  f.generation(17n);
  assert.equal(retireArtifactGeneration(root,id,file,old.generation,f.io),false);
  assert.deepEqual(f.calls,[]);
  f.generation(2n);
  f.rootIno(18n);
  assert.equal(retireArtifactGeneration(root,id,file,old.generation,f.io),false);
  f.rootIno(1n);
  f.fault('EIO');
  assert.throws(()=>retireArtifactGeneration(root,id,file,old.generation,f.io),{code:'EIO'});
  assert.deepEqual(f.calls,[]);
  f.fault(null);
  assert.equal(retireArtifactGeneration(root,id,file,old.generation,f.io),true);
  assert.deepEqual(f.calls,[['unlink','/proc/self/fd/5/'+id],['sync',5]]);
});


test('staging retirement checks age, regular generation and descriptor identity without touching storage', linuxOnly, async t=>{
  const f=fixture(t,{record:false});
  const {retireAgedArtifactStage}=await import('../src/job-delete.mjs');
  assert.equal(retireAgedArtifactStage(root,stageName,2n,f.io),false);
  const io={...f.io,lstatSync:p=>{const value=f.io.lstatSync(p);return p.endsWith(stageName)?{...value,nlink:2n}:value;}};
  assert.throws(()=>retireAgedArtifactStage(root,stageName,3n,io),{code:'artifact_cleanup_identity_unverified'});
  assert.deepEqual(f.calls,[]);
  assert.equal(retireAgedArtifactStage(root,stageName,3n,f.io),true);
  assert.deepEqual(f.calls,[['unlink','/proc/self/fd/5/'+stageName],['sync',5]]);
});
