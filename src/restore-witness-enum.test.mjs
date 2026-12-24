import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {latestWitness,writeWitness} from './restore-witness.mjs';

const homeId='1'.repeat(16);
const fixture=t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'witness-enum-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,homeId);
  const fields={kind:'backup',state:{schema:90,high_water:{assignments:0},history_digest:'fixture-history',
    digest_version:4,fact_digest:'fixture-facts'},issuer:null,copy:'inert-copy'};
  const write=()=>writeWitness(root,homeId,fields);
  const latest=()=>latestWitness(root,homeId);
  const snapshot=()=>Object.fromEntries(fs.readdirSync(dir).sort().map(name=>[name,fs.readFileSync(path.join(dir,name)).toString('hex')]));
  return {root,dir,write,latest,snapshot};
};
for(const code of ['EIO','EACCES','ENOTDIR','ENOENT'])test('witness write refuses enumeration failure without changing the retained witness: '+code,t=>{
  const f=fixture(t);
  assert.equal(f.write().witness_generation,1);
  const before=f.snapshot(), read=fs.readdirSync;
  const hook=t.mock.method(fs,'readdirSync',(name,...args)=>{
    if(name===f.dir)throw Object.assign(new Error('fixture enumeration failure'),{code});
    return read(name,...args);
  });
  assert.throws(f.write,{code:'witness_unavailable'});
  hook.mock.restore();
  assert.deepEqual(f.snapshot(),before);
  assert.equal(f.latest().witness_generation,1);
  assert.equal(f.write().witness_generation,2);
});

test('reader distinguishes missing directory from indeterminate enumeration',t=>{
  const f=fixture(t);
  assert.throws(f.latest,{reason:'restore_witness_missing'});
  assert.equal(f.write().witness_generation,1);
  const read=fs.readdirSync;
  const hook=t.mock.method(fs,'readdirSync',(name,...args)=>{
    if(name===f.dir)throw Object.assign(new Error('fixture enumeration failure'),{code:'EIO'});
    return read(name,...args);
  });
  assert.throws(f.latest,{reason:'restore_witness_unavailable'});
  hook.mock.restore();
  assert.equal(f.latest().witness_generation,1);
});

test('a failed first enumeration leaves no key or witness',t=>{
  const f=fixture(t), read=fs.readdirSync;
  const hook=t.mock.method(fs,'readdirSync',(name,...args)=>{
    if(name===f.dir)throw Object.assign(new Error('fixture enumeration failure'),{code:'EIO'});
    return read(name,...args);
  });
  assert.throws(f.write,{code:'witness_unavailable'});
  hook.mock.restore();
  assert.deepEqual(f.snapshot(),{});
  assert.equal(f.write().witness_generation,1);
});

test('retention uses the successful enumeration and preserves the bound',t=>{
  const f=fixture(t);
  for(let generation=1;generation<=200;generation++)f.write();
  const read=fs.readdirSync;
  let calls=0;
  const hook=t.mock.method(fs,'readdirSync',(name,...args)=>{
    if(name===f.dir&&++calls>1)throw Object.assign(new Error('unexpected redundant enumeration'),{code:'EIO'});
    return read(name,...args);
  });
  assert.equal(f.write().witness_generation,201);
  assert.equal(calls,1);
  hook.mock.restore();
  assert.equal(Object.keys(f.snapshot()).filter(name=>name.startsWith('checkpoint-')).length,200);
  assert.equal(f.latest().witness_generation,201);
});

