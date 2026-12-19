// Same-job attempts (v3 Amendment 13): the Store side of src/same-job-attempt-core.mjs.
// Off unless limits.json sets same_job_attempts.enabled. With it off no function here reads or writes anything,
// so a bridge that has not opted in behaves exactly as before.
//
// This module is the only writer of same_job_attempt_ledgers. Every function runs inside the Store's own
// transaction and compares the ledger revision, so a grant, an expiry fence, a report check and a terminal
// outcome each see and change one exact ledger state. Expiry here only records that the grant is no longer
// authoritative: it proves no stop and frees no lane (Store holds the lane through stop_unproved_holds).
import {openAttemptLedger,assertCurrentAttemptGrant,fenceAttemptExpiry,settleAttemptLedger,moveAttemptInTransaction} from './same-job-attempt-core.mjs';
import {canSee} from './workers.mjs';
import {hasLocalAttachment} from './local-attachment-result.mjs';

const fail=(code,message=code)=>Object.assign(new Error(message),{code});
const workerName=/^[a-z][a-z0-9_-]{0,31}$/;

export function migrateSameJobAttempts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS same_job_attempt_ledgers(
    job TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision>=1),
    body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS same_job_attempt_gate(job TEXT PRIMARY KEY,worker TEXT NOT NULL);`);
  // A hand-over changes a job's target worker and then its claim row's worker. Schema 35 made both columns immutable. The two
  // triggers are replaced by ones that still refuse every change, except to the worker named by a gate row this module writes inside
  // its own transaction and deletes before it ends. Writing the same value is not a change. Re-running this is a no-op.
  for(const [table,column] of [['assignments','target_worker'],['claims','worker']]) {
    const name=`${table}_${column}_immutable`;
    const trigger=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
    if(!trigger||trigger.sql.includes('same_job_attempt_gate')) continue;
    db.exec(`DROP TRIGGER ${name};
      CREATE TRIGGER ${name} BEFORE UPDATE OF ${column} ON ${table}
      WHEN NEW.${column} IS NOT OLD.${column} AND NOT EXISTS (SELECT 1 FROM same_job_attempt_gate g WHERE g.job=NEW.request_id AND g.worker=NEW.${column})
      BEGIN SELECT RAISE(ABORT,'${table}.${column} is immutable'); END;`);
  }
}
export const openWorkerGate=(store,job,worker)=>{ need(store.db); store.db.prepare('INSERT OR REPLACE INTO same_job_attempt_gate(job,worker) VALUES(?,?)').run(job,worker); };
export const closeWorkerGate=(store,job)=>{ store.db.prepare('DELETE FROM same_job_attempt_gate WHERE job=?').run(job); };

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
    externalActions:false,attachments:false,pinned,
    // A native protocol job has fixed grant deadlines and a relationship-bound job names its counterpart: both stay visible but never move.
    handOver:policy.opt_out!==true&&pinned===undefined&&!store.isProtocolJob(id)&&a.relationship_id==null});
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

// A later grant of a job whose current attempt is bound to `worker` may take the job's abandoned claim row from the worker of the
// attempt before it. Anything else keeps the Store's rule that a claim never changes workers.
export function mayTakeOver(store,id,old,worker) {
  if(!attemptsEnabled(store)||old.state!=='abandoned') return false;
  const held=readRow(store.db,id);
  const cur=held?.ledger.attempts.at(-1);
  return !!cur&&!held.ledger.terminal&&held.ledger.attempts.length>1&&cur.stage==='queued'&&cur.route.worker===worker;
}

// The route would pass the grant checks a claim by this worker meets now: it is a worker the bridge knows, the approved
// destination (if any) is the one it would disclose to, its pinned source is ready and it admits the job's tools. Read live in the
// writer's transaction, so the observation cannot be older than the move it supports.
function routeReady(store,a,payload,worker) {
  try {
    if(!canSee(store.workers,worker,worker)) return false;
    const approval=store.destinationApproval(a.request_id);
    const current=store.destinationSnapshot(worker,a.execution,payload,{required:!!approval});
    if(!store.destinationClaimable(approval,current)) return false;
    store.requireRepositoryReady(payload,worker);
    if(a.required_capabilities) store.admitClaimCapabilities?.(worker,a.execution,JSON.parse(a.required_capabilities));
    return true;
  } catch { return false; }
}

// The one move primitive. The Store has just requeued an abandoned claim in this transaction. If the ledger allows a hand-over
// and an untried approved worker is ready, the attempt ends with its typed reason and a new attempt opens for that worker at the
// queue tail, with the job's target worker changed in the same transaction. The old attempt must have an accepted release basis:
// stop proof, or a fence the Store qualifies as having no outside effect. Expiry or a quiet run alone never moves a job.
// Returns {from,to} when it moved; null otherwise (the job stays queued for the same worker, as before).
export function handOverAfterRelease(store,old,{endType}) {
  if(!attemptsEnabled(store)) return null;
  const db=store.db; need(db);
  const id=old.request_id, held=readRow(db,id);
  if(!held||held.ledger.terminal||held.ledger.handOver!==true) return null;
  const {ledger}=held, cur=ledger.attempts.at(-1);
  if(cur.grant?.claim!==old.claim_id||cur.grant.epoch!==old.epoch||cur.route.worker!==old.worker) return null;
  const stopProved=!!db.prepare("SELECT 1 FROM stop_unproved_holds WHERE request_id=? AND claim_id=? AND resolution='stop_proved'").get(id,old.claim_id);
  const basis=stopProved?'verified_stop':store.fenceReleases(old)?'qualified_no_outside_effect':null;
  if(basis===null) return null;
  const a=db.prepare("SELECT * FROM assignments WHERE request_id=? AND status='queued'").get(id);
  if(!a) return null;
  const payload=JSON.parse(a.payload), now=store.nowMs(), generation=`boot:${store.leaseBootId??store.startedMs}`;
  for(const route of ledger.routes) {
    if(ledger.attempts.some(x=>x.route.worker===route.worker)||!routeReady(store,a,payload,route.worker)) continue;
    try {
      moveAttemptInTransaction(db,{job:id,expectedRevision:held.revision,readFacts:()=>({now,consent:true,route,available:true,generation,
        observation:{generation,ready:true,checkedAt:now,validThrough:now,route},
        retirement:{job:id,number:cur.number,kind:'accepted_release',basis,grant:cur.grant},reason:{type:endType}})});
    } catch(error) {
      // The cap is spent or the core refused the move: the job stays with its worker, exactly as without hand-over.
      if(error.code==='attempt_route_not_approved'||error.code==='attempt_release_unproved') return null;
      throw error;
    }
    return placeNextAttempt(store,id,old.worker,route.worker,cur.number,endType,old);
  }
  return null;
}


function placeNextAttempt(store,id,from,to,number,reason,old=null) {
  const db=store.db,at=store.stamp();
  openWorkerGate(store,id,to);
  const {changes}=db.prepare(`UPDATE assignments SET target_worker=?,reserve_hold=0,listed_count=0,last_listed_at=NULL,skipped_at=NULL,
    passed_over=0,eligible_since=NULL WHERE request_id=? AND status='queued' AND target_worker=?`).run(to,id,from);
  closeWorkerGate(store,id);
  if(changes!==1) throw fail('attempt_revision_changed');
  db.prepare('DELETE FROM admission_reservations WHERE request_id=?').run(id);
  store.deadlines.closePickup(id,'re_placed',at);
  store.lifecycle(id,'attempt_ended','system',`attempt ${number}: ${reason}`,old);
  store.lifecycle(id,'queued','system',`handed_over to ${to}`,null);
  return {from,to};
}

const routeMatches=(a,b)=>!!a&&['worker','relationship','repoGrant','scope','reader','execution','capabilities'].every(key=>a?.[key]===b[key]);
const pickupFactFields=['job','attempt','revision','pickup','wake','worker','generation','lapsedAt'];

// Deadline evidence says when to check, not that an offer never escaped or the
// owner still authorizes another route. Require the admitted ledger and an
// exact trusted synchronous observation; the ordinary server supplies neither.
export function moveLapsedPickups(store) {
  if(!attemptsEnabled(store)||typeof store.readPickupAttemptEvidence!=='function'||store.paused())return;
  const db=store.db; need(db);
  const rows=db.prepare(`SELECT p.id,p.request_id FROM pickup_deadlines p JOIN same_job_attempt_ledgers a ON a.job=p.request_id
    WHERE p.closed_at IS NULL AND p.lapsed_at IS NOT NULL ORDER BY p.id`).all();
  for(const {id:pickup,request_id:id} of rows) {
    const readPickup=()=>db.prepare(`SELECT * FROM pickup_deadlines WHERE id=? AND request_id=? AND closed_at IS NULL
      AND lapsed_at IS NOT NULL AND capacity_state='known' AND claim_id IS NULL`).get(pickup,id);
    const readAssignment=()=>db.prepare(`SELECT a.* FROM assignments a WHERE request_id=? AND status='queued' AND cancelled_at IS NULL
      AND relationship_id IS NULL AND NOT EXISTS(SELECT 1 FROM claims c WHERE c.request_id=a.request_id)
      AND NOT EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='claimed')
      AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=a.request_id)`).get(id);
    const p=readPickup(),a=readAssignment();
    if(!p||!a||a.target_worker!==p.worker||store.pickupDeadlineClosure(p)||store.isProtocolJob(id)||
      store.pullQueue.row(id)||hasLocalAttachment(db,id))continue;
    let held,payload;
    try { held=readRow(db,id);payload=JSON.parse(a.payload); } catch { continue; }
    const {ledger,revision}=held??{};
    const cur=ledger?.attempts?.at(-1), setting=store.limits.sameJobAttempts;
    if(!cur||ledger.terminal||ledger.handOver!==true||ledger.pinned!==undefined||payload.attempts?.pin!==undefined||
      payload.attempts?.opt_out===true||payload.execution_scope!=='read-only'||payload.output_paths?.length||
      cur.grant||!['queued','offered'].includes(cur.stage)||!routeMatches(cur.route,routeFor(a,payload,p.worker))||
      !Array.isArray(ledger.routes)||ledger.attempts.length>=Math.min(ledger.cap,setting.cap))continue;
    const now=store.nowMs(),generation=`boot:${store.leaseBootId??store.startedMs}`;
    for(const route of ledger.routes) {
      const allowed=()=>attemptsEnabled(store)&&!store.paused()&&store.limits.sameJobAttempts.workers.includes(route?.worker)&&
        ledger.attempts.length<store.limits.sameJobAttempts.cap;
      if(!allowed()||ledger.attempts.some(x=>x.route.worker===route.worker)||
        !routeMatches(route,routeFor(a,payload,route.worker)))continue;
      const facts=Object.freeze({job:id,attempt:cur.number,revision,pickup,wake:p.wake_id,worker:p.worker,generation,
        lapsedAt:p.lapsed_at,nextRoute:Object.freeze({...route})});
      let proof;
      try { proof=store.readPickupAttemptEvidence(facts); } catch { continue; }
      if(proof?.then) { Promise.resolve(proof).catch(()=>{}); continue; }
      if(proof?.ownerConsent!==true||pickupFactFields.some(key=>proof[key]!==facts[key])||
        !routeMatches(proof.nextRoute,route)||proof.reason?.type!=='handed_back')continue;
      // Re-read the selected assignment, pickup and route after obtaining evidence.
      const current=readAssignment(), currentPickup=readPickup();
      if(!current||!currentPickup||current.target_worker!==a.target_worker||current.payload!==a.payload||
        currentPickup.wake_id!==p.wake_id||currentPickup.worker!==p.worker||currentPickup.lapsed_at!==p.lapsed_at||
        store.pickupDeadlineClosure(currentPickup)||!allowed()||
        !routeMatches(route,routeFor(current,payload,route.worker))||!routeReady(store,current,payload,route.worker))continue;
      try {
        moveAttemptInTransaction(db,{job:id,expectedRevision:revision,readFacts:()=>({now,consent:true,route,available:true,generation,
          observation:{generation,ready:true,checkedAt:now,validThrough:now,route},
          retirement:proof.retirement,reason:proof.reason})});
      } catch(error) {
        if(['attempt_route_not_approved','attempt_release_unproved','attempt_revision_changed','attempt_ledger_invalid'].includes(error.code))break;
        throw error;
      }
      placeNextAttempt(store,id,a.target_worker,route.worker,cur.number,'handed_back');
      break;
    }
  }
}
