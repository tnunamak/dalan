import {assertPatchEvidenceBinding} from './patch-evidence-binding.mjs';
import {attemptWork} from './same-job-attempts.mjs';
// Patch join: for each job, one line per link of the chain
//   request -> sealed artifact -> eligible host selector -> actual run -> verified candidate -> push -> use
// Each link is present, missing or not_applicable; a present link names the row it came from and when. The join only
// reads. Every link is recorded by a different owner of its own table, so nothing here writes or reconciles them.
//
// Where each link is recorded today (read from the writers, not assumed):
//   request   assignments (created_at).
//   artifact  the report's designated sealed patch; only legacy reports without an identity use the old artifact link.
//   selector  assignments.target_worker (immutable) with required_capabilities; no host run is owed when execution='none'.
//   run       claims (one row per job, claimed_at, worker).
//   verified  integration_verifications status 'verified' through integration_candidates (receipt-backed).
//             A report's delegated_results.fields.verification.state='passed' alone is weaker proof than the
//             per-check receipts publication requires (patch-apply checkReceiptProblem), so it is labelled
//             verification_state_passed, never verified (M-270, v3 T11).
//   push      publication_operations observed branch or draft, else a delegated landing obligation that is done.
//   use       owner_use_receipts, else the first lifecycle 'integrated' event, else a requester_use_receipts row whose use
//             is accepted or applied. consumption_receipts is a read, not a use, and is reported apart.
// A job whose payload is not an implementation has no patch: artifact, verified and push are not_applicable for it.

export const LINKS = Object.freeze(['request', 'artifact', 'selector', 'run', 'verified', 'push', 'use']);
// Not a step of the chain: the weaker proof beside `verified` (a report's own passed state, without a host receipt). It never changes
// first_missing or complete; a consumer that prints the chain prints these after it so the weaker proof is never mistaken for `verified`.
export const AUXILIARY_LINKS = Object.freeze(['verification_state_passed']);
export const DEFAULT_LIMIT = 500;
export const MAX_LIMIT = 5000;

// Every statement takes one request id (or, for the driver, a type and a time). Each is checked by EXPLAIN QUERY PLAN in
// scripts/patch-join-test.mjs: a SEARCH on an index, never a SCAN.
export const QUERIES = Object.freeze({
  drive: "SELECT request_id FROM lifecycle_events WHERE type='queued' AND at>=? ORDER BY at LIMIT ?",
  job: "SELECT request_id,created_at,execution,target_worker,required_capabilities,review,task_kind,json_extract(payload,'$.execution_scope') scope FROM assignments WHERE request_id=?",
  artifact: "SELECT id,created_at,claim_id FROM artifacts WHERE request_id=? AND kind='patch' AND sealed=1 ORDER BY created_at,id",
  run: 'SELECT claim_id,claimed_at,worker FROM claims WHERE request_id=?',
  report: 'SELECT r.receipt_id,r.created_at,r.claim_id,r.late,r.workspace_evidence,dr.fields,b.body,b.request_id AS bound_request_id FROM reports r LEFT JOIN delegated_results dr ON dr.report_id=r.receipt_id LEFT JOIN delegated_result_receipts b ON b.report_id=r.receipt_id WHERE r.request_id=?',
  boundArtifact: "SELECT id,created_at FROM artifacts WHERE request_id=? AND id=? AND kind='patch' AND sealed=1 AND sha256=? AND size=? AND claim_id=? AND origin_claim_id=?",
  hostVerified: "SELECT v.verification_id,v.recorded_at FROM integration_candidates c JOIN integration_verifications v ON v.candidate_id=c.candidate_id WHERE c.request_id=? AND v.status='verified' AND (? IS NULL OR (c.patch_digest=? AND v.patch_digest=?)) ORDER BY v.recorded_at LIMIT 1",
  publication: "SELECT op_id,pr_url,created_ms,terminal_ms,terminal_detail FROM publication_operations WHERE request_id=? AND tombstone=0 AND (terminal='published' OR stage IN ('observed_branch','observed_draft')) ORDER BY generation DESC LIMIT 1",
  landing: "SELECT o.operation_id,o.updated_at,json_extract(dr.fields,'$.landing.state') landing_state FROM reports r JOIN delegated_results dr ON dr.report_id=r.receipt_id JOIN delegated_result_obligations o ON o.report_id=r.receipt_id AND o.kind='landing' AND o.state='done' WHERE r.request_id=?",
  ownerUse: 'SELECT revision,at FROM owner_use_receipts WHERE request_id=?',
  integrated: "SELECT id,at FROM lifecycle_events WHERE request_id=? AND type='integrated' ORDER BY id LIMIT 1",
  requesterUse: "SELECT seq,use,recorded_at FROM requester_use_receipts WHERE request_id=? AND use IN ('accepted','applied') ORDER BY seq LIMIT 1",
  read: 'SELECT consumer,at FROM consumption_receipts WHERE request_id=? ORDER BY at LIMIT 1',
  decision: 'SELECT id,decision,at FROM decisions WHERE request_id=? ORDER BY id DESC LIMIT 1'
});

