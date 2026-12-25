import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { captureLocalAttachment } from '../src/local-attachment-capture.mjs';
import { localAttachmentAuthority } from '../src/local-attachment-authority.mjs';
import { createLocalAttachmentResults, localAttachmentVerificationMatches, localAttachmentCounters,
  reconstructAttachmentTrees, LOCAL_ATTACHMENT_ENVELOPE } from '../src/local-attachment-result-route.mjs';
import { materialize } from '../src/patch-apply.mjs';
import { lifecycleMetrics } from '../src/lifecycle.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const git=(cwd,...args)=>{const p=spawnSync('git',['-C',cwd,...args]);assert.equal(p.status,0,p.stderr.toString());return p.stdout;};
const get=(cwd,...args)=>git(cwd,...args).toString().trim();
const owner='fixture owner capability';
const recipient={relationship_side:'worker',principal:'builtin:fixture',route:'bridge-workspace',adapter_binding:'dalan-workspace/1',address:'fixture'};

// A published base, a caller edit sent as an attachment, and a workspace where the worker edits the line that edit introduced.
function fixture(t, names=[]) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'attachment-result-route-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const mirror=path.join(root,'mirror');fs.mkdirSync(mirror);
  for(const name of names) fs.writeFileSync(path.join(mirror,name),'base\n');
  git(mirror,'init','-q');git(mirror,'config','user.name','Fixture');git(mirror,'config','user.email','fixture@example.invalid');
  fs.writeFileSync(path.join(mirror,'note.txt'),'base\n');git(mirror,'add','.');git(mirror,'commit','-qm','published');
  const base=get(mirror,'rev-parse','HEAD');
  const caller=path.join(root,'caller');git(root,'clone','-q',mirror,caller);
  fs.writeFileSync(path.join(caller,'note.txt'),'base\nattached line\n');
  const captured=captureLocalAttachment({checkout:caller,repo:'fixture/repo',publishedBase:base,paths:['note.txt'],policy:{excludedPaths:[],credentialPathTerms:[]}});
  const work=path.join(root,'work');git(mirror,'worktree','add','-q','--detach',work,base);
  spawnSync('git',['-C',work,'apply','-'],{input:captured.patch});
  git(work,'-c','user.name=b','-c','user.email=b@example.invalid','commit','-qam','input');
  const inputCommit=get(work,'rev-parse','HEAD');
  fs.writeFileSync(path.join(work,'note.txt'),'base\nworker rewrote attached line\n');
  for(const name of names) fs.writeFileSync(path.join(work,name),'changed\n');
  const delta=git(work,'diff','--no-ext-diff','--no-textconv','--binary',inputCommit);
  return {root,mirror,caller,work,base,captured,delta,inputCommit};
}

