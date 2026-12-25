import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {finishProtocol} from '../src/protocol-finish.mjs';
import {createHash} from 'node:crypto';
import {protocolArtifactChunk} from '../src/protocol-artifact-commands.mjs';

const dir=mkdtempSync(join(tmpdir(),'protocol-finish-')),file=join(dir,'isolated.sqlite');
const priorRoot=process.env.DOT_BRIDGE_WORKSPACE_ROOT;
process.env.DOT_BRIDGE_WORKSPACE_ROOT=join(dir,'workspace');
const {Workspace}=await import('../src/workspace.mjs');
let now=1800000000000,store;
const owner='offline-owner',subject='offline-subject';
const open=()=>new Store(file,{now:()=>now});
const body=JSON.stringify({source:'source',policy:'policy',deliverable:'offline result'});
const context=(id,key,epoch,ids=[])=>({key,revision:store.protocolRevision(id),epoch,args:{artifact_ids:ids}});
function submit(id,scope='read-only') {
  const p={schema_version:1,request_id:id,brief:'Offline finish regression',inputs:[],scope_paths:[],
    execution_scope:scope,expected_output:'evidence',
    protocol:{profile:'job-v0',source:'source',scope:'scope',policy:'policy',destination:'owner',retain_until_ms:now+86400000}};
  store.submit(p,{mode:'none'},null,owner,false,null,'normal',null,p,null,'dot','worker');
  return store.claim(id,'offline-claimant',subject,20,null,'dot','acquisition-'+id,1000,context(id,'claim',0));
}
function snapshot(id) {
  const q=(sql)=>store.db.prepare(sql).all(id);
  return JSON.stringify({revision:store.protocolRevision(id),facts:store.protocolFacts(id),
    reports:q('SELECT * FROM reports WHERE request_id=?'),
    delegated:q('SELECT * FROM delegated_results WHERE request_id=?'),
    obligations:q('SELECT * FROM delegated_result_obligations WHERE request_id=?'),
    bindings:q('SELECT * FROM immutable_result_bindings WHERE job=?'),
    receipts:q('SELECT * FROM claim_command_receipts WHERE job=? ORDER BY command_key'),
    lifecycle:q('SELECT * FROM lifecycle_events WHERE request_id=? ORDER BY rowid'),
    notifications:q('SELECT * FROM notifications WHERE request_id=? ORDER BY id'),
    assignment:q('SELECT status FROM assignments WHERE request_id=?')});
}
function unchanged(id,fn,pattern){const before=snapshot(id);assert.throws(fn,pattern);assert.equal(snapshot(id),before);}
function finish(id,c,ctx,result=body,outcome='completed',who=subject,worker='dot') {
  return finishProtocol(store,id,c.claim_id,outcome,outcome==='blocked'?'reason: needs_decision, Summary':'Summary',result,who,null,worker,ctx);
}
try {
  store=open();
  {
    const id='native-typed-failure',claim=submit(id),cmd=context(id,'finish-typed',claim.epoch);
    const viaStore=label=>store.finish(id,claim.claim_id,'failed','Fixture worker failure',body,
      subject,null,'dot',cmd,null,null,[],[],label);
    unchanged(id,()=>viaStore('lease_expired'),/invalid_failure_type/);
    const receipt=viaStore('usage_break');
    assert.equal(viaStore('usage_break').receipt_id,receipt.receipt_id);
    unchanged(id,()=>viaStore('usage_cap'),/already_accepted/);
    assert.equal(store.get(id).failure_type,'usage_break');
    assert.equal(store.get(id).failure_type_source,'worker_reported_structured');
    assert.equal(store.get(id).report.failure_type,'usage_break');
  }
  {
    // Its own words end the job, and the bound result says the same as the stored report. No words: turned back.
    const id='native-own-words',claim=submit(id),cmd=context(id,'finish-words',claim.epoch);
    const say=summary=>finishProtocol(store,id,claim.claim_id,'blocked',summary,body,subject,null,'dot',cmd);
    unchanged(id,()=>say(''),error=>error.code==='blocked_reason_required');
    const receipt=say('I cannot read the brief.');
    assert.equal(store.get(id).report.summary,'reason: other, I cannot read the brief.');
    assert.equal(store.get(id).report.blocked_reason,'other');
    assert.deepEqual(say('I cannot read the brief.'),receipt);
  }
  {
    // The reason that Dalan adds in front keeps the bound result and the stored report within 4096 bytes, with the same words.
    const id='native-long-words',claim=submit(id),cmd=context(id,'finish-long',claim.epoch),summary='No access. '+'x'.repeat(4085);
    const say=()=>finishProtocol(store,id,claim.claim_id,'blocked',summary,body,subject,null,'dot',cmd);
    const receipt=say(), stored=store.get(id).report.summary;
    assert.ok(stored.startsWith('reason: other, No access. x'));
    assert.equal(Buffer.byteLength(stored),4096);
    assert.deepEqual(say(),receipt);
  }
  {
    // The same when the reason stands for a rejected patch, with letters of two bytes at the cut.
    const id='rejected-long-words',claim=submit(id,'implementation'),cmd=context(id,'finish-rejected-long',claim.epoch),summary='\u00e9'.repeat(2048);
    store.recordPatchAttempt(id,claim.claim_id,'rejected','rejected fixture',subject,'dot');
    const say=()=>finishProtocol(store,id,claim.claim_id,'completed',summary,body,subject,null,'dot',cmd);
    const receipt=say(), stored=store.get(id).report.summary;
    assert.ok(Buffer.byteLength(stored)<=4096&&stored.endsWith('\u00e9')&&stored!==summary);
    assert.deepEqual(say(),receipt);
  }
  {
    const id='strict-patches-rejected',claim=submit(id,'implementation'),cmd=context(id,'finish-once',claim.epoch);
    store.recordPatchAttempt(id,claim.claim_id,'rejected','rejected fixture',subject,'dot');
    const got=finish(id,claim,cmd);
    assert.equal(store.db.prepare('SELECT outcome FROM reports WHERE request_id=?').get(id).outcome,'failed');
    const after=snapshot(id);
    assert.deepEqual(finish(id,claim,cmd),got);
    assert.equal(snapshot(id),after);
    assert.equal(store.protocolFacts(id).filter(x=>x.type==='finished').length,1);
  }
  const id='finish-case',c=submit(id),ctx=context(id,'finish',c.epoch);
  unchanged(id,()=>finish(id,c,ctx,JSON.stringify({source:'wrong',policy:'policy'})),/binding_mismatch/);
  unchanged(id,()=>finish(id,c,ctx,JSON.stringify({source:'source',policy:'wrong'})),/binding_mismatch/);
  unchanged(id,()=>finish(id,c,{...ctx,revision:0}),/revision_conflict/);
  unchanged(id,()=>finish(id,c,{...ctx,epoch:c.epoch+1}),/stale_authority/);
  unchanged(id,()=>finish(id,c,ctx,body,'completed','foreign-subject'),/claim|authority/i);
  unchanged(id,()=>finish(id,c,ctx,body,'completed',subject,'foreign-worker'),/claim|authority|assignment/i);
  const receipt=finish(id,c,ctx);
  assert.equal(receipt.revision,ctx.revision+1);assert.equal(receipt.result_authority,true);
  assert.equal(receipt.authority.compute_stopped,false);
  assert.equal(store.db.prepare('SELECT receipt_id FROM reports WHERE request_id=?').get(id).receipt_id,receipt.receipt_id);
  const delegation=store.get(id).report.delegated_result;
  assert.equal(delegation.verification.state,'not_run');
  assert.equal(delegation.landing.state,'not_requested');
  assert.deepEqual(delegation.obligations.map(o=>[o.kind,o.state]),[['delivery','open']]);
  assert.equal(JSON.parse(store.db.prepare('SELECT receipt FROM immutable_result_bindings WHERE job=?').get(id).receipt).receipt_id,receipt.receipt_id);
  assert.equal(store.protocolFacts(id).filter(x=>x.type==='finished').length,1);
  assert.equal(store.protocolFacts(id).at(-1).state,'finished');
  const after=snapshot(id);now+=1001;
  assert.deepEqual(finish(id,c,ctx),receipt);assert.equal(snapshot(id),after);
  store.db.close();store=open();
  assert.deepEqual(finish(id,c,ctx),receipt);assert.equal(snapshot(id),after);
  const alreadyAccepted=fn=>unchanged(id,fn,error=>{
    const reply=JSON.parse(error.message);
    return reply.error==='already_accepted'&&reply.request_id===id&&reply.receipt_id===receipt.receipt_id&&/^[a-f0-9]{64}$/.test(reply.receipt_hash);
  });
  alreadyAccepted(()=>finish(id,c,ctx,body+' '));
  alreadyAccepted(()=>finish(id,c,ctx,body,'blocked'));
  assert.deepEqual(store.get(id).report.delegated_result,delegation);
  alreadyAccepted(()=>finish(id,c,{...ctx,args:{artifact_ids:['art_changed123']}}));
  // The client key is advisory: a fresh key, a regenerated display summary, or
  // both replay the stored receipt for the same finish payload.
  assert.deepEqual(finish(id,c,{...ctx,key:'new-finish'}),receipt);
  assert.deepEqual(finishProtocol(store,id,c.claim_id,'completed','Regenerated summary',body,subject,null,'dot',ctx),receipt);
  assert.deepEqual(finishProtocol(store,id,c.claim_id,'completed','Regenerated summary',body,subject,null,'dot',{...ctx,key:'another-finish'}),receipt);
  assert.equal(snapshot(id),after);
  unchanged(id,()=>finish(id,c,{...ctx,epoch:c.epoch+1}),/stale_authority/);
  unchanged(id,()=>finish(id,c,ctx,body,'completed',subject,'foreign-worker'),/claim|authority|assignment/i);
  const openId='publication-failure',oc=submit(openId);
  store.askQuestion(openId,oc.claim_id,'unanswered','Need input',subject,'dot',context(openId,'ask',oc.epoch));
  // Real native publication rejects unresolved questions after binding validation.
  unchanged(openId,()=>finish(openId,oc,context(openId,'finish',oc.epoch)),/QUESTION_OPEN/);
  const blocked=finish(openId,oc,context(openId,'blocked',oc.epoch),body,'blocked');
  assert.equal(blocked.result_authority,true);assert.equal(store.questions(openId)[0].consumed_at,null);
  const cancelled='cancelled',cc=submit(cancelled);
  store.cancel(cancelled,'owner cancelled',{key:'cancel',revision:store.protocolRevision(cancelled)},owner);
  const beforeLate=snapshot(cancelled);
  assert.throws(()=>finish(cancelled,cc,null,'unstructured late audit','failed'),/assignment_cancelled/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM late_evidence WHERE request_id=?').get(cancelled).n,1);
  assert.equal(snapshot(cancelled),beforeLate);
  const artifactJob='artifact-finish',first=submit(artifactJob),workspace=new Workspace(store,false);
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  const upload=(id,bytes)=>protocolArtifactChunk(store,workspace,{requestId:artifactJob,claimId:first.claim_id,subject,worker:'dot',artifactId:id,offset:0,base64:Buffer.from(bytes).toString('base64'),final:true,expected:sha(bytes),expectedSize:Buffer.byteLength(bytes)},context(artifactJob,'upload-'+id,first.epoch));
  upload('art_finish_one01','abc');upload('art_finish_two02','def');
  now+=1001;
  // The expired native job is held; the old run releases (stop proof) before a successor may claim.
  store.sweepStaleLeases();store.releaseWorkerClaim(artifactJob,first.claim_id,first.epoch,'stopped',{subject,worker:'dot'});
  const successor=store.claim(artifactJob,'successor',subject,20,null,'dot','next',1000,context(artifactJob,'regrant',first.epoch));
  const selected=store.db.prepare('SELECT * FROM artifacts WHERE request_id=? AND client_artifact_id=?').get(artifactJob,'art_finish_one01');
  assert.equal(selected.origin_claim_id,first.claim_id);assert.equal(selected.origin_epoch,first.epoch);assert.equal(selected.claim_id,successor.claim_id);
  assert.equal(store.protocolState(artifactJob),'leased');
  assert.equal(store.protocolFacts(artifactJob).at(-1).state,'leased');
  const originalRows=JSON.stringify(store.db.prepare('SELECT id,origin_claim_id,origin_epoch,path,size,sha256 FROM artifacts WHERE request_id=? ORDER BY id').all(artifactJob));
  const originalBytes=readFileSync(selected.path);
  const oldCtx=context(artifactJob,'old-finish',successor.epoch,['art_finish_one01']);
  unchanged(artifactJob,()=>finish(artifactJob,successor,oldCtx),/finish_attachment_unavailable/);
  assert.deepEqual(readFileSync(selected.path),originalBytes);
  assert.equal(JSON.stringify(store.db.prepare('SELECT id,origin_claim_id,origin_epoch,path,size,sha256 FROM artifacts WHERE request_id=? ORDER BY id').all(artifactJob)),originalRows);
  unchanged(artifactJob,()=>finish(artifactJob,first,context(artifactJob,'stale',first.epoch)),/claim|authority|epoch/i);
  store.db.close();store=open();
  unchanged(artifactJob,()=>finish(artifactJob,successor,oldCtx),/finish_attachment_unavailable/);
  const nextWorkspace=new Workspace(store,false);
  const fresh=(id,final=true)=>protocolArtifactChunk(store,nextWorkspace,{requestId:artifactJob,claimId:successor.claim_id,subject,worker:'dot',artifactId:id,offset:0,base64:Buffer.from('abc').toString('base64'),final,expected:sha('abc'),expectedSize:3},context(artifactJob,'new-'+id,successor.epoch));
  fresh('art_unsealed003',false);
  unchanged(artifactJob,()=>finish(artifactJob,successor,context(artifactJob,'unsealed',successor.epoch,['art_unsealed003'])),/finish_attachment_unavailable/);
  fresh('art_finish_new03');
  protocolArtifactChunk(store,nextWorkspace,{requestId:artifactJob,claimId:successor.claim_id,subject,worker:'dot',artifactId:'art_finish_new04',offset:0,base64:Buffer.from('def').toString('base64'),final:true,expected:sha('def'),expectedSize:3},context(artifactJob,'new-art_finish_new04',successor.epoch));
  assert.equal(store.protocolState(artifactJob),'result_staged');
  const current=store.db.prepare('SELECT * FROM artifacts WHERE request_id=? AND client_artifact_id=?').get(artifactJob,'art_finish_new03');
  const artifactCtx=context(artifactJob,'finish',successor.epoch,['art_finish_new03','art_finish_new04']);
  writeFileSync(current.path,'bad');
  unchanged(artifactJob,()=>finish(artifactJob,successor,artifactCtx),/finish_attachment_unavailable/);
  writeFileSync(current.path,originalBytes);
  unchanged(artifactJob,()=>finish(artifactJob,successor,artifactCtx,JSON.stringify({source:'wrong',policy:'policy'})),/binding_mismatch/);
  unchanged(artifactJob,()=>finish(artifactJob,successor,artifactCtx,JSON.stringify({source:'source',policy:'wrong'})),/binding_mismatch/);
  const other='other-artifact-job',otherClaim=submit(other);
  unchanged(other,()=>finish(other,otherClaim,context(other,'foreign',otherClaim.epoch,['art_finish_new03'])),/finish_attachment_unavailable/);
  // The first digest can be right and still name the wrong file generation
  // by the time capture returns. An exact retry after restoring the fixture
  // bytes is the only one that can commit.
  const savedGeneration=current.path+'.fixture-original', replacement=current.path+'.fixture-replacement';
  writeFileSync(replacement,originalBytes);
  unchanged(artifactJob,()=>finishProtocol(store,artifactJob,successor.claim_id,'completed','Summary',body,
    subject,null,'dot',artifactCtx,()=>{
      renameSync(current.path,savedGeneration);
      renameSync(replacement,current.path);
      return {snapshot:'replacement during native capture'};
    }),/finish_attachment_unavailable/);
  renameSync(savedGeneration,current.path);
  const evidence={snapshot:'server-derived'};
  const artifactReceipt=finishProtocol(store,artifactJob,successor.claim_id,'completed','Summary',body,subject,evidence,'dot',artifactCtx);
  const binding=JSON.parse(store.db.prepare('SELECT identity FROM immutable_result_bindings WHERE job=?').get(artifactJob).identity);
  assert.equal(binding.artifacts.length,2);assert.equal(binding.artifacts[0].id,current.id);
  assert.equal(binding.artifacts[0].origin_epoch,successor.epoch);
  const old=store.db.prepare('SELECT * FROM artifacts WHERE id=?').get(selected.id);
  assert.equal(old.origin_claim_id,first.claim_id);assert.equal(old.origin_epoch,first.epoch);
  assert.deepEqual(readFileSync(old.path),originalBytes);
  const committed=snapshot(artifactJob);
  now+=1001;store.db.close();store=open();
  assert.deepEqual(finish(artifactJob,successor,artifactCtx),artifactReceipt);
  // Reordered artifact_ids under a fresh key replay the same receipt.
  assert.deepEqual(finish(artifactJob,successor,{...artifactCtx,key:'reordered-finish',args:{artifact_ids:['art_finish_new04','art_finish_new03']}}),artifactReceipt);
  assert.equal(snapshot(artifactJob),committed);
  assert.deepEqual(JSON.parse(store.db.prepare('SELECT workspace_evidence FROM reports WHERE request_id=?').get(artifactJob).workspace_evidence),evidence);
  {
    const accepted=reply=>{
      let body;try{body=JSON.parse(reply.message);}catch{return false;}
      return body.error==='already_accepted'&&body.receipt_id===artifactReceipt.receipt_id;
    };
    const fields=store.db.prepare('SELECT fields FROM delegated_results WHERE request_id=?').get(artifactJob).fields;
    const restore=()=>store.db.prepare('UPDATE delegated_results SET fields=? WHERE request_id=?').run(fields,artifactJob);
    const record=store.db.prepare("SELECT json_extract(fields,'$._busy_finish_replay') r FROM delegated_results WHERE request_id=?").get(artifactJob).r;
    const setRecord=value=>value===null
      ? store.db.prepare("UPDATE delegated_results SET fields=json_remove(fields,'$._busy_finish_replay') WHERE request_id=?").run(artifactJob)
      : store.db.prepare("UPDATE delegated_results SET fields=json_set(fields,'$._busy_finish_replay',json(?)) WHERE request_id=?").run(value,artifactJob);
    // R-021: an unreadable replay record answers retained_receipt_required, not already_accepted, for a byte-exact replay.
    setRecord(JSON.stringify({...JSON.parse(record),version:2}));
    unchanged(artifactJob,()=>finish(artifactJob,successor,artifactCtx),/retained_receipt_required/);
    const {attachment_set:_,...noSet}=JSON.parse(record);
    setRecord(JSON.stringify(noSet));
    unchanged(artifactJob,()=>finish(artifactJob,successor,artifactCtx),/retained_receipt_required/);
    restore();
    assert.deepEqual(finish(artifactJob,successor,artifactCtx),artifactReceipt);
    // R-020: receipt recovery reads only the finish command receipt; another operation's row or a row that is not JSON
    // is never parsed or matched.
    const insert=store.db.prepare('INSERT INTO claim_command_receipts VALUES(?,?,?,?)');
    insert.run(artifactJob,'0-foreign-ask',JSON.stringify({operation:'ask'}),
      JSON.stringify({value:{receipt_id:artifactReceipt.receipt_id,forged:true},revision:999}));
    insert.run(artifactJob,'zz-unreadable',JSON.stringify({operation:'ask'}),'not json');
    assert.deepEqual(finish(artifactJob,successor,artifactCtx),artifactReceipt);
    store.db.prepare("DELETE FROM claim_command_receipts WHERE job=? AND command_key IN ('0-foreign-ask','zz-unreadable')").run(artifactJob);
    // R-019: a legacy report (no replay record) takes its attachment set from the bound artifacts, never from the
    // replayed artifact_ids, so a different set is already_accepted and the original set still replays the receipt.
    setRecord(null);
    assert.deepEqual(finish(artifactJob,successor,artifactCtx),artifactReceipt);
    assert.deepEqual(finish(artifactJob,successor,{...artifactCtx,key:'legacy-reordered',args:{artifact_ids:['art_finish_new04','art_finish_new03']}}),artifactReceipt);
    unchanged(artifactJob,()=>finish(artifactJob,successor,{...artifactCtx,key:'legacy-fewer',args:{artifact_ids:['art_finish_new03']}}),accepted);
    unchanged(artifactJob,()=>finish(artifactJob,successor,{...artifactCtx,key:'legacy-none',args:{artifact_ids:[]}}),accepted);
    restore();
    assert.equal(snapshot(artifactJob),committed);
  }
  console.log('PASS native result binding, verified artifact bytes/provenance, retained receipts, rollback and cancelled audit');
} finally {
  store?.db.close();rmSync(dir,{recursive:true,force:true});
  if(priorRoot===undefined)delete process.env.DOT_BRIDGE_WORKSPACE_ROOT;else process.env.DOT_BRIDGE_WORKSPACE_ROOT=priorRoot;
}
