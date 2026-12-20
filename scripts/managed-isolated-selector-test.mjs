import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';
import { fixture, hash, privateDir, privateFile } from './managed-recovery-fixture.mjs';
import { historyState, homeIdOf, writeWitness } from '../src/restore-witness.mjs';
import { managedSchemaCandidateIdentity, observeManagedRecoveryGeneration, observeIsolatedSelectorGeneration,
  sealManagedRecoverySet, restoreManagedRecoverySet } from '../src/managed-recovery-set.mjs';
import { signManagedRestoreProof, signManagedRehearsalProof, signIsolatedManagedFenceEpoch,
  provisionIsolatedRecoveryProofLedger, issueManagedRecoveryReceipt, spendIsolatedManagedRecoveryReceipt,
  inspectIsolatedSpentRecoveryReceipt } from '../src/managed-schema-receipts.mjs';
import { initializeIsolatedManagedSelector, prepareIsolatedManagedSelector, inspectIsolatedManagedStartup,
  selectIsolatedOldRecovery } from '../src/managed-isolated-selector.mjs';

const one='1'.repeat(32),two='2'.repeat(32),clone='3'.repeat(32),r1='4'.repeat(32),r2='5'.repeat(32),rr='6'.repeat(32);
const paths=['home','source','custody','restoreParent','inspectionParent','rehearsalParent','keyRoot','witnessRoot','receiptRoot','controlRoot','selectorKeyRoot'];
const at=(o,name)=>path.join(o.controlRoot,name);
const expected=(o,disposition)=>assert.deepEqual(inspectIsolatedManagedStartup({...o,lock:undefined}),{disposition,serviceAdmission:false});
function readBody(file){return JSON.parse(JSON.parse(fs.readFileSync(file,'utf8')).body).value;}
function signedSelectorFixture(o,type,value){
  const existing=JSON.parse(JSON.parse(fs.readFileSync(at(o,'transition.json'),'utf8')).body);
  const body=JSON.stringify({v:1,scope:existing.scope,type,value});
  const key=fs.readFileSync(path.join(o.selectorKeyRoot,'state.key'));
  const mac=createHmac('sha256',key).update('dalan-isolated-generation-selector-v1\0').update(body).digest('hex');key.fill(0);
  const name={journal:'transition.json',selector:'selector.json',commit:'commit.json'}[type];
  fs.writeFileSync(at(o,name),JSON.stringify({body,mac})+'\n',{mode:0o600});
}
function build(t,{prepare=false}={}){
  const x=fixture(t,{candidateDigest:managedSchemaCandidateIdentity()}),o={...x.opts};
  for(const name of paths)if(!o[name]){o[name]=path.join(x.base,name);privateDir(o[name]);}
  privateFile(path.join(o.selectorKeyRoot,'state.key'),randomBytes(32));
  for(const role of ['restore-one','restore-two','rehearsal','fence','owner']){
    const k=generateKeyPairSync('ed25519');
    privateFile(path.join(o.keyRoot,role+'.pem'),k.privateKey.export({type:'pkcs8',format:'pem'}));
    privateFile(path.join(o.keyRoot,role+'.pub.pem'),k.publicKey.export({type:'spki',format:'pem'}));
  }
  const db=path.join(o.source,'data','bridge.db');
  const checkpoint=()=>writeWitness(o.witnessRoot,homeIdOf(db),{kind:'backup',state:historyState(db),issuer:'fixture-v1',copy:'fixture-copy'});
  checkpoint();
  const bundle=sealManagedRecoverySet(o);o.expectedManifestDigest=bundle.manifestDigest;
  x.advance('sealed');x.advance('restore-one');
  restoreManagedRecoverySet({...o,restoreId:one});
  const p1=signManagedRestoreProof(o,'restore-one',{restoreId:one,runId:r1});
  x.advance('restore-two');
  restoreManagedRecoverySet({...o,restoreId:two});
  const p2=signManagedRestoreProof(o,'restore-two',{restoreId:two,runId:r2});
  x.advance('rehearsal');
  const rehearsal=signManagedRehearsalProof(o,{restoreId:one,cloneId:clone,runId:rr});
  x.advance('proof-ready');provisionIsolatedRecoveryProofLedger(o);
  const fence=signIsolatedManagedFenceEpoch(o,{epoch:17,captureOrdinal:41,restoreId:one});
  const proofs={one:p1,two:p2,rehearsal,fence};
  const receipt=issueManagedRecoveryReceipt(o,proofs);
  if(prepare){
    initializeIsolatedManagedSelector(o,{oldRestoreId:one});
    spendIsolatedManagedRecoveryReceipt(o,receipt);
    prepareIsolatedManagedSelector(o,receipt);
  }
  return {o,x,bundle,proofs,receipt,checkpoint};
}
const register=process.env.DALAN_SELECTOR_TEST_CHILD==='1'?()=>{}:test;