function harness(t,f,{work='req_attachment_bound'}={}) {
  let ms=1000;
  const s=new Store(':memory:',{now:()=>ms});t.after(()=>s.db.close());
  s.db.exec('CREATE TABLE IF NOT EXISTS local_attachment_manifests(work TEXT PRIMARY KEY, manifest_json TEXT NOT NULL, manifest_sha256 TEXT NOT NULL, created_at INTEGER NOT NULL)');
  s.db.exec('CREATE TABLE IF NOT EXISTS local_attachment_refusals(id INTEGER PRIMARY KEY, work TEXT, code TEXT NOT NULL, created_at INTEGER NOT NULL)');
  for(const id of [work,'req_published_only','req_follow_up'])
    s.submit({schema_version:1,request_id:id,brief:'fixture',inputs:[],expected_output:'fixture',execution_scope:'read-only'},{mode:'none'},'','owner');
  const put=(id,kind,bytes,claim='claim_fixture',epoch=1)=>{
    const file=path.join(f.root,id);fs.writeFileSync(file,bytes);
    s.db.prepare('INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,origin_claim_id,origin_epoch) VALUES(?,?,?,?,?,?,?,1,?,?,?)')
      .run(id,work,claim,kind,file,bytes.length,sha(bytes),new Date(ms).toISOString(),claim,epoch);
    return {artifact_id:id,sha256:sha(bytes),size:bytes.length};
  };
  put('art_attachment_input','local_attachment',f.captured.patch);
  let claimLive=true;
  const authority=localAttachmentAuthority({db:s.db,now:()=>ms,retentionMs:10000,ownerHasAuthority:(_,c)=>c===owner,
    workerHasAuthority:({claim_id,epoch,mode})=>claim_id==='claim_fixture'&&epoch===1&&(mode==='receipt'||claimLive),
    findSealedArtifact:({work:w,artifact_id})=>{const r=s.db.prepare("SELECT * FROM artifacts WHERE id=? AND request_id=? AND kind='local_attachment'").get(artifact_id,w);
      return r&&{work:w,sealed:true,patch_sha256:r.sha256,expires_at:5000,bytes:fs.readFileSync(r.path)};},
    verifyOwnerResult:args=>localAttachmentVerificationMatches(s.db,args),parentsForWork:()=>[]});
  const m=f.captured.manifest;
  const binding=s.transaction(()=>authority.seal({work,capability:owner,recipient,repo:m.repo,published_base:m.published_base,published_tree:m.published_tree,
    input_tree:m.input_tree,manifest_sha256:f.captured.manifest_sha256,artifact_id:'art_attachment_input',patch_sha256:m.patch_sha256,expires_at:5000}));
  s.db.prepare('INSERT INTO local_attachment_manifests VALUES(?,?,?,?)').run(work,JSON.stringify(m),f.captured.manifest_sha256,ms);
  const results=createLocalAttachmentResults({db:s.db,authority,now:()=>ms,mirrorFor:()=>f.mirror,
    readManifest:w=>{const r=s.db.prepare('SELECT * FROM local_attachment_manifests WHERE work=?').get(w);return r&&{manifest:JSON.parse(r.manifest_json),manifest_sha256:r.manifest_sha256};},
    recipientFor:()=>recipient,ownerCapability:()=>owner});
  s.localAttachmentResults=results;
  const delta=put('art_worker_delta','patch',f.delta);
  // Finish as the bridge does: envelope from the workspace, then the receipt, in one transaction; the job is then finished.
  const finish=()=>s.transaction(()=>{
    const env=results.envelope({work,repoDir:f.work,delta});
    const local_attachment=results.finish({work,claim_id:'claim_fixture',epoch:1,recipient},env);
    if(!s.db.prepare('SELECT 1 FROM reports WHERE request_id=?').get(work))
      s.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at,late,workspace_evidence,worker) VALUES(?,?,?,?,?,?,?,0,?,?)")
        .run(work,'claim_fixture','completed','done','done','report_fixture',new Date(ms).toISOString(),JSON.stringify({base_sha:f.base,patch_artifact:delta,local_attachment}),'fixture');
    s.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(work);
    return local_attachment;
  });
  const evidence=()=>JSON.parse(s.db.prepare('SELECT workspace_evidence FROM reports WHERE request_id=?').get(work).workspace_evidence);
  return {s,authority,results,binding,work,finish,evidence,clock:v=>{ms=v;},revokeClaim:()=>{claimLive=false;}};
}

test('the delta base is the input commit: trees rebuild from the mirror and exclude the attachment', t=>{
  const f=fixture(t);
  const trees=reconstructAttachmentTrees({repoDir:f.mirror,publishedTree:f.captured.manifest.published_tree,patch:f.captured.patch,delta:f.delta});
  assert.equal(trees.input_tree,f.captured.manifest.input_tree);
  git(f.work,'add','-A');
  assert.equal(trees.output_tree,get(f.work,'write-tree'));
  assert.doesNotMatch(f.delta.toString(),/^\+attached line$/m);
  // A delta taken from the published base instead carries the attachment and cannot rebuild onto the input tree.
  const wrong=git(f.work,'diff','--no-ext-diff','--binary',f.base);
  assert.throws(()=>reconstructAttachmentTrees({repoDir:f.mirror,publishedTree:f.captured.manifest.published_tree,patch:f.captured.patch,delta:wrong}),{code:'attachment_result_basis_mismatch'});
});

