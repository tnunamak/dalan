import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

test('the authenticated wait serializer joins original request and sealed receipt without inferred usage',()=>{
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const i=source.indexOf('function waitSummary('),j=source.indexOf('function notifyAttachedWaiter(',i);
  assert.ok(i>=0&&j>i);
  const request='req_owner_fixture',receipt='report_owner_fixture',exact='owner report ☕\r\n';
  let row={status:'finished',report:{summary:'fixture',result:exact,receipt_id:receipt,outcome:'completed'}};
  const context={store:{get:id=>{assert.equal(id,request);return row;},failureFields:()=>({}),continuingAttribution:()=>({selected_worker:'dot'})},
    PROVIDER_REFUSAL:'refused_by_provider',lifecycleAdvice:()=>[],artifactIdsFor:()=>[],request,
    hostCheckSummary:id=>{assert.equal(id,request);return {checks:[],checks_summary:'fixture checks'};}};
  const project=()=>runInNewContext(source.slice(i,j)+'\nwaitSummary(request)',context);
  const finished=project();
  assert.equal(finished.status,'finished');
  assert.equal(finished.request_id,request);
  assert.equal(finished.receipt_id,receipt);
  assert.equal(finished.report_result,exact);
  assert.equal(finished.selected_worker,'dot');
  assert.equal(Object.hasOwn(finished,'observed_tokens'),false);
  assert.equal(finished.checks_summary,'fixture checks');   // a finished job says which owner checks ran
  row={status:'cancelled'};
  const cancelled=project();
  assert.equal(cancelled.request_id,request);
  assert.equal(Object.hasOwn(cancelled,'receipt_id'),false);
  assert.equal(Object.hasOwn(cancelled,'checks_summary'),false);
});