// Synthetic in-memory file descriptors only. The ordinary v1 reader/writer
// body is unchanged by the seam, and no database or disk archive is opened.
const snapshotCrypto = await import('node:crypto');
const snapshotSource = fs.readFileSync(new URL('./upgrade-snapshot.mjs',import.meta.url),'utf8');
function shortSnapshotFixture({fault=()=>null}={}) {
  const files=new Map(),fds=new Map(),calls=[];
  let seq=0;
  const put=(name,bytes)=>files.set(name,{ino:++seq,bytes:Buffer.from(bytes),mode:0o600});
  const error=code=>Object.assign(new Error('inert fixture '+code),{code});
  const stat=entry=>({dev:1,ino:entry.ino,size:entry.bytes?.length??0,mode:entry.mode,
    mtimeMs:1,ctimeMs:1,nlink:[...files.values()].filter(row=>row===entry).length,
    uid:process.getuid(),isFile:()=>!!entry.bytes,isDirectory:()=>!entry.bytes,isSymbolicLink:()=>false});
  const directory={ino:0,mode:0o700};
  const io={constants:fs.constants,
    openSync(file,mode){
      if(file==='/fixture') {const fd=++seq;fds.set(fd,{file,entry:directory});return fd;}
      if(typeof mode==='string'&&mode.startsWith('wx')) {
        if(files.has(file))throw error('EEXIST');
        put(file,Buffer.alloc(0));
      }
      if(!files.has(file))throw error('ENOENT');
      const fd=++seq;fds.set(fd,{file,entry:files.get(file)});return fd;
    },
    closeSync(fd){fds.delete(fd);},
    lstatSync(file,{throwIfNoEntry=true}={}){
      if(file==='/fixture')return stat(directory);
      if(!files.has(file)) {if(!throwIfNoEntry)return undefined;throw error('ENOENT');}
      return stat(files.get(file));
    },
    fstatSync:fd=>stat(fds.get(fd).entry),
    fchmodSync(fd,mode){fds.get(fd).entry.mode=mode;},
    fsyncSync(fd){const {file}=fds.get(fd);calls.push(['sync',file]);},
    linkSync(from,to){
      calls.push(['link',to]);
      if(files.has(to))throw error('EEXIST');
      files.set(to,files.get(from));
    },
    unlinkSync(file){
      calls.push(['unlink',file]);
      if(!files.delete(file))throw error('ENOENT');
    },
    readSync(fd,out,offset,length,position){const {entry}=fds.get(fd);return entry.bytes.copy(out,offset,position,position+length);},
    writeSync(fd,bytes,offset=0,length=bytes.length,position=null){
      const {file,entry}=fds.get(fd);position??=entry.bytes.length;
      const rule=fault({file,position,length})??{};
      if(rule.error)throw error('EIO');
      const count=rule.count??length;
      if(count<=0)return count;
      const updated=Buffer.alloc(Math.max(entry.bytes.length,position+count));
      entry.bytes.copy(updated);bytes.copy(updated,position,offset,offset+count);
      if(rule.corrupt)updated[position]^=1;
      entry.bytes=updated;return count;
    },
  };
  const code=snapshotSource.replace(/^import .*;$/gm,'').replace(/^export /gm,'');
  const functions=['createCipheriv','createDecipheriv','createHash','hkdfSync','randomBytes'];
  const api=Function('fs','path',...functions,code+
    '\nreturn {sealFile,openSealed,verifySealedFile:typeof verifySealedFile===\'undefined\'?null:verifySealedFile};')
    (io,path,...functions.map(name=>snapshotCrypto[name]));
  return {api,files,put,calls,io};
}

const shortSource='/fixture/input',shortSealed='/fixture/sealed',shortPlain='/fixture/opened';
const toy=Buffer.from('inert short-write evidence');
const fakeKey=Buffer.alloc(32,7);
const shortMeta={kind:'backup',schema:106,history_digest:'a'.repeat(64)};
const shortAfter=(targetPosition,terminal)=>({file,position,length})=>
  position===targetPosition&&length>1?{count:1}:position===targetPosition+1?terminal:null;

test('backup writer retries positive shorts in header and frame, but never publishes zero or mismatched bytes',()=>{
  const good=shortSnapshotFixture({fault:({length})=>length>1?{count:Math.ceil(length/2)}:null});
  good.put(shortSource,toy);
  good.api.sealFile(shortSource,shortSealed,fakeKey,shortMeta);
  assert.deepEqual(good.api.verifySealedFile(shortSealed,fakeKey).schema,106);
  assert(good.calls.some(([name,file])=>name==='sync'&&file==='/fixture'));
  const full=good.files.get(shortSealed).bytes;
  const frame=15+full.readUInt32BE(11);
  for(const cut of [0,frame])for(const terminal of [{count:0},{error:true},{corrupt:true}]) {
    const f=shortSnapshotFixture({fault:shortAfter(cut,terminal)});
    f.put(shortSource,toy);f.put('/fixture/prior',full);
    assert.throws(()=>f.api.sealFile(shortSource,shortSealed,fakeKey,shortMeta),{code:'snapshot_write_unconfirmed'});
    assert(!f.files.has(shortSealed));
    assert.deepEqual(f.files.get('/fixture/prior').bytes,full);
    assert(!f.calls.some(([kind])=>kind==='link'));
  }
});