test('bridge finish, owner verify, accept and same-key retry; expiry keeps the settled accept', t=>{
  const f=fixture(t), h=harness(t,f);
  const finished=h.finish();
  assert.equal(finished.authoritative,true);
  assert.equal(finished.input_tree,f.captured.manifest.input_tree);
  assert.deepEqual(h.finish(),finished,'a lost finish reply recovers the same receipt');
  assert.throws(()=>h.s.decide(h.work,'accepted'),{code:'attachment_requires_verified_result_path'});
  assert.throws(()=>h.s.acceptLocalAttachment(h.work,{capability:owner}),{code:'attachment_result_unverified'});
  const proof=h.results.verify({work:h.work,evidence:h.evidence()});
  const receipt=h.s.transaction(()=>h.results.recordVerification(proof));
  assert.match(receipt.verification_id,/^ver_[a-f0-9]{40}$/);
  assert.equal(receipt.output_tree,finished.output_tree);
  assert.deepEqual(h.s.transaction(()=>h.results.recordVerification(proof)).verification_id,receipt.verification_id);
  assert.throws(()=>h.s.acceptLocalAttachment(h.work,{capability:'someone else'}),{code:'attachment_owner_required'});
  const accepted=h.s.acceptLocalAttachment(h.work,{capability:owner});
  assert.equal(accepted.decision,'accepted');assert.equal(accepted.local_attachment.accepted,true);
  assert.deepEqual(h.s.acceptLocalAttachment(h.work,{capability:owner}).local_attachment,accepted.local_attachment);
  h.clock(5000);
  assert.deepEqual(h.s.acceptLocalAttachment(h.work,{capability:owner}).local_attachment,accepted.local_attachment,'settled accept survives expiry');
  assert.throws(()=>h.s.acceptLocalAttachment(h.work,{capability:owner,key:'another key'}),{code:'attachment_receipt_conflict'});
  assert.throws(()=>h.results.verify({work:h.work,evidence:h.evidence()}),{code:'attachment_expired'});
  const counts=localAttachmentCounters(h.s.db);
  assert.deepEqual(counts,{selected:1,omitted:0,unsupported:0,refused:0,served:0,verified:1,accepted:1,used:1});
  assert.equal(lifecycleMetrics(h.s,{since:new Date(1).toISOString()}).local_attachments.accepted.value,1);
});

test('expiry before accept refuses a new accept; revocation before finish leaves only history', t=>{
  const f=fixture(t);
  {
    const h=harness(t,f);h.finish();
    h.s.transaction(()=>h.results.recordVerification(h.results.verify({work:h.work,evidence:h.evidence()})));
    h.clock(5000);
    assert.throws(()=>h.s.acceptLocalAttachment(h.work,{capability:owner}),{code:'attachment_expired'});
    assert.equal(localAttachmentCounters(h.s.db).used,0);
  }
  {
    const h=harness(t,f,{work:'req_attachment_revoked'});
    h.s.transaction(()=>h.authority.revoke({work:h.work,capability:owner}));
    const finished=h.finish();
    assert.equal(finished.authoritative,false,'finish after revocation is historical evidence');
    assert.throws(()=>h.results.verify({work:h.work,evidence:h.evidence()}),{code:'attachment_revoked'});
    assert.throws(()=>h.s.acceptLocalAttachment(h.work,{capability:owner}),{code:'attachment_result_unverified'});
  }
});

