import assert from 'node:assert/strict';
import {test} from 'node:test';
import {captureOwnerReportArtifact,ownerReportArtifactBytes,prepareOwnerReportArtifact} from './owner-report-artifact.mjs';
const fixture=('Public documentation for a queue. Path-like text is not input.\r\n').repeat(405)+'End of report.\n';
test('sealed owner report keeps a long answer and original note exactly',()=>{
  const summary='Public documentation fixture';
  const progress=[{sequence:1,at:'2026-12-05T00:00:00.000Z',text:'Inert [example annotation] and literal blank line\r\n\r\n'}];
  const doc={format:'dalan-owner-report',version:1,summary,result:fixture,progress};
  const bytes=ownerReportArtifactBytes(prepareOwnerReportArtifact(doc));
  assert.equal(JSON.parse(bytes).result,fixture);
  assert.deepEqual(bytes,Buffer.from(JSON.stringify(doc)+'\n'));
});

import {createHash} from 'node:crypto';
import {ownerReportProjection,encodeRequesterResult,isExactOwnerArtifact} from './owner-report-return.mjs';

test('requester formatter keeps only exact-owner prose and only with independent authorization',()=>{
  const canary='ghp_'+'Q'.repeat(36);
  const result=fixture.repeat(2)+canary;
  const note=' leading\r\n'+canary+'\n\n';
  const row={request_id:'job',report:{result,summary:'summary '+canary,unrelated:canary},progress:[{sequence:2,note}],unrelated:canary,owner_report_exact:true};
  const owner=ownerReportProjection(row,true);
  const exact=JSON.parse(encodeRequesterResult(owner,true));
  assert.equal(exact.report.result,result);
  assert.equal(exact.report.summary,row.report.summary);
  assert.equal(exact.progress[0].note,note);
  assert(!exact.unrelated.includes(canary));
  assert(!exact.report.unrelated.includes(canary));
  assert(!encodeRequesterResult(owner,false).includes(canary));
  const generic=ownerReportProjection(row,false);
  assert.equal(generic.owner_report_exact,undefined);
  assert(!encodeRequesterResult(generic,true).includes(canary));
  const waited=JSON.parse(encodeRequesterResult({owner_report_exact:true,report_result:result,blocker_text:note,notice:canary},true));
  assert.equal(waited.report_result,result);
  assert.equal(waited.blocker_text,note);
  assert(!waited.notice.includes(canary));
});

test('archive exemption binds owner-generated artifact to the authoritative request and verified bytes',()=>{
  const bytes=Buffer.from(fixture);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const row={id:'a',kind:'owner-report',request_id:'job',size:bytes.length,sha256};
  const report={request_id:'job',workspace_evidence:{owner_report_artifact:{kind:'owner-report',artifact_id:'a',size:row.size,sha256}}};
  assert.equal(isExactOwnerArtifact(row,report,bytes),true);
  for(const field of ['id','kind','request_id','size','sha256'])assert.equal(isExactOwnerArtifact({...row,[field]:'different'},report,bytes),false);
  assert.equal(isExactOwnerArtifact(row,{...report,request_id:'other job'},bytes),false);
  assert.equal(isExactOwnerArtifact(row,report,Buffer.alloc(bytes.length)),false);
});

import {createRequesterWorkRoute} from './mcp-stdio.mjs';
import {Store} from './store.mjs';
test('owner MCP recovery keeps the stored receipt and exact inert text in both scopes',async()=>{
  const owner='paired-test-owner',handle='sg_'+'P'.repeat(26);
  const body='First ordinary sentence.\r\n'+['-----BEGIN','PRIVATE KEY-----'].join(' ')+'\nNOT_A_KEY\n'+
    ['-----END','PRIVATE KEY-----'].join(' ')+'\r\nLast ordinary sentence.\n';
  const store=new Store(':memory:');
  try {
    for(const scope of ['read-only','implementation']) {
      const id='fixture_exact_owner_'+scope;
      const a={schema_version:1,request_id:id,brief:'Inert report fixture.',inputs:[],expected_output:'Exact fixture.',execution_scope:scope};
      store.submit(a,{mode:'none'},null,owner,false);
      const claim=store.claim(id,'fixture-research-worker','fixture-subject',20);
      const done=store.finish(id,claim.claim_id,'completed','Inert report',body,'fixture-subject',null,'dot');
      const route=token=>createRequesterWorkRoute({credential:()=>token,call:async()=>{
        store.owner(id,token);
        return {...ownerReportProjection(store.get(id),true),request_id:id,subagent_id:handle};
      }});
      const result=await route(owner)('dalan_work_recover',{request_id:id,subagent_id:handle});
      assert.equal(result.structuredContent.report.receipt_id,done.receipt_id);
      assert.deepEqual(Buffer.from(result.structuredContent.report.result),Buffer.from(body));
      const denied=await route('unrelated-owner')('dalan_work_recover',{request_id:id,subagent_id:handle});
      assert.equal(denied.structuredContent.code,'owner_access_unavailable');
      assert.ok(!JSON.stringify(denied).includes('NOT_A_KEY'));
    }
  } finally {store.db.close();}
});

import {implementationGuidance,implementationSubmissionWarnings,implementationCompletionWarning} from './implementation-patch-guidance.mjs';

test('multi-result re-cut needs a patch even when dispositions come first',()=>{
  const idList=Array.from({length:2200},(_,i)=>'result-'+i+': re-derive the intended behavior').join('\n');
  const assignment={execution_scope:'implementation',brief:'Report every disposition first; patch still-applicable changes.\n'+idList};
  assert.match(implementationGuidance('Observe scope.',assignment),/sealed patch is required/);
  assert.match(implementationGuidance('Observe scope.',assignment),/dispositions never replace/);
  assert.equal(implementationSubmissionWarnings(assignment)[0]?.code,'implementation_brief_large');
  assert.deepEqual(implementationSubmissionWarnings({...assignment,execution_scope:'read-only'}),[]);
  const notes='result-1 applied\nresult-2 not applied: no longer relevant';
  const digest='a'.repeat(64);
  const evidence=(size)=>({diff_bytes:size,diff_sha256:digest,patch_artifact:{kind:'patch',size,sha256:digest}});
  assert.equal(implementationCompletionWarning(assignment.execution_scope,'completed',evidence(0))?.code,'implementation_patch_not_proven');
  assert.match(notes,/not applied: no longer relevant/);
  assert.equal(implementationCompletionWarning(assignment.execution_scope,'completed',evidence(42)),null);
  assert.equal(implementationCompletionWarning(assignment.execution_scope,'blocked',null),null);
});
