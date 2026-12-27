import test from 'node:test';
import assert from 'node:assert/strict';
import {completionFacts} from '../src/build-test-summary.mjs';
import {inboxItem,formatInbox,inboxGroups} from '../src/inbox.mjs';
import {messageFor as t3ResultMessage} from '../src/destinations/t3.mjs';
import {implementationPatchNote} from '../src/implementation-completion-words.mjs';
import {implementationCompletionWarning} from '../src/implementation-patch-guidance.mjs';
import {ownerReportProjection} from '../src/owner-report-return.mjs';
import {formatGetSummary,formatWaitLine} from '../src/get-summary.mjs';

test('completed patch return wording is an ordinary fact for worker and owner',()=>{
  const assignment={execution_scope:'implementation'};
  const noPatch=implementationCompletionWarning('implementation','completed',null);
  assert.equal(noPatch.code,'implementation_patch_not_proven');
  assert.match(noPatch.message,/No patch came with this result/);
  assert.match(noPatch.message,/follow-up job/);
  assert.match(noPatch.message,/no change was needed/i);
  assert.doesNotMatch(noPatch.message,/not proven|no nonempty bridge-verified/i);
  const old={code:noPatch.code,message:'Completed implementation has no nonempty bridge-verified workspace patch. A separate sealed upload, if present, was not classified as a patch by this check.'};
  const base={status:'finished',request_id:'fixture-job',assignment,report:{outcome:'completed',summary:'Review found no change needed',result:'Nothing changed.'}};
  const patchFact='No patch came with this result;';
  for(const warning of [noPatch,old]) {
    const row={...base,report:{...base.report,workspace_evidence:{implementation_completion_warning:warning}}};
    const rendered=ownerReportProjection(row,true);
    assert.match(rendered.report.workspace_evidence.implementation_completion_warning.message,/No patch came with this result/);
    assert.equal(row.report.workspace_evidence.implementation_completion_warning,warning,'stored evidence stays unchanged');
    const get=formatGetSummary(row,{id:row.request_id,cli:'dalan'});
    assert.ok(get.includes(patchFact));
    assert.match(get,/Outcome: completed/);
    assert.ok(formatWaitLine({status:'finished',implementation_patch_note:implementationPatchNote(row.report)},{id:row.request_id,cli:'dalan',seconds:0}).includes(patchFact));
    const completion=completionFacts(row);
    const item=inboxItem({request_id:base.request_id,status:'finished',inbox:{brief:'Review',target_worker:'fixture',consumed:false,outcome:'completed',completion}});
    const counts=Object.fromEntries(inboxGroups.map(g=>[g,g===item.group?1:0]));
    assert.ok(formatInbox({items:[item],total:1,counts}).includes(patchFact));
    assert.equal(item.status,'finished');
    const notice=t3ResultMessage({kind:'t3',id:'fixture-result',request_id:row.request_id},row,{});
    assert.equal(notice.includes(patchFact),warning===noPatch,'already stored result notices keep their original bytes');
  }
  const digest='a'.repeat(64),evidence={diff_bytes:4,diff_sha256:digest,patch_artifact:{kind:'patch',size:4,sha256:digest}};
  assert.equal(implementationCompletionWarning('implementation','completed',evidence),null);
  assert.equal(implementationCompletionWarning('implementation','blocked',null),null);
  assert.equal(implementationCompletionWarning('read-only','completed',null),null);
  const withPatch={...base,report:{...base.report,workspace_evidence:evidence}};
  assert(!formatGetSummary(withPatch,{id:base.request_id,cli:'dalan'}).includes(patchFact));
  assert(!t3ResultMessage({kind:'t3',id:'fixture-result',request_id:base.request_id},withPatch,{}).includes(patchFact));
  assert(!completionFacts(withPatch).patch_note);
});
