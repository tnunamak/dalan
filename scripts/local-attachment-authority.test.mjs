import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { localAttachmentAuthority, migrateLocalAttachments } from '../src/local-attachment-authority.mjs';
import { spawnSync } from 'node:child_process';
import { captureLocalAttachment } from '../src/local-attachment-capture.mjs';
import { localAttachmentSnapshots } from '../src/local-attachment-snapshot.mjs';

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

function snapshotFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'snapshot-fixture-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  const git = (...args) => {
    const r = spawnSync('git',['-C',dir,...args]);
    assert.equal(r.status,0,r.stderr.toString());
    return r.stdout;
  };
  const blob = path.join(dir,'notes.txt');
  const write = s => fs.writeFileSync(blob,s);
  git('init','-q');
  git('config','user.name','Fixture');
  git('config','user.email','fixture@example.invalid');
  write('published\n');
  git('add','.'); git('commit','-qm','base');
  const publishedBase=git('rev-parse','HEAD').toString().trim();
  write('chosen lines\n');
  const capture = {checkout:dir, repo:'fixture/repo', publishedBase,paths:['notes.txt'],
    policy:{excludedPaths:[],credentialPathTerms:[]}};
  const input=captureLocalAttachment(capture);
  git('add','notes.txt');
  const inputTree=git('write-tree').toString().trim();
  write('result lines\n'); git('add','notes.txt');
  const outputTree=git('write-tree').toString().trim();
  const outputDelta=git('diff-tree','--no-commit-id','-r','-p','--full-index',inputTree,outputTree);
  git('reset','--quiet',publishedBase); write('chosen lines\n');
  const initialIndex=fs.readFileSync(path.join(dir,'.git','index'));
  const tx=fn=>{
    db.exec('BEGIN IMMEDIATE');
    try {const value=fn();db.exec('COMMIT');return value;}
    catch(e){db.exec('ROLLBACK');throw e;}
  };
  tx(()=>{migrateLocalAttachments(db);db.exec('CREATE TABLE fixtures(id TEXT PRIMARY KEY, metadata TEXT, bytes BLOB)');});
  const work='fixture-work',owner=Symbol('fixture owner'),actor=Symbol('fixture worker');
  const recipient={relationship_side:'sending side',principal:'reader',route:'local',adapter_binding:'fixture v1',address:'fixture address'};
  const state={now:3,consent:true,epoch:1,recipient, duringMetadata(){}};
  const approval={recipient,manifest_sha256:input.manifest_sha256,patch_sha256:input.manifest.patch_sha256,expires_at:20};
  const getArtifact=({work,artifact_id,mode})=>{
    const row=db.prepare('SELECT * FROM fixtures WHERE id=?').get(artifact_id);
    if (!row) return null;
    const metadata=JSON.parse(row.metadata);
    if(metadata.work!==work)return null;
    if(mode==='metadata')state.duringMetadata();
    return {...metadata,...(mode==='bytes'?{bytes:Buffer.from(row.bytes)}:{})};
  };
  const authority=localAttachmentAuthority({db,now:()=>state.now,retentionMs:20,
    ownerHasAuthority:(_work,value)=>value===owner, workerHasAuthority:({claim_id,epoch})=>
      claim_id==='fixture-claim'&&epoch===state.epoch, findSealedArtifact:getArtifact,
    verifyOwnerResult:()=>false, parentsForWork:()=>[]});
  const seam=localAttachmentSnapshots({db,authority,now:()=>state.now,getArtifact,
    resolveRecipient:({actor:value})=>value===owner||value===actor?state.recipient:null,
    hasConsent:(intent)=>state.consent&&intent.work===work&&intent.patch_sha256===approval.patch_sha256&&
      intent.manifest_sha256===approval.manifest_sha256&&intent.expires_at===approval.expires_at,
    putArtifact:({work,manifest,bytes,expires_at,patch_sha256})=>{
      db.prepare('INSERT INTO fixtures VALUES(?,?,?)').run('fixture-artifact',
        JSON.stringify({work,manifest,sealed:true,expires_at,patch_sha256}),bytes);
      return 'fixture-artifact';
    }});
  const seal=(extra={})=>tx(()=>seam.seal({owner,work,...capture,approval,...extra}));
  const read=(extra={})=>tx(()=>seam.read({work,actor,claim_id:'fixture-claim',epoch:1,...extra}));
  const verify=(binding_sha256,extra={})=>tx(()=>seam.verify({work,owner,checkout:dir,binding_sha256,
    outputDelta,deltaBase:inputTree,outputTree,...extra}));
  return {tx,authority,work,owner,recipient,state,seal,read,verify,write,input,inputTree,outputTree,db,
    unchanged:()=>{assert.deepEqual(fs.readFileSync(path.join(dir,'.git','index')),initialIndex);
      assert.equal(git('rev-parse','HEAD').toString().trim(),publishedBase);}};
}