register('an authenticated spend, not an issued receipt, prepares an isolated old rollback selector',t=>{
  const {o,receipt}=build(t);
  expected(o,'blocked');
  initializeIsolatedManagedSelector(o,{oldRestoreId:one});
  expected(o,'old-retained-fenced');
  assert.throws(()=>prepareIsolatedManagedSelector(o,receipt),{code:'managed_selector_receipt'});
  assert.deepEqual(spendIsolatedManagedRecoveryReceipt(o,receipt),{...receipt,spent:true,serviceSwitchAuthorized:false});
  const info=inspectIsolatedSpentRecoveryReceipt(o,receipt);
  assert.equal(info.captureOrdinal,41);
  assert.equal(info.serviceSwitchAuthorized,false);
  prepareIsolatedManagedSelector(o,receipt);
  expected(o,'precommit-old-retained-fenced');
  const first=selectIsolatedOldRecovery(o,receipt);
  assert.equal(first.selected,two);
  assert.deepEqual(selectIsolatedOldRecovery(o,receipt),first);
  expected(o,'old-restore-selected-fenced');
  assert.equal(readBody(at(o,'selector.json')).generation.id,two);
  assert.throws(()=>spendIsolatedManagedRecoveryReceipt(o,receipt),{code:'recovery_receipt_spent'});
});

register('the two ownership databases are not trusted from a recovered generation',t=>{
  const {o}=build(t);
  const restore=path.join(o.restoreParent,one);
  for(const rel of ['data/bridge.db.secrets/owner.sqlite','data/.bridge-restore-open.sqlite']){
    const target=path.join(restore,rel);
    assert.equal(fs.existsSync(path.join(o.source,rel)),true);
    assert.equal(fs.existsSync(target),false);
    privateFile(target,'untrusted fixture ownership bytes');
    assert.throws(()=>observeManagedRecoveryGeneration(o,one),{code:'recovery_set_invalid'});
    fs.unlinkSync(target);
  }
  assert.equal(observeManagedRecoveryGeneration(o,one).storeSchema,90);
});

register('an authentically signed rehearsal for a different target schema cannot be issued; missing spend head is typed',t=>{
  const {o,proofs,receipt}=build(t);
  const w=JSON.parse(proofs.rehearsal.body);
  w.data.trial.to+=1;
  const body=JSON.stringify(w);
  const key=fs.readFileSync(path.join(o.keyRoot,'rehearsal.pem'));
  const signature=sign(null,Buffer.from(body),key).toString('base64url');key.fill(0);
  assert.throws(()=>issueManagedRecoveryReceipt(o,{...proofs,rehearsal:{body,signature}}),{code:'recovery_proof_invalid'});
  fs.unlinkSync(path.join(o.witnessRoot,'accepted-recovery-head.json'));
  assert.throws(()=>spendIsolatedManagedRecoveryReceipt(o,receipt),{code:'recovery_receipt_state'});
});

register('preparation and rollback refuse a partial or displaced recovery generation',t=>{
  const {o,receipt}=build(t,{prepare:true});
  const restore=path.join(o.restoreParent,two);
  fs.renameSync(restore,path.join(o.restoreParent,'displaced'));
  assert.throws(()=>selectIsolatedOldRecovery(o,receipt),{code:'managed_selector_receipt'});
  assert.equal(readBody(at(o,'selector.json')).generation.id,one);
  expected(o,'blocked');
});

