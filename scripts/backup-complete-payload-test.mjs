import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {BACKUP_STORES,writeCompletePayload,verifyCompletePayload,sealCompletePayload,verifySealedCompletePayload} from '../src/backup-complete-payload.mjs';

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'complete-fixture-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const inputs=Object.fromEntries(BACKUP_STORES.map((kind,i)=>{
    const stagedFile=path.join(dir,'item-'+i);
    fs.writeFileSync(stagedFile,Buffer.alloc(i+2,65+i),{mode:0o600});
    return [kind,[{name:'entry-'+i,stagedFile}]];
  }));
  return {dir,inputs,payload:path.join(dir,'payload'),archive:path.join(dir,'sealed')};
}
test('all five stores are verified through the existing sealed envelope',t=>{
  const f=fixture(t),key=randomBytes(32);
  const manifest=writeCompletePayload(f.payload,f.inputs);
  assert.deepEqual(manifest.stores.map(store=>store.name),BACKUP_STORES);
  assert.equal(fs.statSync(f.payload).mode&0o777,0o600);
  assert.equal(fs.readFileSync(f.payload).includes(f.dir),false);
  sealCompletePayload(f.payload,f.archive,key,{schema:90});
  assert.equal(fs.statSync(f.archive).mode&0o777,0o600);
  const {header,...checked}=verifySealedCompletePayload(f.archive,key,f.dir);
  assert.equal(header.schema,90);
  assert.deepEqual(checked,{ok:true,manifest,problems:[]});
  assert.equal(fs.existsSync(path.join(f.dir,'complete-set.payload')),false);
  assert.throws(()=>verifySealedCompletePayload(f.archive,randomBytes(32),f.dir),{code:'owner_key_required'});
  assert.equal(fs.existsSync(path.join(f.dir,'complete-set.payload')),false);
});
test('reports a damaged member and a missing later member without extracting either',t=>{
  const f=fixture(t);
  writeCompletePayload(f.payload,f.inputs);
  const data=fs.readFileSync(f.payload);
  const at=11+data.readUInt32BE(7);
  data[at]^=1;
  fs.writeFileSync(f.payload,data.subarray(0,data.length-1));
  assert.deepEqual(verifyCompletePayload(f.payload).problems,[
    {store:'database',member:'entry-0',reason:'digest_mismatch'},
    {store:'acknowledgment_ledger',member:'entry-4',reason:'missing'},
  ]);
  assert.throws(()=>sealCompletePayload(f.payload,f.archive,randomBytes(32)),{code:'backup_complete_invalid'});
  assert.equal(fs.existsSync(f.archive),false);
});
test('explicitly empty optional groups differ from omitted stores; unsafe member names and symlink inputs fail',t=>{
  const f=fixture(t),{keys,...withoutKeys}=f.inputs;
  assert.throws(()=>writeCompletePayload(f.payload,withoutKeys),{code:'backup_complete_invalid'});
  assert.throws(()=>writeCompletePayload(f.payload,{...f.inputs,keys:[]}),{code:'backup_complete_invalid'});
  assert.throws(()=>writeCompletePayload(f.payload,{...f.inputs,keys:[{...keys[0],name:'../escape'}]}),{code:'backup_complete_invalid'});
  assert.throws(()=>writeCompletePayload(f.payload,{...f.inputs,keys:[keys[0],{...keys[0],name:keys[0].name+'/other'}]}),{code:'backup_complete_invalid'});
  const link=path.join(f.dir,'link');
  fs.symlinkSync(keys[0].stagedFile,link);
  assert.throws(()=>writeCompletePayload(f.payload,{...f.inputs,keys:[{...keys[0],stagedFile:link}]}),{code:'ELOOP'});
  assert.equal(fs.existsSync(f.payload),false);
  writeCompletePayload(f.payload,{...f.inputs,receipts:[],artifacts:[]});
  assert.equal(verifyCompletePayload(f.payload).ok,true);
  const before=fs.readFileSync(f.payload);
  assert.throws(()=>writeCompletePayload(f.payload,f.inputs),{code:'EEXIST'});
  assert.deepEqual(fs.readFileSync(f.payload),before);
});

test('the real restore CLI lists and checks a complete set without applying it',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {DatabaseSync}=await import('node:sqlite');
  const {snapshotKey,sealFile}=await import('../src/upgrade-snapshot.mjs');
  const f=fixture(t);
  const home=path.join(f.dir,'fake-owner-home'), data=path.join(home,'.local','share','dalan');
  const db=path.join(data,'bridge.db'), keys=db+'.secrets';
  fs.mkdirSync(keys,{recursive:true,mode:0o700});
  const rawKey=randomBytes(32);
  fs.writeFileSync(path.join(keys,'storage.key'),rawKey,{mode:0o600});
  const archive=db+'.backup-20300102T010203Z.bak';
  const legacy=db+'.backup-20290102T010203Z.bak';
  const legacyDb=new DatabaseSync(legacy);
  legacyDb.exec('CREATE TABLE assignments(request_id TEXT); PRAGMA user_version=25');
  legacyDb.close();
  writeCompletePayload(f.payload,f.inputs);
  sealCompletePayload(f.payload,archive,snapshotKey(rawKey),{schema:80});
  const env={PATH:process.env.PATH,HOME:home,DALAN_HOME:home,TMPDIR:home,
    DALAN_CONSUMER:'owner-digest',DALAN_TEST_UNIT_SUFFIX:'complete-cli',DALAN_HOST_CHECK_UNIT_SUFFIX:'complete-cli'};
  const cli=(...args)=>spawnSync(process.execPath,[path.resolve('bin/dot-worker.mjs'),'restore',...args],{encoding:'utf8',env});
  const list=cli('--list','--json');
  assert.equal(list.status,0,list.stderr);
  const copies=JSON.parse(list.stdout).copies;
  assert.equal(copies.length,2);
  assert.equal(copies[0].kind,'complete-set');
  assert.equal(copies[0].openable,false,'list is not positive restore evidence');
  assert.match(copies[0].problem,/unverified/);
  assert.equal(copies[1].kind,'backup');
  assert.equal(copies[1].schema,25);
  assert.equal(copies[1].openable,true);
  const before=fs.readdirSync(data).sort();
  const checked=cli(archive,'--json');
  assert.equal(checked.status,0,checked.stderr);
  const answered=JSON.parse(checked.stdout);
  assert.equal(answered.preview_only,true);
  assert.equal(answered.verified,true);
  assert.deepEqual(answered.stores.map(s=>s.name),BACKUP_STORES);
  assert.equal(fs.existsSync(db),false);
  assert.deepEqual(fs.readdirSync(data).sort(),before);

  const data2=fs.readFileSync(f.payload);
  const start=11+data2.readUInt32BE(7);
  data2[start]^=1;
  fs.writeFileSync(f.payload,data2.subarray(0,data2.length-1));
  const invalid=path.join(f.dir,'invalid-sealed');
  sealFile(f.payload,invalid,snapshotKey(rawKey),{kind:'backup_complete_set',complete_set_version:1,schema:80});
  const refused=cli(invalid);
  assert.notEqual(refused.status,0,refused.stdout);
  assert.match(refused.stderr,/database: entry-0: digest_mismatch/);
  assert.match(refused.stderr,/acknowledgment_ledger: entry-4: missing/);
  assert.deepEqual(fs.readdirSync(data).sort(),before);
});
