// Additive report receipts. Nothing in this module launches an external effect.
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const bytes = value => Number.isSafeInteger(value) && value >= 0;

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

function checkFacts(db,requestId,claimId,candidate) {
  const rows = db.prepare(`SELECT j.id,j.claim_id,j.diff_sha256,j.delegated_finish_facts, r.phase
    FROM check_jobs j LEFT JOIN check_runs r ON r.id=j.id AND r.request_id=j.request_id AND r.claim_id=j.claim_id
    WHERE j.request_id=? ORDER BY j.started_at,j.id`).all(requestId);
  const parsed = rows.map(row=>({...row,facts:row.delegated_finish_facts?JSON.parse(row.delegated_finish_facts):null}));
  // A queued/denied/busy job is not proof a check launched; record only
  // observed phases or an existing finish wrapper's recorded host start.
  const launched = parsed.filter(({phase,facts})=>phase==='check'||phase==='install'||facts?.host_invoked===true);
  // The old auto-check is not a frozen plan nor an attestation of the
  // execution copy. Its candidate-input association is telemetry only.
  const match = candidate&&parsed.findLast(row=>row.claim_id===claimId&&row.diff_sha256===candidate.sha256&&row.facts);
  const prep = match?.facts?.preparation;
  const dep = match?.facts?.environment;
  return {
    environment:match&&digest(dep?.lock_sha256)?{check_run_id:match.id,lock_sha256:dep.lock_sha256}:'none',
    preparation:match&&['prepared','reused','failed'].includes(prep?.state)&&bytes(prep.duration_ms)
      ?{check_run_id:match.id,state:prep.state,duration_ms:prep.duration_ms}:'none',
    side_effects:launched.length?{check_run_ids:launched.map(row=>row.id)}:'none'
  };
}

export function recordDelegatedReceipts(db,{reportId,requestId,claimId,epoch,notificationId,at,candidate}) {
  if(!db.isTransaction) throw new Error('delegated receipts require the report transaction');
  const assignment=db.prepare('SELECT created_at FROM assignments WHERE request_id=?').get(requestId);
  const claim=db.prepare('SELECT claimed_at FROM claims WHERE request_id=? AND claim_id=? AND epoch=?')
    .get(requestId,claimId,epoch);
  const first=db.prepare('SELECT at FROM offer_start_evidence WHERE request_id=? AND epoch=?').get(requestId,epoch);
  const check=checkFacts(db,requestId,claimId,candidate);
  const body={
    candidate:candidate??'none',
    environment:check.environment,
    // No frozen owner plan is stored at admission in step 1.
    plan:'none',
    preparation:check.preparation,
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
  // Old reports without start/finish receipts are intentionally unchanged.
  db.prepare(`UPDATE delegated_result_receipts SET body=json_set(body,'$.use',json(?))
    WHERE request_id=? AND report_id=(SELECT receipt_id FROM reports WHERE request_id=?)`)
    .run(JSON.stringify({decision,at}),requestId,requestId);
}
