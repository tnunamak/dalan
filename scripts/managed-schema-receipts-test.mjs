import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync } from 'node:crypto';
import { fixture, identifier, privateDir, privateFile } from './managed-recovery-fixture.mjs';
import { historyState, homeIdOf, writeWitness } from '../src/restore-witness.mjs';
import { managedSchemaCandidateIdentity, observeManagedRecoveryGeneration, sealManagedRecoverySet,
  restoreManagedRecoverySet } from '../src/managed-recovery-set.mjs';
import { signManagedRestoreProof, signManagedRehearsalProof, signIsolatedManagedFenceEpoch, provisionIsolatedRecoveryProofLedger,
  issueManagedRecoveryReceipt, spendIsolatedManagedRecoveryReceipt } from '../src/managed-schema-receipts.mjs';

const one='1'.repeat(32),two='2'.repeat(32),clone='3'.repeat(32),r1='4'.repeat(32),r2='5'.repeat(32),rr='6'.repeat(32);
const dirItems=p=>fs.readdirSync(p).sort();
function build(t,{reuseRestoreForSecondSignature=false}={}){
  const x=fixture(t,{candidateDigest:managedSchemaCandidateIdentity()});
  const opts={...x.opts};
  for(const name of ['rehearsalParent','keyRoot','witnessRoot','receiptRoot']){
    opts[name]=path.join(x.base,name);privateDir(opts[name]);
  }
  for(const role of ['restore-one','restore-two','rehearsal','fence','owner']){
    const keys=generateKeyPairSync('ed25519');
    privateFile(path.join(opts.keyRoot,role+'.pem'),keys.privateKey.export({type:'pkcs8',format:'pem'}));
    privateFile(path.join(opts.keyRoot,role+'.pub.pem'),keys.publicKey.export({type:'spki',format:'pem'}));
  }
  const file=path.join(opts.source,'data','bridge.db');
  const witness=()=>writeWitness(opts.witnessRoot,homeIdOf(file),{kind:'backup',state:historyState(file),issuer:'fixture-v1',copy:'fixture-copy'});
  witness();
  const s=sealManagedRecoverySet(opts);
  opts.expectedManifestDigest=s.manifestDigest;
  x.advance('sealed');x.advance('restore-one');
  restoreManagedRecoverySet({...opts,restoreId:one});
  const p1=signManagedRestoreProof(opts,'restore-one',{restoreId:one,runId:r1});
  x.advance('restore-two');
  restoreManagedRecoverySet({...opts,restoreId:two});
  const p2=signManagedRestoreProof(opts,'restore-two',{restoreId:reuseRestoreForSecondSignature?one:two,runId:r2});
  x.advance('rehearsal');
  const proof=signManagedRehearsalProof(opts,{restoreId:one,cloneId:clone,runId:rr});
  x.advance('proof-ready');provisionIsolatedRecoveryProofLedger(opts);
  const epoch=signIsolatedManagedFenceEpoch(opts,{epoch:17,captureOrdinal:41,restoreId:one});
  return {x,opts,witness,proofs:{one:p1,two:p2,rehearsal:proof,fence:epoch}};
}

test('real schema-90 clone migrates to 92; two independently signed readbacks bind recovery and consume once',t=>{
  const {x,opts,proofs}=build(t);
  const result=JSON.parse(proofs.rehearsal.body).data.trial;
  assert.equal(result.from,90);
  assert.equal(result.to,92);
  assert.equal(result.restoreId,one);
  assert.equal(result.preDigest,observeManagedRecoveryGeneration(opts,one).contents);
  assert.deepEqual(dirItems(opts.rehearsalParent),[]);
  assert.equal(x.db.prepare('PRAGMA user_version').get().user_version,90);
  assert.equal(observeManagedRecoveryGeneration(opts,one).storeSchema,90);
  const receipt=issueManagedRecoveryReceipt(opts,proofs);
  assert.deepEqual(issueManagedRecoveryReceipt(opts,proofs),receipt);
  assert.deepEqual(spendIsolatedManagedRecoveryReceipt(opts,receipt),{...receipt,spent:true,serviceSwitchAuthorized:false});
  assert.throws(()=>spendIsolatedManagedRecoveryReceipt(opts,receipt),{code:'recovery_receipt_spent'});
  for(const counters of [{epoch:18,captureOrdinal:41},{epoch:17,captureOrdinal:42}]){
    const fence=signIsolatedManagedFenceEpoch(opts,{...counters,restoreId:one});
    assert.throws(()=>issueManagedRecoveryReceipt(opts,{...proofs,fence}),{code:'recovery_receipt_spent'});
  }
  x.advance('blocked');
  assert.throws(()=>spendIsolatedManagedRecoveryReceipt(opts,receipt),{code:'recovery_proof_stale'});
  const ledger=new DatabaseSync(path.join(opts.witnessRoot,'accepted-recovery.sqlite'),{readOnly:true});
  try {
    const row=ledger.prepare('SELECT sequence,epoch FROM accepted').get();
    assert.deepEqual({...row},{sequence:41,epoch:17});
  }finally{ledger.close();}
  assert.ok(dirItems(opts.home).includes('managed-schema-fence.json'));
});

