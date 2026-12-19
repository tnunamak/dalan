// Existing owner-local facts only. In particular, a routing acknowledgment is
// not execution; the named consumer's receipt is not proof of which turn read.
import {t3RouteOf,W2_OWNER} from './w2-effects.mjs';
import {RECEIPT_PATHS} from './consumption.mjs';

const heldStates=new Set(['held','rejected_before_accept','suppressed','expired','retired']);
const knownReasons=new Set([
  'resume_no_fetch','parent_stopped','inbox_only:wake_off','inbox_only:continuation_unavailable',
  'inbox_only:route_unqualified','inbox_only:binding_disabled','inbox_only:binding_revoked',
  'inbox_only:auto_continuation_not_enabled','inbox_only:installation_missing','inbox_only:report_too_large',
  'inbox_only:delivery_attempts_exhausted','uncertain:readback_no_answer','uncertain:bridge_restarted',
  'uncertain:t3_send_unconfirmed','preaccept_rejected:t3_pre_dispatch','preaccept_rejected:runner_left',
]);
function reason(value,fallback) {
  const codes=typeof value==='string'?value.split(';'):[];
  return codes.find(code=>knownReasons.has(code))??fallback;
}

export function readRequesterPickup(store,id) {
  const {db}=store;
  // Only an original, readable ordinary result can be recovered here. Native
  // protocol wait receipts have a separate audience and are not projected.
  const original=db.prepare(`SELECT r.receipt_id,a.consumer,a.delivery,a.thread_id FROM reports r
    JOIN assignments a USING(request_id) WHERE a.request_id=? AND a.status='finished'
    AND NOT EXISTS(SELECT 1 FROM protocol_jobs p WHERE p.request_id=a.request_id)
    AND NOT EXISTS(SELECT 1 FROM job_deletions d WHERE d.request_id=a.request_id)`).get(id);
  if(!original?.receipt_id||store.verificationSettling(id)) return null;

  // The notice for this finished result, not an earlier question/blocker wake on
  // the same job: the delegated delivery obligation names it exactly. Reports
  // from before that record fall back to the latest body-less notice (the result
  // notice is written at finish, after any question), excluding held rows whose
  // original kind was not the result's 't3'.
  const notice=db.prepare(`SELECT n.id,n.kind,n.held_kind,n.state,n.attempt_id,n.last_reconciled_at,n.last_error
    FROM notifications n WHERE n.request_id=? AND n.kind IN ('t3','wait') AND n.body IS NULL
    AND (n.held_kind IS NULL OR n.held_kind='t3')
    ORDER BY EXISTS(SELECT 1 FROM delegated_result_obligations o
      WHERE o.report_id=? AND o.kind='delivery' AND o.operation_id=n.id) DESC, n.rowid DESC
    LIMIT 1`).get(id,original.receipt_id);
  const route=original.delivery?.startsWith('resume:')?original.delivery:
    original.delivery?.startsWith('t3:')?t3RouteOf(original.thread_id):null;
  const effect=notice&&route?db.prepare(`SELECT e.effect_key,e.state,e.reason,e.installation_id,e.incarnation FROM w2_effects e
    JOIN w2_bindings b USING(binding_id) WHERE e.owner_ref=? AND e.request_id=? AND e.event_id=?
    AND e.action_kind='continue' AND b.owner_ref=e.owner_ref AND b.kind='continue' AND b.route=?
    ORDER BY e.revision DESC LIMIT 1`).get(W2_OWNER,id,notice.id,route):null;
  const accept=effect?.installation_id&&db.prepare(`SELECT accepted_ms FROM w2_host_acceptances
    WHERE effect_key=? AND installation_id=? AND incarnation=?`).get(effect.effect_key,effect.installation_id,effect.incarnation);
  const start=accept&&['turn_started','used'].includes(effect.state)&&db.prepare(`SELECT observed_at_ms
    FROM w2_host_receipts WHERE effect_key=? AND installation_id=? AND incarnation=? AND stage='turn_started'
    ORDER BY verified_ms,receipt_id LIMIT 1`).get(effect.effect_key,effect.installation_id,effect.incarnation);

  const routeAccept=notice?.kind==='t3'&&notice.state==='delivered'&&!notice.attempt_id?.startsWith('wait:')&&
    (notice.attempt_id?.startsWith('attempt_')||notice.last_reconciled_at);
  // A wait response can settle the very same notification row. That neither
  // accepts an outbound notice nor records work in the waking host.
  const t3Accept=effect?.state==='host_accepted'&&['host_accepted:t3','host_accepted:t3_ack_replay'].includes(effect.reason);
  const held=notice?.held_kind||effect&&heldStates.has(effect.state)||['quiet','suppressed'].includes(notice?.state);
  const notification=accept||routeAccept||t3Accept?{state:'accepted'}:
    original.delivery==='none'?{state:'not_requested'}:
    held?{state:'held',reason:reason(effect?.reason??notice?.last_error,notice?.held_kind?'parent_stopped':'notice_held')}:
    {state:'unknown',reason:reason(effect?.reason??notice?.last_error,'notice_acceptance_not_observed')};

  const receipt=db.prepare('SELECT at,result_digest,path FROM consumption_receipts WHERE request_id=? AND consumer=?').get(id,original.consumer);
  const read=receipt&&RECEIPT_PATHS.includes(receipt.path)&&receipt.result_digest===store.resultDigest(id);
  const unknownStart=held?notification.reason??'notice_held':reason(effect?.reason,'host_start_not_observed');
  const watchReason=start?reason(effect.reason,null):null;
  return {
    notification,
    host_start:start?{state:'observed',...(start.observed_at_ms!==null?{at_ms:start.observed_at_ms}:{}),...(watchReason?{reason:watchReason}:{})}
      :{state:'unknown',reason:unknownStart},
    requester_read:read?{state:'observed',at:receipt.at,path:receipt.path}:{state:'not_observed'},
    original_result:{receipt_id:original.receipt_id,recover:'inbox'},
  };
}
