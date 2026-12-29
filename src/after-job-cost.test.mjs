import test from 'node:test';
import assert from 'node:assert/strict';
import { afterJobCost, matchingFinishedReply, showDecisionPrompt } from './after-job-cost.mjs';
import { afterJobFields } from './get-summary.mjs';

const result={status:'finished',receipt_id:'r1',request_id:'j1'};
test('only the matching already-read finished record supplies presentation',()=>{
  const job={status:'finished',request_id:'j1',report:{receipt_id:'r1'}};
  assert.equal(matchingFinishedReply(job,result,'j1'),true);
  for(const mismatch of [{...job,request_id:'j2'},{...job,status:'checking'},{...job,report:{receipt_id:'r2'}},{...job,report:{}}])
    assert.equal(matchingFinishedReply(mismatch,result,'j1'),false);
  assert.equal(matchingFinishedReply(job,{...result,status:'timeout'},'j1'),false);
});
test('only reported values are named, and nothing reported gives no line',()=>{
  assert.equal(afterJobCost({}),null);
  assert.equal(afterJobCost({worker_usage:{input_tokens:1,output_tokens:2}}),null,'figures without a source are not a report');
  assert.equal(afterJobCost({worker_usage:{source:'worker_reported',output_tokens:5}}),'Cost: tokens (worker reported): output 5.');
  const record={status:'finished',request_id:'j1',report:{outcome:'completed',receipt_id:'r1'}};
  assert.equal(Object.hasOwn(afterJobFields(record,{id:'j1',cli:'dalan'}),'result_cost'),false);
  assert.equal(afterJobFields({...record,worker_usage:{source:'worker_reported',input_tokens:7}},{id:'j1',cli:'dalan'}).result_cost,'Cost: tokens (worker reported): input 7.');
});
test('timing is elapsed observed work, never a guessed duration or bill',()=>{
  const t=n=>new Date(n*1000).toISOString();
  const job={created_at:t(1),timing:{first_substantive_at:t(3),ended_at:t(20),attempts:[
    {first_substantive_at:t(3),ended_at:t(5)},{first_substantive_at:t(12),ended_at:t(20)}
  ]},worker_usage:{source:'worker_reported',input_tokens:1200,output_tokens:300}};
  assert.equal(afterJobCost(job),'Cost: waited 2 s; worked 10 s; tokens (worker reported): input 1200, output 300.');
  assert.doesNotMatch(afterJobCost({...job,timing:{...job.timing,attempts:[{first_substantive_at:t(12)}]}}),/worked/);
  const attempts=list=>afterJobCost({...job,timing:{...job.timing,attempts:list}});
  assert.match(attempts([{first_substantive_at:null,ended_at:t(5)},{first_substantive_at:t(10),ended_at:t(20)}]),/worked 10 s/,'a claim given up before any work');
  assert.match(attempts([{first_substantive_at:t(20),ended_at:t(100)},{first_substantive_at:t(10),ended_at:t(90)}]),/worked 90 s/,'overlapping time counts once');
  assert.doesNotMatch(attempts([{first_substantive_at:null,ended_at:t(5)}]),/worked/);
  assert.doesNotMatch(attempts([{first_substantive_at:t(3),ended_at:t(5)},{first_substantive_at:null,ended_at:t(90)}]),/worked/,'the time of the attempt that gave the result is not known');
  assert.doesNotMatch(afterJobCost({...job,created_at:t(5)}),/waited/);
  assert.equal(afterJobCost({...job,timing:{attempts:[null]}}),'Cost: tokens (worker reported): input 1200, output 300.');
});

test('feedback prompting only for undecided terminal results, never a decision',()=>{
  for(const outcome of ['completed','done','blocked','failed','refused_by_provider']) {
    const job={status:'finished',report:{outcome}};
    assert.equal(showDecisionPrompt(job,true),true);
    assert.equal(showDecisionPrompt(job),['completed','done'].includes(outcome));
    for(const settled of [{decision:{decision:'not_useful'}},{superseded_by:{}},{revised_by:{}}])
      assert.equal(showDecisionPrompt({...job,...settled},true),false);
    assert.equal(showDecisionPrompt({...job,status:'checking'},true),false);
  }
  assert.equal(showDecisionPrompt({status:'finished'},true),false);
});