const candidateId='7'.repeat(32);
const oldLookalike='8'.repeat(32);
function knownObservation(o,id){
  const r=observeIsolatedSelectorGeneration(o,id);
  return {id:r.restoreId,root:r.root,contents:r.contents,schema:r.storeSchema};
}
function migrateTestCandidate(o){
  const old=path.join(o.restoreParent,one),dest=path.join(o.restoreParent,candidateId);
  // Let the actual Store migrate a second fixture copy. Keep its runtime locks,
  // migration witness and backups out of the immutable candidate image.
  const scratch=path.join(o.rehearsalParent,'selector-candidate-migration');
  fs.cpSync(old,scratch,{recursive:true,errorOnExist:true,force:false});
  const file=path.join(scratch,'data','bridge.db'), witnessDir=path.join(scratch,'migration-witness');
  privateDir(witnessDir);
  const store=new Store(file,{now:()=>1734000000000,existingDatabaseOnly:true,
    upgradeSnapshot:{configDir:path.join(scratch,'config'),witnessDir}});
  try{
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,SUPPORTED_SCHEMA_VERSION);
    const checkpoint=store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    assert.equal(checkpoint.busy,0);
    assert.ok(store.db.prepare('SELECT 1 FROM assignments WHERE request_id=?').get('historical-wal'));
  }finally{store.db.close();}
  fs.cpSync(old,dest,{recursive:true,errorOnExist:true,force:false});
  const finalDb=path.join(dest,'data','bridge.db');
  fs.copyFileSync(file,finalDb);
  fs.rmSync(finalDb+'-wal',{force:true});
  const g=knownObservation(o,candidateId);
  assert.equal(g.schema,SUPPORTED_SCHEMA_VERSION);
  return g;
}
function plantCommit(o,j,candidate,changes={}){
  signedSelectorFixture(o,'journal',{...j,phase:'candidate-selected',sequence:3});
  signedSelectorFixture(o,'selector',{transaction:j.transaction,slot:'candidate',generation:candidate});
  signedSelectorFixture(o,'commit',{transaction:j.transaction,receiptDigest:j.proof.digest,witnessHead:j.proof.witnessHead,
    generation:candidate,candidatePackage:j.proof.candidate,...changes});
}

register('a real migrated candidate is forward-only; wrong package, damaged or displaced pointer and journal stay fenced',t=>{
  const {o,receipt}=build(t,{prepare:true});
  const j=readBody(at(o,'transition.json')),candidate=migrateTestCandidate(o);
  assert.ok(![j.old.id,j.rollback.id].includes(candidate.id));
  assert.ok(![j.old.root,j.rollback.root].includes(candidate.root));
  plantCommit(o,j,candidate);
  expected(o,'recover-forward-only');
  assert.throws(()=>selectIsolatedOldRecovery(o,receipt),{code:'managed_selector_committed'});
  plantCommit(o,j,candidate,{candidatePackage:'0'.repeat(64)});
  expected(o,'blocked-commit-present');
  const foreign={...j,proof:{...j.proof,candidate:'0'.repeat(64)}};
  plantCommit(o,foreign,candidate);
  expected(o,'blocked-commit-present');
  plantCommit(o,j,candidate);
  signedSelectorFixture(o,'selector',{transaction:j.transaction,slot:'old',generation:j.old});
  expected(o,'blocked-commit-present');
  fs.writeFileSync(at(o,'selector.json'),'{partial');
  expected(o,'blocked');
  plantCommit(o,j,candidate);
  const original=path.join(o.restoreParent,candidateId),moved=path.join(o.restoreParent,'displaced');
  fs.renameSync(original,moved);
  expected(o,'blocked-commit-present');
  fs.renameSync(moved,original);
  fs.writeFileSync(at(o,'transition.json'),'corrupt');
  expected(o,'blocked');
});

