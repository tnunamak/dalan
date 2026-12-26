// Evidence from independent issuers; no positive stage implies another one.
import { checkReceiptProblem } from './owner-check-receipt.mjs';
import { CONSUMED_REASON } from './consumption.mjs';
import { digestOf } from './review-cohort.mjs';

export function migrateOutcomeStages(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS outcome_owner_use (
    report_receipt_id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES assignments(request_id),
    result_digest TEXT NOT NULL, revision TEXT NOT NULL, use_reference TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS outcome_owner_use_no_update BEFORE UPDATE ON outcome_owner_use
    BEGIN SELECT RAISE(ABORT,'outcome owner use is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS outcome_owner_use_no_delete BEFORE DELETE ON outcome_owner_use
    BEGIN SELECT RAISE(ABORT,'outcome owner use is append-only'); END;`);
}

const observed = evidence => ({ value:true, evidence });
const unobserved = reason => ({ value:false, reason });
const hex = (value,n) => typeof value === 'string' && new RegExp('^[a-f0-9]{'+n+'}$').test(value);

export function outcomeStages(db,{id,report,consumer,delivery,deliveryTerminalReason,digest,readDigest=null}) {
  if(!report) return null;
  const rid=report.receipt_id;
  const read=db.prepare('SELECT at,path FROM consumption_receipts WHERE request_id=? AND consumer=? AND result_digest=?').get(id,consumer,digest??readDigest);
  const use=db.prepare('SELECT revision,use_reference,at FROM outcome_owner_use WHERE report_receipt_id=? AND request_id=? AND result_digest=?').get(rid,id,digest);
  const result=report.delegated_result, candidate=result?.candidate, plan=result?.requirements?.plan;
  const check=result?.verification;
  const seal=report.workspace_evidence?.patch_artifact;
  const base=report.workspace_evidence?.base_sha;
  const exact=hex(seal?.sha256,64)&&seal.sha256===digest&&hex(base,40)&&
    candidate?.patch_sha256===seal.sha256&&candidate?.base_sha===base&&candidate?.report_id===rid&&candidate?.request_id===id;
  const passes=exact&&check?.state==='passed'&&!checkReceiptProblem({report},{id,sha256:seal.sha256,baseSha:base});
  const planned=new Set([...(plan?.checks??[]),...(result?.requirements?.acceptance??[])]);
  const pairs=exact&&plan ? [...(check?.checks??[]),...(check?.acceptance??[])].flatMap(row=>{
    if(!planned.has(row.check_id)) return [];
    const run=result?.receipts?.e5_check_runs?.find(r=>r.run_id===row.check_run_id&&r.check_id===row.check_id&&
      r.report_id===rid&&r.request_id===id&&r.plan_id===plan.id&&r.plan_version===plan.version&&
      r.candidate_tree_digest===candidate.tree_digest);
    if(!run)return [];
    return [{issuer:'owner_host_check',selector:{plan_id:plan.id,plan_version:plan.version,check_id:run.check_id},
      run_id:run.run_id,result:run.state,reason:run.reason??null,exit_code:run.exit_code,
      runner_reported_test_count:run.test_count??null,toolchain:run.toolchain??null,
      output_sha256:run.output_sha256??null,started_at:run.started_at??null,finished_at:run.finished_at??null}];
  }) : [];
  // The verifier materializes a tree, not a commit. An observed push/draft or local apply is not a merge receipt.
  return {report_receipt_id:rid,result_digest:digest,
    sent:delivery?.report_receipt_id===rid&&delivery.delivery_state==='delivered'&&deliveryTerminalReason!==CONSUMED_REASON
      ? observed({issuer:'bridge_delivery',event_id:delivery.event_id,acknowledgment:delivery.acknowledgment})
      : unobserved(delivery?.delivery_state==='uncertain'?'delivery_uncertain':'send_not_observed'),
    owner_fetched:read?observed({issuer:'named_consumer',consumer,...read}):unobserved('exact_consumer_read_not_observed'),
    used:use?observed({issuer:'owner_reported_use',...use}):unobserved('exact_owner_use_not_observed'),
    verification:{state:check?.state==='passed'&&!passes?'unconfirmed_pass':check?.state??'unavailable',
      reason:check?.reason??null,selected_host:null,
      ...(exact?{candidate:{base_sha:base,patch_sha256:seal.sha256,git_tree:candidate.git_tree??null,tree_digest:candidate.tree_digest??null,commit_sha:null}}:{}),
      ...(plan?{oracle:{id:plan.id,version:plan.version,checks:[...planned]}}:{}),runs:pairs},
    verified:passes?observed({issuer:'owner_host_check',run_ids:pairs.map(x=>x.run_id)}):unobserved('exact_pass_not_observed'),
    landed:unobserved('exact_landing_receipt_unavailable')
  };
}

export function freezeOutcomeCohort(requestIds,read) {
  if(!Array.isArray(requestIds)||requestIds.length<1||requestIds.length>500||
     requestIds.some(id=>typeof id!=='string'||!id)||new Set(requestIds).size!==requestIds.length)
    throw new Error('outcome cohort needs 1–500 distinct request IDs');
  const body={version:1,evidence_scope:'local_store_snapshot',
    jobs:requestIds.map(request_id=>({request_id,...read(request_id)}))};
  return {...body,digest:digestOf(body)};
}
