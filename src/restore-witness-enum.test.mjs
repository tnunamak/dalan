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

function custodySource(file,from,to,deps,symbol='') {
  const source=fs.readFileSync(new URL(file,import.meta.url),'utf8');
  const at=source.indexOf(from),end=source.indexOf(to,at+from.length);
  assert(at>=0&&end>at);
  const body=source.slice(at,end+(to==='\n}'?2:0)).replace(/^export /m,'');
  return Function(...Object.keys(deps),body+(symbol?'\nreturn '+symbol+';':''))(...Object.values(deps));
}
const custodyHelpers=async()=>{
  const known=new URL('./backup-custody.mjs',import.meta.url);
  return fs.existsSync(known)?import(known):{};
};
const failedIo=()=>Object.assign(new Error('fixture I/O failure'),{code:'EIO'});

test('shutdown custody preserves named backup after checkpoint fails, and syncs name before checkpoint',async()=>{
  const {checkpointBackupCopy}=await custodyHelpers(),steps=[];
  const dest='/fixture/bridge.db.backup-fixture.bak';
  const io={lstatSync:()=>({isFile:()=>true,ino:1n}),openSync(){return 1;},fsyncSync(){steps.push('parent-sync');},closeSync(){},unlinkSync(){steps.push('unlink-copy');}};
  const writeWitness=()=>{steps.push('checkpoint');throw failedIo();};
  const deps={dest,fs:io,path,dbFile:'/fixture/bridge.db',witnessRoot:'/witness',homeIdOf:()=> 'fixture',
    state:{},issuer:null,writeWitness,fail:(code,message)=>Object.assign(new Error(message),{code}),
    checkpointBackupCopy:checkpointBackupCopy&&((file,write)=>checkpointBackupCopy(file,write,{io}))};
  const source=fs.readFileSync(new URL('./db-backup.mjs',import.meta.url),'utf8');
  const start=source.includes('const witness=checkpointBackupCopy')?'  const witness=checkpointBackupCopy':'  // A copy with no checkpoint';
  assert.throws(()=>custodySource('./db-backup.mjs',start,'  return { path: dest, size:',deps),
    {code:'backup_copy_reconciliation_required',copy:dest});
  assert.deepEqual(steps,['parent-sync','checkpoint']);
  steps.length=0;
  io.fsyncSync=()=>{steps.push('sync-fault');throw failedIo();};
  assert.throws(()=>custodySource('./db-backup.mjs',start,'  return { path: dest, size:',deps),
    {code:'backup_copy_reconciliation_required',copy:dest});
  assert.deepEqual(steps,['sync-fault']);
});

test('shutdown custody blocks migration but does not unlink a potentially checkpointed copy',async()=>{
  const {checkpointBackupCopy}=await custodyHelpers(),steps=[];
  let sealed=false;
  const io={lstatSync:()=>sealed?{isFile:()=>true,ino:1n}:null,openSync:()=>1,closeSync(){},fsyncSync(){steps.push('parent-sync');},unlinkSync(){steps.push('unlink-copy');}};
  const deps={fs:io,path,RECOVERY_CONFIG_MANIFEST_VERSION:3,KEEP:3,stampOf:()=> 'fixture',recoveryConfigGeneration:()=> 'fixture',historyState:()=> ({}),
    issuerGeneration:()=>null,homeIdOf:()=> 'fixture',sealFile:()=>{sealed=true;steps.push('seal');},
    DatabaseSync:class {prepare(){return {get:()=>({integrity_check:'ok'})};}close(){}},
    writeWitness(){steps.push('checkpoint');throw failedIo();},
    discardScratch(){steps.push('scratch-only');},
    checkpointBackupCopy:checkpointBackupCopy&&((file,write)=>checkpointBackupCopy(file,write,{io}))};
  const migration=custodySource('./pre-migration-backup.mjs','export function backupBeforeMigration','\n}',deps,'backupBeforeMigration');
  assert.throws(()=>migration({prepare:()=>({run(){}})},'/fixture/bridge.db',1,{key:{fixture:true},witnessRoot:'/witness'}),
    error=>error.code==='backup_copy_reconciliation_required'&&/not upgraded/.test(error.message));
  assert.deepEqual(steps,['seal','parent-sync','checkpoint','scratch-only']);
});