test('a bound job is refused publication even with a standing grant and --approve; a published-only job is not', async t=>{
  const f=fixture(t), h=harness(t,f);h.finish();
  const grantFile=path.join(f.root,'materialize.json');fs.writeFileSync(grantFile,JSON.stringify({policy_revision: 'fixture-1', audience: 'public', mode: 'standing',grant:['repo:fixture/repo']}),{mode:0o600});
  const got=(id,extra)=>({request_id:id,status:'finished',assignment:{inputs:[{github_repo:'fixture/repo',base_sha:f.base}],execution_scope:'implementation'},
    report:{outcome:'completed',workspace_evidence:{base_sha:f.base,patch_artifact:{artifact_id:'art_worker_delta',size:f.delta.length,sha256:sha(f.delta)},...extra}},
    publication_authority:h.s.publicationAuthority(id)});
  let downloads=0;
  for(const approve of [false,true]) {
    const r=await materialize({id:h.work,got:got(h.work,{local_attachment:h.evidence().local_attachment}),dir:f.caller,grantFile,approve,
      download:async()=>{downloads++;return f.delta;},recheck:async()=>{throw new Error('no recheck expected');}});
    assert.equal(r.decision.reason,'attachment_standing_publication_forbidden');assert.equal(r.decision.push,false);assert.equal(r.published,false);
  }
  h.s.db.prepare('INSERT INTO job_follows(request_id,prior_id,at) VALUES(?,?,?)').run('req_follow_up',h.work,new Date().toISOString());
  const follow=await materialize({id:'req_follow_up',got:got('req_follow_up',{}),dir:f.caller,grantFile,standingOnly:true,
    download:async()=>{downloads++;return f.delta;},recheck:async()=>{throw new Error('no recheck expected');}});
  assert.equal(follow.decision.reason,'attachment_standing_publication_forbidden');
  assert.equal(h.s.publicationAuthority('req_published_only')?.publish_restriction,undefined);
  assert.ok(downloads<=2);
});

test('local apply writes only onto the sealed input; a changed caller line is a typed conflict that records nothing', async t=>{
  const {applyLocalAttachmentResult}=await import('../src/local-attachment-result-apply.mjs');
  const names=['quoted"name.txt','tab\tname.txt'];
  const f=fixture(t,names), h=harness(t,f);h.finish();
  h.s.transaction(()=>h.results.recordVerification(h.results.verify({work:h.work,evidence:h.evidence()})));
  const calls=[];
  const request=async(route,method,payload)=>{
    calls.push(route);
    try {
      if(route==='/local-attachments/apply-material') return JSON.parse(JSON.stringify(h.results.applyMaterial({work:payload.work,capability:owner,evidence:h.evidence()})));
      if(route==='/local-attachments/applied') return h.s.acceptLocalAttachment(payload.work,{capability:owner,decision:'applied',via:'apply'});
    } catch(error) {throw Object.assign(new Error(error.code),{local_code:error.code});}
    throw new Error('unexpected '+route);
  };
  const note=path.join(f.caller,'note.txt');
  fs.writeFileSync(note,'base\ncaller changed the attached line\n');
  await assert.rejects(applyLocalAttachmentResult({id:h.work,dir:f.caller,request,now:()=>1000}),e=>e.local_code==='attachment_caller_conflict');
  assert.deepEqual(calls,['/local-attachments/apply-material']);
  assert.equal(fs.readFileSync(note,'utf8'),'base\ncaller changed the attached line\n');
  assert.equal(h.s.latestDecision(h.work),null);
  assert.equal(localAttachmentCounters(h.s.db).used,0);
  // The bridge's own verification still passes: the work and evidence are unchanged.
  assert.equal(h.results.verify({work:h.work,evidence:h.evidence()}).output_tree,h.evidence().local_attachment.output_tree);
  fs.writeFileSync(note,'base\nattached line\n');
  calls.length=0;
  const looked=await applyLocalAttachmentResult({id:h.work,dir:f.caller,request,now:()=>1000,dryRun:true});
  assert.deepEqual([...looked.files].sort(),['note.txt',...names].sort());
  assert.deepEqual(calls,['/local-attachments/apply-material'],'a preview records nothing');
  assert.equal(fs.readFileSync(note,'utf8'),'base\nattached line\n');
  const applied=await applyLocalAttachmentResult({id:h.work,dir:f.caller,request,now:()=>1000});
  assert.equal(applied.decision,'applied');assert.deepEqual([...applied.files].sort(),['note.txt',...names].sort());
  for(const name of names) assert.equal(fs.readFileSync(path.join(f.caller,name),'utf8'),'changed\n');
  assert.equal(fs.readFileSync(note,'utf8'),'base\nworker rewrote attached line\n');
  assert.equal(localAttachmentCounters(h.s.db).used,1);
});