test('exact snapshot, authenticated audience, current claim and later owner proof',t=>{
  const f=snapshotFixture(t);
  const receipt=f.seal();
  assert.deepEqual(f.seal(),receipt);
  assert.equal(receipt.input_tree,f.inputTree);
  assert.equal(receipt.bytes,undefined);
  f.state.recipient=null;
  assert.throws(()=>f.read(),{code:'attachment_recipient_unavailable'});
  for(const k of Object.keys(f.recipient)){
    f.state.recipient={...f.recipient,[k]:'different'};
    assert.throws(()=>f.read(),{code:'attachment_audience_mismatch'});
  }
  f.state.recipient=f.recipient;
  assert.throws(()=>f.read({claim_id:'not current'}),{code:'attachment_claim_mismatch'});
  f.state.epoch=2;
  assert.throws(()=>f.read(),{code:'attachment_claim_mismatch'});
  f.state.duringMetadata=()=>{f.state.consent=false;};
  assert.throws(()=>f.read({epoch:2}),{code:'attachment_consent_unavailable'});
  assert.equal(f.db.prepare('SELECT first_served_at FROM local_attachment_bindings').get().first_served_at,null);
  f.state.duringMetadata=()=>{f.state.epoch=3;};
  f.state.consent=true;
  assert.throws(()=>f.read({epoch:2}),{code:'attachment_claim_mismatch'});
  f.state.duringMetadata=()=>{};
  const received=f.read({epoch:3});
  assert.equal(received.manifest.input_tree,f.inputTree);
  assert.deepEqual(received.bytes,f.input.patch);
  assert.throws(()=>f.verify('a'.repeat(64)),{code:'attachment_result_binding_mismatch'});
  const proof=f.verify(receipt.binding_sha256);
  assert.equal(proof.output_tree,f.outputTree);
  assert.equal(proof.assertCallerUnchanged(),true);
  f.write('caller changed\n');
  assert.throws(proof.assertCallerUnchanged,{code:'attachment_caller_conflict'});
  assert.throws(()=>f.verify(receipt.binding_sha256),{code:'attachment_caller_conflict'});
  f.unchanged();
});

test('invalid capture, missing consent, revoked or expired snapshot never releases bytes',t=>{
  const f=snapshotFixture(t);
  assert.throws(()=>f.seal({owner:null}),{code:'attachment_owner_required'});
  f.state.consent=false;
  assert.throws(()=>f.seal(),{code:'attachment_consent_unavailable'});
  f.state.consent=true;
  f.write('changed before sealing\n');
  assert.throws(()=>f.seal(),{code:'attachment_snapshot_changed'});
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fixtures').get().n,0);
  f.write('chosen lines\n');
  const r=f.seal();
  f.state.now=20;
  assert.throws(()=>f.read(),{code:'attachment_input_expired'});
  f.state.now=3;
  f.tx(()=>f.authority.revoke({work:f.work,capability:f.owner}));
  assert.throws(()=>f.read(),{code:'attachment_revoked'});
  assert.throws(()=>f.verify(r.binding_sha256),{code:'attachment_revoked'});
  f.unchanged();
});

