import assert from 'node:assert/strict';
import test from 'node:test';
import {formatAdmission, projectAdmission, projectAdmissionReply, projectStatus} from '../src/admission-view.mjs';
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
  const value={budget:{calls_cap:50},admission:{worker_state:'no_live_subscription',track_record:{n:0,session_duration:{source:'unobserved',n:0,p50_ms:null,host_spend:privateValue}}}};
  const result=projectAdmissionReply(value);
  assert.deepEqual(result.budget,{calls_cap:50});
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

test('malformed measured leaves and new envelope accounting are not public admission facts',()=>{
  const bad={host_spend:privateValue};
  const result=projectAdmissionReply({verdict:'admissible',new_host_accounting:bad,
    budget:{window:'rolling_24h',calls_used:1,calls_cap:50,bytes_used:64,bytes_cap:1024,remaining_fraction:0.98,host_spend:privateValue},
    admission:{start:'queued',ahead:{count:bad},latency:{claimed:{n:bad,p50_ms:bad}},
      track_record:{worker:bad,kind:bad,n:3,accepted:bad,outcomes:{landed:bad},claim_to_report:{source:bad,n:bad,p50_ms:bad}}}});
  assert.doesNotMatch(JSON.stringify(result),new RegExp(privateValue));
  assert.equal(result.admission.track_record.n,3);
  assert.equal(result.admission.track_record.accepted,undefined);
  assert.equal(result.budget.calls_cap,50);
});

test('bounded admission retains scope, deadline, destination authority and correction receipts',()=>{
  const value={request_id:'fixture_receipt',status:'queued',admission:{start:'queued'},
    normalized_scope:{execution_scope:'read-only',scope_paths:['src/']},valid_until:{value:null,source:'insufficient_history'},warnings:['fixture'],
    destination_approval:{revision:'fixture-revision'},destination_changed:{reason:'fixture'},withdraw_prior:true,revision:1};
  assert.deepEqual(projectAdmissionReply(value),value);
});

test('known scalar and destination disclosure slots do not carry accounting objects',()=>{
  const bad={host_spend:privateValue};
  const value=projectAdmissionReply({admission:{start:'queued'},execution:bad,
    destination_disclosure:{schema_version:1,worker:'dot',execution:'worker',revision:'sha256:fixture',host_spend:privateValue,
      declaration:{operator:'fixture operator',provider:null,data_categories:['source'],retention:null,training:null,terms:null,host_spend:privateValue},
      assurance:{worker:'checked',host_spend:privateValue},policy:{allowed:true,repositories:['fixture/repo'],host_spend:privateValue}}});
  assert.equal(value.execution,undefined);assert.doesNotMatch(JSON.stringify(value),new RegExp(privateValue));
  assert.equal(value.destination_disclosure.worker,'dot');assert.equal(value.destination_disclosure.declaration.operator,'fixture operator');
});

test('public receipt flags, counts and warning lists retain only their declared types',()=>{
  const bad={host_spend:privateValue};
  const malformed=projectAdmissionReply({admission:{start:'queued'},duplicate:bad,stored:bad,dry_run:bad,withdraw_prior:bad,revision:bad,retry_after_seconds:bad,submission_warnings:bad,warnings:[bad,'visible warning']});
  assert.doesNotMatch(JSON.stringify(malformed),new RegExp(privateValue));
  assert.deepEqual(malformed.warnings,['visible warning']);
  const valid={admission:{start:'queued'},duplicate:false,stored:true,dry_run:false,withdraw_prior:true,revision:1,retry_after_seconds:0,submission_warnings:['visible warning'],warnings:[]};
  assert.deepEqual(projectAdmissionReply(valid),valid);
});

test('stale or unsupported reservation claims and untrusted lifetime samples cannot make promises',()=>{
  const admission=projectAdmission({start:'now',status:'queued',worker_state:'live',at:'2026-01-01T00:00:00Z',
    track_record:{n:8,kind:'review',session_duration:{source:'final_claim_to_report',n:8,p50_ms:240000}},
    claim_to_report:{source:'final_claim_to_report',n:8,p50_ms:240000}});
  assert.equal(admission.start,undefined);
  assert.deepEqual(admission.track_record.session_duration,{source:'unobserved',n:0,p50_ms:null});
  const rendered=formatAdmission(admission);
  assert.match(rendered,/^queued; snapshot as of 2026-01-01T00:00:00Z/);
  assert.match(rendered,/claim-to-report duration ~4 min/);
  assert.match(rendered,/hosted session duration unknown/);
  assert.doesNotMatch(rendered,/starts now|typical session/);
});

test('bridge status keeps only public bridge budget fields and existing operational facts',()=>{
  const status=projectStatus({hostAccounting:{spend:privateValue},budget:{calls_cap:50,worker_host_spend:privateValue},
    by_worker:{dot:{subscriptions_active:1,workerHostBudget:privateValue}}, worker_break:{active:true,until:null,host_spend:privateValue}});
  assert.deepEqual(status,{budget:{calls_cap:50},by_worker:{dot:{subscriptions_active:1}},worker_break:{active:true,until:null}});
});