const present = (kind, id, at) => ({ state: 'present', evidence: { kind, id: String(id), at } });
const missing = () => ({ state: 'missing' });
const notApplicable = reason => ({ state: 'not_applicable', reason });
const iso = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

function parseFields(text) {
  if (typeof text !== 'string') return null;
  try { return JSON.parse(text); } catch { return null; }
}

export function patchJoin(db, { requestIds, since, limit = DEFAULT_LIMIT } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new Error(`limit must be an integer from 1 to ${MAX_LIMIT}`);
  let ids;
  if (requestIds !== undefined) {
    if (!Array.isArray(requestIds)) throw new Error('requestIds must be an array');
    ids = [...new Set(requestIds)].slice(0, limit);
  } else {
    if (typeof since !== 'string' || Number.isNaN(Date.parse(since))) throw new Error('give requestIds or a since time (ISO 8601)');
    ids = [...new Set(prepared(db).drive.all(since, limit).map(r => r.request_id))];
  }
  const jobs = joinJobs(db, ids);
  return { since: since ?? null, limit, jobs, summary: summarize(jobs) };
}

const prepared = db => Object.fromEntries(Object.entries(QUERIES).map(([k, sql]) => [k, db.prepare(sql)]));

// The join for a list of request ids the caller already bounded.
export function joinJobs(db, ids) {
  const run = {...prepared(db), work: id => attemptWork(db, id)};
  return ids.map(id => joinJob(run, id));
}

function reportArtifact(run,id,report,fields) {
  if(!report)return missing();
  // An existing finish association (or explicit no-patch receipt) forbids
  // selecting an old check-input artifact as the deliverable.
  const evidence=parseFields(report?.workspace_evidence);
  const descriptor=evidence?.patch_artifact;
  const receipt=parseFields(report.body);
  const bad=code=>({state:'missing',code});
  if((report?.workspace_evidence!=null&&!evidence)||(report?.body!=null&&(!receipt||report.bound_request_id!==id))||
     evidence?.patch_association_note?.code==='ambiguous_sealed_patches') return bad('patch_artifact_binding_unverified');
  if(!descriptor&&evidence?.diff_sha256!=null) return bad('patch_artifact_binding_unverified');
  if(!descriptor&&receipt==null) {
    const legacy=run.work(id).rows(run.artifact.all(id))[0];
    return legacy?present('artifact',legacy.id,legacy.created_at):missing();
  }
  if(!descriptor&&receipt?.candidate==='none') return missing();
  if(!descriptor?.artifact_id||!report?.claim_id||report.late||
     !/^[a-f0-9]{64}$/.test(descriptor.sha256??'')||!Number.isSafeInteger(descriptor.size)||descriptor.size<=0)
    return bad('patch_artifact_binding_unverified');
  if(receipt!=null&&(receipt.candidate?.artifact_id!==descriptor.artifact_id||
     receipt.candidate?.sha256!==descriptor.sha256||receipt.candidate?.size!==descriptor.size))
    return bad('patch_artifact_mismatch');
  try { assertPatchEvidenceBinding({workspace_evidence:evidence,delegated_result:fields}); }
  catch { return bad('patch_artifact_mismatch'); }
  const found=run.boundArtifact.get(id,descriptor.artifact_id,descriptor.sha256,descriptor.size,report.claim_id,report.claim_id);
  return found?{...present('artifact',found.id,found.created_at),sha256:descriptor.sha256}:bad('patch_artifact_binding_unverified');
}

