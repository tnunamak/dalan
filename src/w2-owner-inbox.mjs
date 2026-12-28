import {createHash} from 'node:crypto';
import {OWNER_ACTION_NOTE_FILTER_SQL} from './owner-notice-truth.mjs';
import {isSessionNoticeConsumer} from './consumer.mjs';
import {ownerAccessError} from './requester-advice.mjs';
import {expectedW2ReadbackHorizon} from './w2-submit-consent.mjs';
import {W2_RETURN_MODES,ARTIFACT_BROKEN_RECOVERY} from './w2-return-journal.mjs';
import {W2_ARCHIVE_PLATFORM_UNSUPPORTED,W2_ARCHIVE_PLATFORM_MESSAGE} from './w2-artifact-retention.mjs';

// Read-only recovery of one original request. No cursor, installation claim, notification or legacy fallback.
const jobPath='/owner/v1/job';
const projection='w2-inbox';
const kind='w2-owner-inbox';
const admissionProjection='w2-admission';
const admissionKind='w2-owner-admission';
const exact=(row,fields)=>row&&typeof row==='object'&&!Array.isArray(row)&&
  Object.keys(row).length===fields.length&&fields.every(key=>Object.hasOwn(row,key));
const positive=n=>Number.isSafeInteger(n)&&n>0;
const shortId=s=>typeof s==='string'&&/^[-\w]{1,160}$/.test(s);
const iso=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s);

function validHorizon(h) {
  return exact(h,['kind','seconds','minimum_seconds'])&&h.kind==='owner-report'&&
    positive(h.seconds)&&positive(h.minimum_seconds)&&h.minimum_seconds>=h.seconds;
}
function validArtifact(a) {
  if(a?.state!=='ready')return exact(a,['state'])&&[ARTIFACT_BROKEN_RECOVERY,'unavailable','expired','not_applicable'].includes(a.state);
  return exact(a,['state','kind','artifact_id','size','sha256','expires_at'])&&a.kind==='owner-report'&&
    shortId(a.artifact_id)&&positive(a.size)&&typeof a.sha256==='string'&&/^[a-f0-9]{64}$/.test(a.sha256)&&iso(a.expires_at);
}
// The Store adds the sealed return mode to a projection; the journal's own shapes stay as they were.
const withMode=(w,fields)=>exact(w,fields)||exact(w,[...fields,'mode'])&&W2_RETURN_MODES.includes(w.mode);
function validRecovery(w) {
  if(w?.state==='not_requested')return exact(w,['state']);
  if(w?.state==='deleted')return exact(w,['state','deleted_at'])&&iso(w.deleted_at);
  if(!validHorizon(w?.horizon))return false;
  if(w.state==='pending'||w.state==='verification_pending')return withMode(w,['state','horizon']);
  if(w.state==='gap')return withMode(w,['state','reason','horizon'])&&
    ['terminal_journal_missing','terminal_journal_conflict'].includes(w.reason);
  return w.state==='terminal'&&withMode(w,['state','horizon','event_sequence','outcome','receipt_id','occurred_at','artifact'])&&
    w.event_sequence===1&&shortId(w.outcome)&&(w.receipt_id===null||shortId(w.receipt_id))&&
    iso(w.occurred_at)&&validArtifact(w.artifact);
}

/** Production owner HTTP branch, before any general-job read/index/consume or artifact response. */
export function serveW2InboxProjection({store,requestId,operation,parameters,owner,res,json}) {
  if(!parameters.has('projection'))return false;
  const selected=parameters.get('projection');
  if(operation?.path!==jobPath||(selected!==projection&&selected!==admissionProjection)||
    parameters.getAll('projection').length!==1||parameters.getAll('id').length!==1||
    parameters.get('id')!==requestId||[...parameters.keys()].some(key=>key!=='id'&&key!=='projection'))
    throw new Error('invalid owner inbox projection');
  if(selected===admissionProjection) {
    const admission=store.readW2Admission(requestId,owner);
    if(!validAdmission(admission))throw new Error('owner admission receipt is unavailable');
    res.setHeader('Cache-Control','no-store');
    json(res,200,{kind:admissionKind,request_id:requestId,w2_admission:admission});
    return true;
  }
  const recovery=store.readW2Inbox(requestId,owner)??{state:'not_requested'};
  if(!validRecovery(recovery))throw new Error('owner inbox data is unavailable');
  res.setHeader('Cache-Control','no-store');
  json(res,200,{kind,request_id:requestId,w2_return:recovery});
  return true;
}


