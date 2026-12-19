#!/usr/bin/env node
// Failure classification: structured worker signals win, prose is only a labelled fallback,
// and usage_cap/provider_refusal are typed instead of folded into usage_break/worker_blocked.
import assert from 'node:assert/strict';
import { failureTypes, inferWorkerReport } from '../src/failure-type.mjs';

assert.ok(failureTypes.includes('usage_cap'));
assert.ok(failureTypes.includes('provider_refusal'));
assert.deepEqual(inferWorkerReport({outcome:'failed',failure_type:'usage_cap',summary:'adapter error, socket hang up'}),
  {type:'usage_cap',source:'worker_reported_structured'});
assert.deepEqual(inferWorkerReport({outcome:'blocked',failureType:'provider_refusal',result:'usage limit reached'}),
  {type:'provider_refusal',source:'worker_reported_structured'});
assert.deepEqual(inferWorkerReport({outcome:'refused_by_provider',result:'Policy requires additional authorization.'}),
  {type:'provider_refusal',source:'worker_reported_outcome'});
assert.deepEqual(inferWorkerReport({outcome:'failed',failure_type:'made_up',summary:'monthly usage cap reached'}),
  {type:'usage_cap',source:'worker_text_inference'});
assert.deepEqual(inferWorkerReport({outcome:'failed',summary:'rate limit, try again after 9'}),
  {type:'usage_break',source:'worker_text_inference'});
assert.equal(inferWorkerReport({outcome:'completed',failure_type:'usage_cap'}),null);
console.log('failure-type-test ok');
