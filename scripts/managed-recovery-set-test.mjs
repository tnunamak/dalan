import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { acquireUpdateLock } from '../src/service-update-lock.mjs';
import { writeManagedSchemaHoldUnderLock } from '../src/managed-schema-fence.mjs';
import { recoveryStageBudget, restoreManagedRecoverySet, sealManagedRecoverySet } from '../src/managed-recovery-set.mjs';

const identifier='a'.repeat(32),oldGeneration='b'.repeat(64),candidate='c'.repeat(64);
const rid='d'.repeat(32);
const privateDir=p=>fs.mkdirSync(p,{mode:0o700});
const privateFile=(p,bytes)=>fs.writeFileSync(p,bytes,{mode:0o600,flag:'wx'});
const sql=(file,cmd)=>{
  privateFile(file,'');
  const db=new DatabaseSync(file);
  db.exec(cmd);
  return db;
};
const hash=b=>createHash('sha256').update(b).digest('hex');

function fixture(t,{body=Buffer.from('retained fixture body'),fenced=true}={}){
  const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'dalan-recovery-set-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  // Dalan's check workspace is private tmpfs. Substitute only the filesystem
  // type observation for this fixture; keep actual byte/inode counters and I/O.
  const statfs=fs.statfsSync;
  t.mock.method(fs,'statfsSync',(file,options)=>{
    const v=statfs(file,options);
    if(!options?.bigint&&(file===base||file.startsWith(base+path.sep)))return {...v,type:0xef53};
    return v;
  });
  const dirs=Object.fromEntries(['home','source','custody','restoreParent','independent'].map(n=>[n,path.join(base,n)]));
  for(const d of Object.values(dirs))privateDir(d);
  const {home,source,independent}=dirs;
  for(const d of ['data','config','state','artifacts','data/receipts','data/artifact-index','data/bridge.db.secrets'])privateDir(path.join(source,d));
  const ownerKeyFile=path.join(independent,'key');
  privateFile(ownerKeyFile,randomBytes(32));
  privateFile(path.join(source,'data/bridge.db.secrets/storage.key'),randomBytes(32));
  const configs={
    'operator.key':'private-fixture-text', 'as.json':'{"fixture":"builtin"}',
    'as-jwks.json':'{"generation":"fixture-v1"}','as-cookie-keys.json':'{}','as-storage.key':randomBytes(32),
  };
  for(const [name,data] of Object.entries(configs))privateFile(path.join(source,'config',name),data);
  privateFile(path.join(source,'data/receipts','receipt.json'),'{"result":"owned fixture"}');
  privateFile(path.join(source,'data/artifact-index','artifact.json'),'{"association":"art_fixtureone"}');
  const artifact=path.join(source,'artifacts','art_fixtureone');
  privateFile(artifact,body);
  const db=sql(path.join(source,'data','bridge.db'),"PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=90; CREATE TABLE jobs(id TEXT, body BLOB); CREATE TABLE artifacts(path TEXT, size INTEGER, sha256 TEXT, sealed INTEGER);");
  // Keep committed WAL frames present, then leave source idle for the capture.
  db.prepare('INSERT INTO jobs VALUES(?,zeroblob(?))').run('historical-wal',2*1024*1024);
  db.prepare('INSERT INTO artifacts VALUES(?,?,?,1)').run(artifact,body.length,hash(body));
  t.after(()=>db.close());
  sql(path.join(source,'config','as.sqlite'),"CREATE TABLE generations(id TEXT); INSERT INTO generations VALUES('fixture-issuer-v1');").close();
  sql(path.join(source,'data','delivery-acks.db'),"CREATE TABLE acks(id TEXT); INSERT INTO acks VALUES('fixture-positive-ack');").close();
  const lock=fenced?acquireUpdateLock(home):null;if(lock)t.after(lock);
  let sequence=0;
  const advance=phase=>writeManagedSchemaHoldUnderLock(home,{V:1,id:identifier,oldGeneration,candidate,sequence:++sequence,phase},lock);
  if(fenced)for(const phase of ['freeze-requested','draining','frozen','capture'])advance(phase);
  return {opts:{...dirs,ownerKeyFile,lock},advance,db,artifact,base};
}
function seal(x){return sealManagedRecoverySet(x.opts);}
function restore(x,s,over={}){return restoreManagedRecoverySet({...x.opts,restoreId:rid,expectedManifestDigest:s.manifestDigest,...over});}
function tree(dir){return fs.readdirSync(dir).sort();}
function secretFree(error,base){
  assert.equal(error.message.includes(base),false);
  assert.equal(error.message.includes('private-fixture-text'),false);
  assert.equal('cause' in error,false);
  return true;
}