function confirmSavedHorizon(w2,expected) {
  if(!expected)return;
  const observed=w2.horizon;
  const exactLifetime=observed?.kind===expected.kind&&observed.seconds===expected.seconds&&
    observed.minimum_seconds===expected.minimum_seconds;
  let exactExpiry=true;
  if(w2.artifact?.state==='ready') {
    const started=Date.parse(w2.occurred_at), expires=Date.parse(w2.artifact.expires_at);
    exactExpiry=Number.isSafeInteger(started)&&Number.isSafeInteger(expires)&&
      new Date(started).toISOString()===w2.occurred_at&&new Date(expires).toISOString()===w2.artifact.expires_at&&
      expires===started+expected.seconds*1000;
  }
  if(!exactLifetime||!exactExpiry)
    throw Object.assign(new Error('The bridge did not confirm the saved W2 consent; check the original request. No report was fetched.'),
      {local_code:'w2_readback_consent_unconfirmed'});
}

/** CLI uses the saved original owner receipt already resolved by the caller, never an operator key. */
export async function readW2InboxViaOwner(request,requestId,owner,savedConsent) {
  const expected=expectedW2ReadbackHorizon(requestId,savedConsent);
  if(typeof owner!=='string'||!owner)throw new Error('W2 inbox requires the original owner receipt');
  const route=jobPath+'?id='+encodeURIComponent(requestId)+'&projection='+projection;
  const row=await request(route,'GET',null,{'x-owner-capability':owner});
  if(!exact(row,['kind','request_id','w2_return'])||row.kind!==kind||row.request_id!==requestId||!validRecovery(row.w2_return))
    throw new Error('The bridge did not return an exact W2 inbox response; no full job was fetched instead.');
  confirmSavedHorizon(row.w2_return,expected);
  return row;
}


function validAdmission(row) {
  return row?.state==='unverified'?exact(row,['state']):
    row?.state==='admitted'&&exact(row,['state','horizon'])&&validHorizon(row.horizon);
}

/** Resolve an uncertain W2 submit as a read, never by sending the original command again. */
export async function readW2AdmissionViaOwner(request,requestId,owner,savedConsent) {
  const expected=expectedW2ReadbackHorizon(requestId,savedConsent);
  if(!expected||typeof owner!=='string'||!owner)throw new Error('W2 admission needs the original saved W2 owner receipt');
  const route=jobPath+'?id='+encodeURIComponent(requestId)+'&projection='+admissionProjection;
  const row=await request(route,'GET',null,{'x-owner-capability':owner});
  if(!exact(row,['kind','request_id','w2_admission'])||row.kind!==admissionKind||
    row.request_id!==requestId||!validAdmission(row.w2_admission))
    throw new Error('The bridge did not return an exact W2 admission receipt; nothing was resubmitted.');
  if(row.w2_admission.state==='admitted')confirmSavedHorizon(row.w2_admission,expected);
  return row;
}

export function formatW2Admission({w2_admission:row}) {
  return row.state==='admitted'
    ?'W2 admission: the bridge saved the original request and its exact return lifetime. This does not say the work finished.'
    :'W2 admission: the saved request could not be confirmed. Nothing was resubmitted.';
}

