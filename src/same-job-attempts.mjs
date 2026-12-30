// Same-job attempts (v3 Amendment 13): a job whose worker disappeared, gave up or refused passes to another worker the owner has
// allowed for it. This is the Store side of src/same-job-attempt-core.mjs and the only writer of same_job_attempt_ledgers.
//
// One attempt is one worker's turn. A ledger is opened when the job is admitted and only when it can matter (another allowed
// worker, or a stated run length). Every function runs inside the Store's own transaction and compares the ledger revision.
// limits.json "carry_jobs" (on unless set false) decides whether ledgers are opened, jobs moved and runs ended; a ledger that
// already exists keeps fencing its grants either way. Expiry only records that a grant is no longer authoritative: it proves no
// stop and frees no lane (Store holds the lane through stop_unproved_holds).
import {createHash} from 'node:crypto';
import {validateAssignmentAttemptControls} from './assignment-attempt-controls.mjs';
import {openAttemptLedger,assertCurrentAttemptGrant,fenceAttemptExpiry,settleAttemptLedger,moveAttemptInTransaction,mayAttempt} from './same-job-attempt-core.mjs';
import {canSee,choosableWorkers,isLender,ownWorkers} from './workers.mjs';
import {repoConfirmed} from './scope-confirmation.mjs';
import {hasLocalAttachment} from './local-attachment-result.mjs';
import {w1IsLegacyRow} from './w1-chooser.mjs';
import {redactOutput} from './redaction.mjs';
import {blockedReportReason} from './finish-result.mjs';
import {hasSealedWorkspacePatch} from './implementation-patch-guidance.mjs';
import {excerpt,terminalSafeLine} from './terminal-safe.mjs';
import {tooLongFor} from './stated-minutes.mjs';
import {quoted,REPORT_NOTICE} from './owner-report-return.mjs';
import {COMMAND_AT_LIMIT,COMMAND_MET_LIMIT,COMMAND_SAID} from './release-end-context.mjs';

const fail=(code,message=code)=>Object.assign(new Error(message),{code});
const workerName=/^[a-z][a-z0-9_-]{0,31}$/;
const HEARD_MS=24*3_600_000;
// The typed causes of a blocked report that fault the job itself (the brief, the base, a decision only the owner can make).
// Another worker would meet them too. Every other blocked report may be this worker not doing this kind of work.
const JOB_FAULTS=new Set(['brief_unclear','patch_does_not_apply','needs_decision']);
// Why a worker did not do a job, by the codes it reports and never by its words. Only "it cannot" passes the job on: a safety
// refusal, and a report that does not clearly say which of the two it is, end it.
const CANNOT_REASONS=new Set(['pin_unavailable','tests_not_runnable']);
const CANNOT_FAILURES=new Set(['transport_error','adapter_error']);
// A used-up allowance at a provider never passes a job on, whatever reason comes with it: sending it elsewhere spends
// another allowance, and that is the sender's choice (Amendment 13 item 3).
const USED_UP=new Set(['usage_break','usage_cap']);
const SAFETY_FAILURES=new Set(['provider_refusal','guardian_denied']);
export const safetyRefusal=(outcome,failureType)=>outcome==='refused_by_provider'||SAFETY_FAILURES.has(failureType);
export const usedUp=failureType=>USED_UP.has(failureType);
// A report that says clearly that this worker cannot do the job.
const PARTIAL_BYTES=16*1024;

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

// limits.json "same_job_attempts": {"enabled":true,"cap":3}. cap counts every attempt, the first included. enabled:false turns
// carrying off like "carry_jobs": false. "workers" is read by older versions only: who may take a job is the owner's repository
// grants, checked at admission and again at each move.
export function parseSameJobAttempts(value) {
  if(value===undefined) return undefined;
  if(value===null||typeof value!=='object'||Array.isArray(value)||typeof value.enabled!=='boolean') throw new Error('invalid same_job_attempts');
  if(Object.keys(value).some(k=>!['enabled','cap','workers'].includes(k))) throw new Error('invalid same_job_attempts');
  const cap=value.cap??3, workers=value.workers??[];
  if(!Number.isInteger(cap)||cap<1||cap>10) throw new Error('invalid same_job_attempts cap');
  if(!Array.isArray(workers)||workers.some(w=>typeof w!=='string'||!workerName.test(w))||new Set(workers).size!==workers.length) throw new Error('invalid same_job_attempts workers');
  return value.enabled?{enabled:true,cap,workers}:undefined;
}

// limits.json: carry_jobs (default true), claim_silence_ms (how long a claim may go without work; 0 for no default limit;
// unset, 30 minutes while jobs are carried, and then only for a job another worker could take now), handback_cap (how often
// one worker may hand a job back, default 5) and take_waiting_jobs (default false). Older versions ignore all four.
export function parseCarrySettings(value) {
  const carryJobs=value.carry_jobs??true, handbackCap=value.handback_cap??5;
  if(typeof carryJobs!=='boolean') throw new Error('invalid carry_jobs');
  const carried=carryJobs&&value.same_job_attempts?.enabled!==false;
  const claimSilenceMs=value.claim_silence_ms??(carried?1_800_000:0);
  if(!Number.isSafeInteger(claimSilenceMs)||claimSilenceMs!==0&&(claimSilenceMs<60_000||claimSilenceMs>86_400_000)) throw new Error('invalid claim_silence_ms');
  if(!Number.isInteger(handbackCap)||handbackCap<1||handbackCap>100) throw new Error('invalid handback_cap');
  // take_waiting_jobs: a worker that asks for work and has none may take a job that another has left unstarted.
  const takeWaitingJobs=value.take_waiting_jobs??false;
  if(typeof takeWaitingJobs!=='boolean') throw new Error('invalid take_waiting_jobs');
  // The silence limit is what returns a job that was taken and not started.
  if(carried&&takeWaitingJobs&&claimSilenceMs===0) throw new Error('invalid take_waiting_jobs: it needs a claim_silence_ms above 0');
  return {carryJobs:carried,takeWaitingJobs:carried&&takeWaitingJobs,claimSilenceMs,handbackCap,claimSilenceDefault:value.claim_silence_ms===undefined};
}
export const carrying=store=>store.limits?.carryJobs===true;
const attemptCap=store=>store.limits?.sameJobAttempts?.cap??3;
const handbackCap=store=>store.limits?.handbackCap??5;

const readRow=(db,job)=>{
  const row=db.prepare('SELECT revision,body FROM same_job_attempt_ledgers WHERE job=?').get(job);
  if(!row) return null;
  const ledger=JSON.parse(row.body);
  if(ledger.job!==job||ledger.revision!==row.revision) throw fail('attempt_ledger_invalid');
  return {revision:row.revision,ledger};
};
// Compare-and-swap on the revision the caller read in this same transaction.
const writeLedger=(db,expected,next)=>{
  const {changes}=db.prepare('UPDATE same_job_attempt_ledgers SET revision=?,body=? WHERE job=? AND revision=?')
    .run(next.revision,JSON.stringify(next),next.job,expected);
  if(changes!==1) throw fail('attempt_revision_changed');
};
const need=db=>{ if(!db.isTransaction) throw fail('attempt_writer_required'); };
const repoOf=payload=>(payload.inputs??[]).map(i=>i?.github_repo).filter(r=>typeof r==='string').sort().join(',')||'none';
const usesRepo=payload=>(payload.inputs??[]).some(i=>i?.github_repo!==undefined);

// Same grants, execution class and scope for every worker; only the worker and its repository grant differ.
function routeFor(a,payload,worker) {
  return {worker,relationship:a.relationship_id??'none',repoGrant:`${worker}/${repoOf(payload)}`,
    scope:String(payload.execution_scope),reader:'owner',execution:String(a.execution??'host'),
    capabilities:a.required_capabilities??'none'};
}
const profileOf=store=>store.destinationProfile?.()??store.workers;
const claimContext=a=>({requestId:a.request_id,execution:a.execution??'host',
  requiredCapabilities:a.required_capabilities?JSON.parse(a.required_capabilities):null});
// Jobs whose claims the Store governs by its ordinary rules. Protocol, policy-queue and legacy jobs keep their own.
const ordinary=(store,a)=>!!a&&!w1IsLegacyRow(a)&&!store.isProtocolJob(a.request_id)&&!store.pullQueue.row(a.request_id);
const assignmentRow=(db,id)=>db.prepare('SELECT * FROM assignments WHERE request_id=?').get(id);

// The grant checks a claim by this worker meets now: the bridge knows it, the owner allows it for the job's repository, the
// destination it would disclose to is the approved one, and it admits the job's required tools. Never widens a grant.
// A job not yet given an ID has no approval or confirmation of its own: null reads nothing on every Node, a missing value does not.
export function allowedNow(store,worker,payload,{requestId=payload.request_id??null,execution='host',requiredCapabilities=null}={}) {
  try {
    if(!canSee(store.workers,worker,worker)) return false;
    const profile=profileOf(store);
    if(!profile.legacy&&(payload.inputs??[]).some(input=>input?.github_repo!==undefined&&
      !profile.allowsRepo(worker,input.github_repo)&&!repoConfirmed(store.db,requestId,worker,input.github_repo))) return false;
    const approval=store.destinationApproval(requestId);
    if(!store.destinationClaimable(approval,store.destinationSnapshot(worker,execution,payload,{required:!!approval}))) return false;
    if(requiredCapabilities) store.admitClaimCapabilities?.(worker,execution,requiredCapabilities);
    return true;
  } catch { return false; }
}

// Called inside the transaction that admits a job. named: the sender chose the worker, so the job never moves, except to the
// workers the sender allowed with it (attempts.allow).
export function openAtAdmission(store,id,{named=true,minutes,maxQueued}={}) {
  if(!carrying(store)) return;
  const db=store.db; need(db);
  const a=assignmentRow(db,id);
  if(!ordinary(store,a)||readRow(db,id)||hasLocalAttachment(db,id)) return;
  const payload=JSON.parse(a.payload);
  try { validateAssignmentAttemptControls(payload); } catch { return; }
  const policy=payload.attempts??{}, worker=a.target_worker;
  if(!['read-only','implementation'].includes(payload.execution_scope)||typeof policy.pin==='string'&&policy.pin!==worker) return;
  const allow=policy.allow, pinned=named&&!allow||policy.pin!==undefined?worker:undefined;
  const others=pinned?[]:choosableWorkers(store.workers,payload.execution_scope).filter(name=>name!==worker&&(!allow||allow.includes(name))&&allowedNow(store,name,payload,claimContext(a)));
  if(!others.length&&minutes===undefined) return;
  // valid_until bounds queue pickup, not the run, so the ledger carries no deadline of its own.
  const ledger=openAttemptLedger({enabled:true,job:id,revision:1,deadline:Number.MAX_SAFE_INTEGER,cap:attemptCap(store),
    routes:[worker,...others].map(name=>routeFor(a,payload,name)),firstRoute:routeFor(a,payload,worker),
    writesFenced:true,ownerConsent:true,externalActions:false,attachments:false,pinned,handOver:policy.opt_out!==true&&!pinned});
  db.prepare('INSERT INTO same_job_attempt_ledgers(job,revision,body) VALUES(?,?,?)')
    .run(id,ledger.revision,JSON.stringify({...ledger,...(minutes===undefined?{}:{minutes}),...(maxQueued===undefined?{}:{maxQueued})}));
  store.lifecycle(id,'attempt_opened','system',`attempt 1 worker=${worker} cap=${ledger.cap}`,{claim_id:null,epoch:null,worker});
}

export const statedMinutes=(db,id)=>readRow(db,id)?.ledger.minutes;
export const admittedWorker=(db,id)=>readRow(db,id)?.ledger.attempts[0].route.worker;

// The last grant of an earlier attempt. An attempt nobody took has none, so the one before it counts.
const earlierGrant=ledger=>ledger?.attempts.slice(0,-1).findLast(a=>a.grant)?.grant;
// Its epoch; 0 while no earlier attempt was taken. A claim at or below it belongs to an ended attempt: its checkout,
// uploads and checks are not part of the job's work any more.
export const attemptFloor=(db,id)=>earlierGrant(readRow(db,id)?.ledger)?.epoch??0;
// The claim ids of the current attempt, or null while every claim of the job counts.
export function currentAttemptClaims(db,id) {
  const floor=attemptFloor(db,id);
  if(!floor) return null;
  return new Set(db.prepare("SELECT DISTINCT claim_id FROM lifecycle_events WHERE request_id=? AND type='claimed' AND epoch>?").all(id,floor).map(r=>r.claim_id));
}