test('sealed WAL, issuer, protected ACK, receipts, index and body survive isolated readback; no serving or delivery',t=>{
  const x=fixture(t);if(!x)return;
  const {source,custody,restoreParent,home}=x.opts;
  const s=seal(x);
  const files=tree(path.join(custody,identifier));
  assert.ok(files.length>10);
  assert.ok(files.every(n=>n.endsWith('.sealed')));
  const manifest=path.join(custody,identifier,'manifest.sealed');
  assert.equal(fs.statSync(manifest).mode&0o777,0o600);
  assert.ok(!fs.readFileSync(manifest).includes(Buffer.from('operator.key')));
  assert.ok(!fs.readFileSync(manifest).includes(Buffer.from(source)));
  const original=fs.readFileSync(manifest);
  assert.deepEqual(seal(x),{...s,reused:true});
  assert.deepEqual(fs.readFileSync(manifest),original);
  x.advance('sealed');
  const before=tree(home);
  assert.deepEqual(restore(x,s),{bundleId:identifier,restoreId:rid,manifestDigest:s.manifestDigest});
  assert.deepEqual(restore(x,s,{restoreId:'e'.repeat(32)}),{bundleId:identifier,restoreId:'e'.repeat(32),manifestDigest:s.manifestDigest});
  const out=path.join(restoreParent,rid);
  assert.deepEqual(tree(home),before);
  assert.deepEqual(fs.readFileSync(path.join(out,'data','bridge.db-wal')),fs.readFileSync(path.join(source,'data','bridge.db-wal')));
  assert.equal(fs.existsSync(path.join(out,'data','bridge.db-shm')),false);
  const store=new DatabaseSync(path.join(out,'data','bridge.db'),{readOnly:true});
  try {assert.equal(store.prepare('SELECT length(body) AS count FROM jobs WHERE id=?').get('historical-wal').count,2*1024*1024);}
  finally{store.close();}
  assert.deepEqual(fs.readFileSync(path.join(out,'artifacts','art_fixtureone')),fs.readFileSync(x.artifact));
  assert.deepEqual(fs.readFileSync(path.join(out,'data/receipts/receipt.json')),fs.readFileSync(path.join(source,'data/receipts/receipt.json')));
  assert.deepEqual(fs.readFileSync(path.join(out,'data/artifact-index/artifact.json')),fs.readFileSync(path.join(source,'data/artifact-index/artifact.json')));
  for(const [db,query,value] of [
    ['config/as.sqlite','SELECT id FROM generations','fixture-issuer-v1'],['data/delivery-acks.db','SELECT id FROM acks','fixture-positive-ack'],
  ]){
    const v=new DatabaseSync(path.join(out,db),{readOnly:true});
    try{assert.equal(v.prepare(query).get().id,value);}finally{v.close();}
  }
  assert.throws(()=>restore(x,s),{code:'recovery_set_stale'});
});
test('wrong owner key, stale expected digest, a partial set and truncation never publish an isolated generation or reveal paths',t=>{
  const x=fixture(t);if(!x)return;
  const s=seal(x);x.advance('sealed');
  const {custody,restoreParent,ownerKeyFile}=x.opts;
  const other=path.join(path.dirname(ownerKeyFile),'other');
  privateFile(other,randomBytes(32));
  assert.throws(()=>restore(x,s,{ownerKeyFile:other}),e=>e.code==='recovery_set_key'&&secretFree(e,x.base));
  assert.throws(()=>restore(x,s,{expectedManifestDigest:'f'.repeat(64)}),{code:'recovery_set_stale'});
  const bundle=path.join(custody,identifier), file=path.join(bundle,tree(bundle).find(n=>n!=='manifest.sealed'));
  const moved=file+'.old';fs.renameSync(file,moved);
  assert.throws(()=>restore(x,s),{code:'recovery_set_invalid'});fs.renameSync(moved,file);
  fs.truncateSync(file,fs.statSync(file).size-1);
  assert.throws(()=>restore(x,s),e=>e.code==='recovery_set_invalid'&&secretFree(e,x.base));
  assert.deepEqual(tree(restoreParent),[]);
});
test('an exact lock and fence are required; override, symlink, hard link and unclassified input fail closed',t=>{
  const x=fixture(t);if(!x)return;
  const {source,custody}=x.opts;
  assert.throws(()=>sealManagedRecoverySet({...x.opts,lock:()=>{}}),{code:'update_lock_required'});
  const env=path.join(source,'config','env');privateFile(env,'DALAN_WORKSPACE_ROOT=/not-ours\n');
  assert.throws(()=>seal(x),{code:'recovery_set_roots'});fs.unlinkSync(env);
  const extra=path.join(source,'config','unclassified');privateFile(extra,'private-fixture-text');
  assert.throws(()=>seal(x),e=>e.code==='recovery_set_invalid'&&secretFree(e,x.base));fs.unlinkSync(extra);
  fs.symlinkSync(x.artifact,env);
  assert.throws(()=>seal(x),{code:'recovery_set_invalid'});fs.unlinkSync(env);
  fs.linkSync(x.artifact,env);
  assert.throws(()=>seal(x),{code:'recovery_set_invalid'});
  assert.deepEqual(tree(custody),[]);
});
test('same capture id never overwrites a published set after bytes change',t=>{
  const x=fixture(t);if(!x)return;
  const s=seal(x), bundle=path.join(x.opts.custody,s.bundleId,'manifest.sealed');
  const before=fs.readFileSync(bundle);
  fs.writeFileSync(x.artifact,'changed body');
  assert.throws(()=>seal(x),{code:'recovery_set_stale'});
  assert.deepEqual(fs.readFileSync(bundle),before);
});
test('stage budget accounts for framing, sidecars, per-file inode costs and no compression credit',()=>{
  const entries=[{type:'dir',path:'data'},{type:'file',path:'data/db-wal',size:200000},{type:'file',path:'data/db',size:1}];
  const e=recoveryStageBudget(entries,1125,true,4096n),r=recoveryStageBudget(entries,0,false,4096n);
  assert.ok(e.blocks>50n&&r.blocks>50n);
  assert.ok(e.inodes>=19n&&r.inodes>=20n);
});