export function formatW2Inbox({w2_return:row}) {
  if(row.state==='not_requested')return 'W2 inbox: this request has no durable return promise.';
  if(row.state==='pending')return 'W2 inbox: no terminal result has been recorded yet.';
  if(row.state==='verification_pending')return 'W2 inbox: the job finished and its owner check is still running; the result appears when the check settles.';
  if(row.state==='gap')return row.reason==='terminal_journal_conflict'
    ?'W2 inbox: the original request status and its durable return receipt disagree. No report was fetched.'
    :'W2 inbox: the original request ended, but its durable return receipt is missing.';
  const a=row.artifact;
  const details={
    ready:()=>`verified report bytes available until ${a.expires_at}`,
    expired:()=>'the promised report lifetime ended',
    [ARTIFACT_BROKEN_RECOVERY]:()=>'the promised report bytes are missing or could not be verified inside their lifetime (broken recovery contract)',
    unavailable:()=>'the report bytes could not be verified',
    not_applicable:()=>'no report artifact was promised for this outcome',
  };
  return `W2 inbox: ${row.outcome}; ${details[a.state]()}.`;
}

const reportKeys=['id','w2_job','w2_receipt','w2_size','w2_sha256','w2_offset'];
const maxReportBytes=8*1024*1024;
/** v3:375: artifact bytes move in chunks of at most 256 KiB; each chunk rechecks the exact receipt and digest. */
export const W2_REPORT_CHUNK_BYTES=256*1024;
const digestPattern=/^[0-9a-f]{64}$/u;
const jobIdPattern=/^[-\w]{8,128}$/u;

/** The existing private artifact endpoint serves W2 only when the request includes the complete reference. */
export function serveW2ReportProjection({store,method,parameters,owner,res,authorizeBytes=()=>{}}) {
  if(![...parameters.keys()].some(key=>key.startsWith('w2_')))return false;
  if(method!=='GET'||[...parameters.keys()].some(key=>!reportKeys.includes(key))||
    reportKeys.some(key=>parameters.getAll(key).length!==1))throw new Error('invalid W2 report projection');
  const artifactId=parameters.get('id'), requestId=parameters.get('w2_job'), receiptId=parameters.get('w2_receipt');
  const sizeText=parameters.get('w2_size'), size=Number(sizeText), sha256=parameters.get('w2_sha256');
  const offsetText=parameters.get('w2_offset'), offset=Number(offsetText);
  if(!jobIdPattern.test(artifactId)||!jobIdPattern.test(requestId)||!shortId(receiptId)||
    !positive(size)||size>maxReportBytes||String(size)!==sizeText||!digestPattern.test(sha256)||
    !Number.isSafeInteger(offset)||offset<0||offset>=size||offset%W2_REPORT_CHUNK_BYTES!==0||String(offset)!==offsetText)
    throw new Error('invalid W2 report projection');
  // Bytes only: the inbox status above stays readable. The same anchored-descriptor capability that gates every other
  // owner byte read gates this exact receipt-authorized path too.
  authorizeBytes();
  let bytes;
  try { bytes=store.readW2Report(requestId,owner,{receiptId,artifactId,size,sha256}); }
  catch(error) {
    if(error?.code===W2_ARCHIVE_PLATFORM_UNSUPPORTED) {
      res.writeHead(501,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify({code:W2_ARCHIVE_PLATFORM_UNSUPPORTED,error:W2_ARCHIVE_PLATFORM_MESSAGE}));
      return true;
    }
    if(error?.owner_access_unavailable!==true)throw error;
  }
  if(!bytes)throw ownerAccessError('W2 report unavailable for this receipt');
  const chunk=bytes.subarray(offset,offset+W2_REPORT_CHUNK_BYTES);
  res.writeHead(200,{'content-type':'application/octet-stream','cache-control':'no-store',
    'content-length':chunk.length,'x-artifact-sha256':sha256,'x-dalan-w2-offset':String(offset),
    'x-dalan-w2-request':requestId,'x-dalan-w2-receipt':receiptId});
  res.end(chunk);
  return true;
}