function joinJob(run, id) {
  const job = run.job.get(id);
  if (!job) return { request_id: id, links: { request: missing() }, first_missing: 'request', complete: false };
  const patchJob = job.scope === 'implementation';
  const none = reason => notApplicable(reason);
  const links = { request: present('assignment', id, job.created_at) };

  const report = run.report.get(id);
  const fields = parseFields(report?.fields);
  links.artifact = patchJob ? reportArtifact(run,id,report,fields) : none('no patch expected');

  links.selector = job.execution === 'none' ? none('no host run owed')
    : job.target_worker ? present('target_worker', `${job.target_worker}${job.required_capabilities ? ` ${job.required_capabilities}` : ''}`, job.created_at)
      : missing();

  const claim = run.run.get(id);
  links.run = claim ? present('claim', claim.claim_id, claim.claimed_at) : missing();

  const checks = fields?.verification?.state === 'passed' ? fields.verification : null;
  const patchSha=links.artifact.sha256??null;
  const host = patchJob ? run.hostVerified.get(id,patchSha,patchSha,patchSha) : null;
  if (!patchJob) links.verified = none('no patch expected');
  else if (host) links.verified = present('host_verification', host.verification_id, host.recorded_at);
  else links.verified = missing();
  links.verification_state_passed = !patchJob ? none('no patch expected')
    : checks ? { ...present('report_verification', report.receipt_id, report.created_at), check_run_ids: [...new Set((checks.checks ?? []).map(c => c.check_run_id).filter(Boolean))] }
      : missing();

  const pub = patchJob ? run.publication.get(id) : null;
  const landing = patchJob && !pub ? run.landing.get(id) : null;
  if (!patchJob) links.push = none('no patch expected');
  // The branch exists but the draft the job asked for was never opened (v3:575, v3:600): the leg ends published, and the readback says what is unmet.
  else if (pub) links.push = { ...present('publication', pub.op_id, iso(pub.terminal_ms ?? pub.created_ms)), ...(['not_created', 'proved_nonapplication'].includes(parseFields(pub.terminal_detail)?.draft) ? { draft: 'unmet' } : {}) };
  else if (landing && landing.landing_state !== 'not_requested') links.push = present('landing', landing.operation_id, landing.updated_at);
  else links.push = missing();

  const owner = run.ownerUse.get(id);
  const integrated = owner ? null : run.integrated.get(id);
  const requester = owner || integrated ? null : run.requesterUse.get(id);
  links.use = owner ? present('owner_use_receipt', id, owner.at)
    : integrated ? present('integrated_event', integrated.id, integrated.at)
      : requester ? present('requester_use_receipt', requester.seq, requester.recorded_at)
        : missing();

  const read = run.read.get(id);
  const decision = run.decision.get(id);
  // An unmet draft is a missing step of the push leg, in chain order: the branch is
  // present, but the draft the job asked for never opened, so the chain is not
  // complete and 'draft' is its first missing step unless an earlier link is missing.
  const firstMissingLink = LINKS.find(l => links[l].state === 'missing' || (l === 'push' && links.push.draft === 'unmet'));
  const firstMissing = firstMissingLink === 'push' && links.push.draft === 'unmet' ? 'draft' : firstMissingLink ?? null;
  return {
    request_id: id, links, first_missing: firstMissing, complete: firstMissing === null,
    decision: decision ? { decision: decision.decision, at: decision.at } : null,
    use_state: links.use.state === 'present' ? 'used' : read ? 'read_not_used' : 'unread',
    ...(read ? { read: { consumer: read.consumer, at: read.at } } : {})
  };
}

// Verified then used: both links present and the use is not earlier than the verification.
const verifiedThenUsed = j => {
  const v = j.links?.verified, u = j.links?.use;
  return v?.state === 'present' && u?.state === 'present' && Date.parse(u.evidence.at) >= Date.parse(v.evidence.at);
};

export function summarize(jobs) {
  const first_missing = {};
  for (const j of jobs) if (j.first_missing) first_missing[j.first_missing] = (first_missing[j.first_missing] ?? 0) + 1;
  return {
    jobs: jobs.length,
    complete_chains: jobs.filter(j => j.complete && j.links.push?.draft !== 'unmet').length,
    draft_unmet: jobs.filter(j => j.links.push?.draft === 'unmet').length,
    verified: jobs.filter(j => j.links.verified?.state === 'present').length,
    verified_then_used: jobs.filter(verifiedThenUsed).length,
    verification_state_passed: jobs.filter(j => j.links.verification_state_passed?.state === 'present').length,
    first_missing
  };
}