// What of a job's recorded work belongs to the attempt that has the job now. A job that never moved owns all of it. Every
// reader of work by job asks here; the source test in same-job-attempts.test.mjs lists those that do not, and why.
export function attemptWork(db,id) {
  const claims=currentAttemptClaims(db,id);
  const has=claim=>!claims||claim==null||claims.has(claim);
  return {has,rows:(rows,field='claim_id')=>claims?rows.filter(row=>has(row[field])):rows};
}
// One sentence for the sender of a job that changed worker: who had it, why it left them, and who got it.
const LEFT={worker_dark:'went quiet',declined:'said it cannot do it',handed_back:'kept handing it back',never_taken:'was not there to take it',not_started:'had not started it'};
export function movedNotice(db,id) {
  const attempts=readRow(db,id)?.ledger.attempts??[];
  const moves=attempts.slice(1).map((next,i)=>`${attempts[i].route.worker} ${LEFT[attempts[i].endReason]??'no longer had it'}, so Dalan gave the job to ${next.route.worker}`);
  return moves.length?`${moves.join('; ')}.`:null;
}
// The workers that held the job before the one that has it. One that never started it left nothing, and may get it back.
export const earlierWorkers=(db,id)=>new Set(readRow(db,id)?.ledger.attempts.slice(0,-1).filter(a=>a.grant).map(a=>a.route.worker));

// What the worker that has a moved job is shown about it: an earlier worker's notes are marked as such, and nothing that
// worker changed or ran is named. The sender's reads keep all of it.
export function forNextWorker(store,response) {
  const id=response.request_id, earlier=earlierWorkers(store.db,id);
  if(!(readRow(store.db,id)?.ledger.attempts.length>1)) return response;
  const work=attemptWork(store.db,id);
  const oldRuns=new Set(store.db.prepare('SELECT id,claim_id FROM check_jobs WHERE request_id=?').all(id).filter(row=>!work.has(row.claim_id)).map(row=>row.id));
  const {moved_notice,dalan_notice,...shown}=response;
  return {...shown,
    ...(response.progress?store.progressPage(id,null,{nextWorker:true}):{}),
    ...(response.runs?{runs:response.runs.map(run=>{ if(!earlier.has(run.worker)) return run; const {note,partial,...kept}=run; return kept; })}:{}),
    ...(response.lifecycle_events?{lifecycle_events:response.lifecycle_events.filter(event=>
      !(event.type.startsWith('check_')&&oldRuns.has(/check_run_id=([^;]+)/.exec(event.reason??'')?.[1])))}:{})};
}

// What the claim reply says to the first claim of an attempt that follows another worker's.
export const movedClaimFields=(db,id,epoch)=>{
  const ledger=readRow(db,id)?.ledger, before=earlierGrant(ledger);
  return before&&epoch===before.epoch+1
    ?{checkout:'clean',moved_from_attempt:ledger.attempts.length-1,note:'This job was moved to you. The checkout is clean at the pinned commit: nothing an earlier worker changed is in it. Start from the brief.'}:{};
};

// A grant was written (new claim, takeover or a new epoch of the held claim). It must come from the current attempt's worker.
export function recordGrant(store,id,{claim_id,epoch,worker}) {
  const db=store.db; need(db);
  const held=readRow(db,id);
  if(!held) return;
  const {ledger}=held, cur=ledger.attempts.at(-1);
  if(ledger.terminal) throw fail('stale_attempt_authority','this job already ended; no attempt can take a grant');
  if(cur.route.worker!==worker) throw fail('attempt_worker_mismatch',`attempt ${cur.number} is bound to ${cur.route.worker}; ${worker} cannot take its grant`);
  const {expired,expirySignal,...rest}=cur, {waiting,...kept}=ledger;
  writeLedger(db,held.revision,{...kept,revision:ledger.revision+1,
    attempts:[...ledger.attempts.slice(0,-1),{...rest,stage:'claimed',disclosed:true,grant:{claim:claim_id,epoch,worker}}]});
}

// The Store has just decided, in its own writer, that this exact claim's grant ended by silence, lease expiry or run-cap end.
// The ledger is fenced for that epoch only. An observation from any other epoch changes nothing.
export function recordExpiry(store,claim,qualifiedSignal) {
  const db=store.db; need(db);
  const held=readRow(db,claim.request_id);
  if(!held||held.ledger.terminal) return;
  const cur=held.ledger.attempts.at(-1);
  if(cur.grant?.claim!==claim.claim_id||cur.grant.epoch!==claim.epoch||cur.grant.worker!==claim.worker||cur.expired===true) return;
  writeLedger(db,held.revision,fenceAttemptExpiry(held.ledger,{job:claim.request_id,attempt:cur.number,grant:cur.grant,revision:held.revision,qualifiedSignal}));
  store.lifecycle(claim.request_id,'attempt_expired','system',`attempt ${cur.number}: ${qualifiedSignal}`,claim);
}

// True when the ledger fenced this exact claim at expiry: that epoch can no longer continue or report.
export function isFenced(store,claim) {
  const cur=readRow(store.db,claim.request_id)?.ledger.attempts.at(-1);
  return cur?.expired===true&&cur.grant?.claim===claim.claim_id&&cur.grant.epoch===claim.epoch;
}

