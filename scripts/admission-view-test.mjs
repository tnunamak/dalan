import assert from 'node:assert/strict';
import test from 'node:test';
import {projectAdmission, projectAdmissionReply} from '../src/admission-view.mjs';
const privateValue = 'C1_PRIVATE_HOST_ACCOUNTING';
test('public admission keeps measured facts and drops nested worker-host accounting', () => {
  const clean = {start:'queued', worker_state:'live', ahead:{count:3,oldest_age_ms:1000},
    latency:{worker:'dot',kind:'review',window_days:7,min_samples:5,
      claimed:{n:2,p50_ms:null,p90_ms:null,insufficient_history:true},
      censored:{expired_unclaimed:1,cancelled_unclaimed:0,claimed_not_started:0,finished_unobserved_start:2}},
    track_record:{worker:'dot',kind:'review',window_days:7,n:3,accepted:2,check_passed:2,
      outcomes:{landed:1,check_passed:1,finished_unchecked:1},
      claim_to_report:{source:'final_claim_to_report',n:3,min_samples:5,p50_ms:null},
      session_duration:{source:'unobserved',n:0,p50_ms:null}}};
  const noisy=structuredClone(clean);
  for (const value of [noisy,noisy.ahead,noisy.latency,noisy.latency.claimed,noisy.latency.censored,
    noisy.track_record,noisy.track_record.outcomes,noisy.track_record.claim_to_report,noisy.track_record.session_duration]) value.host_spend=privateValue;
  assert.deepEqual(projectAdmission(noisy),clean);
  assert.doesNotMatch(JSON.stringify(projectAdmission(noisy)),/C1_PRIVATE_HOST_ACCOUNTING/);
});
test('claim spans do not become hosted-session measurements and bridge throttles remain distinct', () => {
  const value={budget:{tool_calls_limit:50},admission:{worker_state:'no_live_subscription',track_record:{n:0,session_duration:{source:'unobserved',n:0,p50_ms:null,host_spend:privateValue}}}};
  const result=projectAdmissionReply(value);
  assert.deepEqual(result.budget,{tool_calls_limit:50});
  assert.deepEqual(result.admission.track_record.session_duration,{source:'unobserved',n:0,p50_ms:null});
  assert.deepEqual(projectAdmission(null),{});
  assert.deepEqual(projectAdmissionReply({admission:[],track_record:null}),{admission:{},track_record:{}});
});

test('live, break and missing subscriptions retain state without worker-host spending',()=>{
  for(const worker_state of ['live','break','no_live_subscription']) {
    const admission={start:'queued',worker_state,until:null,track_record:{worker:'dot',kind:'review',n:0,accepted:0,check_passed:0,outcomes:{}},worker_host_budget:privateValue};
    assert.deepEqual(projectAdmissionReply({admission}).admission,{start:'queued',worker_state,until:null,track_record:{worker:'dot',kind:'review',n:0,accepted:0,check_passed:0,outcomes:{}}});
  }
});
