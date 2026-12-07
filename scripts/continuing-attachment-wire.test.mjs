import assert from 'node:assert/strict';
import { test } from 'node:test';
test('an unqualified route has no attachment gateway',async()=>{
  const {createLocalAttachmentArtifactGateway}=await import('../src/local-attachment-gateway.mjs');
  const gateway=createLocalAttachmentArtifactGateway({});
  assert.throws(()=>gateway.seal({work:'fixture-work'}),{code:'attachment_recipient_unavailable'});
  assert.throws(()=>gateway.read({work:'fixture-work'}),{code:'attachment_recipient_unavailable'});
});

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';
import { localAttachmentAuthority, migrateLocalAttachments } from '../src/local-attachment-authority.mjs';
import { captureLocalAttachment } from '../src/local-attachment-capture.mjs';
import { localAttachmentSnapshots } from '../src/local-attachment-snapshot.mjs';
import { createLocalAttachmentArtifactGateway } from '../src/local-attachment-gateway.mjs';
import { createArtifactDownloadGuard } from '../src/protocol-artifact-commands.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
test('qualified snapshot wire scopes each chunk, owner proof, expiry, and omissions',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'attachment-wire-fixture-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const git=(...args)=>{
    const call=spawnSync('git',['-C',dir,...args]);assert.equal(call.status,0,call.stderr.toString());return call.stdout.toString().trim();
  };
  const write=(name,text)=>fs.writeFileSync(path.join(dir,name),text);
  git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
  write('notes.txt','published line\n');git('add','.');git('commit','-qm','published fixture');
  const base=git('rev-parse','HEAD');
  write('notes.txt',Array.from({length:1400},(_,i)=>'Selected fixture row '+i+' for verification').join('\n')+'\n');
  write('withheld.txt','Fixture-only excluded document.\n');
  const policy={excludedPaths:['withheld.txt'],credentialPathTerms:[]};
  const input={checkout:dir,repo:'fixture/repo',publishedBase:base,paths:['notes.txt','withheld.txt'],policy};
  const expected=captureLocalAttachment(input);
  assert.ok(expected.patch.length>18432);
  const transaction=fn=>{
    db.exec('BEGIN IMMEDIATE');
    try {const result=fn();db.exec('COMMIT');return result;}
    catch(e){db.exec('ROLLBACK');throw e;}
  };
  transaction(()=>{migrateLocalAttachments(db);db.exec('CREATE TABLE private_artifacts(id TEXT PRIMARY KEY, metadata TEXT, bytes BLOB)');});
  const work='fixture-work',owner=Symbol('owner'),worker=Symbol('worker'),untrusted=Symbol('someone else');
  const registered={relationship_side:'outbound',principal:'fixture identity',route:'local fixture',
    adapter_binding:'fixture adapter v1',address:'synthetic inbox'};
  const approval={recipient:registered,manifest_sha256:expected.manifest_sha256,patch_sha256:expected.manifest.patch_sha256,expires_at:30};
  let now=1,epoch=1,consent=true,routes=null,authenticated=registered,phaseScan=()=>{};
  const getArtifact=({work,artifact_id,mode})=>{
    const row=db.prepare('SELECT * FROM private_artifacts WHERE id=?').get(artifact_id);
    if(!row)return null;
    const record=JSON.parse(row.metadata);
    if(record.work!==work)return null;
    return {...record,...(mode==='bytes'?{bytes:Buffer.from(row.bytes)}:{})};
  };
  const authority=localAttachmentAuthority({db,now:()=>now,retentionMs:50,
    ownerHasAuthority:(id,token)=>id===work&&token===owner,
    workerHasAuthority:c=>c.work===work&&c.claim_id==='fixture live lease'&&c.epoch===epoch,
    findSealedArtifact:getArtifact,verifyOwnerResult:()=>false,parentsForWork:()=>[]});
  const resolveRecipient=({actor})=>actor===owner?routes:actor===worker?authenticated:null;
  const snapshots=localAttachmentSnapshots({db,authority,now:()=>now,resolveRecipient,hasConsent:()=>consent,getArtifact,
    putArtifact:({work,bytes,manifest,expires_at,patch_sha256})=>{
      db.prepare('INSERT INTO private_artifacts VALUES(?,?,?)').run('fixture artifact',
        JSON.stringify({work,manifest,expires_at,patch_sha256,sealed:true}),bytes);
      return 'fixture artifact';
    }});
  const scanner=createArtifactDownloadGuard();
  let scans=0;
  const gate=createLocalAttachmentArtifactGateway({transaction,snapshots,registeredDestination:()=>routes,
    authenticatedDestination:resolveRecipient,downloadGuard:args=>{scans++;scanner(args);phaseScan();}});
  const options={work,owner,...input,approval};
  assert.throws(()=>gate.seal({...options,checkout:'/not/read'}),{code:'attachment_recipient_unavailable'});
  assert.equal(db.prepare('SELECT count(*) AS n FROM private_artifacts').get().n,0);
  routes=registered;
  const sealed=gate.seal(options);
  assert.equal(sealed.input_tree,expected.manifest.input_tree);
  assert.equal(sealed.omitted[0].path,'withheld.txt');
  const context={work,actor:worker,claim_id:'fixture live lease',epoch,binding_sha256:sealed.binding_sha256};
  assert.throws(()=>gate.read({...context,actor:untrusted}),{code:'attachment_recipient_unavailable'});
  assert.throws(()=>gate.read({...context,binding_sha256:'b'.repeat(64)}),{code:'attachment_artifact_mismatch'});
  assert.throws(()=>gate.read({...context,claim_id:'previous'}),{code:'attachment_claim_mismatch'});
  assert.equal(scans,0);
  phaseScan=()=>{consent=false;};
  assert.throws(()=>gate.read(context),{code:'attachment_consent_unavailable'});
  assert.equal(db.prepare('SELECT first_served_at FROM local_attachment_bindings').get().first_served_at,null);
  phaseScan=()=>{};consent=true;
  const first=gate.read(context);
  assert.equal(first.owner_manifest_sha256,expected.manifest_sha256);
  assert.equal(first.manifest_sha256,sha(Buffer.from(canonicalJson(first.manifest))));
  assert.equal(first.manifest.input_tree,expected.manifest.input_tree);
  assert.equal(first.manifest.omitted_count,1);
  assert.ok(!JSON.stringify(first).includes('withheld.txt'));
  const chunks=[Buffer.from(first.data_base64,'base64')];
  assert.ok(first.next_offset>0);
  const remaining={...context,patch_sha256:first.sha256,offset:first.next_offset};
  assert.throws(()=>gate.read({...remaining,patch_sha256:'c'.repeat(64)}),{code:'attachment_artifact_mismatch'});
  for(const key of Object.keys(registered)){
    authenticated={...registered,[key]:'changed'};
    assert.throws(()=>gate.read(remaining),{code:'attachment_audience_mismatch'});
  }
  authenticated=registered;
  epoch=2;
  assert.throws(()=>gate.read(remaining),{code:'attachment_claim_mismatch'});
  epoch=1;
  now=30;
  assert.throws(()=>gate.read(remaining),{code:'attachment_input_expired'});
  now=2;
  let offset=first.next_offset;
  while(offset!==null) {
    const chunk=gate.read({...remaining,offset});
    chunks.push(Buffer.from(chunk.data_base64,'base64'));
    offset=chunk.next_offset;
  }
  assert.deepEqual(Buffer.concat(chunks),expected.patch);
  const verifyOptions={work,owner,checkout:dir,binding_sha256:sealed.binding_sha256,outputDelta:Buffer.alloc(0),
    deltaBase:expected.manifest.input_tree,outputTree:expected.manifest.input_tree};
  assert.throws(()=>gate.verify({...verifyOptions,owner:untrusted}),{code:'attachment_recipient_unavailable'});
  assert.throws(()=>gate.verify({...verifyOptions,deltaBase:expected.manifest.published_tree}),{code:'attachment_artifact_mismatch'});
  const proof=gate.verify(verifyOptions);
  assert.equal(proof.input_tree,expected.manifest.input_tree);
  assert.equal(proof.assertCallerUnchanged(),true);
  write('notes.txt','changed independently');
  assert.throws(proof.assertCallerUnchanged,{code:'attachment_caller_conflict'});
  transaction(()=>authority.revoke({work,capability:owner}));
  assert.throws(()=>gate.read(remaining),{code:'attachment_revoked'});
});