test('volume byte or inode shortage refuses before staging; mid-write ENOSPC leaves no usable set',t=>{
  const x=fixture(t);
  const statfs=fs.statfsSync;
  for (const limits of [{bavail:0n},{ffree:0n,favail:0n}]){
    const override=t.mock.method(fs,'statfsSync',(file,options)=>{
      const st=statfs(file,options);
      return options?.bigint&&file===x.opts.custody?{...st,...limits}:st;
    });
    assert.throws(()=>seal(x),{code:'recovery_set_space'});
    assert.deepEqual(tree(x.opts.custody),[]);
    override.mock.restore();
  }
  const write=fs.writeSync;
  const simulate=t.mock.method(fs,'writeSync',(fd,buf,...other)=>{
    if(Buffer.isBuffer(buf)&&buf.length>100)throw Object.assign(new Error('private path not for logs'),{code:'ENOSPC'});
    return write(fd,buf,...other);
  });
  assert.throws(()=>seal(x),e=>e.code==='recovery_set_space'&&secretFree(e,x.base));
  assert.deepEqual(tree(x.opts.custody),[]);
  simulate.mock.restore();
});
test('qualified directory must be on a known local filesystem; unknown is not a grant',t=>{
  const x=fixture(t);
  const statfs=fs.statfsSync;
  t.mock.method(fs,'statfsSync',(file,options)=>({...statfs(file,options),type:0x01021994}));
  assert.throws(()=>seal(x),{code:'recovery_set_roots'});
  assert.deepEqual(tree(x.opts.custody),[]);
});
const crashSource=JSON.stringify({
  runtime:new URL('../src/managed-recovery-set.mjs',import.meta.url).href,
  lock:new URL('../src/service-update-lock.mjs',import.meta.url).href,
  fence:new URL('../src/managed-schema-fence.mjs',import.meta.url).href,
});
for(const cut of ['file-sync','before-dir-rename','after-dir-rename']){
  test('SIGKILL during publication: '+cut,t=>{
    const x=fixture(t,{fenced:false});const {custody,home}=x.opts;
    const script=
      'import fs from "node:fs";const modules='+crashSource+';'+
      'const {sealManagedRecoverySet}=await import(modules.runtime);'+
      'const {acquireUpdateLock}=await import(modules.lock);'+
      'const {writeManagedSchemaHoldUnderLock}=await import(modules.fence);'+
      'const opts='+JSON.stringify(x.opts)+';const cut='+JSON.stringify(cut)+';'+
      'const stat=fs.statfsSync;fs.statfsSync=(p,o)=>o?.bigint?stat(p,o):({...stat(p,o),type:0xef53});'+
      'opts.lock=acquireUpdateLock(opts.home);let sequence=0;'+
      'for(const phase of ["freeze-requested","draining","frozen","capture"])'+
      'writeManagedSchemaHoldUnderLock(opts.home,{V:1,id:"'+identifier+'",oldGeneration:"'+oldGeneration+'",candidate:"'+candidate+'",sequence:++sequence,phase},opts.lock);'+
      'const fsync=fs.fsyncSync, rename=fs.renameSync;'+
      'fs.fsyncSync=fd=>{if(cut==="file-sync"&&fs.fstatSync(fd).isFile())process.kill(process.pid,"SIGKILL");return fsync(fd);};'+
      'fs.renameSync=(from,to)=>{if(cut==="before-dir-rename")process.kill(process.pid,"SIGKILL");const r=rename(from,to);'+
      'if(cut==="after-dir-rename")process.kill(process.pid,"SIGKILL");return r;};'+
      'sealManagedRecoverySet(opts);process.exitCode=19;';
    const child=spawnSync(process.execPath,['--input-type=module','-e',script],{timeout:10_000,encoding:'utf8'});
    assert.equal(child.signal,'SIGKILL',String(child.stderr).replaceAll(x.base,'[private]'));
    assert.equal(child.stderr.includes(x.base),false);
    assert.equal(child.stdout,'');
    const entries=tree(custody),visible=path.join(custody,identifier);
    if(cut==='after-dir-rename'){
      assert.deepEqual(entries,[identifier]);
      assert.ok(tree(visible).includes('manifest.sealed'));
      assert.ok(tree(visible).every(n=>n.endsWith('.sealed')));
    } else {
      assert.ok(!entries.includes(identifier));
      assert.ok(entries.every(n=>n.startsWith('.recovery-stage-')));
    }
    assert.throws(()=>acquireUpdateLock(home),{code:'update_in_progress'});
    assert.deepEqual(tree(x.opts.restoreParent),[]);
  });
}

test('authenticated capture without an indexed retained body cannot publish a restore',t=>{
  const x=fixture(t);
  fs.unlinkSync(x.artifact);
  const s=seal(x);
  x.advance('sealed');
  assert.throws(()=>restore(x,s),{code:'recovery_set_invalid'});
  assert.deepEqual(tree(x.opts.restoreParent),[]);
  assert.deepEqual(tree(x.opts.custody),[identifier]);
});
test('separate owner key is not accepted from a restore or custody root',t=>{
  const x=fixture(t);
  const s=seal(x);x.advance('sealed');
  const key=path.join(x.opts.restoreParent,'do-not-use');
  fs.copyFileSync(x.opts.ownerKeyFile,key);fs.chmodSync(key,0o600);
  assert.throws(()=>restore(x,s,{ownerKeyFile:key}),{code:'recovery_set_key'});
  assert.deepEqual(tree(x.opts.restoreParent),['do-not-use']);
});