test('shutdown custody reports uncertain checkpoint after link even when temp cleanup also fails',()=>{
  const steps=[];
  const io={mkdirSync(){},writeFileSync(){},openSync(){return 1;},fsyncSync(){},closeSync(){},
    linkSync(from,to){steps.push(to);},unlinkSync(){},
    readFileSync(){throw failedIo();},rmSync(){throw failedIo();}};
  const witness=custodySource('./restore-witness.mjs','export function writeWitness','\n// The newest checkpoint',{
    path,fs:io,listNames:()=>[],witnessKey:()=>({fixture:true}),readHead:()=>null,HEAD:'head.json',
    sign:()=> 'fixture',nameOf:id=>`checkpoint-${id}.json`,refuse:(code,message)=>Object.assign(new Error(message),{code}),
  },'writeWitness');
  assert.throws(()=>witness('/witness','fixture',{kind:'backup',state:{},issuer:null,copy:'exact.bak'}),
    error=>error.code==='witness_checkpoint_unconfirmed'&&error.message.includes('exact.bak'));
  assert.deepEqual(steps,['/witness/fixture/checkpoint-1.json']);
});

function makeRecoveryCustodyFixture({positive=false,listPublished=false,syncFailures=0,changeNamespace=false}={}) {
  const dbFile='/fixture/bridge.db',stage='/fixture/.service-recovery-work/candidate';
  const unknown='bridge.db.backup-unknown.bak',good='bridge.db.backup-qualified.bak',steps=[];
  const published='/fixture/'+good;
  const nodes=new Map([[stage+'/'+unknown,1],...(positive?[[stage+'/'+good,2]]:[])]);
  let parentInode=100n,syncCalls=0;
  const stat=file=>{
    const id=nodes.get(file);
    return {dev:1n,ino:file==='/fixture'?parentInode:BigInt(id??0),size:1n,ctimeNs:1n,mtimeNs:1n,
      isFile:()=>!!id,isSymbolicLink:()=>false,isDirectory:()=>file==='/fixture'};
  };
  const sync=directory=>{
    steps.push('sync:'+directory);
    if(directory==='/fixture') {
      if(++syncCalls<=syncFailures)throw failedIo();
      if(changeNamespace)parentInode++;
    }
  };
  const io={constants:fs.constants,rmSync(){},
    readdirSync(dir){return [...nodes.keys()].filter(file=>path.dirname(file)===dir).map(file=>path.basename(file));},
    lstatSync:stat,openSync:file=>({file,st:stat(file)}),fstatSync:fd=>fd.st,closeSync(){},
    fsyncSync:fd=>sync(fd.file),
    linkSync(from,to){
      if(nodes.has(to))throw Object.assign(new Error('existing fixture link'),{code:'EEXIST'});
      steps.push('link:'+to);nodes.set(to,nodes.get(from));
    },
    unlinkSync(file){steps.push('unlink:'+file);nodes.delete(file);},readFileSync(){return '';},writeFileSync(){}};
  const recoveryFileIdentity=({dev,ino,size,ctimeNs,mtimeNs})=>[dev,ino,size,ctimeNs,mtimeNs].map(String).join(':');
  const operatorError=message=>Object.assign(new Error(message),{code:'recovery_point_unverified',operatorDetail:message});
  const source=fs.readFileSync(new URL('./service-recovery-point.mjs',import.meta.url),'utf8');
  const certifyPublishedRecoveryCopy=source.includes('function certifyPublishedRecoveryCopy(')
    ? custodySource('./service-recovery-point.mjs','function certifyPublishedRecoveryCopy','\nexport function verifyServiceRecoveryPoint',
      {path,fs:io,operatorError,recoveryFileIdentity},'certifyPublishedRecoveryCopy') : undefined;
  const check=custodySource('./service-recovery-point.mjs','export function verifyServiceRecoveryPoint','\nfunction isolatedCheck',{
    path,fs:io,privateDirectory:()=>{},acquirePrivateLock:()=>()=>{},RECOVERY_POINT_REQUIRED:'recovery_point_unverified',
    recoveryPointState:(_options,file)=>({witness:1,file_id:recoveryFileIdentity(stat(file))}),equal:(a,b)=>JSON.stringify(a)===JSON.stringify(b),
    readSealedHeader:file=>file.endsWith(good)?{header:{config_manifest_version:2}}:null,
    createHash:()=>({update(){return this;},digest(){return 'fixture';}}),
    listCopies:()=>listPublished&&nodes.has(published)?[{path:published,openable:true,encrypted:true}]:[],
    syncDirectory:sync,stampOf:()=> 'fixture',operatorError,certifyPublishedRecoveryCopy,
  },'verifyServiceRecoveryPoint');
  return {run:()=>check({dbFile},{backup(){steps.push('unneeded-backup');throw failedIo();},
    preview(_db,file){steps.push('readback:'+file);return {witness:{ok:true,generation:1}};}}),
  stage,unknown,good,published,nodes,steps};
}