import {Store} from '../src/store.mjs';
test('runtime lists unqualified attached jobs as blocked and creates no lease, while ordinary work stays usable',t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'attached-admission-fixture-'));
  const store=new Store(path.join(folder,'bridge.db'));
  t.after(()=>{store.db.close();fs.rmSync(folder,{recursive:true,force:true});});
  const attached='fixture_attached_unqualified',ordinary='fixture_ordinary_context';
  const submit=request_id=>store.submit({schema_version:1,request_id,brief:'Inert fixture work',inputs:[],
    expected_output:'One result',execution_scope:'read-only'},{mode:'none'},null,'fixture owner');
  submit(attached);submit(ordinary);
  store.db.prepare('INSERT INTO local_attachment_bindings(work,identity,binding) VALUES(?,?,?)').run(attached,'fixture marker','{}');
  assert.throws(()=>store.claim(attached,'host','fixture subject',6),/attachment_recipient_unavailable/);
  assert.equal(store.get(attached).claim??null,null);
  const queued=store.listPending('dot');
  assert.equal(queued.find(r=>r.request_id===attached).blocked,true);
  assert.equal(queued.find(r=>r.request_id===attached).block_reason,'attachment_recipient_unavailable');
  assert.equal(queued.find(r=>r.request_id===ordinary).blocked,undefined);
  const grant=store.claim(ordinary,'host','fixture subject',6);
  assert.ok(grant.claim_id);
  // Inert control: a job that acquires a binding later cannot create a new epoch
  // through the explicit resume path either; its old lease is not falsely revoked.
  store.db.prepare('INSERT INTO local_attachment_bindings(work,identity,binding) VALUES(?,?,?)').run(ordinary,'fixture marker','{}');
  assert.throws(()=>store.resume(ordinary,'fixture subject'),/attachment_recipient_unavailable/);
  assert.equal(store.get(ordinary).claim.epoch,grant.epoch);
});