for(const [label,allocation] of [['rollback','rollback'],['old','old']]){
  register('a signed commit cannot relabel the '+label+' allocation schema 92',t=>{
    const {o}=build(t,{prepare:true});
    const j=readBody(at(o,'transition.json'));
    plantCommit(o,j,{...j[allocation],schema:SUPPORTED_SCHEMA_VERSION});
    expected(o,'blocked-commit-present');
  });
}
register('distinct image with actual Store user_version 90 cannot be a candidate',t=>{
  const {o}=build(t,{prepare:true});
  const j=readBody(at(o,'transition.json'));
  fs.cpSync(path.join(o.restoreParent,one),path.join(o.restoreParent,oldLookalike),{recursive:true,errorOnExist:true,force:false});
  const observed=knownObservation(o,oldLookalike);
  assert.equal(observed.schema,90);
  assert.ok(![j.old.root,j.rollback.root].includes(observed.root));
  // The identity, extent contents and package binding are all accurate; only
  // the asserted Store schema disagrees with its actual WAL-visible value.
  plantCommit(o,j,{...observed,schema:SUPPORTED_SCHEMA_VERSION});
  expected(o,'blocked-commit-present');
});
register('altered body at the same candidate root refuses the signed commit',t=>{
  const {o}=build(t,{prepare:true});
  const j=readBody(at(o,'transition.json')),candidate=migrateTestCandidate(o);
  plantCommit(o,j,candidate);
  expected(o,'recover-forward-only');
  fs.appendFileSync(path.join(o.restoreParent,candidateId,'state','requests.jsonl'),'{"fixture":"changed bytes"}\n');
  expected(o,'blocked-commit-present');
});
register('initialized, prepared and selected rollback classifications reject changed image bytes',t=>{
  const {o,receipt}=build(t);
  initializeIsolatedManagedSelector(o,{oldRestoreId:one});
  const old=path.join(o.restoreParent,one,'state','requests.jsonl'), rollback=path.join(o.restoreParent,two,'state','requests.jsonl');
  const oldBytes=fs.readFileSync(old),rollbackBytes=fs.readFileSync(rollback);
  fs.appendFileSync(old,'changed');
  expected(o,'blocked');
  fs.writeFileSync(old,oldBytes);
  spendIsolatedManagedRecoveryReceipt(o,receipt);
  prepareIsolatedManagedSelector(o,receipt);
  assert.deepEqual(prepareIsolatedManagedSelector(o,receipt),{transaction:receipt.receiptId,
    candidate:managedSchemaCandidateIdentity(),serviceAdmission:false});
  fs.appendFileSync(rollback,'changed');
  expected(o,'blocked');
  fs.writeFileSync(rollback,rollbackBytes);
  selectIsolatedOldRecovery(o,receipt);
  expected(o,'old-restore-selected-fenced');
  fs.appendFileSync(rollback,'changed');
  expected(o,'blocked');
});
register('journal-only initialization is resumable with exact old evidence under the held lock',t=>{
  const {o}=build(t);
  const rename=fs.renameSync;
  const cut=t.mock.method(fs,'renameSync',(from,to)=>{
    if(to===at(o,'selector.json'))throw new Error('simulated interruption');
    return rename(from,to);
  });
  assert.throws(()=>initializeIsolatedManagedSelector(o,{oldRestoreId:one}),{code:'managed_selector_publication'});
  cut.mock.restore();
  assert.equal(fs.existsSync(at(o,'selector.json')),false);
  expected(o,'resume-isolated-initialize');
  assert.throws(()=>initializeIsolatedManagedSelector(o,{oldRestoreId:two}),{code:'managed_selector_state'});
  const f=path.join(o.restoreParent,one,'state','requests.jsonl'),bytes=fs.readFileSync(f);
  fs.appendFileSync(f,'corrupt');
  expected(o,'blocked');
  assert.throws(()=>initializeIsolatedManagedSelector(o,{oldRestoreId:one}),{code:'managed_selector_state'});
  fs.writeFileSync(f,bytes);
  const done=initializeIsolatedManagedSelector(o,{oldRestoreId:one});
  assert.deepEqual(initializeIsolatedManagedSelector(o,{oldRestoreId:one}),done);
  expected(o,'old-retained-fenced');
});
register('placement racing a commit preserves the committed refusal code',t=>{
  const {o,receipt}=build(t,{prepare:true});
  const rename=fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{
    const moved=rename(from,to);
    if(to===at(o,'selector.json'))privateFile(at(o,'commit.json'),'commit presence fences rollback');
    return moved;
  });
  assert.throws(()=>selectIsolatedOldRecovery(o,receipt),{code:'managed_selector_committed'});
  expected(o,'blocked');
});