/** Client accepts only bytes from the exact W2 receipt, never the older unqualified artifact response. */
export async function readW2ReportViaOwner(request,requestArchive,requestId,owner,savedConsent) {
  const {w2_return:row}=await readW2InboxViaOwner(request,requestId,owner,savedConsent);
  if(row.state!=='terminal'||!shortId(row.receipt_id)||row.artifact.state!=='ready')
    throw new Error('No verified W2 report is available for this request; use --w2-inbox for status.');
  const {artifact_id:artifactId,size,sha256}=row.artifact, receiptId=row.receipt_id;
  if(size>maxReportBytes)throw new Error('W2 report exceeds the archive limit.');
  const refused=()=>new Error('The bridge did not return the verified W2 report; no legacy artifact was fetched instead.');
  const parts=[];
  for(let offset=0;offset<size;offset+=W2_REPORT_CHUNK_BYTES) {
    const query=new URLSearchParams({id:artifactId,w2_job:requestId,w2_receipt:receiptId,w2_size:String(size),w2_sha256:sha256,w2_offset:String(offset)});
    const reply=await requestArchive('/artifact?'+query,{token:owner,responseType:'w2-report',maxResponseBytes:W2_REPORT_CHUNK_BYTES});
    if(!reply||reply.requestId!==requestId||reply.receiptId!==receiptId||reply.sha256!==sha256||reply.offset!==String(offset)||
      !Buffer.isBuffer(reply.bytes)||reply.bytes.length!==Math.min(W2_REPORT_CHUNK_BYTES,size-offset))throw refused();
    parts.push(reply.bytes);
  }
  const bytes=Buffer.concat(parts);
  if(bytes.length!==size||createHash('sha256').update(bytes).digest('hex')!==sha256)throw refused();
  return bytes;
}

