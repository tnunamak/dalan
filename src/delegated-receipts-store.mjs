import { fullWorkspacePass } from './delegated-result-fields.mjs';
import { publicOwnerCheckReceipt } from './check-companions.mjs';
// Additive report receipts. Nothing in this module launches an external effect.
import { decodeRequesterLocalContext } from './requester-local-context.mjs';
import { knownPlanUnavailable, UNREADABLE_PLAN_REASON } from './delegated-frozen-requirements.mjs';
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const bytes = value => Number.isSafeInteger(value) && value >= 0;
// Same shapes freezeRequirements admits (delegated-frozen-requirements.mjs): a plan version
// is a safe id or a non-negative integer, and check/acceptance lists name safe ids.
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_.\/-]{1,128}$/.test(value) &&
  !['__proto__','constructor','prototype'].includes(value);
const idList = value => value === undefined || (Array.isArray(value) && value.length <= 64 &&
  Array.from(value).every(safeId) && new Set(value).size === value.length);

export function migrateDelegatedReceipts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delegated_result_receipts (
      report_id TEXT PRIMARY KEY REFERENCES delegated_results(report_id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      body TEXT NOT NULL CHECK(json_valid(body))
    );
  `);
  // Audit metadata for existing auto-checks, not a verification or permission.
  if(!db.prepare("SELECT 1 FROM pragma_table_info('check_jobs') WHERE name='delegated_finish_facts'").get())
    db.exec('ALTER TABLE check_jobs ADD COLUMN delegated_finish_facts TEXT CHECK(delegated_finish_facts IS NULL OR json_valid(delegated_finish_facts));');
}

export function delegatedCandidate(db,{requestId,claimId,epoch,evidence,scopePaths}) {
  const patch = evidence?.patch_artifact;
  if(patch?.kind!=='patch'||typeof patch.artifact_id!=='string'||!patch.artifact_id||
     !bytes(patch.size)||patch.size===0||!digest(patch.sha256)) return null;
  // Normal workspace metadata omits "sealed"; the exact persisted artifact is
  // the issuer. Do not accept a descriptor (or a patch from a superseded epoch) as proof.
  const row = db.prepare(`SELECT id,size,sha256 FROM artifacts
    WHERE id=? AND request_id=? AND claim_id=? AND origin_claim_id=? AND origin_epoch=?
      AND kind='patch' AND sealed=1 AND size=? AND sha256=?`)
    .get(patch.artifact_id,requestId,claimId,claimId,epoch,patch.size,patch.sha256);
  if(!row) return null;
  return {
    artifact_id:row.id,sha256:row.sha256,size:row.size,
    diff_bytes:evidence.diff_sha256===row.sha256&&bytes(evidence.diff_bytes)?evidence.diff_bytes:null,
    scope_paths:Array.isArray(scopePaths)&&scopePaths.every(p=>typeof p==='string')?[...scopePaths]:null
  };
}

// v3:300 "Return a recoverable original result with input identities": the exact repository pins and the
// selected text's manifest (name, size, sha256) the job was admitted with. Never the text itself.
export function delegatedInputs(payload) {
  let assignment;
  try { assignment=JSON.parse(payload); } catch { return 'none'; }
  const repositories=(Array.isArray(assignment?.inputs)?assignment.inputs:[])
    .filter(input=>typeof input?.github_repo==='string')
    .map(({github_repo,base_sha,head_sha})=>({github_repo,base_sha:base_sha??null,...(head_sha?{head_sha}:{})}));
  let selected=null;
  try {
    const manifest=decodeRequesterLocalContext(assignment?.brief)?.manifest;
    if(manifest&&digest(manifest.sha256)) selected={display_name:manifest.display_name,byte_length:manifest.byte_length,sha256:manifest.sha256};
  } catch { selected=null; }
  return repositories.length||selected?{repositories,selected_context:selected??'none'}:'none';
}

const MAX_SIDE_EFFECTS = 32;
function checkFacts(db,requestId,claimId,candidate,binding={}) {
  // Latest exact candidate's host telemetry is not evidence of a frozen plan or its check verdict.
  const match = candidate && db.prepare(`SELECT id,delegated_finish_facts FROM check_jobs
    WHERE request_id=? AND claim_id=? AND diff_sha256=? AND delegated_finish_facts IS NOT NULL
    ORDER BY started_at DESC,id DESC LIMIT 1`).get(requestId,claimId,candidate.sha256);
  const facts = match ? JSON.parse(match.delegated_finish_facts) : null;
  // workspace_check names one delivered check: a completed, exit-0 check phase
  // on this claim and diff, bound to the pinned base and, when a plan was
  // frozen, to that plan's check list and frozen definition digest. A newer
  // run of another check (or a failed run) never lends its receipt to the result.
  const frozenChecks=Array.isArray(binding.frozen?.plan?.checks)
    ? new Set([...binding.frozen.plan.checks,...(binding.frozen.acceptance??[])]) : null;
  const ownerRows=candidate&&binding.base?db.prepare(`SELECT r.id,r.check_id,r.evidence,j.status,j.error,r.phase,r.exit_code,r.timed_out FROM check_runs r
    JOIN check_jobs j ON j.id=r.id AND j.request_id=r.request_id AND j.claim_id=r.claim_id AND j.check_id=r.check_id
    WHERE r.request_id=? AND r.claim_id=? AND r.diff_sha256=? AND j.diff_sha256=? AND r.phase='check'
      AND j.status='completed' AND r.exit_code=0 AND r.timed_out=0
      AND CASE WHEN json_valid(r.evidence) THEN json_type(r.evidence,'$.owner_check')='object' ELSE 0 END
    ORDER BY j.started_at DESC,r.id DESC LIMIT 32`).all(requestId,claimId,candidate.sha256,candidate.sha256):[];
  let ownerRun=null,ownerCheck=null;
  for(const row of ownerRows) {
    if(!fullWorkspacePass(row)) continue;
    if(frozenChecks&&!frozenChecks.has(row.check_id)) continue;
    const plan=binding.frozen?.checkDigests?.[row.check_id];
    if(frozenChecks&&!digest(plan)) continue;
    const projected=publicOwnerCheckReceipt(JSON.parse(row.evidence).owner_check,
      {plan:frozenChecks?plan:undefined,base:binding.base});
    if(projected) { ownerRun=row; ownerCheck=projected; break; }
  }
  const prep = facts?.preparation, dep = facts?.environment;
  // Look at one extra launched row so the compact receipt can explicitly distinguish a truncated history.
  const launched = db.prepare(`SELECT j.id FROM check_jobs j
    LEFT JOIN check_runs r ON r.id=j.id AND r.request_id=j.request_id AND r.claim_id=j.claim_id
    WHERE j.request_id=? AND (r.phase IN ('check','install') OR json_extract(j.delegated_finish_facts,'$.host_invoked')=1)
    ORDER BY j.started_at DESC,j.id DESC LIMIT ?`).all(requestId,MAX_SIDE_EFFECTS+1);
  return {
    ...(ownerCheck?{workspace_check:{check_run_id:ownerRun.id,check_id:ownerRun.check_id,owner_check:ownerCheck}}:{}),
    environment:match&&digest(dep?.lock_sha256)?{check_run_id:match.id,lock_sha256:dep.lock_sha256}:'none',
    preparation:match&&['prepared','reused','failed'].includes(prep?.state)&&bytes(prep.duration_ms)
      ?{check_run_id:match.id,state:prep.state,duration_ms:prep.duration_ms}:'none',
    side_effects:launched.length?{check_run_ids:launched.slice(0,MAX_SIDE_EFFECTS).reverse().map(row=>row.id),
      ...(launched.length>MAX_SIDE_EFFECTS?{truncated:true}:{})}:'none'
  };
}

export function recordDelegatedReceipts(db,{reportId,requestId,claimId,epoch,notificationId,at,candidate}) {
  if(!db.isTransaction) throw new Error('delegated receipts require the report transaction');
  const assignment=db.prepare('SELECT created_at,payload FROM assignments WHERE request_id=?').get(requestId);
  const claim=db.prepare('SELECT claimed_at FROM claims WHERE request_id=? AND claim_id=? AND epoch=?')
    .get(requestId,claimId,epoch);
  const first=db.prepare('SELECT at FROM offer_start_evidence WHERE request_id=? AND epoch=?').get(requestId,epoch);
  const frozenRow=db.prepare('SELECT fields FROM frozen_requirements WHERE request_id=?').get(requestId);
  let frozenRecord=null;
  try { frozenRecord=frozenRow?JSON.parse(frozenRow.fields):null; } catch { frozenRecord=null; }
  // The pinned base the delivered candidate was built on; without exactly one
  // valid pin there is no base to bind a workspace_check receipt to.
  let pinnedBase=null;
  try {
    const inputs=(JSON.parse(assignment?.payload)?.inputs??[]).filter(input=>typeof input?.github_repo==='string');
    if(inputs.length===1&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(inputs[0].base_sha??'')) pinnedBase=inputs[0].base_sha;
  } catch { pinnedBase=null; }
  const check=checkFacts(db,requestId,claimId,candidate,{base:pinnedBase,frozen:frozenRecord});
  // M-477: record the owner plan frozen at admission, or why it could not be frozen;
  // 'none' only when no frozen record exists for this request.
  // A database error propagates and fails the report transaction; only a record that is there but unreadable is typed, never 'none'.
  let plan='none';
  if(frozenRow) {
    let frozen=frozenRecord;
    const sound=frozen!==null&&typeof frozen==='object'&&!Array.isArray(frozen);
    const unreadable={repo:sound&&typeof frozen.repo==='string'?frozen.repo:null,plan_unavailable:UNREADABLE_PLAN_REASON};
    if(!sound) plan=unreadable;
    else if(frozen.plan) {
      const p=frozen.plan, shaped=p!==null&&typeof p==='object'&&!Array.isArray(p)&&typeof p.id==='string'&&p.id&&
        (frozen.repo===undefined||frozen.repo===null||(typeof frozen.repo==='string'&&!!frozen.repo))&&
        (p.version===undefined||safeId(p.version)||(Number.isSafeInteger(p.version)&&p.version>=0))&&
        idList(p.checks)&&idList(frozen.acceptance);
      plan=shaped?{repo:frozen.repo??null,id:p.id,version:p.version,
        checks:p.checks??[],acceptance:frozen.acceptance??[],
        ...(p.min_evidence?{min_evidence:p.min_evidence}:{}),
        ...(p.allow_partial===true?{allow_partial:true}:{})}:unreadable;
    }
    else if(Object.hasOwn(frozen,'plan_unavailable')) plan={repo:typeof frozen.repo==='string'?frozen.repo:null,plan_unavailable:knownPlanUnavailable(frozen.plan_unavailable)??UNREADABLE_PLAN_REASON};
    else plan=unreadable;
  }
  const body={
    candidate:candidate??'none',
    inputs:assignment?delegatedInputs(assignment.payload):'none',
    environment:check.environment,
    plan,
    preparation:check.preparation,
    ...(check.workspace_check?{workspace_check:check.workspace_check}:{}),
    queue:{submitted_at:assignment?.created_at??null,claimed_at:claim?.claimed_at??null,
      first_action_at:first?.at??null,finished_at:at},
    side_effects:check.side_effects,
    delivery:{notification_id:notificationId}
  };
  db.prepare('INSERT INTO delegated_result_receipts(report_id,request_id,body) VALUES(?,?,?)')
    .run(reportId,requestId,JSON.stringify(body));
}

export function recordDelegatedUse(db,requestId,decision,at) {
  if(!db.isTransaction) throw new Error('delegated use receipt requires the decision transaction');
  // Old reports without start/finish receipts are intentionally unchanged. A decision is per
  // request (M-477/S-29): record it on every receipt row for the request, never assuming the
  // single report a scalar subquery would pick.
  db.prepare(`UPDATE delegated_result_receipts SET body=json_set(body,'$.use',json(?))
    WHERE request_id=?`)
    .run(JSON.stringify({decision,at}),requestId);
}