test('mixed, altered, missing, stale, wrong-candidate and newer-witness receipts refuse',t=>{
  const {x,opts,proofs,witness}=build(t);
  assert.throws(()=>issueManagedRecoveryReceipt(opts,{...proofs,two:proofs.one}),{code:'recovery_proof_invalid'});
  assert.throws(()=>issueManagedRecoveryReceipt(opts,{...proofs,rehearsal:undefined}),{code:'recovery_proof_invalid'});
  assert.throws(()=>issueManagedRecoveryReceipt(opts,{...proofs,fence:undefined}),{code:'recovery_proof_invalid'});
  const altered={...proofs.rehearsal,body:proofs.rehearsal.body.replace('"to":92','"to":93')};
  assert.throws(()=>issueManagedRecoveryReceipt(opts,{...proofs,rehearsal:altered}),{code:'recovery_proof_invalid'});
  const file=path.join(opts.home,'managed-schema-fence.json'),before=fs.readFileSync(file);
  const f=JSON.parse(before.toString('utf8'));
  fs.writeFileSync(file,JSON.stringify({...f,candidate:'9'.repeat(64)}));
  assert.throws(()=>issueManagedRecoveryReceipt(opts,proofs),e=>e.code==='recovery_set_stale'||e.code==='recovery_proof_stale');
  fs.writeFileSync(file,before);
  const receipt=issueManagedRecoveryReceipt(opts,proofs);
  assert.throws(()=>spendIsolatedManagedRecoveryReceipt(opts,{...receipt,digest:'a'.repeat(64)}),{code:'recovery_proof_invalid'});
  witness();
  assert.throws(()=>spendIsolatedManagedRecoveryReceipt(opts,receipt),{code:'recovery_proof_stale'});
  assert.ok(dirItems(x.opts.home).includes('managed-schema-fence.json'));
});

test('separately authenticated head refuses truncation of a spent ledger',t=>{
  const {opts,proofs}=build(t);
  const receipt=issueManagedRecoveryReceipt(opts,proofs);
  spendIsolatedManagedRecoveryReceipt(opts,receipt);
  const ledger=new DatabaseSync(path.join(opts.witnessRoot,'accepted-recovery.sqlite'));
  ledger.exec('DELETE FROM accepted');ledger.close();
  assert.throws(()=>spendIsolatedManagedRecoveryReceipt(opts,receipt),{code:'recovery_receipt_state'});
  assert.throws(()=>provisionIsolatedRecoveryProofLedger(opts),{code:'recovery_receipt_state'});
});

export function killBeforeReceiptPublication() {
  const t={after:()=>{},mock:{method(obj,key,fn){obj[key]=fn;}}};
  const {opts,proofs}=build(t);
  const link=fs.linkSync;
  fs.linkSync=(from,to)=>{
    if(to===path.join(opts.receiptRoot,identifier+'.json'))process.kill(process.pid,'SIGKILL');
    return link(from,to);
  };
  issueManagedRecoveryReceipt(opts,proofs);
}

test('SIGKILL after the receipt file fsync and before exclusive publication leaves no accepted name',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'managed-receipt-kill-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cmd="const {killBeforeReceiptPublication}=await import("+JSON.stringify(import.meta.url)+");killBeforeReceiptPublication();process.exitCode=21;";
  const r=spawnSync(process.execPath,['--input-type=module','-e',cmd],{
    timeout:30_000,encoding:'utf8',env:{...process.env,TMPDIR:dir},
  });
  assert.equal(r.signal,'SIGKILL',String(r.stderr).replaceAll(dir,'[private]'));
  const names=dirItems(dir).filter(name=>name.startsWith('dalan-recovery-set-'));
  assert.equal(names.length,1);
  const roots=path.join(dir,names[0]);
  assert.ok(dirItems(path.join(roots,'home')).includes('managed-schema-fence.json'));
  assert.ok(dirItems(path.join(roots,'receiptRoot')).every(name=>name.startsWith('.receipt-')));
});

test('two actual signatures over the same restored generation are not independent readback proofs',t=>{
  const {opts,proofs}=build(t,{reuseRestoreForSecondSignature:true});
  assert.throws(()=>issueManagedRecoveryReceipt(opts,proofs),{code:'recovery_proof_stale'});
  assert.deepEqual(dirItems(opts.receiptRoot),[]);
});

test('a newer independent witness racing receipt consumption never authorizes a switch',t=>{
  const {opts,proofs,witness}=build(t);
  const receipt=issueManagedRecoveryReceipt(opts,proofs);
  const exec=DatabaseSync.prototype.exec;
  let raced=false;
  const intercept=t.mock.method(DatabaseSync.prototype,'exec',function(query){
    const changed=exec.call(this,query);
    if(query==='COMMIT'&&!raced){raced=true;witness();}
    return changed;
  });
  assert.throws(()=>spendIsolatedManagedRecoveryReceipt(opts,receipt),{code:'recovery_proof_stale'});
  assert.equal(raced,true);
  intercept.mock.restore();
  const ledger=new DatabaseSync(path.join(opts.witnessRoot,'accepted-recovery.sqlite'),{readOnly:true});
  try {
    const row=ledger.prepare('SELECT sequence,epoch FROM accepted').get();
    assert.deepEqual({...row},{sequence:41,epoch:17});
  }finally{ledger.close();}
});

test('a changed frozen source cannot reuse otherwise intact signed readbacks',t=>{
  const {opts,proofs}=build(t);
  fs.appendFileSync(path.join(opts.source,'state','requests.jsonl'),'{"new":true}\n');
  assert.throws(()=>issueManagedRecoveryReceipt(opts,proofs),{code:'recovery_set_stale'});
  assert.deepEqual(dirItems(opts.receiptRoot),[]);
});

test('a byte-identical sibling without a slice-2 allocation cannot be signed as a restoration',t=>{
  const {opts}=build(t);
  const sibling='8'.repeat(32);
  fs.cpSync(path.join(opts.restoreParent,one),path.join(opts.restoreParent,sibling),{recursive:true});
  assert.throws(()=>observeManagedRecoveryGeneration(opts,sibling),{code:'recovery_set_invalid'});
});

test('the receipt check uses the shared fixture consumer preload',()=>{
  assert.equal(globalThis[Symbol.for('dalan.fixture.runtime')],true);
});
