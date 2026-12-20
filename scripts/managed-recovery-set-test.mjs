import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';
import { AsStore } from '../src/as-store.mjs';
import { readSnapshotBytes, sealSnapshotBytes, snapshotKey } from '../src/upgrade-snapshot.mjs';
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
  const dirs=Object.fromEntries(['home','source','custody','restoreParent','independent','inspectionParent'].map(n=>[n,path.join(base,n)]));
  for(const d of Object.values(dirs))privateDir(d);
  const {home,source,independent}=dirs;
  for(const d of ['data','config','state','artifacts','data/receipts','data/artifact-index','data/bridge.db.secrets'])privateDir(path.join(source,d));
  const ownerKeyFile=path.join(independent,'key');
  privateFile(ownerKeyFile,randomBytes(32));
  privateFile(path.join(source,'data/bridge.db.secrets/storage.key'),randomBytes(32));
  const configs={
    'operator.key':randomBytes(32).toString('hex'), 'as.json':'{"version":1,"public_url":"http://127.0.0.1:8787","callbacks":[]}',
    'as-jwks.json':JSON.stringify({signing_kid:'fixture-v1',retired:{},keys:[{...generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'jwk'}),kid:'fixture-v1',use:'sig',alg:'ES256'}]}),
    'as-cookie-keys.json':JSON.stringify({keys:[{key:randomBytes(32).toString('base64url')}]}),
    'as-storage.key':randomBytes(32),env:'LANG=C.UTF-8\nTZ=UTC\n',
  };
  for(const [name,data] of Object.entries(configs))privateFile(path.join(source,'config',name),data);
  privateFile(path.join(source,'data/receipts','receipt.json'),'{"result":"owned fixture"}');
  privateFile(path.join(source,'data/artifact-index','artifact.json'),'{"association":"art_fixtureone"}');
  const artifact=path.join(source,'artifacts','art_fixtureone');
  privateFile(artifact,body);
  const template=new Store(':memory:',{now:()=>0});
  const jobDdl=template.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='assignments'").get().sql;
  assert.equal(template.db.prepare('PRAGMA user_version').get().user_version,SUPPORTED_SCHEMA_VERSION);
  template.db.close();
  const db=sql(path.join(source,'data','bridge.db'),"PRAGMA foreign_keys=OFF; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; "+jobDdl+"; CREATE TABLE artifacts(path TEXT, size INTEGER, sha256 TEXT, sealed INTEGER);");
  // Write the historical exact schema and committed rows in WAL. Checking
  // only the main database header would miss the real version and payload.
  db.exec('PRAGMA user_version=90');
  db.prepare('INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at) VALUES(?,?,?,?,?,?,?)')
    .run('historical-wal','x'.repeat(2*1024*1024),'fixture-hash','fixture-thread','fixture-env','queued','fixture-date');
  db.prepare('INSERT INTO artifacts VALUES(?,?,?,1)').run(artifact,body.length,hash(body));
  t.after(()=>db.close());
  const as=new AsStore(path.join(source,'config','as.sqlite'),{now:()=>1734000000000});
  as.upsert('Grant','fixture-grant',{fixture:'issuer-v1'},3600);
  as.db.close();
  sql(path.join(source,'data','delivery-acks.db'),"CREATE TABLE acknowledgments(event_id TEXT,binding_sha256 TEXT,body_sha256 TEXT,acknowledged_at TEXT); INSERT INTO acknowledgments VALUES('fixture-positive-ack','binding','body','time');").close();
  sql(path.join(source,'data','notify-sent.db'),"CREATE TABLE sent(key_sha256 TEXT,result_json TEXT,state TEXT,sent_at INTEGER); INSERT INTO sent VALUES('notice','{}','delivered',1);").close();
  const journal=Buffer.from('{"fixture":"worker audit"}\n');
  privateFile(path.join(source,'config','workers-audit.jsonl'),journal);
  const checkpoint=sql(path.join(source,'config','workers-audit-checkpoint.sqlite'),"CREATE TABLE checkpoint(id INTEGER,size INTEGER,sha256 TEXT,last_event_id TEXT);");
  checkpoint.prepare('INSERT INTO checkpoint VALUES(1,?,?,?)').run(journal.length,hash(journal),'fixture-audit');checkpoint.close();
  privateFile(path.join(source,'state','requests.jsonl'),'{"fixture":"request"}\n');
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
  const verifiedDomains=['store','authorization','delivery_acknowledgments','notification_ledger',
    'workers_audit_checkpoint_and_log','requests_journal_bytes','receipts_directory_bytes','artifact_index_directory_bytes',
    'retained_artifact_associations_and_bytes','isolated_configuration_and_separate_opening_key'];
  assert.deepEqual(restore(x,s),{bundleId:identifier,restoreId:rid,manifestDigest:s.manifestDigest,storeSchema:90,verifiedDomains});
  assert.deepEqual(restore(x,s,{restoreId:'e'.repeat(32)}),{bundleId:identifier,restoreId:'e'.repeat(32),manifestDigest:s.manifestDigest,storeSchema:90,verifiedDomains});
  assert.deepEqual(tree(x.opts.inspectionParent),[]);
  const out=path.join(restoreParent,rid);
  assert.deepEqual(tree(home),before);
  assert.deepEqual(fs.readFileSync(path.join(out,'data','bridge.db-wal')),fs.readFileSync(path.join(source,'data','bridge.db-wal')));
  assert.equal(fs.existsSync(path.join(out,'data','bridge.db-shm')),false);
  const store=new DatabaseSync(path.join(out,'data','bridge.db'),{readOnly:true});
  try {assert.equal(store.prepare('SELECT length(payload) AS count FROM assignments WHERE request_id=?').get('historical-wal').count,2*1024*1024);}
  finally{store.close();}
  assert.deepEqual(fs.readFileSync(path.join(out,'artifacts','art_fixtureone')),fs.readFileSync(x.artifact));
  assert.deepEqual(fs.readFileSync(path.join(out,'data/receipts/receipt.json')),fs.readFileSync(path.join(source,'data/receipts/receipt.json')));
  assert.deepEqual(fs.readFileSync(path.join(out,'data/artifact-index/artifact.json')),fs.readFileSync(path.join(source,'data/artifact-index/artifact.json')));
  for(const [db,query,value] of [
    ['config/as.sqlite','SELECT model AS id FROM oidc','Grant'],
    ['data/delivery-acks.db','SELECT event_id AS id FROM acknowledgments','fixture-positive-ack'],
    ['data/notify-sent.db','SELECT key_sha256 AS id FROM sent','notice'],
    ['config/workers-audit-checkpoint.sqlite','SELECT last_event_id AS id FROM checkpoint','fixture-audit'],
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
  const env=path.join(source,'config','env');fs.writeFileSync(env,'DALAN_WORKSPACE_ROOT=/not-ours\n');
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

test('closed environment allowlist refuses home, XDG, runtime/loader, network, and unknown names',t=>{
  const x=fixture(t);
  const env=path.join(x.opts.source,'config','env');
  for(const name of ['DALAN_HOME','DOT_BRIDGE_HOME','HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','NODE_OPTIONS','PATH','DALAN_AS_ISSUER',
    'DALAN_DB','DALAN_ARTIFACT_ROOT','DALAN_WORKSPACE_ROOT','DALAN_BIND_HOST','HTTP_PROXY','UNKNOWN_LOCATION']){
    fs.writeFileSync(env,name+'=/not-ours\n');
    assert.throws(()=>seal(x),{code:'recovery_set_roots'},name);
  }
  for(const content of ['TZ=/usr/share/zoneinfo/UTC\n','LANG=C\nLANG=POSIX\n','LANG=$(not-run)\n']){
    fs.writeFileSync(env,content);
    assert.throws(()=>seal(x),{code:'recovery_set_roots'});
  }
  fs.writeFileSync(env,'LANG=C.UTF-8\nLC_ALL=POSIX\nTZ=UTC\n');
  assert.equal(seal(x).reused,false);
});
test('configuration refuses external origin, callback and unknown property',t=>{
  const x=fixture(t);
  const file=path.join(x.opts.source,'config','as.json');
  const as={version:1,public_url:'http://127.0.0.1:8787',callbacks:[]};
  for(const bad of [{...as,public_url:'https://elsewhere.example'}, {...as,callbacks:['https://elsewhere.example/cb']},
    {...as,home:'/elsewhere'}, {...as,limits:{registrations:5,db_path:'/elsewhere'}}]){
    fs.writeFileSync(file,JSON.stringify(bad));assert.throws(()=>seal(x),{code:'recovery_set_roots'});
  }
  fs.writeFileSync(file,JSON.stringify(as));
  privateFile(path.join(x.opts.source,'config','service-install.json'),'{"home":"/elsewhere"}');
  assert.throws(()=>seal(x),{code:'recovery_set_invalid'});
  assert.deepEqual(tree(x.opts.custody),[]);
});
for(const domain of [
  'data/delivery-acks.db','data/notify-sent.db','config/workers-audit-checkpoint.sqlite','data/receipts','data/artifact-index','state/requests.jsonl','config/workers-audit.jsonl',
]){
  test('required inventory domain cannot silently disappear: '+domain,t=>{
    const x=fixture(t);
    fs.rmSync(path.join(x.opts.source,domain),{recursive:true,force:true});
    assert.throws(()=>seal(x),{code:'recovery_set_invalid'});
    assert.deepEqual(tree(x.opts.custody),[]);
  });
}
for(const [domain,write] of [
  ['Store storage', (base,key)=>fs.writeFileSync(path.join(base,'data/bridge.db.secrets/storage.key'),key)],
  ['operator signing', (base,key)=>fs.writeFileSync(path.join(base,'config/operator.key'),key.toString('hex')+'\n')],
  ['authorization storage', (base,key)=>fs.writeFileSync(path.join(base,'config/as-storage.key'),key)],
  ['authorization cookie sibling',(base,key)=>fs.writeFileSync(path.join(base,'config/as-cookie-keys.json'),JSON.stringify({keys:[{key:key.toString('base64url')}]}))],
  ['authorization signing sibling',(base,key)=>fs.writeFileSync(path.join(base,'config/as-jwks.json'),JSON.stringify({signing_kid:'fixture',keys:[{kid:'fixture',kty:'EC',crv:'P-256',d:key.toString('base64url')}]}))],
]){
  test('opening key bytes equal a captured secret: '+domain,t=>{
    const x=fixture(t);
    const key=fs.readFileSync(x.opts.ownerKeyFile);
    try {
      write(x.opts.source,key);
      assert.throws(()=>seal(x),e=>e.code==='recovery_set_key'&&secretFree(e,x.base)&&!e.message.includes(key.toString('hex')));
      assert.deepEqual(tree(x.opts.custody),[]);
    } finally {key.fill(0);}
  });
}
test('private apparent parents cannot alias custody or old generation by symlink or inode',t=>{
  const x=fixture(t);const s=seal(x);x.advance('sealed');
  const {source,custody,restoreParent}=x.opts;
  const alias=path.join(x.base,'alias');
  fs.symlinkSync(custody,alias);
  assert.throws(()=>restore(x,s,{restoreParent:alias}),{code:'recovery_set_roots'});
  const lstat=fs.lstatSync;
  for(const target of [custody,source]){
    const identity=lstat(target,{bigint:true});
    const mock=t.mock.method(fs,'lstatSync',(file,options)=>{
      const st=lstat(file,options);
      return file===restoreParent&&options?.bigint&&st?new Proxy(st,{get:(o,k)=>['dev','ino'].includes(k)?identity[k]:Reflect.get(o,k)}):st;
    });
    assert.throws(()=>restore(x,s),{code:'recovery_set_roots'});
    mock.mock.restore();
  }
  assert.deepEqual(tree(restoreParent),[]);
});
for(const [domain,badSql] of [
  ['config/as.sqlite','DROP TABLE as_storage_meta'],
  ['data/delivery-acks.db','ALTER TABLE acknowledgments RENAME COLUMN body_sha256 TO missing_body'],
  ['data/notify-sent.db','ALTER TABLE sent RENAME COLUMN state TO missing_state'],
  ['config/workers-audit-checkpoint.sqlite','ALTER TABLE checkpoint RENAME COLUMN sha256 TO missing_digest'],
]){
  test('SQLite integrity alone cannot verify required schema: '+domain,t=>{
    const x=fixture(t);
    const db=new DatabaseSync(path.join(x.opts.source,domain));
    db.exec(badSql);db.close();
    if(domain==='config/as.sqlite')assert.throws(()=>seal(x),{code:'recovery_set_invalid'});
    else {const s=seal(x);x.advance('sealed');assert.throws(()=>restore(x,s),{code:'recovery_set_invalid'});}
    assert.deepEqual(tree(x.opts.restoreParent),[]);
  });
}
test('duplicated artifact rows are refused in isolated readback',t=>{
  const x=fixture(t);
  x.db.exec('INSERT INTO artifacts SELECT * FROM artifacts');
  const s=seal(x);x.advance('sealed');
  assert.throws(()=>restore(x,s),{code:'recovery_set_invalid'});
  assert.deepEqual(tree(x.opts.restoreParent),[]);
});
test('an authentic workers audit checkpoint cannot bless a changed journal',t=>{
  const x=fixture(t);
  fs.writeFileSync(path.join(x.opts.source,'config/workers-audit.jsonl'),'{"fixture":"different audit"}\n');
  const s=seal(x);x.advance('sealed');
  assert.throws(()=>restore(x,s),{code:'recovery_set_invalid'});
  assert.deepEqual(tree(x.opts.restoreParent),[]);
});
test('reuse syncs payloads and post-rename fence change yields no confirmed publication',t=>{
  const x=fixture(t);
  const fsync=fs.fsyncSync;let files=0;
  const sync=t.mock.method(fs,'fsyncSync',fd=>{
    if(fs.fstatSync(fd).isFile())files++;
    return fsync(fd);
  });
  const s=seal(x);files=0;
  assert.equal(seal(x).reused,true);
  assert.equal(files,tree(path.join(x.opts.custody,identifier)).length);
  sync.mock.restore();x.advance('sealed');
  const rename=fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{
    const result=rename(from,to);
    if(to===path.join(x.opts.restoreParent,rid))x.advance('restore-one');
    return result;
  });
  assert.throws(()=>restore(x,s),{code:'recovery_set_publish'});
  assert.deepEqual(tree(x.opts.restoreParent),[rid]);
});

test('a subtree mount that hides its original ancestry is refused',t=>{
  const x=fixture(t);const s=seal(x);x.advance('sealed');
  const read=fs.readFileSync;
  t.mock.method(fs,'readFileSync',(file,...args)=>{
    if(file==='/proc/self/mountinfo')return read(file,...args)+'999999 1 0:1 /hidden/subtree '+x.opts.restoreParent+' rw - tmpfs tmpfs rw\n';
    return read(file,...args);
  });
  assert.throws(()=>restore(x,s),{code:'recovery_set_roots'});
  assert.deepEqual(tree(x.opts.restoreParent),[]);
});
test('an unexpected inode at the published name is not a confirmed generation',t=>{
  const x=fixture(t);const s=seal(x);x.advance('sealed');
  const target=path.join(x.opts.restoreParent,rid);
  const lstat=fs.lstatSync;
  t.mock.method(fs,'lstatSync',(file,options)=>{
    const st=lstat(file,options);
    return file===target&&options?.bigint&&st?new Proxy(st,{get:(o,k)=>k==='ino'?o.ino+1n:Reflect.get(o,k)}):st;
  });
  assert.throws(()=>restore(x,s),{code:'recovery_set_publish'});
  assert.deepEqual(tree(x.opts.restoreParent),[rid]); // visible but unresolved, never selected or removed
});

test('production Store assignment shape rejects jobs(id) and renamed or missing production columns',t=>{
  const x=fixture(t);
  x.db.exec('DROP TABLE assignments; CREATE TABLE jobs(id TEXT)');
  assert.throws(()=>seal(x),{code:'recovery_set_schema'});
  x.db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY)');
  assert.throws(()=>seal(x),{code:'recovery_set_schema'});
  assert.deepEqual(tree(x.opts.custody),[]);
  assert.deepEqual(tree(x.opts.inspectionParent),[]);
});
function rewriteFixtureManifest(x,change){
  const key=snapshotKey(fs.readFileSync(x.opts.ownerKeyFile));
  try {
    const file=path.join(x.opts.custody,identifier,'manifest.sealed');
    const m=JSON.parse(readSnapshotBytes(file,key,1024*1024).bytes.toString('utf8'));
    change(m);const updated=Buffer.from(JSON.stringify(m));
    fs.unlinkSync(file);
    sealSnapshotBytes(updated,file,key,{kind:'managed-recovery-manifest'});
    return {manifestDigest:hash(updated)};
  } finally{key.fill(0);}
}
test('authenticated manifest Store version must equal the exact WAL-visible source and restored SQLite version',t=>{
  const x=fixture(t);
  const s=seal(x);
  const manifest=path.join(x.opts.custody,identifier,'manifest.sealed');
  const key=snapshotKey(fs.readFileSync(x.opts.ownerKeyFile));
  try {
    const data=JSON.parse(readSnapshotBytes(manifest,key,1024*1024).bytes.toString('utf8'));
    assert.equal(data.storeSchema,90);
    assert.equal(data.candidate,candidate);
    assert.equal(hash(Buffer.from(JSON.stringify(data))),s.manifestDigest);
  } finally {key.fill(0);}
  const wrong=rewriteFixtureManifest(x,m=>{m.storeSchema=SUPPORTED_SCHEMA_VERSION;});
  x.advance('sealed');
  assert.throws(()=>restore(x,wrong),{code:'recovery_set_schema'});
  assert.deepEqual(tree(x.opts.restoreParent),[]);
});
test('capture rejects the wrong source user_version before writing a recovery set',t=>{
  const x=fixture(t);
  x.db.exec('PRAGMA user_version=1');
  assert.throws(()=>seal(x),{code:'recovery_set_schema'});
  assert.deepEqual(tree(x.opts.custody),[]);
});
for(const statement of [
  'DELETE FROM as_storage_meta',
  "UPDATE as_storage_meta SET state='cleanup'",
  "UPDATE oidc SET payload='not the recorded value'",
]){
  test('authorization row state and ciphertext are checked during capture: '+statement.split(' ').slice(0,3).join(' '),t=>{
    const x=fixture(t);
    const db=new DatabaseSync(path.join(x.opts.source,'config/as.sqlite'));db.exec(statement);db.close();
    assert.throws(()=>seal(x),e=>e.code==='recovery_set_invalid'&&secretFree(e,x.base));
    assert.deepEqual(tree(x.opts.custody),[]);
    assert.deepEqual(tree(x.opts.inspectionParent),[]);
  });
}
test('empty OIDC rows are allowed for an otherwise initialized issuer',t=>{
  const x=fixture(t);
  const db=new DatabaseSync(path.join(x.opts.source,'config/as.sqlite'));
  db.exec('DELETE FROM oidc');db.close();
  const s=seal(x);x.advance('sealed');
  assert.ok(restore(x,s).verifiedDomains.includes('authorization'));
});
for(const [file,encoding] of [
  ['data/bridge.db.secrets/storage.key','raw'],
  ['config/operator.key','hex'],
  ['config/as-storage.key','raw'],
  ['config/as-cookie-keys.json','cookie'],
  ['config/as-jwks.json','ec'],
]){
  test('derived opening material also cannot equal a retained value in '+file,t=>{
    const x=fixture(t);
    const seed=fs.readFileSync(x.opts.ownerKeyFile),derived=snapshotKey(seed);seed.fill(0);
    try {
      const value=encoding==='hex'?derived.toString('hex'):
        encoding==='cookie'?JSON.stringify({keys:[{key:derived.toString('base64url')}]}):
        encoding==='ec'?JSON.stringify({signing_kid:'fixture',keys:[{kid:'fixture',kty:'EC',crv:'P-256',d:derived.toString('base64url')}]}):derived;
      fs.writeFileSync(path.join(x.opts.source,file),value);
      assert.throws(()=>seal(x),e=>e.code==='recovery_set_key'&&secretFree(e,x.base));
      assert.deepEqual(tree(x.opts.custody),[]);
    } finally {derived.fill(0);}
  });
}
test('a different candidate in the exact held transaction makes restore stale',t=>{
  const x=fixture(t);
  const s=seal(x);x.advance('sealed');
  // This is a fixture controls rewrite of an authority fact, not a production transition.
  const file=path.join(x.opts.home,'managed-schema-fence.json'),f=JSON.parse(fs.readFileSync(file,'utf8'));
  fs.writeFileSync(file,JSON.stringify({...f,candidate:'e'.repeat(64)})+'\n');
  assert.throws(()=>restore(x,s),{code:'recovery_set_stale'});
  assert.deepEqual(tree(x.opts.restoreParent),[]);
});
