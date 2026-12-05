import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { localAttachmentAuthority, migrateLocalAttachments } from '../src/local-attachment-authority.mjs';

const recipient={relationship_side:'fixture requesting side',principal:'fixture worker account',route:'fixture',
  adapter_binding:'fixture adapter v1',address:'fixture address'};
const fixtureBytes=Buffer.from('inert fixture selected text');
const digest=createHash('sha256').update(fixtureBytes).digest('hex');
const cap=Symbol('inert owner capability'), input='a'.repeat(40), output='b'.repeat(40), result='c'.repeat(64);
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'attachment-authority-'));
  const file=path.join(dir,'fixture.sqlite');
  let db=new DatabaseSync(file),now=10,currentEpoch=1,advanceDuringVerify=false;
  let store;
  const tx=fn=>{
    db.exec('BEGIN IMMEDIATE');
    try {const r=fn();db.exec('COMMIT');return r;}
    catch(e){db.exec('ROLLBACK');throw e;}
  };
  const init=()=>{store=localAttachmentAuthority({
    db,now:()=>now,retentionMs:100,
    ownerHasAuthority:(_work,capability)=>capability===cap,
    workerHasAuthority:({claim_id,epoch,mode})=>claim_id===`fixture-${epoch}`&&(mode==='receipt'||epoch===currentEpoch),
    findSealedArtifact:({work,artifact_id,mode})=>({work,sealed:artifact_id==='fixture artifact',patch_sha256:digest,expires_at:120,
      ...(mode==='bytes'?{bytes:fixtureBytes}:{})}),
    verifyOwnerResult:({verification_id,input_tree,output_tree,result_sha256})=>{
      if(advanceDuringVerify)now=30;
      return verification_id==='fixture verification'&&input_tree===input&&output_tree===output&&result_sha256===result;
    },
    parentsForWork:id=>({successor:['base'],grandchild:['successor']})[id]??[],
  });};
  tx(()=>migrateLocalAttachments(db));init();
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const seal=(work,extra={})=>tx(()=>store.seal({work,capability:cap,recipient,repo:'fixture/repo',published_base:'1'.repeat(40),
    published_tree:'2'.repeat(40),input_tree:input,manifest_sha256:'3'.repeat(64),artifact_id:'fixture artifact',
    patch_sha256:digest,expires_at:30,...extra}));
  const context=(work,epoch=currentEpoch)=>({work,claim_id:`fixture-${epoch}`,epoch,recipient});
  const finish=(work,extra={})=>tx(()=>store.finish({...context(work),key:'finish-key',input_tree:input,output_tree:output,result_sha256:result,...extra}));
  const accept=(work,extra={})=>tx(()=>store.accept({work,capability:cap,key:'accept-key',
    verification_id:'fixture verification',result_sha256:result,...extra}));
  const revoke=work=>tx(()=>store.revoke({work,capability:cap}));
  return {tx,seal,context,finish,accept,revoke,get store(){return store;},
    time:t=>{now=t;}, epoch:e=>{currentEpoch=e;}, advance:()=>{advanceDuringVerify=true;},
    restart:()=>{db.close();db=new DatabaseSync(file);init();},db:()=>db};
}

test('immutable recipient and destination, live epoch on every read, and retained served facts',t=>{
  const f=fixture(t);
  const binding=f.seal('base');assert.deepEqual(f.seal('base'),binding);
  for(const [dimension,value] of [['relationship_side','other side'],['principal','other person'],['address','another place'],['adapter_binding','new adapter']]){
    const changed={...recipient,[dimension]:value};
    assert.throws(()=>f.store.admit({work:'base',recipient:changed}),{code:'attachment_audience_mismatch'});
    assert.throws(()=>f.tx(()=>f.store.read({...f.context('base'),recipient:changed})),{code:'attachment_claim_mismatch'});
    assert.throws(()=>f.seal('base',{recipient:changed}),{code:'attachment_binding_conflict'});
  }
  assert.equal(f.store.admit({work:'base',recipient}).binding_sha256,binding.binding_sha256);
  assert.throws(()=>f.store.read(f.context('base')),{code:'transaction_required'});
  const one=f.tx(()=>f.store.read(f.context('base')));assert.deepEqual(one.bytes,fixtureBytes);
  f.epoch(2);f.time(20);
  assert.throws(()=>f.tx(()=>f.store.read(f.context('base',1))),{code:'attachment_claim_mismatch'});
  assert.deepEqual(f.tx(()=>f.store.read(f.context('base'))),one);
  f.restart();
  const facts=f.store.reopen({work:'base',capability:cap});assert.equal(facts.first_served_at,10);assert.equal(facts.last_served_at,20);
  assert.equal(facts.worker_access,false);assert(!Object.hasOwn(facts,'bytes'));
  assert.doesNotMatch(JSON.stringify(f.db().prepare('SELECT binding FROM local_attachment_bindings').get()),/inert fixture selected text/);
  assert.throws(()=>f.store.reopen({work:'base',capability:'wrong'}),{code:'attachment_owner_required'});
  assert.throws(()=>f.store.assertStandingPublicationAllowed('grandchild'),{code:'attachment_standing_publication_forbidden'});
  assert.equal(f.store.assertStandingPublicationAllowed('unrelated'),true);
});
test('acceptance and revocation are ordered; exact receipts replay after expiry without new authority',t=>{
  const f=fixture(t);
  for(const w of ['accepted','revoked','expired','boundary','rollback'])f.seal(w);
  assert.equal(f.finish('accepted').authoritative,true);
  assert.throws(()=>f.accept('accepted',{verification_id:'wrong'}),{code:'attachment_result_unverified'});
  const accepted=f.accept('accepted');assert.ok(accepted.accepted);
  assert.throws(()=>f.tx(()=>f.store.read(f.context('accepted'))),{code:'attachment_terminal'});
  f.revoke('accepted');
  assert.equal(f.finish('revoked').authoritative,true);
  f.revoke('revoked');
  assert.throws(()=>f.accept('revoked'),{code:'attachment_revoked'});
  assert.equal(f.finish('boundary').authoritative,true);
  f.advance();
  assert.throws(()=>f.accept('boundary'),{code:'attachment_expired'});
  assert.equal(f.finish('expired').authoritative,false);
  assert.throws(()=>f.accept('expired'),{code:'attachment_expired'});
  assert.throws(()=>f.tx(()=>f.store.read(f.context('expired'))),{code:'attachment_expired'});
  const history=f.store.reopen({work:'accepted',capability:cap,includeBytes:true});
  assert.equal(history.worker_access,false);assert(!Object.hasOwn(history,'bytes'));
  f.restart();assert.deepEqual(f.accept('accepted'),accepted);
  assert.throws(()=>f.accept('accepted',{key:'another-key'}),{code:'attachment_receipt_conflict'});
  assert.equal(f.db().prepare("SELECT count(*) AS n FROM local_attachment_receipts WHERE kind='accept'").get().n,1);
});