// Every terminal report re-reads the exact current grant. Refused when the grant is expired, the attempt ended, the job is
// terminal, or the report names an epoch that is not the ledger's. An exact replay of an accepted report is read-only and
// passes through to the Store's own receipt check. Nothing here releases a lane or proves a stop.
export function assertReportAuthority(store,id,claimId) {
  const db=store.db; need(db);
  const held=readRow(db,id);
  if(!held) return;
  if(db.prepare('SELECT 1 FROM reports WHERE request_id=? AND claim_id=?').get(id,claimId)) return;
  // A cancelled job keeps a late report as audit evidence only (finishOnce); the ledger has nothing to add there.
  if(db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='cancelled'").get(id)) return;
  const c=db.prepare('SELECT claim_id,epoch,worker FROM claims WHERE request_id=? AND claim_id=?').get(id,claimId);
  // An epoch the claims row no longer holds is refused by the Store's own claim check (claim_superseded), which the worker already understands.
  if(!c) return;
  const cur=held.ledger.attempts.at(-1), before=earlierGrant(held.ledger)?.epoch??0;
  // A grant written by a version that does not keep the ledger is newer than anything the ledger knows: the claim check decides.
  if(cur.grant?c.epoch>cur.grant.epoch:c.worker===cur.route.worker&&c.epoch>before) return;
  try {
    assertCurrentAttemptGrant(held.ledger,{job:id,attempt:cur.number,grant:{claim:c.claim_id,epoch:c.epoch,worker:c.worker},
      revision:held.revision,now:store.nowMs(),currentAuthority:true});
  } catch(error) {
    if(error.code!=='stale_attempt_authority') throw error;
    throw Object.assign(new Error(JSON.stringify({error:'stale_attempt_authority',
      message:`Request ${id}: this report does not come from the current grant of attempt ${cur.number} (its epoch ended, expired or was replaced). It was not stored. ${
        held.ledger.attempts.slice(0,-1).some(a=>a.grant?.claim===claimId)?'The job has passed to another worker, so nothing more is needed from you for it.':'Claim the job again to continue.'} This affects only ${id}.`,
      request_id:id,attempt:cur.number})),{code:'stale_attempt_authority'});
  }
}

// Why a report means the job must not pass to another worker, or null when it may: 'safety' in so many words, 'denied' for a
// refused permission and 'unclear' for a blocked ending that does not say the worker cannot do the job (all three end it),
// 'used_up' for a spent allowance. refusalText: the report's words are the ones older worker runtimes send for a refusal.
export function keepsJob({outcome,summary,failureType},refusalText=false) {
  if(safetyRefusal(outcome,failureType)||outcome==='blocked'&&refusalText) return 'safety';
  if(outcome==='completed') return null;
  const reason=outcome==='blocked'?blockedReportReason(summary):null;
  if(reason==='scope_denied') return 'denied'; // whatever failure comes with it
  if(USED_UP.has(failureType)) return 'used_up';
  if(outcome!=='blocked'||CANNOT_FAILURES.has(failureType)) return null;
  return !reason||reason==='other'?'unclear':null;
}
const SAID={safety:'refused this job for safety',denied:'was denied a permission this job needs',unclear:'did not do this job'};
// A reason that was given is quoted, never called unclear: only a worker that gave none is said to have given none.
const unclearly=words=>words?`did not do this job: ${quoted(words)}`:'did not do this job and gave no clear reason';
// Why the job stays with a worker whose run is still on record, for the messages that say the job waits for it.
const keptText=(ledger,why)=>why==='used_up'?'said its allowance is used up':why==='not_started'?'could not run its command'
  :why==='unclear'&&ledger?unclearly(ledger.words):SAID[why];
const refusalWords=(ledger,no)=>`${no.worker} ${keptText(ledger,no.why)}`;

const claimedBy=(db,id,claimId,{subject,worker})=>db.prepare("SELECT epoch FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='claimed' AND actor=? AND COALESCE(worker,?)=?")
  .get(id,claimId,`worker:${subject}`,worker,worker);
const lateOnes=(db,id)=>db.prepare("SELECT claim_id,worker,reason FROM lifecycle_events WHERE request_id=? AND type='attempt_ended' AND reason IN ('late_safety','late_denied','late_unclear') ORDER BY id").all(id);

// Written before anything can turn the report back or refuse its run, so that the job does not pass on even when the call
// fails. A refusal is a row of the job's own history, so that a job with no ledger has it too, and nothing takes it back. The
// ledger keeps the words of an unclear one, and a used-up allowance (spent), which holds until the worker takes the job up
// again: nothing the same run says takes that back.
export function noteReport(store,id,claimId,why,actor,words) {
  const db=store.db; need(db);
  const run=why&&ordinary(store,assignmentRow(db,id))&&claimedBy(db,id,claimId,actor);
  if(!run) return;
  if(why!=='used_up'&&!db.prepare("SELECT 1 FROM lifecycle_events WHERE request_id=? AND type='attempt_expired' AND reason=?").get(id,`refused:${why}`))
    store.lifecycle(id,'attempt_expired',`worker:${actor.subject}`,`refused:${why}`,{claim_id:claimId,epoch:run.epoch,worker:actor.worker});
  const held=readRow(db,id);
  if(!held||held.ledger.terminal) return;
  const ledger={...held.ledger}, said=why==='unclear'&&theirWords(words);
  if(said&&!ledger.words) ledger.words=said;
  else if(why==='used_up'&&ledger.spent!==claimId&&ledger.attempts.at(-1).grant?.claim===claimId) ledger.spent=claimId;
  else return;
  writeLedger(db,held.revision,{...ledger,revision:held.revision+1});
}

// The refusal of this job by any of its runs, or null: one for safety before the others, else the first. No other worker
// gets a refused job from Dalan, and no later message says how to send it to one.
function refusedOf(db,id) {
  const row=db.prepare("SELECT reason,worker FROM lifecycle_events WHERE request_id=? AND type='attempt_expired' AND reason GLOB 'refused:*' ORDER BY reason<>'refused:safety',id LIMIT 1").get(id);
  return row?{why:row.reason.slice('refused:'.length),worker:row.worker}:null;
}
// Whether any run of this job refused it, also one that had already ended, and whatever ended the job itself afterwards.
export const wasRefused=(db,id)=>!!refusedOf(db,id)||lateOnes(db,id).length>0;
// Why the job stays with the worker of this claim, or null. A refusal comes first and holds for the job. A used-up allowance
// and a command that ended at once (failed) are of their claim.
const keptBy=(db,ledger,id,claimId)=>refusedOf(db,id)?.why
  ??(!claimId?null:ledger?.spent===claimId?'used_up':ledger?.failed===claimId?'not_started':null);

// The reason a report gives, as it is quoted to the sender: redacted, on one line and short, without its code.
const theirWords=text=>terminalSafeLine(sentence(String(text??'').replace(/^reason: [a-z_]+,? */,'')));
const theirReason=words=>words?`${quoted(words)}.`:'the worker gave no reason.';
// What follows a refusal for safety. No command to send the job elsewhere: an agent that reads one runs it, and then the
// next worker gets the job with nobody deciding that it should.
const ASK_THE_USER="Show your user this reason. Whether to change the task, do it another way or drop it is your user's decision; do not send it to another worker without them.";

// Whether what the sender was told of the job's end is weaker than a refusal for safety: it was handed back for a used-up
// allowance, or ended on a reason that was not one.
function invitesAgain(db,id,a) {
  if(a.status==='cancelled') return /^(allowance_used_up|refusal):/.test(a.cancelled_reason??'');
  const report=a.status==='finished'&&db.prepare('SELECT * FROM reports WHERE request_id=?').get(id);
  return !!report&&report.outcome!=='completed'&&!safetyRefusal(report.outcome,report.failure_type)&&
    (USED_UP.has(report.failure_type)||!!refusalNotice(id,{...report,blocked_reason:blockedReportReason(report.summary),
      workspace_evidence:JSON.parse(report.workspace_evidence??'null')}));
}

// A refusal counts from every run this worker really held, also one that has already ended (the job moved on, or the run
// expired or is held). It is not work of that run: of what the late call carries only this worker's reason is kept, quoted
// in the message to the sender. A job still open ends as by a cancel; a finished one keeps its result and says who refused. False leaves the call to the
// ordinary finish and release: a run whose claim still takes that call, a claim this caller never held, or one already answered.
// 'kept' means the deadline closed this job with an earlier explanation. Only the exact retry gets that answer.
export function lateSafetyRefusal(store,id,claimId,actor,why='safety',{release=false,words,sent}={}) {
  const db=store.db; need(db);
  const a=assignmentRow(db,id);
  if(!ordinary(store,a)) return false;
  const earlier=lateOnes(db,id), mine=earlier.find(row=>row.claim_id===claimId);
  const claim=db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
  const ordinaryCall=!!claim&&store.takesOrdinaryCall(claim,{release,why});
  // A refusal for safety is still told to a sender who so far read something weaker: a message that offers to send the job
  // again, or a late note on a finished job that was no refusal for safety.
  const again=why==='safety'&&!earlier.some(row=>row.reason==='late_safety')&&(invitesAgain(db,id,a)||a.status==='finished'&&earlier.length>0);
  // The release of a held run is still its proof that it stopped: it is told and then handled the ordinary way.
  const taken=!(again&&release&&ordinaryCall);
  // A run heard before has said its piece, unless it now refuses for safety and the sender is still invited to send again.
  if(mine&&!again) return mine.worker===actor.worker;
  if(ordinaryCall&&!again) return false;
  const kept=why==='unclear'&&sent&&`kept_earlier_report=${finishDigest(sent)}`;
  if(kept&&a.status==='finished'&&db.prepare(`SELECT 1 FROM lifecycle_events
    WHERE request_id=? AND claim_id=? AND type='attempt_ended' AND actor=? AND worker=? AND reason=?`)
    .get(id,claimId,`worker:${actor.subject}`,actor.worker,kept)) return 'kept';
  if(db.prepare('SELECT 1 FROM reports WHERE request_id=? AND claim_id=?').get(id,claimId)
    ||db.prepare("SELECT 1 FROM voluntary_release_receipts WHERE request_id=? AND claim_id=? AND json_extract(end_context_json,'$.detail')='refused'").get(id,claimId)) return false;
  const run=claimedBy(db,id,claimId,actor);
  if(!run||a.status==='cancelled'&&!again) return false;
  // A late time-limit report can arrive before the expiry sweep. Keep the already validated report.
  // An explicit refusal for safety or denied permission still takes precedence.
  if(kept&&a.status==='queued'&&store.deadlinePassed(id)&&store.fileExpiredContinuation(id)) {
    store.deadlines.closePickup(id,'expired',store.stamp());
    store.lifecycle(id,'attempt_ended',`worker:${actor.subject}`,kept,{claim_id:claimId,epoch:run.epoch,worker:actor.worker});
    return 'kept';
  }
  const {worker}=actor, at=store.stamp(), reason=theirWords(words), safety=why==='safety';
  const said=`${worker} ${SAID[why]}`, told=why==='unclear'&&!reason?`${said} and gave no clear reason`:said;
  store.lifecycle(id,'attempt_ended',`worker:${actor.subject}`,`late_${why}`,{claim_id:claimId,epoch:run.epoch,worker});
  const from=`from a run that had already ended${reason?`: ${quoted(reason)}.`:safety?`: ${theirReason(reason)}`:'.'}`;
  let note;
  if(a.status==='finished') {
    // One message per job, and none when the job's own result already is a refusal.
    const report=db.prepare('SELECT * FROM reports WHERE request_id=?').get(id);
    if(!again&&(earlier.length||report&&refusalNotice(id,{...report,blocked_reason:blockedReportReason(report.summary),
      workspace_evidence:JSON.parse(report.workspace_evidence??'null')}))) return true;
    note=`[bridge] ${told}, ${from} The job had already finished: its result stands, and Dalan passes the job to no other worker. Read it with dalan get ${id}. ${ASK_THE_USER}`;
  } else if(again) {
    note=`[bridge] BLOCKED: ${told}, ${from} Dalan passes the job to no other worker. ${ASK_THE_USER}`;
  } else {
    // A message still being sent or waited for does not hold this stop back, as it would a sender's own cancel.
    store.cancelInTransaction(id,`${safety?'safety_refusal':'refusal'}: ${said}`,'system',{evenWhileSending:true});
    note=`[bridge] BLOCKED: ${told}, ${from} Dalan stopped the job and passes it to no other worker. ${ASK_THE_USER}`;
  }
  db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')").run(id,note,at,worker);
  // After the cancel, which withholds what was still waiting to be sent. A message not yet sent is replaced by this one.
  if(!again||!db.prepare("UPDATE notifications SET body=? WHERE id=? AND state='pending'").run(JSON.stringify({note}),`evt_refused_${id}`).changes) {
    const taken=db.prepare('SELECT 1 FROM notifications WHERE id=?').get(`evt_refused_${id}`);
    db.prepare('INSERT INTO notifications(id,kind,request_id,body,created_at) VALUES(?,?,?,?,?)')
      .run(`evt_refused_${id}${taken?'_safety':''}`,store.deliveryKind(id,'blocker'),id,JSON.stringify({note}),at);
  }
  return taken;
}
// What a finished job's result says when a worker refused it after its run had ended.
export function lateRefusalNotice(db,id) {
  const [first]=lateOnes(db,id);
  return first?`${first.worker} ${SAID[first.reason.slice('late_'.length)]}, from a run that had already ended. The result above is another run's.`:null;
}
// How to hand back a job that a missing tool stops, for the worker whose ending did not say that: the next one may have it.
export const MISSING_TOOL_RELEASE="If a tool this job needs is missing here, do not finish it as blocked: next time call release with end_context {end_kind:'tool_unavailable', detail:'required_tool_missing'}, so that the job can pass to another worker.";
export const lateRefusalReply=(id,claimId,why='safety',kept=false)=>({request_id:id,claim_id:claimId,terminal:true,result_authority:false,
  guidance:kept?'This job had already ended. Dalan kept the earlier explanation. Call list_pending for your next job.':
    `Your report was recorded and Dalan passes this job to no other worker. Nothing more is needed from you for it; call list_pending for your next job.${why==='unclear'?` ${MISSING_TOOL_RELEASE}`:''}`});
// heldUntil: in words, how long the place of this ended run stays taken; null when it is free.
export const lateReleaseReply=(id,claimId,epoch,heldUntil)=>({...lateRefusalReply(id,claimId),epoch,released:heldUntil===null,
  ...(heldUntil===null?{}:{place_held:heldUntil,guidance:`Your report was recorded and Dalan passes this job to no other worker. Dalan itself keeps the place of this ended run ${heldUntil}, and nothing more is needed from you for it, also no other release; call list_pending for your next job.`})});

// A used-up allowance reported by a run that takes no more calls. The job it still has goes back to the sender, as when a
// live run reports it; one that has passed on or ended keeps only the fact, in its history. Null leaves the call to finish.
export function lateUsedUp(store,id,claimId,actor,{words,failureType}) {
  const db=store.db; need(db);
  const a=assignmentRow(db,id);
  if(!ordinary(store,a)) return null;
  const seen=db.prepare("SELECT worker,reason FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='attempt_ended' AND reason IN ('late_used_up','late_used_up_ends')").get(id,claimId);
  if(seen) return seen.worker===actor.worker?{ends:seen.reason==='late_used_up_ends'}:null;
  const claim=db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
  if(claim&&store.takesOrdinaryCall(claim,{why:'used_up'})) return null;
  if(db.prepare('SELECT 1 FROM reports WHERE request_id=? AND claim_id=?').get(id,claimId)) return null;
  const run=claimedBy(db,id,claimId,actor);
  if(!run) return null;
  const {worker}=actor, ledger=readRow(db,id)?.ledger;
  const has=ledger?ledger.attempts.at(-1).grant?.claim===claimId
    :db.prepare('SELECT claim_id FROM claims WHERE request_id=?').get(id)?.claim_id===claimId;
  const ends=has&&['queued','claimed'].includes(a.status);
  store.lifecycle(id,'attempt_ended',`worker:${actor.subject}`,ends?'late_used_up_ends':'late_used_up',{claim_id:claimId,epoch:run.epoch,worker});
  if(!ends) return {ends};
  const note=`[bridge] BLOCKED: ${usedUpNotice(store,id,{outcome:'blocked',summary:words,worker,failure_type:failureType})}`, at=store.stamp();
  store.cancelInTransaction(id,`allowance_used_up: ${worker} said its allowance is used up`,'system',{evenWhileSending:true});
  db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')").run(id,note,at,worker);
  db.prepare('INSERT INTO notifications(id,kind,request_id,body,created_at) VALUES(?,?,?,?,?)')
    .run(`evt_refused_${id}`,store.deliveryKind(id,'blocker'),id,JSON.stringify({note}),at);
  return {ends};
}
export const lateUsedUpReply=(id,claimId,ends)=>ends?lateRefusalReply(id,claimId):{request_id:id,claim_id:claimId,terminal:true,result_authority:false,
  guidance:'Your report was recorded. This job is no longer yours. Nothing more is needed from you for it; call list_pending for your next job.'};
// An ending that says no more than that its run did not get there, from a run whose job has passed on or ended: a time
// limit, a command that failed, a folder that could not be made. It is kept for the sender, and nothing stops for it.
export function noteLateEnding(store,id,claimId,actor,words) {
  const db=store.db; need(db);
  const a=assignmentRow(db,id);
  if(!ordinary(store,a)) return;
  const claim=db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
  if(claim&&store.takesOrdinaryCall(claim)) return;
  const run=claimedBy(db,id,claimId,actor), ledger=readRow(db,id)?.ledger;
  if(!run||db.prepare('SELECT 1 FROM reports WHERE request_id=? AND claim_id=?').get(id,claimId)) return;
  const has=ledger?ledger.attempts.at(-1).grant?.claim===claimId
    :db.prepare('SELECT claim_id FROM claims WHERE request_id=?').get(id)?.claim_id===claimId;
  if(has&&['queued','claimed'].includes(a.status)) return;
  if(db.prepare("SELECT 1 FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='attempt_ended' AND reason='late_ended'").get(id,claimId)) return;
  const {worker}=actor, [first,...rest]=theirWords(words).split(/\. (?=[A-Z])/), said=first.replace(/\.$/,'')+(rest.length?' …':'');
  store.lifecycle(id,'attempt_ended',`worker:${actor.subject}`,'late_ended',{claim_id:claimId,epoch:run.epoch,worker});
  db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')")
    .run(id,`${LATE}${worker}'s earlier run came back later without doing the job. That changes nothing for the job${said?`: ${quoted(said)}`:''}.`,store.stamp(),worker);
}
export const LATE='[bridge] Ended late: ';

// The last of a job's events that say whether Dalan's word to its sender still holds: a later run, or a move to another
// worker, ends it. In the order of the job's events, not by the clock: two of them can carry the same time.
const lastWordSql=(job,field='reason',besides='')=>`SELECT ${field} FROM lifecycle_events WHERE request_id=${job} AND (type='claimed' OR type='queued' AND reason GLOB 'handed_over to *'
  OR type='attempt_expired' AND reason GLOB 'owner_told:*'${besides}) ORDER BY id DESC LIMIT 1`;
// Of a job whose command failed: that nobody has taken it since then, or that its worker is no longer allowed, repairs nothing.
const STILL_FAILED=" AND reason NOT IN ('owner_told:unclaimed','owner_told:ended')";
// Jobs whose command ended at once with an error and that wait since then: only a person can fix that. One row {n, oldest}.
export const FAILED_COMMANDS_SQL=`SELECT count(*) n,min((${lastWordSql('a.request_id','at',STILL_FAILED)})) oldest FROM assignments a
  WHERE a.status='queued' AND (${lastWordSql('a.request_id','reason',STILL_FAILED)}) GLOB 'owner_told:not_started_*'`;

// Dalan's last word on a job that waits or that it stopped, while it still holds: a message can fail to arrive.
export function standingNotice(db,id,{status,cancelled_reason}) {
  if(!(['queued','claimed'].includes(status)||status==='cancelled'&&/^(safety_refusal|refusal|allowance_used_up):/.test(cancelled_reason??''))) return null;
  const row=db.prepare("SELECT note FROM progress WHERE request_id=? AND note LIKE '[bridge] BLOCKED: %' ORDER BY id DESC LIMIT 1").get(id);
  if(!row) return null;
  // Of an open job, what was said before it changed worker or before a later run of it began is over.
  if(status!=='cancelled'&&!db.prepare(lastWordSql('?')).get(id)?.reason?.startsWith('owner_told:')) return null;
  return row.note.slice('[bridge] BLOCKED: '.length);
}

// Of a job that Dalan ended: where to read what its last worker had changed and never handed in.
export function keptNotice(db,id,{status}) {
  if(!['finished','cancelled'].includes(status)) return null;
  return db.prepare("SELECT note FROM progress WHERE request_id=? AND note LIKE '[bridge] Set aside:% before Dalan ended the job %' ORDER BY id DESC LIMIT 1").get(id)?.note.slice('[bridge] '.length)??null;
}

// For the owner's inbox: the job's command ended at once with an error and nothing has run it since. Null otherwise.
export function commandFailure(db,id,{status}) {
  const last=status==='queued'?db.prepare(lastWordSql('?','reason,at',STILL_FAILED)).get(id):null;
  if(!last?.reason?.startsWith('owner_told:not_started_')) return null;
  // The words of that failure, also when Dalan has said something about the job since.
  const said=db.prepare("SELECT note FROM progress WHERE request_id=? AND created_at>=? AND note LIKE '[bridge] BLOCKED: %, so the job was not done.%' ORDER BY id LIMIT 1").get(id,last.at)?.note.slice('[bridge] BLOCKED: '.length);
  const end=said?.lastIndexOf(', so the job was not done.')??-1;
  return {text:end>0?`${said.slice(0,end)}.`:'The command of its worker ended at once with an error.',at:last.at};
}

// The bridge's own messages to a sender, which carry no claim generation: 'refused' still counts after the job was stopped
// or finished, 'told' while the job is open.
export const bridgeNotice=id=>/^evt_(refused|told)_/.exec(String(id))?.[1]??null;

// A result or a cancel closes the ledger.
export function settleTerminal(store,id) {
  const db=store.db; need(db);
  const held=readRow(db,id);
  if(!held||held.ledger.terminal) return;
  writeLedger(db,held.revision,settleAttemptLedger(held.ledger));
}

// The owner's read of every attempt. Absent for a job with no ledger, so a legacy job's read is unchanged.
export function attemptsView(db,id) {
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

// The assignment keeps the relationship it was admitted under: settlement and the frozen publication are sealed to it. After a
// move, access, revocation and grants follow the relationship of the worker that has the job, recorded in the ledger by tryMove.
// SQL for that relationship: l is the joined ledger row, admitted the column that holds the admitted relationship.
export const governing=(l,admitted)=>`CASE WHEN json_type(${l}.body,'$.relationship') IS NULL THEN ${admitted} ELSE json_extract(${l}.body,'$.relationship') END`;
const governingId=(db,a)=>{ const ledger=readRow(db,a.request_id)?.ledger; return ledger&&Object.hasOwn(ledger,'relationship')?ledger.relationship:a.relationship_id; };

// Jobs that were handed to this worker, also when it had no relationship of its own at the move.
export const movedTo=(db,worker)=>db.prepare(`SELECT a.request_id FROM same_job_attempt_ledgers l JOIN assignments a ON a.request_id=l.job
  WHERE a.target_worker=? AND a.status IN ('queued','claimed') AND json_array_length(l.body,'$.attempts')>1`).all(worker).map(r=>r.request_id);

const heard=(store,worker)=>store.activeSubscriptions().some(sub=>sub.worker===worker)||
  !!store.db.prepare('SELECT 1 FROM worker_calls WHERE worker=? AND minute>=? LIMIT 1').get(worker,Math.floor((store.nowMs()-HEARD_MS)/60000));

const tooLong=(store,worker,minutes)=>tooLongFor(store.limits?.workerLongestStatedMinutes??{},worker,minutes);
// Tools attached to one job are granted to the worker it was sent to, and a saved tool may be limited to some workers.
const hasJobTools=(db,id)=>!!db.prepare(`SELECT 1 FROM tool_grants WHERE substr(worker,1,1)='@'
  AND CASE WHEN json_valid(scope) THEN json_extract(scope,'$.request_id') END=? LIMIT 1`).get(id);

// A job of a worker that cannot act outside Dalan never goes to one that may. A worker that is gone, or that says nothing
// about it, counts as one that cannot.
const outsideBars=(store,from,to)=>store.workerUnmediatedEffects(from)!==true&&store.workerUnmediatedEffects(to)!==false;
// Whether this worker lately could not run a command on its own computer (for example a full disk), so that a job that runs there
// is not for it now. The store answers it, when it can tell. The answer must end with time: until then no job goes back to it.
const cannotRun=(store,worker)=>{ try { const state=store.cannotRunCommands?.(worker);return !!state&&state.free_gb===undefined; } catch { return false; } };
const lowDisk=(store,worker,payload)=>store.diskBuildHold?.(worker,payload)??null;
// The worker the job was sent to.
const firstWorker=ledger=>ledger?.attempts[0].route.worker;
// Why `to` may not take this job from `from`; null when it may: a send that named it would be taken, it is reachable, it has
// no narrower way to work on the job and it gets no wider grant. Where a right of the two is what differs, the words say
// which, for the sender of a job that stays; anything else is ''. A job may always go back to the worker it was sent to when a
// send naming it would be taken now: what that worker may do more, or cannot do, was accepted with the send.
function whyNot(store,a,payload,from,to) {
  const back=firstWorker(readRow(store.db,a.request_id)?.ledger)===to;
  if(!(back?ownWorkers(store.workers):choosableWorkers(store.workers,payload.execution_scope)).includes(to)) return '';
  if(tooLong(store,to,statedMinutes(store.db,a.request_id))||hasJobTools(store.db,a.request_id)) return '';
  if(!allowedNow(store,to,payload,claimContext(a))) {
    const repo=(payload.inputs??[]).find(input=>input?.github_repo!==undefined)?.github_repo, profile=profileOf(store);
    return repo&&!profile.legacy&&!profile.allowsRepo(to,repo)&&!repoConfirmed(store.db,a.request_id,to,repo)?`${to} is not allowed for ${repo}`:'';
  }
  if(store.holdingBreak(to)||!heard(store,to)) return '';
  if(lowDisk(store,to,payload))return `${to} has too little free disk for a new build`;
  if(a.execution==='worker'&&cannotRun(store,to)) return `${to} cannot run commands now`;
  if(!back&&outsideBars(store,from,to))
    return `${to} may change things outside Dalan, ${store.workerUnmediatedEffects(from)===false?`which ${from} may not`:`and nothing says that ${from} may`}`;
  try {
    if(!back&&usesRepo(payload)&&!store.workers.legacy) {
      const reads=worker=>profileOf(store).workers.get(worker)?.workspaceAllowed===true;
      if((payload.execution_scope==='implementation'||reads(from))&&!reads(to)) return `${to} has no repository tools`;
    }
    // The new worker's own relationship must be live and must allow exactly as much as the one that governs the job now.
    const next=store.relationshipForSubmission(to), now=governingId(store.db,a);
    const was=now&&store.db.prepare('SELECT publish_grant FROM relationships WHERE relationship_id=?').get(now);
    if((was?.publish_grant??null)!==(next?.publish_grant??null)) return `what ${to} may publish is not the same as for ${from}`;
    return null;
  } catch { return ''; }
}
// Never from a computer approved from an app: a job sent to one stays with it.
const mayReceive=(store,a,payload,from,to)=>!isLender(store.workers,from)&&whyNot(store,a,payload,from,to)===null;

const PENDING_CHECK="SELECT 1 FROM check_jobs k WHERE k.request_id=? AND (k.status='running' OR k.stop_verified IS NOT 1) LIMIT 1";
const checkPending=(db,id)=>!!db.prepare(PENDING_CHECK).get(id);

// Whether this exact, still-current grant may end and the job pass on, and to whom. Read-only.
function movePlan(store,old,how) {
  if(!carrying(store)) return null;
  const db=store.db, id=old.request_id, held=readRow(db,id);
  if(!held||held.ledger.terminal||held.ledger.handOver!==true) return null;
  const {ledger}=held, cur=ledger.attempts.at(-1);
  if(cur.grant?.claim!==old.claim_id||cur.grant.epoch!==old.epoch||cur.route.worker!==old.worker) return null;
  if(keptBy(db,ledger,id,old.claim_id)) return null;
  // A decline moves a job once.
  if(how==='declined'&&ledger.attempts.some(x=>x.endReason===how)) return null;
  // A worker lent a tool that acts outside Dalan may have used it, and no proof that its runs stopped says what they did.
  if(store.outsideEffectTools(old).length||store.exposureMark(old)) return null;
  // A host check of the ending attempt must be over, so none of its output can appear as the next worker's evidence.
  if(checkPending(db,id)) return null;
  const stopProved=!!db.prepare("SELECT 1 FROM stop_unproved_holds WHERE request_id=? AND claim_id=? AND resolution='stop_proved'").get(id,old.claim_id);
  const basis=stopProved?'verified_stop':store.fenceReleases(old)?'qualified_no_outside_effect':null;
  if(basis===null) return null;
  const a=assignmentRow(db,id);
  // Past the sender's own deadline the job is not offered again. A learned queue deadline does not count against a claimed job.
  if(!ordinary(store,a)||a.valid_until_source!=='queue_p90'&&store.deadlinePassed(id)) return null;
  const payload=JSON.parse(a.payload);
  try { validateAssignmentAttemptControls(payload); } catch { return null; }
  const routes=nextRoutes(store,ledger,a,payload,old.worker);
  return routes.length?{held,cur,basis,payload,routes}:null;
}
export const mayMove=(store,claim,how)=>movePlan(store,claim,how)!==null;

// The limit on the queue that the sender put on its send holds for a move too, but not for the way back.
const queueFull=(store,ledger,a,to)=>ledger?.maxQueued!==undefined&&to!==firstWorker(ledger)&&
  store.admissionQueueCounts(to,a.priority,a.caller_waiting===1,a.request_id).queued_same_priority>=ledger.maxQueued;
// Both actual moves and free-worker suggestions use the same current eligibility checks.
// A job without a route plan still has eligible workers; it simply has no attempt ledger.
const eligibleNow=(store,ledger,a,payload,from,to)=>(!ledger||mayAttempt(ledger,to))&&
  mayReceive(store,a,payload,from,to)&&!queueFull(store,ledger,a,to);
// The workers not tried yet that may take the job now, those that listen first. only: look at this one worker.
function nextRoutes(store,ledger,a,payload,from,only) {
  const listening=worker=>['push','poll'].includes(store.workerMode(worker).evidenced_mode);
  if(refusedOf(store.db,a.request_id)) return [];
  return ledger.routes.filter(route=>(!only||route.worker===only)&&eligibleNow(store,ledger,a,payload,from,route.worker))
    .sort((x,y)=>listening(y.worker)-listening(x.worker));
}

// A job and a worker whose copy of the repository failed rest before it is tried again.
const COPY_REST_MS=5*60_000;
const copyRests=(store,id,worker)=>(store.copyRests.get(`${id} ${worker}`)??0)>store.nowMs();
// Asks for the next worker's copy of the pinned commits. true: it is there. A promise: it is being made in its own process,
// and settles to whether it was. false: it failed at once.
function askCopy(store,id,payload,from,to) {
  const rest=()=>{ store.copyRests.set(`${id} ${to}`,store.nowMs()+COPY_REST_MS); return false; };
  try {
    const running=store.copyRepositoryPin(payload,from,to);
    return typeof running?.then==='function'?running.then(()=>true,rest):true;
  } catch { return rest(); }
}

// Each worker has its own copy of the pinned repository, and the next one gets the admitted commits before it can be offered
// the job. Called before the transaction that may move the job: a copy must not hold the database. It stops at the first
// copy that works, in the order the move uses; a worker whose copy failed rests, and the next one is tried. A promise while
// a copy is being made: a request may wait for it, and the sweep does not.
export function copyForMove(store,id) {
  if(!carrying(store)||!store.copyRepositoryPin||store.db.isTransaction) return;
  const ledger=readRow(store.db,id)?.ledger;
  if(!ledger||ledger.terminal||ledger.handOver!==true) return;
  const a=assignmentRow(store.db,id);
  if(!a||!['claimed','queued'].includes(a.status)) return;
  const payload=JSON.parse(a.payload);
  if(!usesRepo(payload)) return;
  for(const {worker} of nextRoutes(store,ledger,a,payload,a.target_worker)) {
    if(copyRests(store,id,worker)) continue;
    const copied=askCopy(store,id,payload,a.target_worker,worker);
    if(copied===true) return;
    // The store may have closed by the time a copy ends.
    if(copied) return copied.then(made=>made?undefined:copyForMove(store,id)).catch(()=>{});
  }
}

// The queued job changes worker: its relationship, its continuing handle and the one row that offers it. claimId: the ended
// claim, or nothing when the worker never took the job.
function repoint(store,id,from,route,claimId) {
  const db=store.db;
  const moved=readRow(db,id), relationship=store.relationshipForSubmission(route.worker)?.relationship_id??null;
  writeLedger(db,moved.revision,{...moved.ledger,revision:moved.revision+1,relationship});
  // The next request on the job's continuing handle goes where the job went, not to the worker that left it.
  db.prepare(`UPDATE continuing_subagents SET target_worker=?,relationship_id=? WHERE target_worker=?
    AND subagent_id IN (SELECT subagent_id FROM continuing_subagent_jobs WHERE request_id=?)`).run(route.worker,relationship,from,id);
  openWorkerGate(store,id,route.worker);
  const {changes}=db.prepare(`UPDATE assignments SET target_worker=?,reserve_hold=0,listed_count=0,last_listed_at=NULL,skipped_at=NULL,
    passed_over=0,eligible_since=NULL WHERE request_id=? AND status='queued' AND target_worker=?`).run(route.worker,id,from);
  // The ended claim row carries the next worker too, so a version without the ledger lets that worker claim the job.
  if(claimId) db.prepare('UPDATE claims SET worker=? WHERE request_id=? AND claim_id=?').run(route.worker,id,claimId);
  closeWorkerGate(store,id);
  if(changes!==1) throw fail('attempt_revision_changed');
  db.prepare('DELETE FROM admission_reservations WHERE request_id=?').run(id);
  store.deadlines.closePickup(id,'re_placed',store.stamp());
}
function handedOver(store,id,to) {
  store.lifecycle(id,'queued','system',`handed_over to ${to}`,null);
  // What Dalan said about the worker that had the job is over: a message not sent yet is not sent. The message about this
  // move, if there is one, is written after this.
  store.db.prepare("UPDATE notifications SET state='suppressed',last_error='the job passed to another worker' WHERE request_id=? AND id GLOB 'evt_told_*' AND state IN ('pending','failed','waiting','quiet')").run(id);
  store.afterCommit(()=>store.onAttemptEnded?.(id));
}

// The one move. The Store has just requeued this abandoned claim in this transaction. The attempt ends with its reason and a new
// one opens for the next worker, with the job's target worker changed in the same transaction. Returns {from,to}, or null when
// the job stays with its worker. finish: the digest of the report that asked for the move, so a retry gets the same answer.
export function tryMove(store,old,how,{said,partial,finish}={}) {
  const db=store.db; need(db);
  const plan=movePlan(store,old,how);
  if(!plan||!db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='queued'").get(old.request_id)) return null;
  const id=old.request_id, {held,cur,basis,payload}=plan;
  for(const route of plan.routes) {
    // copyForMove asked for the admitted commits before this transaction. A move after a quiet run comes from the sweep, which
    // waits for no git: it takes the answer of the background check and leaves a copy still being made to a later pass.
    if(how==='worker_dark'&&!store.repositoryOfferReady(payload,route.worker)) continue;
    try { store.requireRepositoryReady(payload,route.worker); }
    catch { continue; }
    const now=store.nowMs(), generation=`boot:${store.leaseBootId??store.startedMs}`;
    const unfenced=how==='worker_dark'&&store.workerUnmediatedEffects(old.worker)===true;
    moveAttemptInTransaction(db,{job:id,expectedRevision:held.revision,readFacts:()=>({now,consent:true,route,available:true,generation,
      observation:{generation,ready:true,checkedAt:now,validThrough:now,route},
      retirement:{job:id,number:cur.number,kind:'accepted_release',basis,grant:cur.grant},reason:{type:how,said,partial,unfenced}})});
    repoint(store,id,old.worker,route,old.claim_id);
    store.lifecycle(id,'attempt_ended',finish?`worker:${old.subject}`:'system',`attempt ${cur.number}: ${how}${finish?` finish=${finish}`:''}`,old);
    handedOver(store,id,route.worker);
    return {from:old.worker,to:route.worker};
  }
  return null;
}
export const openWorkerGate=(store,job,worker)=>{ need(store.db); store.db.prepare('INSERT OR REPLACE INTO same_job_attempt_gate(job,worker) VALUES(?,?)').run(job,worker); };
export const closeWorkerGate=(store,job)=>{ store.db.prepare('DELETE FROM same_job_attempt_gate WHERE job=?').run(job); };

// The lifecycle row is the record that the sender was told, written with the wake.
function tellOnce(store,claim,why,text) {
  const db=store.db, id=claim.request_id; need(db);
  // Only what was said since the job last changed worker: after a move, what the next one does is news.
  const moves=db.prepare("SELECT count(*) n,COALESCE(max(id),0) last FROM lifecycle_events WHERE request_id=? AND type='queued' AND reason GLOB 'handed_over to *'").get(id);
  const told=db.prepare("SELECT reason FROM lifecycle_events WHERE request_id=? AND type='attempt_expired' AND reason LIKE 'owner_told:%' AND id>?").all(id,moves.last);
  if(told.some(row=>row.reason===`owner_told:${why}`)) return;
  store.lifecycle(id,'attempt_expired','system',`owner_told:${why}`,claim);
  // One wake for each worker that has the job, besides its result: what comes after its first message is only in the job's
  // history. The message that the job moved is about the worker before. Except a command that ended at once: each run that
  // fails so is news. The number of moves is limited, so this stays a handful.
  const wake=!told.some(row=>row.reason!=='owner_told:cap_moved')||why.startsWith('not_started_');
  const no=refusedOf(db,id), refused=no&&refusalWords(readRow(db,id)?.ledger,no);
  const next=no?`${text.includes(refused)?'':`Dalan does not pass it on: ${refused}. `}${ASK_THE_USER}`:`You can run it yourself instead: dalan cancel ${id}, then do the task. The cancel also stops a worker that has started meanwhile.`;
  const note=`[bridge] BLOCKED: ${text} ${next}`, at=store.stamp();
  db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')").run(id,note,at,claim.worker);
  if(!wake) return;
  // No claim epoch in the body: a later claim must not withdraw this message before the sender has it.
  db.prepare('INSERT INTO notifications(id,kind,request_id,body,created_at) VALUES(?,?,?,?,?)')
    .run(`evt_told_${why}_${id}${moves.n?`_${moves.n}`:''}`,store.deliveryKind(id,'blocker'),id,JSON.stringify({note}),at);
}

const endKind=disposition=>disposition?.detail==='refused'?'refused'
:disposition?.end_kind==='tool_unavailable'?'declined':'handed_back';
// Releases that count toward the hand-back limit, also "I cannot" from a worker the job stayed with. A release after a
// question is a park, not one.
// A run that ended with its progress saved (checkpoint_partial) is work going on, not a job given back.
const savedProgress=disposition=>disposition?.detail==='checkpoint_partial';
const handbacks=(db,id,after)=>db.prepare(`SELECT count(*) n FROM voluntary_release_receipts r WHERE request_id=? AND epoch>?
  AND COALESCE(json_extract(r.end_context_json,'$.detail'),'')<>'checkpoint_partial'
  AND NOT EXISTS(SELECT 1 FROM finish_continuations f WHERE f.request_id=r.request_id AND f.claim_id=r.claim_id AND f.continued_with_checkpoint=1)
  AND NOT EXISTS(SELECT 1 FROM question_parks p WHERE p.request_id=r.request_id AND p.claim_id=r.claim_id)`).get(id,after).n;

const sentence=text=>excerpt(String(redactOutput(String(text??''))).replace(/\s+/g,' ').trim(),200);
// The job ends with a report from the bridge: what each run did, then what to do next.
// how: how the run that is ending now ended; its release receipt is not written yet.
function endJob(store,old,outcome,summary,reason,how) {
  const id=old.request_id;
  const notes=store.db.prepare("SELECT note FROM progress WHERE request_id=? AND note NOT LIKE '[bridge]%' ORDER BY id DESC LIMIT 5").all(id).reverse()
    .map(r=>`- ${quoted(sentence(r.note))}`);
  const runs=runsView(store,id,how&&{claim:old.claim_id,how}).map((run,i)=>`${i+1}. ${run.worker}: ${run.words}${run.note?` ${run.note}`:''}`);
  const no=outcome!=='refused_by_provider'&&refusedOf(store.db,id);
  const next=outcome==='refused_by_provider'?ASK_THE_USER:no?`${refusalWords(readRow(store.db,id)?.ledger,no)}. ${ASK_THE_USER}`
    :`Run it yourself: the brief is in "dalan get ${id}".`;
  // A refusal's summary is the worker's note; the others are Dalan's own sentences.
  const result=[...(summary?[how==='refused'?quoted(summary):summary,'']:[]),...runs,...(notes.length?['','Last progress notes:',...notes]:[]),'',
    `${next} Dalan did not apply any of these attempts to your repository.`].join('\n');
  return {ended:{receipt_id:store.systemTerminalReportInTransaction(id,old,outcome,summary,result,reason),failed:reason}};
}

// Runs after a worker's own release requeued the job. disposition: the release's end_context. said: its note. parked: the
// job waits for an answer to this worker's question.
export function afterRelease(store,old,{disposition,said,parked=false,continuedWithCheckpoint=false}) {
  const db=store.db, id=old.request_id;
  if(!ordinary(store,assignmentRow(db,id))) return null;
  const how=endKind(disposition), words=sentence(said);
  // A safety refusal ends the job: nobody gets it again, also with hand-over off or a question open.
  if(how==='refused') return endJob(store,old,'refused_by_provider',words,'refused_by_provider',how);
  if(parked||savedProgress(disposition)||continuedWithCheckpoint) return null;
  // The runner's command ended at once with an error. A program cannot tell a used-up allowance from another error, so the
  // job stays with its worker and the sender, who decides what else to do with it, is told at once, also with carrying off.
  if(disposition?.detail==='no_worker_started') commandFailed(store,old,String(said??''));
  if(!carrying(store)) return null;
  const cap=handbackCap(store), floor=attemptFloor(db,id);
  // This release is not in the receipts yet.
  const mine=handbacks(db,id,floor)+1, total=handbacks(db,id,0)+1;
  // "I cannot" passes the job on at once. With nobody to take it the job goes back to the queue, and only the limit ends it.
  if(how==='declined') {
    const moved=tryMove(store,old,how,{said:words});
    if(moved) return {moved};
    if(mine<cap) {
      tellOnce(store,old,'cannot',`${old.worker} said it cannot do this job${words?`: ${quoted(words)}`:''}${noOther(store,old)}. It waits for ${old.worker}; Dalan stops after ${floor>0?cap:2*cap} hand-backs.`);
      return null;
    }
  }
  const ledger=readRow(db,id)?.ledger;
  // A command that failed at once has had its message above; a shorter one would hide it in dalan get.
  if(mine<cap&&disposition?.detail!=='no_worker_started'&&(refusedOf(db,id)||ledger?.handOver===true&&keptBy(db,ledger,id,old.claim_id)))
    tellOnce(store,old,'kept',`${old.worker} gave this job back${noOther(store,old)}. It waits for ${old.worker}.`);
  if(mine<cap) return null;
  const since=db.prepare("SELECT min(at) at FROM lifecycle_events INDEXED BY lifecycle_events_request WHERE request_id=? AND type='claimed' AND epoch>?").get(id,floor).at;
  const often=`${old.worker} handed this job back ${mine} times in ${minutesBetween(since,store.stamp())} min without finishing it`;
  const moved=tryMove(store,old,'handed_back',{said:words});
  if(moved) {
    tellOnce(store,old,'cap_moved',`${often}. Dalan moved it to ${moved.to}, another worker allowed for it. If ${moved.to} hands it back ${cap} times too, Dalan moves it again only if another allowed worker is left and fewer than ${readRow(db,id).ledger.cap} workers have had it; otherwise the job ends.`);
    return {moved};
  }
  if(floor>0||total>=2*cap) {
    const runs=runsView(store,id), workers=new Set(runs.map(r=>r.worker)).size;
    return endJob(store,old,'failed',`attempts_exhausted: Dalan stopped after ${runs.length} attempts by ${workers} worker${workers===1?'':'s'}; none finished.`,'attempts_exhausted');
  }
  tellOnce(store,old,'cap',`${often}${noOther(store,old)}. Dalan stops after ${2*cap}.`);
  return null;
}

function commandFailed(store,old,said) {
  const db=store.db, id=old.request_id, held=readRow(db,id), at=said.indexOf(COMMAND_SAID);
  const words=at<0?'':sentence(terminalSafeLine(said.slice(at+COMMAND_SAID.length)));
  if(held&&!held.ledger.terminal&&held.ledger.attempts.at(-1).grant?.claim===old.claim_id)
    writeLedger(db,held.revision,{...held.ledger,revision:held.revision+1,failed:old.claim_id});
  const free=refusedOf(db,id)?null:freeNow(store,id,old.worker);
  const other=!free?'':free.length?` Allowed and free now: ${free.join(', ')}. To use one, run dalan cancel-if-queued ${id}. Only if that answers "cancelled": true, send the job again with dalan submit --worker NAME${sendWith(store,id)}.`
    :' No other worker you allowed is free now.';
  const limit=said.startsWith(COMMAND_AT_LIMIT)||said.startsWith(COMMAND_MET_LIMIT);
  // The agent that sent the job often offers to do the work itself here; the way on is in a terminal that it cannot see. With
  // another worker free, the message already names the way on.
  const goOn=limit&&!free?.length?` Tell the user to look at the terminal where ${old.worker}'s runner ran: it says how to go on. Once a runner is started there, wait for this job again; do not send it a second time.`:'';
  // Named by the run's epoch, so that each run is told once.
  tellOnce(store,old,`not_started_${old.epoch}`,`${old.worker}'s command ${said.startsWith(COMMAND_AT_LIMIT)?'printed only a usage-limit message':said.startsWith(COMMAND_MET_LIMIT)?'met its usage limit':'ended at once with an error'}${words?`: ${quoted(words)}`:''}, so the job was not done. Dalan does not pass it on by itself: it waits for ${old.worker}, which takes it as usual once its runner is started again.${goOn}${other}`);
}

// Why nothing shows that this run stopped, or cannot have acted outside Dalan: in words. Null when neither stands in the way.
function heldBecause(store,claim) {
  const worker=claim.worker, profile=profileOf(store);
  if(!profile.legacy&&!profile.workers.has(worker)) return `${worker} is no longer in workers.json`;
  const why=String(store.fenceRefusal(claim)??'');
  if(!why&&!store.outsideEffectTools(claim).length&&!store.exposureMark(claim)) return null;
  return `${worker} was lent a tool that acts outside Dalan, so its run may still use it`;
}

// What a job that stays with this worker waits for. A computer approved from an app takes no job once its approval has ended,
// also one that it had, until a new click approves it again under the same name.
const approvalEnded=(store,worker)=>{ try { return store.approvalEnded?.(worker)===true; } catch { return false; } };
const endedText=worker=>`The approval of ${worker} has ended, so it can no longer take this job unless that computer is approved again in the app.`;

// The expired run keeps the job, because nothing shows that it stopped. No worker will say so, so the bridge does, when
// the hold is made: why, and what frees it.
export function afterHold(store,old,capped) {
  if(!carrying(store)||!ordinary(store,assignmentRow(store.db,old.request_id))) return;
  // Of a refused job nothing says what would let it pass on.
  const worker=old.worker, because=refusedOf(store.db,old.request_id)?'':`: ${heldBecause(store,old)??`${worker} may still be running`}`;
  tellOnce(store,old,'held',`${worker} ${capped?'did not finish this job within its time limit':'went quiet on this job'}, and Dalan cannot tell that its run stopped${because}. ${approvalEnded(store,worker)?endedText(worker):`The job stays with ${worker}.`}`);
}

// Runs after an expired run (silence, lease, or never started) requeued the job.
export function afterExpiry(store,old) {
  if(!carrying(store)||!ordinary(store,assignmentRow(store.db,old.request_id))) return null;
  const moved=tryMove(store,old,'worker_dark');
  if(moved) return {moved};
  if(approvalEnded(store,old.worker)) { tellOnce(store,old,'ended',`${old.worker} went quiet on this job. ${endedText(old.worker)}`); return null; }
  const later=awaitCheck(store,old), copy=later?null:awaitCopy(store,old);
  if(copy==='making') return null;
  tellOnce(store,old,'wait',`${old.worker} went quiet on this job${later||copy?'':noOther(store,old)}. It waits for ${old.worker}.${later==='running'?CHECK.running:later?CHECK.unproved(old.request_id):copy?COPY_FAILED:''}`);
  return null;
}

// "No other worker can take it" is said only where that is why the job stays: not of a job whose sender named its worker, or
// pinned one, or opted out.
function noOther(store,claim) {
  const ledger=readRow(store.db,claim.request_id)?.ledger, a=assignmentRow(store.db,claim.request_id), payload=JSON.parse(a.payload);
  const said=', and no other worker can take it';
  if(ledger) {
    if(ledger.handOver!==true) return '';
    const kept=keptBy(store.db,ledger,claim.request_id,claim.claim_id);
    if(kept) return `, and Dalan does not pass it on: ${claim.worker} ${keptText(ledger,kept)}`;
    // Another allowed worker may be there while something about this run keeps the job: say which, not that there is none.
    const because=nextRoutes(store,ledger,a,payload,claim.worker).length?heldBecause(store,claim):null;
    if(because) return `, and Dalan cannot pass it on: ${because}`;
    const barred=ledger.routes.filter(route=>mayAttempt(ledger,route.worker))
      .map(route=>whyNot(store,a,payload,claim.worker,route.worker)).find(Boolean);
    return barred?`, and Dalan gives it to no other worker: ${barred}`:said;
  }
  return ownWorkers(store.workers).some(name=>name!==claim.worker&&allowedNow(store,name,payload,claimContext(a)))?'':said;
}

// Only a lease can end while a host check of the run is still going (a release is refused). That check is then all that may
// stand in the way of a move, so the ledger notes the run, and the sweep looks again when the check is over.
function awaitCheck(store,old) {
  const db=store.db, held=readRow(db,old.request_id);
  if(!held||held.ledger.terminal||held.ledger.handOver!==true||!checkPending(db,old.request_id)||refusedOf(db,old.request_id)) return null;
  writeLedger(db,held.revision,{...held.ledger,revision:held.revision+1,waiting:{claim:old.claim_id,epoch:old.epoch}});
  return checkRuns(db,old.request_id)?'running':'unproved';
}
// Whether the copy of the repository is all that stands in the way of a move: 'making' while it may still come, 'failed'
// when every worker's copy rests. Noted in the ledger like a check, so that a later sweep moves the job.
function awaitCopy(store,old) {
  const db=store.db, plan=store.copyRepositoryPin&&movePlan(store,old,'worker_dark');
  if(!plan||!usesRepo(plan.payload)) return null;
  const {ledger,revision}=plan.held;
  if(ledger.waiting?.claim!==old.claim_id||ledger.waiting.epoch!==old.epoch)
    writeLedger(db,revision,{...ledger,revision:revision+1,waiting:{claim:old.claim_id,epoch:old.epoch}});
  return plan.routes.every(route=>copyRests(store,old.request_id,route.worker))?'failed':'making';
}
const COPY_FAILED=' Dalan could not copy the repository to another worker; it tries again every few minutes.';
const checkRuns=(db,id)=>!!db.prepare("SELECT 1 FROM check_jobs WHERE request_id=? AND status='running' LIMIT 1").get(id);
const CHECK={running:' A check of that run is still going; Dalan looks for another worker when it ends.',
  unproved:id=>` A check of that run ended, but Dalan cannot tell that its processes stopped. Run dalan verify-stops ${id} (if it still cannot tell, end them or restart this computer first): once it can, Dalan looks for another worker.`};

export function retryAfterChecks(store,limit=20) {
  if(!carrying(store)) return;
  // A check that was running when the sender was told and has ended with no proof: its next step goes into the history.
  for(const claim of store.db.prepare(`SELECT c.* FROM assignments a JOIN same_job_attempt_ledgers l ON l.job=a.request_id
    JOIN claims c ON c.request_id=a.request_id
    WHERE a.status='queued' AND c.state='abandoned' AND json_extract(l.body,'$.waiting.claim')=c.claim_id
      AND EXISTS(${PENDING_CHECK.replace('?','a.request_id')}) AND NOT EXISTS(SELECT 1 FROM check_jobs k WHERE k.request_id=a.request_id AND k.status='running')
      AND NOT EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='attempt_expired' AND e.reason='owner_told:check' AND ${SINCE_MOVE}) LIMIT ?`).all(limit))
    store.inTransaction(()=>tellOnce(store,claim,'check',`${claim.worker} went quiet on this job. It waits for ${claim.worker}.${CHECK.unproved(claim.request_id)}`));
  const rows=store.db.prepare(`SELECT c.* FROM assignments a JOIN same_job_attempt_ledgers l ON l.job=a.request_id
    JOIN claims c ON c.request_id=a.request_id
    WHERE a.status='queued' AND c.state='abandoned' AND json_extract(l.body,'$.waiting.claim')=c.claim_id
      AND json_extract(l.body,'$.waiting.epoch')=c.epoch AND NOT EXISTS(${PENDING_CHECK.replace('?','a.request_id')}) LIMIT ?`).all(limit);
  for(const claim of rows) copyForMove(store,claim.request_id);
  for(const claim of rows) store.inTransaction(()=>{
    if(!tryMove(store,claim,'worker_dark')) {
      // A job that waits only for a copy is looked at again; one that cannot move for any other reason stays with its worker.
      const copy=awaitCopy(store,claim);
      if(copy==='failed') tellOnce(store,claim,'wait',`${claim.worker} went quiet on this job. It waits for ${claim.worker}.${COPY_FAILED}`);
      if(copy) return;
    }
    const held=readRow(store.db,claim.request_id), {waiting,...ledger}=held.ledger;
    writeLedger(store.db,held.revision,{...ledger,revision:held.revision+1});
  });
}

// A moved or requeued job nobody has picked up for the silence limit: the sender is told once.
// Whether this worker has called Dalan within this long: the sign that it is there to take work.
const called=(store,worker,ms)=>!!store.db.prepare('SELECT 1 FROM worker_calls WHERE worker=? AND minute>=? LIMIT 1')
  .get(worker,Math.floor((store.nowMs()-ms)/60000));
// A queued job its worker never started: the current attempt has no grant. It passes to an allowed worker for which `may` holds,
// once it has waited this long (ms). Nothing ran, so there is nothing to stop or set aside. The job's target worker changes in
// one transaction that reads the ledger and the job again, and a claim is refused to every other worker, so a late first call
// of the worker it leaves cannot take it too. 'copying': the next worker's copy of the repository is being made.
function passUnclaimed(store,id,since,{ms,may,end,only}) {
  const db=store.db, held=readRow(db,id), a=assignmentRow(db,id);
  if(!held||held.ledger.terminal||held.ledger.handOver!==true||a.status!=='queued'||!ordinary(store,a)) return false;
  const {ledger}=held, cur=ledger.attempts.at(-1), from=a.target_worker;
  if(cur.grant||cur.route.worker!==from) return false;
  if(since>new Date(store.nowMs()-ms).toISOString()||a.valid_until_source!=='queue_p90'&&store.deadlinePassed(id)) return false;
  if(db.prepare("SELECT 1 FROM question_parks WHERE request_id=? AND state='parked'").get(id)) return false;
  const payload=JSON.parse(a.payload);
  try { validateAssignmentAttemptControls(payload); } catch { return false; }
  for(const route of nextRoutes(store,ledger,a,payload,from,only)) {
    if(!may(route.worker,{from,ledger,a,payload})) continue;
    if(usesRepo(payload)&&store.copyRepositoryPin) {
      if(copyRests(store,id,route.worker)) continue;
      const copied=askCopy(store,id,payload,from,route.worker);
      if(copied===false) continue;
      if(copied!==true) { copied.catch(()=>{}); return 'copying'; }
      if(!store.repositoryOfferReady(payload,route.worker)) return false;
    }
    return store.inTransaction(()=>{
      const fresh=readRow(db,id);
      if(fresh.revision!==held.revision||assignmentRow(db,id).status!=='queued') return false;
      try { store.requireRepositoryReady(payload,route.worker); } catch { return false; }
      writeLedger(db,fresh.revision,{...fresh.ledger,revision:fresh.revision+1,
        attempts:[...fresh.ledger.attempts.slice(0,-1),{...cur,stage:'ended',endReason:end},{number:cur.number+1,route,stage:'queued'}]});
      // An earlier attempt's ended claim row is what the next worker takes over, so it moves with the job.
      repoint(store,id,from,route,db.prepare('SELECT claim_id FROM claims WHERE request_id=?').get(id)?.claim_id);
      store.lifecycle(id,'attempt_ended','system',`attempt ${cur.number}: ${end}`,{request_id:id,worker:from});
      handedOver(store,id,route.worker);
      return true;
    });
  }
  return false;
}

// How long a job waits for its worker before another that asks for work may take it. On one bridge in December 2026, 86% of the
// jobs that named no worker were started sooner; most of the others waited much longer.
const TAKE_AFTER_MS=5*60_000;
// A worker that is given only jobs up to a stated length gets no waiting job whose length nobody stated.
const onlyStated=(store,to)=>Object.hasOwn(store.limits?.workerLongestStatedMinutes??{},to);
const knownToFit=(store,ledger,to)=>ledger.minutes!==undefined||!onlyStated(store,to);
// A job whose pull request changed since it was sent is in nobody's list.
const prBlocked=(db,id)=>!!db.prepare('SELECT 1 FROM pr_claim_blocks WHERE request_id=?').get(id);
const waitsFor=`max(a.created_at,COALESCE((SELECT max(m.at) FROM lifecycle_events m INDEXED BY lifecycle_events_request WHERE m.request_id=a.request_id AND m.type='queued' AND m.reason GLOB 'handed_over to *'),''))`;
// This worker asked for work. When it has room and nothing of its own to start (hasRoom), it gets one job that another worker
// has left unstarted for five minutes, or for no time at all when that worker cannot run it now. Nobody is woken for it. If it
// does not claim the job, the same rule frees the job again.
export function takeWaiting(store,worker,hasRoom) {
  if(!carrying(store)||store.limits.takeWaitingJobs!==true) return null;
  // While the bridge was down no worker could start its jobs, so that time does not count.
  const now=store.nowMs(), before=now-store.startedMs<TAKE_AFTER_MS?'':new Date(now-TAKE_AFTER_MS).toISOString();
  const unable=[...store.workers.workers.keys()].filter(name=>cannotRun(store,name)), diskUnable=[...store.workers.workers.keys()].filter(name=>lowDisk(store,name,{execution_scope:'implementation'})), barred=new Map();
  const rows=store.db.prepare(`SELECT a.request_id,${waitsFor} since,((a.execution='worker' AND a.target_worker IN (SELECT value FROM json_each(?))) OR (json_extract(a.payload,'$.execution_scope')='implementation' AND a.target_worker IN (SELECT value FROM json_each(?)))) stuck,a.target_worker holder,json_extract(l.body,'$.attempts[0].route.worker') first FROM assignments a JOIN same_job_attempt_ledgers l ON l.job=a.request_id
    WHERE a.status='queued' AND a.target_worker<>? AND (stuck OR a.created_at<=?) AND json_extract(l.body,'$.handOver')=1
      AND json_extract(l.body,'$.attempts[#-1].grant') IS NULL AND (stuck OR ${waitsFor}<=?)${onlyStated(store,worker)?"\n      AND json_extract(l.body,'$.minutes') IS NOT NULL":''}
      AND EXISTS(SELECT 1 FROM json_each(l.body,'$.routes') r WHERE json_extract(r.value,'$.worker')=?)
      AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=a.request_id)
      AND NOT EXISTS(SELECT 1 FROM pr_claim_blocks b WHERE b.request_id=a.request_id)
    ORDER BY a.priority='background',a.created_at`).all(JSON.stringify(unable),JSON.stringify(diskUnable),worker,before,before,worker);
  if(!rows.length||!hasRoom()) return null;
  // One that lately gave this sender's jobs of this kind back undone does not take more of them unasked.
  const may=(to,{from,a,payload})=>
    preferredWorkers(store,[from,to],{consumer:a.consumer,scope:payload.execution_scope}).includes(to);
  for(const row of rows) {
    // One look for each holder, so that many jobs this worker may not have cost little.
    if(!barred.has(row.holder)) barred.set(row.holder,outsideBars(store,row.holder,worker));
    if(row.first!==worker&&barred.get(row.holder)) continue;
    const passed=passUnclaimed(store,row.request_id,row.since,{ms:row.stuck?0:TAKE_AFTER_MS,may,end:'not_started',only:worker});
    if(passed===true) return row.request_id;
    if(passed) return null;
  }
  return null;
}
// What the sender reads when a job is stored: who else may get it, and which worker it allowed (--also-worker) may not.
// Null when there is nothing to say.
export function handOverNote(store,id) {
  const ledger=readRow(store.db,id)?.ledger, a=assignmentRow(store.db,id), payload=JSON.parse(a.payload), worker=a.target_worker;
  const others=!ledger||ledger.terminal||ledger.handOver!==true?[]:nextRoutes(store,ledger,a,payload,worker).map(route=>route.worker);
  const refused=(payload.attempts?.allow??[]).filter(to=>to!==worker&&!others.includes(to));
  const without=refused.length?`Dalan cannot give this job to ${refused.join(' or ')} now, although you allowed it.`:'';
  if(!others.length) return without?{worker,others,refused,note:`${worker} will probably do this job. ${without}`}:null;
  const unsure=store.limits.takeWaitingJobs===true?others.filter(to=>!knownToFit(store,ledger,to)):[];
  return {worker,others,...(without?{refused}:{}),note:`${worker} will probably do this job. If it does not start it or cannot do it, Dalan may give it to ${others.join(' or ')}.${
    unsure.length?` ${unsure.join(' and ')} ${unsure.length===1?'is':'are'} given only short jobs, so state how long it takes (--minutes) if ${unsure.length===1?'it':'they'} may take it early.`:''}${without&&` ${without}`} To keep it with ${worker}: --attempt-pin ${worker}.`};
}

// A job its worker had and gave up (handed back, or left to wait for an answer) that nobody has taken since. A worker that
// shows no sign of listening for the silence limit has vanished, and the job may pass as from a run that went quiet.
function passAbandoned(store,before,ms,limit) {
  const rows=store.db.prepare(`SELECT c.* FROM assignments a JOIN claims c USING(request_id)
    JOIN same_job_attempt_ledgers l ON l.job=a.request_id
    WHERE a.status='queued' AND c.state='abandoned' AND c.abandoned_at<=? AND c.worker=a.target_worker AND json_extract(l.body,'$.handOver')=1
      AND NOT EXISTS(SELECT 1 FROM question_parks p WHERE p.request_id=a.request_id AND p.state='parked')
      AND NOT EXISTS(SELECT 1 FROM job_questions q WHERE q.request_id=a.request_id AND q.answered_at>?) AND ${MOVED_AT}<=?`).iterate(before,before,before);
  const quiet=[];
  for(const claim of rows) {
    if(!called(store,claim.worker,ms)&&mayMove(store,claim,'worker_dark')) quiet.push(claim);
    if(quiet.length>=limit) break;
  }
  for(const claim of quiet) {
    // A copy still being made is not waited for: a later pass moves the job.
    copyForMove(store,claim.request_id);
    store.inTransaction(()=>tryMove(store,claim,'worker_dark'));
  }
}

// How often the queued jobs nobody took are looked at.
const UNCLAIMED_PASS_MS=10_000;
// When the job `a` last passed to another worker: the wait for that worker starts no earlier.
const MOVED_AT="COALESCE((SELECT max(m.at) FROM lifecycle_events m INDEXED BY lifecycle_events_request WHERE m.request_id=a.request_id AND m.type='queued' AND m.reason GLOB 'handed_over to *'),'')";
// Of a lifecycle event `e` of assignment `a`: it is later than the job's last change of worker.
const SINCE_MOVE="e.id>COALESCE((SELECT max(m.id) FROM lifecycle_events m INDEXED BY lifecycle_events_request WHERE m.request_id=a.request_id AND m.type='queued' AND m.reason GLOB 'handed_over to *'),0)";
// Whether the sender has read, since that change, that the job waits for its worker. That stops being true when the approval of
// the worker ends, which is told once more.
const TOLD=reasons=>`EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='attempt_expired' AND e.reason IN (${reasons}) AND ${SINCE_MOVE})`;
const TOLD_WAITS=TOLD("'owner_told:wait','owner_told:unclaimed'"), TOLD_ENDED=TOLD("'owner_told:ended'");
export function noticeUnclaimed(store,limit=20) {
  const ms=store.limits?.claimSilenceMs;
  if(!carrying(store)||!(ms>0)) return;
  const now=store.nowMs();
  // While the bridge was down no worker could call it, so that time says nothing about any of them.
  if(now-store.startedMs<ms) return;
  if(now>=store.unclaimedPassAt&&now-store.unclaimedPassAt<UNCLAIMED_PASS_MS) return;
  store.unclaimedPassAt=now;
  const before=new Date(store.nowMs()-ms).toISOString();
  // Only queued jobs that may still pass on: few, and looked at whether or not their sender has been told.
  let passed=0;
  const copying=new Set();
  // A worker that calls Dalan and still leaves the job is busy, or only looks: with take_waiting_jobs the job passes to one with
  // a free place, or back to its first worker, free or not, so that it never stays with one that took it and does not start it.
  const freePlace=to=>store.freeLanes(store.activeSubscriptions().find(sub=>sub.worker===to)?.principal??'local-principal',to)>0;
  for(const row of store.db.prepare(`SELECT a.request_id,max(COALESCE(c.abandoned_at,a.created_at),${MOVED_AT}) since FROM assignments a
    JOIN same_job_attempt_ledgers l ON l.job=a.request_id LEFT JOIN claims c ON c.request_id=a.request_id
    WHERE a.status='queued' AND a.created_at<=? AND json_extract(l.body,'$.handOver')=1`).all(before)) {
    if(passed>=limit) break;
    const from=assignmentRow(store.db,row.request_id).target_worker, there=called(store,from,ms);
    if(there&&(store.limits.takeWaitingJobs!==true||prBlocked(store.db,row.request_id))) continue;
    const may=(to,{ledger})=>called(store,to,ms)&&(!there||to===firstWorker(ledger)||freePlace(to)&&knownToFit(store,ledger,to));
    const moved=passUnclaimed(store,row.request_id,row.since,{ms,may,end:there?'not_started':'never_taken'});
    if(moved===true) passed++;
    else if(moved) copying.add(row.request_id);
  }
  passAbandoned(store,before,ms,limit);
  const query=store.db.prepare(`SELECT c.*,max(c.abandoned_at,${MOVED_AT}) waiting_since,${TOLD_WAITS} told FROM assignments a JOIN claims c USING(request_id)
    WHERE a.status='queued' AND c.state='abandoned' AND c.abandoned_at<=? AND ${MOVED_AT}<=?
    AND NOT ${TOLD_ENDED}
    AND NOT EXISTS(SELECT 1 FROM question_parks p WHERE p.request_id=a.request_id AND p.state='parked')
    AND NOT EXISTS(SELECT 1 FROM protocol_jobs j WHERE j.request_id=a.request_id)
    AND NOT EXISTS(SELECT 1 FROM policy_work_orders o WHERE o.child_request_id=a.request_id)
    ORDER BY c.abandoned_at`);
  // Counted after the rows that are never told, so old ones of those cannot take up every place.
  const rows=[], news=job=>!job.told||approvalEnded(store,job.worker);
  for(const claim of query.iterate(before,before)) {
    if(news(claim)&&ordinary(store,assignmentRow(store.db,claim.request_id))) rows.push(claim);
    if(rows.length>=limit) break;
  }
  // Jobs no worker ever took: told only when their worker shows no sign of listening, so a busy queue wakes nobody. A job that
  // waits this long for a later worker that has a free place and does not start it, and cannot go back now, is told too. A
  // worker that started or ended a job in the last minutes is only between two jobs.
  const between=worker=>!!store.db.prepare(`SELECT 1 FROM lifecycle_events WHERE type IN ('claimed','completed','abandoned') AND at>=? AND worker=? LIMIT 1`)
    .get(new Date(now-TAKE_AFTER_MS).toISOString(),worker);
  const leftThere=job=>{
    const ledger=store.limits.takeWaitingJobs===true&&readRow(store.db,job.request_id)?.ledger;
    return !!ledger&&ledger.attempts.length>1&&firstWorker(ledger)!==job.worker&&!copying.has(job.request_id)&&freePlace(job.worker)&&!between(job.worker);
  };
  const untaken=store.db.prepare(`SELECT a.request_id,a.target_worker worker,max(a.created_at,${MOVED_AT}) waiting_since,${TOLD_WAITS} told FROM assignments a
    WHERE a.status='queued' AND a.created_at<=? AND ${MOVED_AT}<=? AND NOT EXISTS(SELECT 1 FROM claims c WHERE c.request_id=a.request_id)
    AND NOT ${TOLD_ENDED}
    AND NOT EXISTS(SELECT 1 FROM protocol_jobs j WHERE j.request_id=a.request_id)
    AND NOT EXISTS(SELECT 1 FROM policy_work_orders o WHERE o.child_request_id=a.request_id)
    ORDER BY a.created_at`);
  for(const job of untaken.iterate(before,before)) {
    if(rows.length>=limit) break;
    if(news(job)&&ordinary(store,assignmentRow(store.db,job.request_id))&&(!called(store,job.worker,ms)||leftThere(job))) rows.push(job);
  }
  if(!rows.length) return;
  store.inTransaction(()=>{
    for(const claim of rows) {
      const {worker}=claim, ledger=readRow(store.db,claim.request_id)?.ledger;
      if(approvalEnded(store,worker)) { tellOnce(store,claim,'ended',endedText(worker)); continue; }
      // A worker that had the job and gave it up has taken it: say that it has not taken it again.
      const had=claim.claim_id&&store.db.prepare("SELECT 1 FROM lifecycle_events WHERE request_id=? AND type='claimed' AND worker=? LIMIT 1").get(claim.request_id,worker);
      const kept=had&&ledger?.handOver===true&&keptBy(store.db,ledger,claim.request_id,claim.claim_id);
      tellOnce(store,claim,'unclaimed',`this job has waited ${minutesBetween(claim.waiting_since,store.stamp())} min for ${worker}${had?`: ${worker} had it before and has not taken it again`:` and ${worker} has not taken it`}.${kept?` Dalan does not pass it on: ${worker} ${keptText(ledger,kept)}.`:''}`);
    }
  });
}

// What a worker gave back to one sender in the last day without doing it. Both reads go through an index, never a scan of all
// finished jobs: the sender's own jobs by (status, consumer, created_at), and moved declines by (type, at).
const RETURN_HOURS=24, RETURN_THRESHOLD=3;
export function workerReturnQueries(store,{worker,consumer,scope}) {
  const since=new Date(store.nowMs()-RETURN_HOURS*3_600_000).toISOString(), admitted=new Date(store.nowMs()-7*86_400_000).toISOString();
  return [
    [`SELECT r.outcome,r.summary,r.failure_type,r.created_at at,CASE WHEN json_valid(r.workspace_evidence) THEN json_extract(r.workspace_evidence,'$.patch_artifact.size') END patch_size FROM assignments a JOIN reports r USING(request_id)
      WHERE a.status='finished' AND a.consumer=? AND a.created_at>=? AND a.cancelled_at IS NULL
      AND r.created_at>=? AND r.worker=? AND json_extract(a.payload,'$.execution_scope')=?`,consumer,admitted,since,worker,scope],
    [`SELECT e.request_id,e.claim_id,e.at FROM lifecycle_events e JOIN assignments a ON a.request_id=e.request_id
      WHERE e.type='attempt_ended' AND e.at>=? AND e.worker=? AND e.reason LIKE 'attempt %: declined%'
      AND a.consumer=? AND json_extract(a.payload,'$.execution_scope')=?`,since,worker,consumer,scope]];
}
function workerReturns(store,who) {
  if(!who.consumer||!who.worker) return null;
  const [reports,moved]=workerReturnQueries(store,who).map(([sql,...args])=>store.db.prepare(sql).all(...args));
  // A refusal is not counted: nothing here may lead a sender, or Dalan's own choice, round it.
  const refused=r=>!['used_up',null].includes(keepsJob({outcome:r.outcome,summary:r.summary,failureType:r.failure_type}));
  // A blocked report with a patch is work handed in, not a job given back.
  const blocked=reports.filter(r=>r.outcome==='blocked'&&!(r.patch_size>0)&&!JOB_FAULTS.has(blockedReportReason(r.summary))&&!refused(r)),
    without=blocked.length+moved.length;
  if(without<RETURN_THRESHOLD) return null;
  const last=[...blocked.map(r=>({at:r.at,said:()=>r.summary})),
    ...moved.map(r=>({at:r.at,said:()=>readRow(store.db,r.request_id)?.ledger.attempts.find(a=>a.grant?.claim===r.claim_id)?.said}))]
    .sort((a,b)=>a.at<b.at?1:-1)[0].said();
  return {without,of:reports.length+moved.length,
    // The worker's own words, carried as quoted data.
    reason:excerpt(terminalSafeLine(sentence(String(last??'').replace(/^reason: [a-z_]+,? */,''))),80)};
}
// Among candidates, those without such a run for this sender; all of them when every one has it.
export function preferredWorkers(store,names,{consumer,scope}) {
  if(!carrying(store)) return names;
  const clean=names.filter(worker=>!workerReturns(store,{worker,consumer,scope}));
  return clean.length?clean:names;
}
// One line for the sender about the worker their job is going to, and the same facts as fields. Information only.
export function workerRecord(store,{worker,consumer,named,payload}) {
  const scope=payload.execution_scope;
  if(!carrying(store)) return null;
  const found=workerReturns(store,{worker,consumer,scope});
  if(!found) return null;
  // Only a worker that this job could move to from the chosen one: the same rights and no more.
  const a=assignmentRow(store.db,payload.request_id);
  const others=ownWorkers(store.workers).filter(name=>name!==worker&&!!a&&mayReceive(store,a,payload,worker,name)
    &&!workerReturns(store,{worker:name,consumer,scope}));
  const also=others.length?` ${others.join(', ')} ${others.length===1?'is':'are'} also allowed for this repository.${named?' Leave the worker out to let Dalan pick.':''}`:'';
  return {worker,without_result:found.without,of:found.of,execution_scope:scope,window_hours:RETURN_HOURS,last_reason:found.reason,also_allowed:others,
    note:`${worker} returned ${found.without} of your last ${found.of} ${scope} jobs without doing them (last: ${quoted(found.reason)}).${also}`};
}

// The way a finish ends an attempt instead of the job: a blocked report that says this worker cannot do it, with no patch,
// no open question and no cause that faults the job itself. Every other ending is the job's report.
export const finishEnds=(db,id,{outcome,reason,failureType,patched})=>outcome==='blocked'&&!safetyRefusal(outcome,failureType)
  // scope_denied is a policy denial, which another worker must not get round (Amendment 13 item 3): it never moves.
  &&!JOB_FAULTS.has(reason)&&reason!=='scope_denied'&&(CANNOT_REASONS.has(reason)||CANNOT_FAILURES.has(failureType))&&!USED_UP.has(failureType)&&!patched
  &&!db.prepare('SELECT 1 FROM job_questions WHERE request_id=? AND answer IS NULL').get(id)?'declined':null;
// What the sender reads when a report ends a job as a safety refusal, or without clearly saying that the worker cannot do it.
// The workers that could take a new job like this one now: those the job could move to (see whyNot) with a free place.
function freeNow(store,id,except) {
  const a=assignmentRow(store.db,id), profile=profileOf(store);
  if(!a||profile.legacy) return [];
  const payload=JSON.parse(a.payload), subject=store.db.prepare('SELECT subject FROM claims WHERE request_id=?').get(id)?.subject;
  const ledger=readRow(store.db,id)?.ledger;
  return [...profile.workers.keys()].filter(worker=>worker!==except&&eligibleNow(store,ledger,a,payload,except,worker)&&store.freeLanes(subject,worker)>0);
}
// What follows the worker's name in a `dalan submit` that makes a job of the same kind as this one.
function sendWith(store,id) {
  const payload=JSON.parse(assignmentRow(store.db,id)?.payload??'{}'), repo=payload.inputs?.find(input=>input?.github_repo)?.github_repo;
  return repo?` --repo ${repo}${payload.execution_scope==='implementation'?' --change':''} --brief "YOUR BRIEF"`:', with your brief';
}
// What the sender reads when a worker hands a job back because its allowance is used up. The code decides; the worker's
// words are only quoted, for what they may say about when it can work again.
export function usedUpNotice(store,id,{outcome,summary,worker,failure_type,workspace_evidence}) {
  if(outcome==='completed'||safetyRefusal(outcome,failure_type)||!USED_UP.has(failure_type)) return null;
  const who=worker??'The worker', words=theirWords(summary);
  const why=`${who}'s allowance at its provider is used up${words?`: ${quoted(words)}`:''}`;
  // A replacement of a job that ended with a patch is refused, so none is offered.
  if(hasSealedWorkspacePatch(workspace_evidence)) return `${why}, so the work stopped there. What it changed up to then is kept with this result and may not be all of it: read that patch and decide on it. Dalan does not pass the job on.`;
  const no=refusedOf(store.db,id);
  if(no) return `${why}, so Dalan does not pass the job on. Before that, ${refusalWords(readRow(store.db,id)?.ledger,no)}. ${ASK_THE_USER}`;
  const free=freeNow(store,id,worker);
  return `${why}, so Dalan does not pass the job on; ${free.length?`allowed and free now: ${free.join(', ')}`:'no other worker you allowed is free now'}. Send it again when you choose: dalan submit --worker NAME --follows ${id}${sendWith(store,id)}. That is a new job, so name ${id} in the brief.`;
}
export function refusalNotice(id,{outcome,summary,worker,failure_type,workspace_evidence},executionRisk=false) {
  const why=keepsJob({outcome,summary,failureType:failure_type});
  if(!why||why==='used_up') return null;
  const who=worker??'The worker', words=theirWords(summary);
  if(why==='safety') {
    const what=executionRisk?`${who}'s execution-risk check stopped it from working on this repository`:`${who} refused this job for safety`;
    return `${what}: ${theirReason(words)} Dalan passes the job to no other worker. ${ASK_THE_USER}`;
  }
  const what=why==='denied'?`${who} ${SAID.denied}${words?`: ${quoted(words)}`:''}`
    :!hasSealedWorkspacePatch(workspace_evidence)?`${who} ${unclearly(words)}`
    :`${who} did not finish this job${words?`: ${quoted(words)}`:' and gave no clear reason'}. What it changed is kept with this result`;
  return `${what}. Dalan does not pass it on. ${ASK_THE_USER}`;
}
// What a worker's report said, kept for the sender when the job passes on.
export function partialReport(summary,result) {
  const text=String(redactOutput([summary,result].filter(Boolean).join('\n\n')));
  return Buffer.byteLength(text)<=PARTIAL_BYTES?text:`${Buffer.from(text).subarray(0,PARTIAL_BYTES).toString('utf8').replace(/\ufffd+$/,'')}\n[cut off here]`;
}
export const finishDigest=({outcome,summary,result,failureType,artifactIds})=>createHash('sha256')
  .update(JSON.stringify([outcome,summary??'',result??'',failureType??null,[...(artifactIds??[])].sort()])).digest('hex');
export const movedReply=(id,claimId,duplicate=false)=>({request_id:id,claim_id:claimId,duplicate,moved:true,terminal:true,result_authority:false,
  guidance:'Your report was taken and Dalan gave this job to another worker. Nothing more is needed from you for it; call list_pending for your next job.'});
// The answer a moved finish already got, for an exact retry by the same worker. Any other body is a stale claim as usual.
export function movedFinishReplay(db,id,claimId,subject,worker,sent) {
  const row=db.prepare("SELECT 1 FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='attempt_ended' AND actor=? AND worker=? AND reason LIKE ?")
    .get(id,claimId,`worker:${subject}`,worker,`% finish=${finishDigest(sent)}`);
  return row?movedReply(id,claimId,true):null;
}

const runEnd=reason=>reason==='run_cap_ended'?'run_limit':reason==='handoff_start_expired'?'never_started'
  :/^(silent|unworked|lease_expired)/.test(reason??'')?'worker_dark':reason==='worker_released'?null:'withdrawn';
const minutesBetween=(from,to)=>Math.max(0,Math.round((Date.parse(to)-Date.parse(from))/60000));
// Every run of a job in plain words, from its lifecycle: who held it and how that run ended.
export function runsView(store,id,ending) {
  const db=store.db, runs=[];
  let open=null;
  for(const e of db.prepare("SELECT claim_id,worker,type,at,reason FROM lifecycle_events WHERE request_id=? AND type IN ('claimed','abandoned','attempt_ended','completed','cancelled') ORDER BY id").all(id)) {
    if(e.type==='claimed') {
      if(!open) runs.push(open={worker:e.worker,from:e.at,claim:e.claim_id});
      else open.claim=e.claim_id;
    } else if(e.type==='attempt_ended') {
      const run=runs.findLast(r=>r.claim===e.claim_id), how=/^attempt \d+: (\w+)/.exec(e.reason??'')?.[1];
      if(run&&how) Object.assign(run,{how,moved:true});
    } else if(open) {
      Object.assign(open,{to:e.at,how:e.type==='abandoned'?runEnd(e.reason):e.type});
      open=null;
    }
  }
  const attempts=readRow(db,id)?.ledger.attempts??[];
  const shown=runs.map(run=>{
    const receipt=run.how===null&&db.prepare('SELECT end_context_json FROM voluntary_release_receipts WHERE request_id=? AND claim_id=?').get(id,run.claim);
    const how=run.claim===ending?.claim?ending.how:run.to===undefined?'working':run.how??endKind(receipt?.end_context_json&&JSON.parse(receipt.end_context_json));
    const attempt=attempts.find(a=>a.grant?.claim===run.claim&&a.stage==='ended');
    const said=attempt?.said?`: ${quoted(attempt.said)}`:'';
    const partial=attempt?.partial?{partial:attempt.partial,partial_is:REPORT_NOTICE}:{};
    const words={working:'working',handed_back:`handed back after ${minutesBetween(run.from,run.to)} min`,
      worker_dark:'went quiet',never_started:'never started',declined:`said it cannot${said}`,refused:'refused',
      run_limit:'reached its run limit',completed:'finished',cancelled:'cancelled',withdrawn:'taken back by the owner'}[how];
    const kept=attempt&&db.prepare("SELECT note FROM progress WHERE request_id=? AND worker=? AND note LIKE '[bridge] Set aside:%' ORDER BY id DESC LIMIT 1").get(id,run.worker)?.note.slice('[bridge] '.length);
    const late=db.prepare("SELECT note FROM progress WHERE request_id=? AND worker=? AND note LIKE ? ORDER BY id DESC LIMIT 1").get(id,run.worker,`${LATE}%`)?.note.slice(LATE.length);
    const note=[attempt?.unfenced&&`${run.worker} may still have acted outside Dalan (for example pushed a branch).`,kept,attempt&&late].filter(Boolean).join(' ');
    return {worker:run.worker,how,words,...partial,...(note?{note}:{})};
  });
  // A worker the job passed to that has not taken it has no run, and is listed all the same, in the order of the attempts. A worker
  // starts a job in one attempt only, so its runs all belong to that one.
  const openJob=['queued','claimed'].includes(assignmentRow(db,id)?.status);
  let at=0;
  for(const attempt of attempts.length<2?[]:attempts) {
    if(attempt.grant) { at=Math.max(at,shown.findLastIndex(run=>run.how!=='untaken'&&run.worker===attempt.route.worker)+1); continue; }
    const words=attempt.stage==='ended'?LEFT[attempt.endReason]??LEFT.never_taken:openJob?'has not taken it yet':'never took it';
    shown.splice(at++,0,{worker:attempt.route.worker,how:'untaken',words});
  }
  return shown;
}