test('authenticated output retries positive shorts, rejects zero or wrong readback without publishing plaintext',()=>{
  const source=shortSnapshotFixture();source.put(shortSource,toy);
  source.api.sealFile(shortSource,shortSealed,fakeKey,shortMeta);
  const archive=source.files.get(shortSealed).bytes;
  const good=shortSnapshotFixture({fault:({length})=>length>1?{count:1}:null});
  good.put(shortSealed,archive);good.api.openSealed(shortSealed,fakeKey,shortPlain);
  assert.deepEqual(good.files.get(shortPlain).bytes,toy);
  for(const terminal of [{count:0},{error:true},{corrupt:true}]) {
    const f=shortSnapshotFixture({fault:shortAfter(0,terminal)});
    f.put(shortSealed,archive);f.put('/fixture/prior',archive);
    assert.throws(()=>f.api.openSealed(shortSealed,fakeKey,shortPlain),{code:'snapshot_write_unconfirmed'});
    assert(!f.files.has(shortPlain));
    assert.deepEqual(f.files.get('/fixture/prior').bytes,archive);
    assert(!f.calls.some(([kind])=>kind==='link'));
  }
});

test('retention does not count a valid header from a short authenticated stream',()=>{
  const f=shortSnapshotFixture();f.put(shortSource,toy);
  const stamped={...shortMeta,managed_manual:true,created_at:'2026-12-19T12:34:56.000Z'};
  f.api.sealFile(shortSource,shortSealed,fakeKey,stamped);
  const valid=f.files.get(shortSealed).bytes;
  const older='/fixture/earlier';
  f.put(older,valid);
  f.put(shortSealed,valid.subarray(0,valid.length-1));
  const retention=fs.readFileSync(new URL('./db-backup-retention.mjs',import.meta.url),'utf8');
  const begin=retention.indexOf('const ownRegular='),end=retention.indexOf('function inventory(',begin);
  assert(begin>=0&&end>begin);
  const own=Function('fs','verifySealedFile','readSealedHeader',retention.slice(begin,end).replace(/^export /gm,'')+'\nreturn ownCopy;')(
    f.io,file=>f.api.verifySealedFile(file,fakeKey),()=>({header:{...stamped,v:1},offset:15+valid.readUInt32BE(11)}));
  const match=[null,'backup',null,'20261219T123456Z'];
  assert(own(older,match,shortMeta,fakeKey));
  assert.equal(own(shortSealed,match,shortMeta,fakeKey),null);
  assert.deepEqual(f.files.get(older).bytes,valid);
});

test('regular backup and pre-migration callers never write a witness after terminal short output',()=>{
  for(const pre of [false,true])for(const fault of [()=>({count:0}),shortAfter(0,{error:true})]) {
    const f=shortSnapshotFixture({fault});
    const older='/fixture/prior';
    f.put(older,Buffer.from('earlier copy'));
    const db={exec(){},close(){},prepare(){return {run(file){f.put(file,toy);},get(){return {integrity_check:'ok'};}};}};
    const deps={fs:{...f.io,existsSync:file=>f.files.has(file),statSync:f.io.lstatSync,readdirSync(){assert.fail('retention after failed copy');}},
      path,stampOf:()=> '20261219T123456Z',defaultWitnessRoot:()=>'/fixture/witness',homeIdOf:()=> 'fixture',
      sealFile:f.api.sealFile,ownerKeyRequired:Error,RECOVERY_CONFIG_MANIFEST_VERSION:3,
      assertBridgeDatabaseOpen:()=>true,openBridgeDatabase:()=>db,isArchive:()=>false,
      snapshotKey:()=>fakeKey,readOwnerKey:()=>fakeKey,inspectDatabase:()=>({integrity:'ok',schema:106}),
      DatabaseSync:class {prepare(){return {get:()=>({integrity_check:'ok'})};}close(){}},
      historyState:()=>({history_digest:shortMeta.history_digest}),issuerGeneration:()=>null,
      recoveryConfigProof:()=>({generation:'legacy fixture'}),discardScratch:file=>f.files.delete(file),
      writeWitness(){assert.fail('checkpoint after failed write');},
      fail:(code,message)=>Object.assign(new Error(message),{code}),
    };
    const file=pre?'./pre-migration-backup.mjs':'./db-backup.mjs',name=pre?'backupBeforeMigration':'backupDatabase';
    const source=fs.readFileSync(new URL(file,import.meta.url),'utf8');
    const start=source.indexOf('export function '+name),end=pre?source.length:source.indexOf('\n// Pre-upgrade copies',start);
    const run=Function(...Object.keys(deps),source.slice(start,end).replace(/^export /m,'')+'\nreturn '+name+';')(...Object.values(deps));
    const call=()=>pre?run(db,'/fixture/bridge.db',106,{key:fakeKey}):run('/fixture/bridge.db',{out:shortSealed});
    assert.throws(call,/Snapshot write|copy failed|sealFile/);
    assert.deepEqual(f.files.get(older).bytes,Buffer.from('earlier copy'));
    assert(!f.calls.some(([kind])=>kind==='link'));
  }
});