// Built once at service startup, after Store has migrated its tables. The notice
// otherwise scans terminal history and progress payloads on every session start.
export function ensureRecentOwnerInboxIndexes(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS recent_owner_reports ON reports(created_at,request_id);
    CREATE INDEX IF NOT EXISTS recent_owner_progress ON progress(created_at,request_id);
    CREATE INDEX IF NOT EXISTS recent_owner_cancellations ON assignments(cancelled_at,request_id) WHERE cancelled_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS recent_owner_open ON assignments(request_id,created_at) WHERE status NOT IN ('finished','cancelled');
  `);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='policy_work_orders'").get()){
    db.exec(`
      CREATE INDEX IF NOT EXISTS recent_owner_policy_created ON policy_work_orders(created_at,request_id);
      CREATE INDEX IF NOT EXISTS recent_owner_policy_cancelled ON policy_work_orders(cancelled_at,request_id) WHERE cancelled_at IS NOT NULL;
    `);
  }
}

/** Most request ids one recent-results answer names (v3 sets no number; the start-of-session inbox needs a bound). */
export const RECENT_INBOX_ID_LIMIT=1000;
// One session's inbox opens a small local file for each id and asks the bridge only for its own, so its list may be longer.
export const SESSION_INBOX_ID_LIMIT=5000;
const BLOCKER_LIKE=['%BLOCKED:%','%QUESTION:%'];
/**
 * The requests whose inbox state may have changed since `sinceMs`: finished, cancelled, or got a progress note in the window,
 * plus every open request with a blocker note (a question has no age limit) and every held wake. A start-of-session inbox
 * reads these instead of every receipt on the host (v3 R7: "The safe default is inbox only"). Newest first, bounded.
 * `more` says older ones exist beyond the bound. Open questions have no age limit and sit outside the caller's `limit`, but
 * they are bounded too: at most RECENT_INBOX_ID_LIMIT of them, oldest first, and `more_questions` (also folded into `more`)
 * says newer ones were cut; they surface as the older ones are answered, so no question starves behind newer arrivals.
 * `unfinished` adds every request that an inbox lists whatever its age: without an end, ended while it waited for another job (that row
 * has no time of its end), or finished with its check still open. It lifts the bound to SESSION_INBOX_ID_LIMIT: with it the
 * list leaves out only what ended before the window, and receipts of jobs that this bridge does not know, so a session's inbox can use it in place of a walk over its receipts.
 */
export function recentOwnerRequestIds(db,{sinceMs,unfinished=false,limit=unfinished?SESSION_INBOX_ID_LIMIT:RECENT_INBOX_ID_LIMIT,consumer,offset,after}) {
  if(consumer!==undefined) return recentSessionNoticeIds(db,{sinceMs,limit,consumer,offset,after});
  if(!Number.isFinite(sinceMs))throw new Error('since must be a time in milliseconds');
  const since=new Date(sinceMs).toISOString(), cap=Math.min(Math.max(1,Math.trunc(limit)),unfinished?SESSION_INBOX_ID_LIMIT:RECENT_INBOX_ID_LIMIT);
  const has=table=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  const hasLiveness=has('worker_liveness'), hasPolicy=has('policy_work_orders');
  // Open questions page outside the caller's bound: the cap counts only other rows (rn is per open_q partition), so newer
  // recent ids can never cut an old question; `more` still reports recent rows past the cap. The question partition has its own
  // bound (RECENT_INBOX_ID_LIMIT), so more than that many unanswered requests cannot make the answer unbounded (R-038).
  // Within that bound the question partition pages oldest-first (rn ASC by `at`), unlike the recent partition's newest-first:
  // keeping the newest questions would leave the oldest unreachable forever while newer ones keep arriving.
  const rows=db.prepare(`SELECT request_id,at,open_q,rn FROM (
      SELECT request_id,max(at) at,max(open_q) open_q,
        row_number() OVER (PARTITION BY max(open_q) ORDER BY
          CASE max(open_q) WHEN 1 THEN max(at) END ASC,
          CASE max(open_q) WHEN 0 THEN max(at) END DESC, request_id ASC) rn FROM (
      SELECT request_id,created_at at,0 open_q FROM reports WHERE created_at>=?1
      UNION ALL SELECT request_id,cancelled_at,0 FROM assignments WHERE cancelled_at>=?1
      UNION ALL SELECT request_id,created_at,0 FROM progress WHERE created_at>=?1
      UNION ALL SELECT a.request_id,a.created_at,1 FROM assignments a WHERE a.status NOT IN ('finished','cancelled')
        AND NOT EXISTS(SELECT 1 FROM reports r WHERE r.request_id=a.request_id)
        AND EXISTS(SELECT 1 FROM progress p WHERE p.request_id=a.request_id AND (p.note LIKE ?2 OR p.note LIKE ?3) AND ${OWNER_ACTION_NOTE_FILTER_SQL})
      UNION ALL SELECT request_id,created_at,0 FROM notifications WHERE held_kind IS NOT NULL AND state IN ('pending','quiet')
      ${hasLiveness?"UNION ALL SELECT request_id,strftime('%Y-%m-%dT%H:%M:%fZ',requester_ms/1000.0,'unixepoch'),0 FROM worker_liveness WHERE requester_ms IS NOT NULL AND closed_ms IS NULL":''}
      ${hasPolicy?'UNION ALL SELECT request_id,created_at,0 FROM policy_work_orders WHERE created_at>=?1 OR cancelled_at>=?1':''}
      ${unfinished?"UNION ALL SELECT request_id,created_at,0 FROM assignments WHERE status NOT IN ('finished','cancelled')":''}
      ${unfinished&&hasPolicy?"UNION ALL SELECT request_id,created_at,0 FROM policy_work_orders WHERE state='queued'":''}
      ${unfinished&&has('held_followups')?"UNION ALL SELECT request_id,created_at,0 FROM held_followups WHERE state='cancelled' AND reason IS NOT 'cancelled_by_owner'":''}
      ${unfinished&&has('delegated_result_obligations')?"UNION ALL SELECT request_id,created_at,0 FROM delegated_result_obligations WHERE kind='verification' AND state='open'":''}
    ) GROUP BY request_id
    ) WHERE rn<=CASE open_q WHEN 1 THEN ?5 ELSE ?4 END ORDER BY at DESC`).all(since,BLOCKER_LIKE[0],BLOCKER_LIKE[1],cap+1,RECENT_INBOX_ID_LIMIT+1);
  const moreQuestions=rows.some(r=>r.open_q&&r.rn>RECENT_INBOX_ID_LIMIT);
  return {ids:rows.filter(r=>r.open_q?r.rn<=RECENT_INBOX_ID_LIMIT:r.rn<=cap).map(r=>r.request_id),
    more:moreQuestions||rows.some(r=>!r.open_q&&r.rn>cap),more_questions:moreQuestions,...(unfinished?{unfinished:true}:{})};
}


/** True for a finished job that no inbox lists: its result was read, it is decided or replaced, and no wake of it is held.
 * These few reads take the place of the whole row, which costs ten times as much. False only means: build the row. */
export function settledForInbox(store,requestId) {
  if(store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(requestId)?.status!=='finished') return false;
  if(!store.db.prepare("SELECT 1 FROM lifecycle_events WHERE request_id=? AND type='consumed' LIMIT 1").get(requestId)) return false;
  if(!store.latestDecision(requestId)&&!store.newerRevision(requestId)) return false;
  return !store.heldWake(requestId)&&!store.pullQueue.inbox(requestId)&&store.requesterResultStatus(requestId,'finished')==='finished';
}

// Startup needs terminal notices only, not the owner's global recent history.
// Apply the exact consumer before ordering/limiting so no global identifiers
// are sent to the hook and another stream cannot crowd its rows out.
// Walk unread terminal jobs oldest first. Keyset paging cannot skip a still
// unread later row just because an earlier row is read or moves forward.
export function recentSessionNoticeIds(db,{sinceMs,consumer,limit=RECENT_INBOX_ID_LIMIT,offset=0,after=null}) {
  if(!isSessionNoticeConsumer(consumer)) return {ids:[],more:false};
  if(!Number.isFinite(sinceMs)) throw new Error('since must be a time in milliseconds');
  if(after!==null&&(!iso(after.at)||!shortId(after.id))) throw new Error('invalid startup inbox cursor');
  const since=new Date(sinceMs).toISOString(), cap=Math.min(Math.max(1,Math.trunc(limit)),RECENT_INBOX_ID_LIMIT);
  // Offset is only for older clients. A cursor always takes precedence.
  const skip=after===null&&Number.isFinite(offset)?Math.max(0,Math.trunc(offset)):0;
  const rows=db.prepare(`SELECT request_id,max(at) AS at FROM (
    SELECT a.request_id,r.created_at AS at FROM reports r JOIN assignments a ON a.request_id=r.request_id
      WHERE r.created_at>=?1 AND a.status='finished' AND a.consumer=?2
        AND NOT EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='consumed')
    UNION ALL SELECT request_id,cancelled_at AS at FROM assignments
      WHERE cancelled_at>=?1 AND status='cancelled' AND consumer=?2 AND owner_read_at IS NULL
    ) GROUP BY request_id HAVING ?5 IS NULL OR (max(at),request_id)>(?5,?6)
    ORDER BY at ASC,request_id ASC LIMIT ?3 OFFSET ?4`).all(since,consumer,cap+1,skip,after?.at??null,after?.id??null);
  const more=rows.length>cap, last=rows[cap-1];
  return {consumer,ids:rows.slice(0,cap).map(row=>row.request_id),more,...(more?{next_cursor:{at:last.at,id:last.request_id}}:{})};
}

export function sessionNoticeOwnsRequest(db,requestId,consumer) {
  return isSessionNoticeConsumer(consumer)
    && db.prepare('SELECT consumer FROM assignments WHERE request_id=?').get(requestId)?.consumer===consumer;
}
