import test from 'node:test';
import assert from 'node:assert/strict';
import { afterJobCost, matchingFinishedReply, showDecisionPrompt } from './after-job-cost.mjs';

const result={status:'finished',receipt_id:'r1',request_id:'j1'};
test('only the matching already-read finished record supplies presentation',()=>{
  const job={status:'finished',request_id:'j1',report:{receipt_id:'r1'}};
  assert.equal(matchingFinishedReply(job,result,'j1'),true);
  for(const mismatch of [{...job,request_id:'j2'},{...job,status:'checking'},{...job,report:{receipt_id:'r2'}},{...job,report:{}}])
    assert.equal(matchingFinishedReply(mismatch,result,'j1'),false);
  assert.equal(matchingFinishedReply(job,{...result,status:'timeout'},'j1'),false);
});
test('old records and partial reporting explicitly say what is not reported',()=>{
  assert.equal(afterJobCost({}),'Cost: waited not reported; worked not reported; tokens not reported; allowance not reported.');
  assert.equal(afterJobCost({worker_usage:{source:'worker_reported',output_tokens:5}}),
    'Cost: waited not reported; worked not reported; tokens (worker reported): input not reported, output 5; allowance not reported.');
  assert.equal(afterJobCost({worker_usage:{input_tokens:1,output_tokens:2}}),
    'Cost: waited not reported; worked not reported; tokens not reported; allowance not reported.');
});
test('timing is elapsed observed work, never a guessed duration or bill',()=>{
  const t=n=>new Date(n*1000).toISOString();
  const job={created_at:t(1),timing:{first_substantive_at:t(3),ended_at:t(20),attempts:[
    {first_substantive_at:t(3),ended_at:t(5)},{first_substantive_at:t(12),ended_at:t(20)}
  ]},worker_usage:{source:'worker_reported',input_tokens:1200,output_tokens:300}};
  assert.equal(afterJobCost(job),'Cost: waited 2 s; worked 10 s; tokens (worker reported): input 1200, output 300; allowance not reported.');
  assert.match(afterJobCost({...job,timing:{...job.timing,attempts:[{first_substantive_at:t(12)}]}}),/worked not reported/);
  const attempts=list=>afterJobCost({...job,timing:{...job.timing,attempts:list}});
  assert.match(attempts([{first_substantive_at:null,ended_at:t(5)},{first_substantive_at:t(10),ended_at:t(20)}]),/worked 10 s/,'a claim given up before any work');
  assert.match(attempts([{first_substantive_at:t(20),ended_at:t(100)},{first_substantive_at:t(10),ended_at:t(90)}]),/worked 90 s/,'overlapping time counts once');
  assert.match(attempts([{first_substantive_at:null,ended_at:t(5)}]),/worked not reported/);
  assert.match(afterJobCost({...job,created_at:t(5)}),/waited not reported/);
  assert.match(afterJobCost({...job,timing:{attempts:[null]}}),/worked not reported/);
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
