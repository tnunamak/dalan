import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fixture, hash, privateDir, privateFile } from './managed-recovery-fixture.mjs';
import { historyState, homeIdOf, writeWitness } from '../src/restore-witness.mjs';
import { managedSchemaCandidateIdentity, observeManagedRecoveryGeneration, sealManagedRecoverySet,
  restoreManagedRecoverySet } from '../src/managed-recovery-set.mjs';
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
  expected(o,'precommit-old-retained-fenced');
});

register('forward-only recovery is a fenced classification; damaged journal, torn selector or displaced candidate never open admission',t=>{
  const {o,receipt}=build(t,{prepare:true});
  // A future-format signed commit is a synthetic startup fixture, not a commit
  // writer in this slice. It allows testing the observer's no-rollback branch.
  const j=readBody(at(o,'transition.json'));
  const candidate={...j.rollback,schema:92};
  signedSelectorFixture(o,'journal',{...j,phase:'candidate-selected',sequence:3});
  signedSelectorFixture(o,'selector',{transaction:j.transaction,slot:'candidate',generation:candidate});
  signedSelectorFixture(o,'commit',{transaction:j.transaction,receiptDigest:j.proof.digest,witnessHead:j.proof.witnessHead,generation:candidate});
  fs.appendFileSync(path.join(o.restoreParent,two,'state','requests.jsonl'),'{"fixture":"postcommit write"}\n');
  expected(o,'recover-forward-only');
  assert.throws(()=>selectIsolatedOldRecovery(o,receipt),{code:'managed_selector_committed'});
  signedSelectorFixture(o,'selector',{transaction:j.transaction,slot:'old',generation:j.old});
  expected(o,'blocked-commit-present');
  fs.writeFileSync(at(o,'selector.json'),'{partial');
  expected(o,'blocked');
  signedSelectorFixture(o,'selector',{transaction:j.transaction,slot:'candidate',generation:candidate});
  fs.writeFileSync(at(o,'transition.json'),'corrupt');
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
