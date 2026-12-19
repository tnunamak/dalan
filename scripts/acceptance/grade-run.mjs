import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const parse=value=>{try{return JSON.parse(value)}catch{return null}};
const time=value=>typeof value==='string'?Date.parse(value):NaN;
const code=value=>typeof value==='string'&&/^[a-z][a-z0-9_]{1,79}$/.test(value)?value:null;
const outcome=(status,evidence)=>({status,evidence});
const pass=e=>outcome('PASS',e), partial=e=>outcome('PARTIAL',e), fail=e=>outcome('FAIL',e);
const combine=rows=>rows.some(r=>r.status==='FAIL')?'FAIL':rows.length&&rows.every(r=>r.status==='PASS')?'PASS':'PARTIAL';

export function gradeRun(db,{start,claudePrefix,codexPrefix}) {
  const since=time(start);
  if(!Number.isFinite(since)) throw Error('Start must be an ISO timestamp');
  if(![claudePrefix,codexPrefix].every(s=>typeof s==='string'&&s.length&&s===s.trim())||
      claudePrefix.startsWith(codexPrefix)||codexPrefix.startsWith(claudePrefix)) throw Error('Consumer prefixes must be nonempty and nonoverlapping');
  const tables=new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r=>r.name));
  if(!tables.has('assignments')) throw Error('Copy is missing assignments');
  const select=(needed,sql,...args)=>needed.every(n=>tables.has(n))?db.prepare(sql).all(...args):[];

  function analyze(j) {
    const id=j.request_id;
    const events=select(['lifecycle_events'], "SELECT claim_id,type,at,actor,reason FROM lifecycle_events WHERE request_id=? AND source='live' ORDER BY id",id);
    const claim=events.find(e=>e.type==='claimed'&&e.claim_id&&e.actor?.startsWith('worker:'));
    const elapsed=time(claim?.at)-time(j.created_at);
    const pickup=claim?.reason==='new'&&Number.isFinite(elapsed)&&elapsed>=0
      ? (elapsed<=180_000?pass:fail)({first_claim_at:claim.at,elapsed_ms:elapsed,limit_ms:180_000})
      : partial({reason:'original_live_claim_not_proved'});
    const reports=select(['reports'],"SELECT receipt_id,claim_id,outcome,created_at FROM reports WHERE request_id=? AND late=0 ORDER BY created_at,receipt_id",id);
    const report=reports.length===1?reports[0]:null;
    const idOfReport=report?.receipt_id??'';
    const ver=select(['delegated_result_obligations','delegated_results'],`
      SELECT o.state,o.receipt,json_extract(d.fields,'$.candidate.tree_digest') AS digest
      FROM delegated_result_obligations o JOIN delegated_results d ON d.report_id=o.report_id AND d.request_id=o.request_id
      WHERE o.report_id=? AND o.request_id=? AND o.kind='verification' AND o.operation_id=o.report_id||':verification'`,idOfReport,id)[0];
    const w=parse(ver?.receipt);
    const checks=Array.isArray(w?.verification?.checks)?w.verification.checks:[];
    const receipts=Array.isArray(w?.receipts)?w.receipts:[];
    const observed=checks.map(c=>{
      const r=receipts.find(x=>x.run_id===c.check_run_id&&x.check_id===c.check_id&&x.request_id===id&&x.report_id===idOfReport&&
        x.candidate_tree_digest&&x.candidate_tree_digest===ver.digest&&x.plan_id===w.verification.plan?.id&&x.plan_version===w.verification.plan?.version);
      return {id:c.check_id,run:r?.run_id??null,state:r?.state??null,exit:r?.exit_code??null,tests:r?.test_count?.tests??null,failed:r?.test_count?.fail??null,passed:r?.test_count?.pass??null};
    });
    const checkEvidence={report_id:report?.receipt_id??null,checks:observed,reason_code:code(w?.verification?.reason??w?.reason)};
    const tests=ver?.state==='failed'&&observed.some(c=>c.state==='failed'&&Number.isInteger(c.exit)&&c.exit!==0)?fail(checkEvidence):
      report?.outcome==='completed'&&ver?.state==='done'&&w?.verification?.state==='passed'&&observed.length&&
        observed.every(c=>c.state==='passed'&&c.exit===0&&Number.isSafeInteger(c.tests)&&c.tests>0&&Number.isSafeInteger(c.passed)&&c.passed>0&&c.failed===0)
        ?pass(checkEvidence):partial(checkEvidence);
    const delivery=select(['delegated_result_obligations','notifications'],`
      SELECT n.id,n.state FROM delegated_result_obligations o JOIN notifications n ON n.id=o.operation_id AND n.request_id=o.request_id
      WHERE o.report_id=? AND o.request_id=? AND o.kind='delivery'`,idOfReport,id)[0];
    const continued=select(['w2_effects','w2_bindings','w2_host_receipts','w2_job_chain','assignments','w2_resume_fetch_watch'],`
      SELECT e.effect_key,h.receipt_id,h.observed_at_ms,w.fetched_ms AS request_read_ms,a.request_id AS next_request_id
      FROM w2_effects e JOIN w2_bindings b ON b.binding_id=e.binding_id
      JOIN w2_host_receipts h ON h.effect_key=e.effect_key AND h.installation_id=e.installation_id AND h.incarnation=e.incarnation
      JOIN w2_resume_fetch_watch w ON w.effect_key=e.effect_key AND w.request_id=e.request_id AND w.installation_id=e.installation_id
      JOIN w2_job_chain ch ON ch.parent_id=e.request_id JOIN assignments a ON a.request_id=ch.request_id
      WHERE e.request_id=? AND e.event_id=? AND e.action_kind='continue' AND e.state IN ('turn_started','used')
      AND h.stage='turn_started' AND b.route=? AND a.consumer=? AND h.observed_at_ms>=? AND ch.at_ms>h.observed_at_ms
      AND w.missed_ms IS NULL AND w.fetched_ms>=e.reserved_ms AND w.fetched_ms<=w.deadline_ms AND w.fetched_ms<ch.at_ms
      AND julianday(a.created_at)>julianday(?) ORDER BY h.observed_at_ms,ch.at_ms LIMIT 1`,id,delivery?.id??'',j.consumer.replace(/^session:/,'resume:'),j.consumer,time(report?.created_at)||Number.MAX_SAFE_INTEGER,report?.created_at??null)[0];
    const wake=continued&&j.consumer.startsWith('session:')&&delivery?.state==='delivered'
      ?partial({delivery,...continued,reason:'recorded_request_read_not_result_fetch_proof'})
      :partial({delivery:delivery??null,reason:'result_bound_work_continuation_not_proved'});
    const prs=select(['publication_operations','publication_observations'],`
      SELECT p.op_id,p.repo,p.commit_oid,p.pr_url,o.revision,o.data
      FROM publication_operations p JOIN publication_observations o ON o.op_id=p.op_id
      WHERE p.request_id=? AND p.terminal='published' AND p.stage='observed_draft' AND p.tombstone=0 AND o.kind='draft'
      AND o.at_ms>=? ORDER BY p.generation DESC,o.revision DESC`,id,time(j.created_at));
    const pr=prs.find(x=>{
      const o=parse(x.data);
      return o?.exact===true&&o.attributable===true&&o.pr_url===x.pr_url&&/^[a-f0-9]{40}$/.test(x.commit_oid)&&
        typeof x.pr_url==='string'&&x.pr_url.startsWith(`https://github.com/${x.repo}/pull/`)&&/^[1-9]\d*$/.test(x.pr_url.split('/').at(-1));
    });
    const reviews=select(['job_follows','reports','lifecycle_events'],`
      SELECT a.request_id,a.payload,r.receipt_id FROM job_follows f JOIN assignments a ON a.request_id=f.request_id
      JOIN reports r ON r.request_id=a.request_id WHERE f.prior_id=? AND a.review=1 AND a.status='finished'
      AND r.late=0 AND r.outcome='completed' AND julianday(a.created_at)>julianday(?)
      AND EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.claim_id=r.claim_id
        AND e.type='completed' AND e.source='live' AND e.actor LIKE 'worker:%')`,id,report?.created_at??null);
    const review=pr&&reviews.find(x=>parse(x.payload)?.inputs?.some(i=>i.github_repo===pr.repo&&i.head_sha===pr.commit_oid&&Number(i.pr_number)===Number(pr.pr_url.split('/').at(-1))));
    const owner=select(['decisions'],"SELECT id,at,decision FROM decisions WHERE request_id=? AND actor='owner' AND actor_kind='human' ORDER BY id",id);
    const refusals=select(['fenced_call_refusals'],'SELECT tool,error,first_at,last_at,count FROM fenced_call_refusals WHERE request_id=? ORDER BY first_at,tool',id)
      .flatMap(row=>code(row.error)?[{code:row.error,tool:row.tool,first_at:row.first_at,last_at:row.last_at,count:row.count}]:[]);
    const criteria={
      submitted:pass({request_id:id,at:j.created_at}),pickup,tests,wake_and_continue:wake,
      pull_request:pr?pass({operation_id:pr.op_id,head_sha:pr.commit_oid,pr_url:pr.pr_url}):partial({reason:'exact_published_pr_not_observed'}),
      worker_review:review?pass({request_id:review.request_id,receipt_id:review.receipt_id}):partial({reason:'exact_linked_worker_review_not_observed'}),
      merged:partial({reason:'publication_is_not_merge_evidence'}),
      no_outside_intervention:owner.length?fail({human_decisions:owner}):partial({reason:'database_cannot_distinguish_same_session_human_or_model'}),
    };
    return {request_id:id,status:combine(Object.values(criteria)),criteria,refusals};
  }

  const leg=prefix=>{
    const jobs=db.prepare('SELECT request_id,created_at,consumer FROM assignments WHERE substr(consumer,1,length(?))=? ORDER BY created_at,request_id')
      .all(prefix,prefix).filter(j=>time(j.created_at)>=since).map(analyze);
    return {status:combine(jobs),jobs};
  };
  const legs={claude:leg(claudePrefix),codex:leg(codexPrefix)};
  return {status:combine(Object.values(legs)),start:new Date(since).toISOString(),legs,evidence_limits:[
    'Pre-admission refusals such as invalid_acceptance_checks may have no durable row.',
    'Publication evidence is not exact merge proof.',
    'A recorded request read does not prove the resumed turn fetched the finished result.',
    'No stored human decision is not a proof of no human or other-agent intervention.',
  ]};
}

export function gradeFile(file,options) {
  const abs=path.resolve(file);
  if(!fs.lstatSync(abs).isFile()||['-wal','-shm','-journal'].some(suffix=>fs.existsSync(abs+suffix)))
    throw Error('A standalone checkpointed database copy without SQLite sidecars is required');
  const db=new DatabaseSync(abs,{readOnly:true});
  try { db.exec('PRAGMA query_only=ON; BEGIN'); return gradeRun(db,options); }
  finally { db.close(); }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const [, , file,start,claudePrefix,codexPrefix,...extra]=process.argv;
    if(!file||!start||!claudePrefix||!codexPrefix||extra.length) throw Error('usage: grade-run.mjs DATABASE_COPY START CLAUDE_PREFIX CODEX_PREFIX');
    const out=gradeFile(file,{start,claudePrefix,codexPrefix}); console.log(JSON.stringify(out,null,2));
    process.exitCode=out.status==='FAIL'?1:out.status==='PARTIAL'?2:0;
  } catch(error){ console.error(error.message);process.exitCode=64; }
}
