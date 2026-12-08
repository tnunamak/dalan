import assert from 'node:assert/strict';
import {test} from 'node:test';
import {verifyInstalledRequesterUse as verify} from './verify-installed-requester-use.mjs';
const dt=n=>`2026-12-05T12:00:${String(n).padStart(2,'0')}.000Z`;
const sig='sha512-'+'A'.repeat(86)+'==';
const base='54caebf32680824dea5d42416fb3ec6d5fc7c312';
const hash=n=>String(n).repeat(64);
function fixture(host='codex'){
  const registry={name:'@tnunamak/dalan',version:'0.9.11',integrity:sig,git_head:base};
  const binding={request_id:'first',subagent_id:'handle'};
  const first={...binding,receipt_id:'firstReport',result_sha256:hash(2)};
  const follow={request_id:'next',subagent_id:'handle',prior_request_id:'first',receipt_id:'nextReport',result_sha256:hash(3)};
  return [{source:'installed-requester',host,host_version:'1.2.3',base_sha:base,installed_package:{...registry},serving_cutover_receipt:'serving',
    initial:{...first,offer_receipt_id:'offer',selected_sha256:hash(1),pending:{...binding,status:'accepted',at:dt(4)},read_at:dt(9),read_instance:'second'},
    reconnect:{before_instance:'initial',after_instance:'second',disconnected_at:dt(5),reconnected_at:dt(7)},
    use:{...first,status:'applied',target_ref:'release-note:status',instance:'second',at:dt(10),before_sha256:hash(7),after_sha256:hash(8)},
    follow:{...follow,offered_at:dt(11),read_at:dt(14),read_instance:'second'}},
  {source:'independent-owner-cli',registry,serving_cutover:{receipt_id:'serving',state:'serving',base_sha:base,package_integrity:sig,package_version:'0.9.11',at:dt(1)},
    offers:[{...binding,offer_receipt_id:'offer',selected_sha256:hash(1),at:dt(3),terminal_count:1}],
    reports:[{...first,outcome:'completed',at:dt(6)},{...follow,outcome:'completed',at:dt(12)}]}];
}
for(const host of ['codex','claude-code'])test(`inert complete ${host} evidence`,()=>{
  assert.deepEqual(verify(...fixture(host)),{ok:true,check:'redacted_attestations_consistent',host});
});
for(const [label,mutate,code] of [
  ['same receipt reused for follow-up',(c,o)=>{c.follow.receipt_id=c.initial.receipt_id;o.reports[1].receipt_id=c.initial.receipt_id;},'two_distinct_owner_reports_required'],
  ['duplicate original offer',(c,o)=>o.offers.push({...o.offers[0]}),'exactly_one_original_offer_required'],
  ['wrong digest',(c)=>c.initial.result_sha256=hash(9),'exact_terminal_report_mismatch'],
  ['same process reconnect',(c)=>c.reconnect.after_instance=c.reconnect.before_instance,'distinct_process_reconnect_required'],
  ['process started after finish',(c,o)=>o.reports[0].at=dt(4),'initial_not_pending_before_completion'],
  ['unknown initial status',(c)=>c.initial.pending.status='finished','initial_pending_evidence_required'],
  ['no applied change',(c)=>c.use.after_sha256=c.use.before_sha256,'concrete_requester_use_required'],
  ['wrong package bytes',(c)=>c.installed_package.integrity='sha512-'+'B'.repeat(86)+'==','installed_package_mismatch'],
  ['missing followup terminal state',(c,o)=>o.reports[1].outcome='accepted','exact_terminal_report_mismatch'],
  ['alternate followup handle',(c)=>c.follow.subagent_id='another','distinct_same_handle_followup_required'],
  ['unverified owner read',(c,o)=>o.source='installed-requester','independent_source_required'],
])test(label,()=>{const f=fixture();mutate(...f);assert.throws(()=>verify(...f),new RegExp(`^${'Error: '}${code}$`));});