test('RevocationCannotReviveFinishOrRecipient',t=>{
  const queueDir=fs.mkdtempSync(path.join(os.tmpdir(),'revoked-finish-queue-'));
  const file=path.join(queueDir,'bridge.db');
  const open=()=>new Store(file,{allowDefaultHomeMigration:true});
  let queue=open();
  t.after(()=>{queue.db.close();fs.rmSync(queueDir,{recursive:true,force:true});});
  const owner='inert-fixture-owner', rel='rel_exact';
  queue.db.prepare(`INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at)
    VALUES(?,'requester','fixture-side','outbound_only','unknown','none',?)`).run(rel,queue.stamp());
  for(const work of ['retained','unsubmitted']){
    queue.submit({schema_version:1,request_id:work,brief:'Return one inert label.',inputs:[],
      expected_output:'text',execution_scope:'read-only'},{mode:'none'},null,owner);
    queue.db.prepare('UPDATE assignments SET relationship_id=? WHERE request_id=?').run(rel,work);
  }
  const done=queue.claim('retained','fixture runner');
  queue.finish('retained',done.claim_id,'completed','kept','original label');
  const report=queue.get('retained').report;
  const pending=queue.claim('unsubmitted','fixture runner');
  assert.equal(queue.endRelationship(rel).fenced,1);
  queue.db.close();
  queue=open();
  assert.throws(()=>queue.finish('unsubmitted',pending.claim_id,'completed','late','not a new report'),
    /assignment_cancelled.*requester_authority_revoked/);
  assert.equal(queue.get('unsubmitted').report,null);
  assert.throws(()=>queue.owner('retained',owner),error=>error.owner_access_unavailable===true&&!error.message.includes('retained'),'the ended requester can no longer read the retained work');
  // Ending the requester closes the unsent wake it was owed (r091-v3-w6-revoked-worker); the committed result itself is untouched.
  const kept=queue.get('retained').report;
  assert.equal(kept.result,'original label');assert.equal(typeof kept.receipt_id,'string');
  for(const field of ['receipt_id','outcome','summary','result','claim_id','created_at'])assert.deepEqual(kept[field],report[field],`the committed report keeps its ${field}`);

  // The separate registered local-attachment recipient route is not the owner receipt.
  const f=fixture(t);
  f.seal('retained'); f.seal('unsubmitted');
  const original=f.finish('retained');
  assert.equal(original.authoritative,true);
  const accepted=f.accept('retained');
  const exact=f.context('unsubmitted');
  assert.deepEqual(f.tx(()=>f.store.read(exact)).bytes,fixtureBytes);
  f.time(20);
  f.revoke('unsubmitted');
  f.revoke('retained');
  f.restart();

  const read=()=>f.tx(()=>f.store.read(exact));
  assert.throws(read,{code:'attachment_revoked'},'the same previously authorized recipient is now denied');
  assert.throws(()=>f.store.admit({work:exact.work,recipient}),{code:'attachment_revoked'});
  const late=f.finish(exact.work);
  assert.equal(late.authoritative,false,'late evidence is not an authoritative finish');
  assert.deepEqual(f.finish(exact.work),late,'the exact late retry stays historical');
  assert.throws(()=>f.accept(exact.work),{code:'attachment_revoked'});
  assert.equal(f.db().prepare('SELECT finished FROM local_attachment_bindings WHERE work=?').get(exact.work).finished,null);

  const retained=f.db().prepare('SELECT finished FROM local_attachment_bindings WHERE work=?').get('retained');
  assert.deepEqual(JSON.parse(retained.finished),original);
  assert.deepEqual(f.accept('retained'),accepted,'owner can recover the prior exact receipt without granting a new acceptance');
  assert.throws(()=>f.store.reopen({work:'retained',capability:exact.recipient,includeBytes:true}),{code:'attachment_owner_required'});
  assert.equal(f.store.reopen({work:'retained',capability:cap}).worker_access,false);
});