register('a disk failure before pointer publication preserves only a fenced resumable intent',t=>{
  const {o,receipt}=build(t,{prepare:true});
  const rename=fs.renameSync;
  const change=t.mock.method(fs,'renameSync',(from,to)=>{
    if(to===at(o,'selector.json'))throw Object.assign(new Error('synthetic disk budget exhaustion'),{code:'ENOSPC'});
    return rename(from,to);
  });
  assert.throws(()=>selectIsolatedOldRecovery(o,receipt),{code:'managed_selector_publication'});
  expected(o,'resume-isolated-rollback');
  assert.equal(readBody(at(o,'selector.json')).generation.id,one);
  change.mock.restore();
  assert.equal(selectIsolatedOldRecovery(o,receipt).selected,two);
  expected(o,'old-restore-selected-fenced');
});

export function killSelectorFixture(cut){
  const t={after:()=>{},mock:{method(obj,key,fn){obj[key]=fn;}}};
  const {o,receipt}=build(t,{prepare:true});
  // Persist the fixture's actual canonical root map for the independent reader.
  privateFile(at(o,'fixture-roots.json'),JSON.stringify(Object.fromEntries(paths.map(name=>[name,o[name]]))));
  const rename=fs.renameSync;
  let journal=0;
  fs.renameSync=(from,to)=>{
    const name=path.basename(to),isJournal=to===at(o,'transition.json');
    if(isJournal)journal++;
    const token=isJournal?'journal-'+journal:name;
    if(cut==='before-'+token)process.kill(process.pid,'SIGKILL');
    const result=rename(from,to);
    if(cut==='after-'+token)process.kill(process.pid,'SIGKILL');
    return result;
  };
  selectIsolatedOldRecovery(o,receipt);
}
for(const [cut,disposition,selected] of [
  ['before-journal-1','precommit-old-retained-fenced',one],
  ['after-journal-1','resume-isolated-rollback',one],
  ['before-selector.json','resume-isolated-rollback',one],
  ['after-selector.json','resume-isolated-rollback',two],
  ['before-journal-2','resume-isolated-rollback',two],
  ['after-journal-2','old-restore-selected-fenced',two],
]){
  register('SIGKILL '+cut+' restarts fenced with exact selected generation and no commit',t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'selector-kill-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const cmd='const {killSelectorFixture}=await import('+JSON.stringify(import.meta.url)+');killSelectorFixture('+
      JSON.stringify(cut)+');process.exitCode=21;';
    const child=spawnSync(process.execPath,['--input-type=module','-e',cmd],{
      timeout:45_000,encoding:'utf8',env:{...process.env,TMPDIR:dir,DALAN_SELECTOR_TEST_CHILD:'1'},
    });
    assert.equal(child.signal,'SIGKILL',String(child.stderr).replaceAll(dir,'[private]'));
    const found=fs.readdirSync(dir).filter(name=>name.startsWith('dalan-recovery-set-'));
    assert.equal(found.length,1);
    const physical=fs.realpathSync(path.join(dir,found[0]));
    const o=JSON.parse(fs.readFileSync(path.join(physical,'controlRoot','fixture-roots.json'),'utf8'));
    useFixtureFilesystem(t,physical);
    expected(o,disposition);
    assert.equal(readBody(at(o,'selector.json')).generation.id,selected);
    assert.equal(fs.existsSync(at(o,'commit.json')),false);
  });
}

