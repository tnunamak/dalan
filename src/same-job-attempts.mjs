// Same-job attempts (v3 Amendment 13): the Store side of src/same-job-attempt-core.mjs.
// Off unless limits.json sets same_job_attempts.enabled. With it off no function here reads or writes anything,
// so a bridge that has not opted in behaves exactly as before.
//
// This module is the only writer of same_job_attempt_ledgers. Every function runs inside the Store's own
// transaction and compares the ledger revision, so a grant, an expiry fence, a report check and a terminal
// outcome each see and change one exact ledger state. Expiry here only records that the grant is no longer
// authoritative: it proves no stop and frees no lane (Store holds the lane through stop_unproved_holds).
import {openAttemptLedger,assertCurrentAttemptGrant,fenceAttemptExpiry,settleAttemptLedger} from './same-job-attempt-core.mjs';
import {hasLocalAttachment} from './local-attachment-result.mjs';

const fail=(code,message=code)=>Object.assign(new Error(message),{code});
const workerName=/^[a-z][a-z0-9_-]{0,31}$/;

export function migrateSameJobAttempts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS same_job_attempt_ledgers(
    job TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision>=1),
    body TEXT NOT NULL)`);
}

// limits.json "same_job_attempts": {"enabled":true,"cap":3,"workers":["other-worker"]}. Absent or enabled:false means off.
// cap counts every attempt, the first included. workers lists the other workers a job may be handed to.
export function parseSameJobAttempts(value) {
  if(value===undefined) return undefined;
  if(value===null||typeof value!=='object'||Array.isArray(value)||typeof value.enabled!=='boolean') throw new Error('invalid same_job_attempts');
  if(Object.keys(value).some(k=>!['enabled','cap','workers'].includes(k))) throw new Error('invalid same_job_attempts');
  const cap=value.cap??3, workers=value.workers??[];
  if(!Number.isInteger(cap)||cap<1||cap>10) throw new Error('invalid same_job_attempts cap');
  if(!Array.isArray(workers)||workers.some(w=>typeof w!=='string'||!workerName.test(w))||new Set(workers).size!==workers.length) throw new Error('invalid same_job_attempts workers');
  return value.enabled?{enabled:true,cap,workers}:undefined;
}

export const attemptsEnabled=store=>store.limits?.sameJobAttempts?.enabled===true;

const readRow=(db,job)=>{
  const row=db.prepare('SELECT revision,body FROM same_job_attempt_ledgers WHERE job=?').get(job);
  if(!row) return null;
  const ledger=JSON.parse(row.body);
  if(ledger.job!==job||ledger.revision!==row.revision) throw fail('attempt_ledger_invalid');
  return {revision:row.revision,ledger};
};
const insertLedger=(db,ledger)=>db.prepare('INSERT INTO same_job_attempt_ledgers(job,revision,body) VALUES(?,?,?)').run(ledger.job,ledger.revision,JSON.stringify(ledger));
// Compare-and-swap on the revision the caller read in this same transaction.
const writeLedger=(db,expected,next)=>{
  const {changes}=db.prepare('UPDATE same_job_attempt_ledgers SET revision=?,body=? WHERE job=? AND revision=?')
    .run(next.revision,JSON.stringify(next),next.job,expected);
  if(changes!==1) throw fail('attempt_revision_changed');
};
const need=db=>{ if(!db.isTransaction) throw fail('attempt_writer_required'); };
const repoOf=payload=>(payload.inputs??[]).map(i=>i?.github_repo).filter(r=>typeof r==='string').sort().join(',')||'none';

// Same grants, execution class and scope for every worker; only the worker and its repository grant differ.
function routeFor(a,payload,worker) {
  return {worker,relationship:a.relationship_id??'none',repoGrant:`${worker}/${repoOf(payload)}`,
    scope:String(payload.execution_scope),reader:'owner',execution:String(a.execution??'host'),
    capabilities:a.required_capabilities??'none'};
}

// A grant was written (new claim, takeover or a new epoch of the held claim). The first grant of an eligible job
// opens its ledger; a later grant must come from the current attempt's own worker and only moves that attempt's grant.
export function recordGrant(store,id,{claim_id,epoch,worker}) {
  if(!attemptsEnabled(store)) return;
  const db=store.db; need(db);
  const held=readRow(db,id);
  const grant={claim:claim_id,epoch,worker};
  if(held) {
    const {ledger}=held, cur=ledger.attempts.at(-1);
    if(ledger.terminal) throw fail('stale_attempt_authority','this job already ended; no attempt can take a grant');
    if(cur.route.worker!==worker) throw fail('attempt_worker_mismatch',`attempt ${cur.number} is bound to ${cur.route.worker}; ${worker} cannot take its grant`);
    const {expired,expirySignal,...rest}=cur;
    const next={...ledger,revision:ledger.revision+1,attempts:[...ledger.attempts.slice(0,-1),{...rest,stage:'claimed',disclosed:true,grant}]};
    writeLedger(db,held.revision,next);
    return;
  }
  const a=db.prepare('SELECT * FROM assignments WHERE request_id=?').get(id);
  if(!a) return;
  const payload=JSON.parse(a.payload), policy=payload.attempts&&typeof payload.attempts==='object'?payload.attempts:{};
  // Read-only work with no output paths and no local attachment: the scope the core accepts. Anything else stays a legacy job.
  if(payload.execution_scope!=='read-only'||payload.output_paths?.length||hasLocalAttachment(db,id)) return;
  const pinned=typeof policy.pin==='string'?policy.pin:undefined;
  if(pinned!==undefined&&pinned!==worker) return;
  const setting=store.limits.sameJobAttempts;
  const first=routeFor(a,payload,worker);
  const names=[...new Set([worker,...setting.workers])];
  // valid_until is the queue pickup bound, not a job evaluation deadline: using it would refuse the report of a long run. No
  // requester-set absolute deadline is wired yet, so the ledger carries none (the core still checks one when it is set).
  const deadline=Number.MAX_SAFE_INTEGER;
  const ledger=openAttemptLedger({enabled:true,job:id,revision:1,deadline,cap:setting.cap,
    routes:names.map(n=>routeFor(a,payload,n)),firstRoute:first,publicReadOnly:true,ownerConsent:true,
    externalActions:false,attachments:false,pinned,handOver:policy.opt_out!==true&&pinned===undefined});
  ledger.attempts[0]={...ledger.attempts[0],stage:'claimed',disclosed:true,grant};
  insertLedger(db,ledger);
  store.lifecycle(id,'attempt_opened','system',`attempt 1 worker=${worker} cap=${setting.cap}`,{claim_id,epoch,worker});
}

// The Store has just decided, in its own writer, that this exact claim's grant ended by silence, lease expiry or run-cap end.
// The ledger is fenced for that epoch only. An observation from any other epoch changes nothing.
export function recordExpiry(store,claim,qualifiedSignal) {
  if(!attemptsEnabled(store)) return;
  const db=store.db; need(db);
  const held=readRow(db,claim.request_id);
  if(!held||held.ledger.terminal) return;
  const cur=held.ledger.attempts.at(-1);
  if(cur.grant?.claim!==claim.claim_id||cur.grant.epoch!==claim.epoch||cur.grant.worker!==claim.worker||cur.expired===true) return;
  const next=fenceAttemptExpiry(held.ledger,{job:claim.request_id,attempt:cur.number,grant:cur.grant,revision:held.revision,qualifiedSignal});
  writeLedger(db,held.revision,next);
  store.lifecycle(claim.request_id,'attempt_expired','system',`attempt ${cur.number}: ${qualifiedSignal}`,claim);
}

// True when the ledger fenced this exact claim at expiry: that epoch can no longer continue or report.
export function isFenced(store,claim) {
  if(!attemptsEnabled(store)) return false;
  const held=readRow(store.db,claim.request_id);
  const cur=held?.ledger.attempts.at(-1);
  return cur?.expired===true&&cur.grant?.claim===claim.claim_id&&cur.grant.epoch===claim.epoch;
}

// Every terminal report re-reads the exact current grant. Refused when the grant is expired, the attempt ended, the job is
// terminal, or the report names an epoch that is not the ledger's. An exact replay of an accepted report is read-only and
// passes through to the Store's own receipt check. Nothing here releases a lane or proves a stop.
export function assertReportAuthority(store,id,claimId) {
  if(!attemptsEnabled(store)) return;
  const db=store.db; need(db);
  const held=readRow(db,id);
  if(!held) return;
  if(db.prepare('SELECT 1 FROM reports WHERE request_id=? AND claim_id=?').get(id,claimId)) return;
  // A cancelled job keeps a late report as audit evidence only (finishOnce); the ledger has nothing to add there.
  if(db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='cancelled'").get(id)) return;
  const c=db.prepare('SELECT claim_id,epoch,worker FROM claims WHERE request_id=? AND claim_id=?').get(id,claimId);
  const cur=held.ledger.attempts.at(-1);
  // An epoch the claims row no longer holds is refused by the Store's own claim check (claim_superseded), which the worker already understands.
  if(!c) return;
  try {
    assertCurrentAttemptGrant(held.ledger,{job:id,attempt:cur.number,grant:{claim:c.claim_id,epoch:c.epoch,worker:c.worker},
      revision:held.revision,now:store.nowMs(),currentAuthority:true});
  } catch(error) {
    if(error.code!=='stale_attempt_authority') throw error;
    throw Object.assign(new Error(JSON.stringify({error:'stale_attempt_authority',
      message:`Request ${id}: this report does not come from the current grant of attempt ${cur.number} (its epoch ended, expired or was replaced). It was not stored. Claim the job again to continue. This affects only ${id}.`,
      request_id:id,attempt:cur.number})),{code:'stale_attempt_authority'});
  }
}

// A result or a cancel closes the ledger.
export function settleTerminal(store,id) {
  if(!attemptsEnabled(store)) return;
  const db=store.db; need(db);
  const held=readRow(db,id);
  if(!held||held.ledger.terminal) return;
  writeLedger(db,held.revision,settleAttemptLedger(held.ledger));
}

// The owner's read of every attempt. Absent for a job with no ledger, so a legacy job's read is unchanged.
export function attemptsView(db,id) {
  const exists=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='same_job_attempt_ledgers'").get();
  if(!exists) return null;
  const held=readRow(db,id);
  if(!held) return null;
  const {ledger}=held;
  const list=ledger.attempts.map(a=>({number:a.number,worker:a.route.worker,stage:a.stage,
    ...(a.expired===true?{expired:true,expiry_signal:a.expirySignal}:{}),
    ...(a.grant?{epoch:a.grant.epoch}:{}),
    ...(a.endReason?{end_reason:a.endReason}:{}),
    ...(a.endReason==='tool_unavailable'?{tool:a.endTool}:{})}));
  return {cap:ledger.cap,hand_over:ledger.handOver===true,...(ledger.pinned===undefined?{}:{pinned:ledger.pinned}),
    ...(ledger.terminal?{closed:true}:{}),...(ledger.outcome?{outcome:ledger.outcome,verified_workers:ledger.verifiedWorkers}:{}),list};
}