test('shutdown custody leaves unknown staging and unrelated siblings intact',()=>{
  const held=makeRecoveryCustodyFixture();
  assert.throws(held.run,error=>error.code==='recovery_point_unverified'&&/kept unchanged/.test(error.message));
  assert(held.nodes.has(held.stage+'/'+held.unknown));
  assert.deepEqual(held.steps,[]);
  const qualified=makeRecoveryCustodyFixture({positive:true});
  const proof=qualified.run();
  assert.equal(proof.file,qualified.published);
  assert(qualified.nodes.has(qualified.stage+'/'+qualified.unknown));
  assert(!qualified.nodes.has(qualified.stage+'/'+qualified.good));
  const consumed=qualified.steps.indexOf('unlink:'+qualified.stage+'/'+qualified.good);
  assert(qualified.steps.indexOf('sync:/fixture')<consumed);
  assert(qualified.steps.slice(consumed+1).includes('readback:'+qualified.published));
});

test('shutdown custody cannot qualify a visible retained name after parent sync fails',()=>{
  const f=makeRecoveryCustodyFixture({positive:true,listPublished:true,syncFailures:Infinity});
  assert.throws(f.run,error=>error.code==='recovery_point_unverified'&&/exact published name/.test(error.message));
  assert(f.nodes.has(f.published));
  assert(f.nodes.has(f.stage+'/'+f.good));
  assert(f.nodes.has(f.stage+'/'+f.unknown));
  assert(!f.steps.includes('readback:'+f.published));
  assert(!f.steps.some(step=>step.startsWith('unlink:')));
});

test('shutdown custody fallback can qualify only after successful fresh sync of the exact directory',()=>{
  const f=makeRecoveryCustodyFixture({positive:true,listPublished:true,syncFailures:1});
  const proof=f.run();
  assert.equal(proof.file,f.published);
  const reads=f.steps.indexOf('readback:'+f.published);
  assert.equal(f.steps.slice(0,reads).filter(step=>step==='sync:/fixture').length,2);
  assert(f.nodes.has(f.stage+'/'+f.good),'fallback qualification must not prune staged custody');
});

test('shutdown custody refuses a namespace changed at sync even with valid checkpoint and file contents',()=>{
  const f=makeRecoveryCustodyFixture({positive:true,listPublished:true,changeNamespace:true});
  assert.throws(f.run,error=>error.code==='recovery_point_unverified'&&/exact published name/.test(error.message));
  assert(f.nodes.has(f.published));
  assert(f.nodes.has(f.stage+'/'+f.good));
  assert(!f.steps.includes('readback:'+f.published));
});