register('new independent facts after rollback selector placement prevent confirmation',t=>{
  const {o,receipt,checkpoint}=build(t,{prepare:true});
  const rename=fs.renameSync;let raised=false;
  t.mock.method(fs,'renameSync',(from,to)=>{
    const r=rename(from,to);
    if(to===at(o,'selector.json')&&!raised){raised=true;checkpoint();}
    return r;
  });
  assert.throws(()=>selectIsolatedOldRecovery(o,receipt),{code:'managed_selector_receipt'});
  assert.equal(readBody(at(o,'transition.json')).phase,'rolling-back');
  assert.equal(readBody(at(o,'selector.json')).generation.id,two);
  expected(o,'resume-isolated-rollback');
});

function useFixtureFilesystem(t,base){
  const statfs=fs.statfsSync;
  t.mock.method(fs,'statfsSync',(file,options)=>{
    const v=statfs(file,options);
    return !options?.bigint&&(file===base||file.startsWith(base+path.sep))?{...v,type:0xef53}:v;
  });
}
export function killInitializationOrPreparation(stage,cut){
  const t={after:()=>{},mock:{method(obj,key,fn){obj[key]=fn;}}};
  const {o,receipt}=build(t);
  if(stage==='prepare'){
    initializeIsolatedManagedSelector(o,{oldRestoreId:one});
    spendIsolatedManagedRecoveryReceipt(o,receipt);
  }
  privateFile(at(o,'fixture-roots.json'),JSON.stringify(Object.fromEntries(paths.map(name=>[name,o[name]]))));
  const rename=fs.renameSync;
  fs.renameSync=(from,to)=>{
    const name=path.basename(to);
    if(cut==='before-'+name)process.kill(process.pid,'SIGKILL');
    const moved=rename(from,to);
    if(cut==='after-'+name)process.kill(process.pid,'SIGKILL');
    return moved;
  };
  if(stage==='initialize')initializeIsolatedManagedSelector(o,{oldRestoreId:one});
  else prepareIsolatedManagedSelector(o,receipt);
  if(cut==='after-readback')process.kill(process.pid,'SIGKILL');
}
for(const [stage,cut,disposition,hasPointer] of [
  ['initialize','before-transition.json','blocked',false],
  ['initialize','after-transition.json','resume-isolated-initialize',false],
  ['initialize','before-selector.json','resume-isolated-initialize',false],
  ['initialize','after-selector.json','old-retained-fenced',true],
  ['initialize','after-readback','old-retained-fenced',true],
  ['prepare','before-transition.json','old-retained-fenced',true],
  ['prepare','after-transition.json','precommit-old-retained-fenced',true],
  ['prepare','after-readback','precommit-old-retained-fenced',true],
]){
  register('SIGKILL '+stage+' '+cut+' reopens only the exact isolated classification',t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'selector-stage-kill-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const source='const {killInitializationOrPreparation}=await import('+JSON.stringify(import.meta.url)+
      ');killInitializationOrPreparation('+JSON.stringify(stage)+','+JSON.stringify(cut)+');process.exitCode=22;';
    const child=spawnSync(process.execPath,['--input-type=module','-e',source],{
      timeout:45_000,encoding:'utf8',env:{...process.env,TMPDIR:dir,DALAN_SELECTOR_TEST_CHILD:'1'},
    });
    assert.equal(child.signal,'SIGKILL',String(child.stderr).replaceAll(dir,'[private]'));
    const named=fs.readdirSync(dir).filter(name=>name.startsWith('dalan-recovery-set-'));
    assert.equal(named.length,1);
    const physical=fs.realpathSync(path.join(dir,named[0]));
    const o=JSON.parse(fs.readFileSync(path.join(physical,'controlRoot','fixture-roots.json'),'utf8'));
    useFixtureFilesystem(t,physical);
    expected(o,disposition);
    assert.equal(fs.existsSync(at(o,'selector.json')),hasPointer);
    if(hasPointer)assert.equal(readBody(at(o,'selector.json')).generation.id,one);
    assert.equal(fs.existsSync(at(o,'commit.json')),false);
  });
}
