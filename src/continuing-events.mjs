import {createHash} from 'node:crypto';
import {verificationOpen} from './w2-return-journal.mjs';
const eventKinds=['queued','reserved','accepted','started','progress','blocked','completed','result_accepted','abandoned','cancelled','artifact_ready','question_open','question_answered','question_declined','question_consumed','question_retired','result_expiring','question_parked','input_ready'];
// artifact_ready carries its identity in `reason`: artifact:<id>:<sha256>:<size>:<revision|->
const artifactReason=/^artifact:(art_[A-Za-z0-9_-]{8,128}):([a-f0-9]{64}):(\d+):(\d+|-)$/;
// Facts observed on their own, apart from the job's lifecycle: the requester's use of a result, a provider call that timed out,
// and a claim holder's connection that was revoked. They carry a short typed detail and are not part of the W2 return stream.
const factKinds=['requester_use','provider_timeout','credential_revoked','publication_evidence'];
export const SUBAGENT_OFFER_UNRESOLVED='subagent_offer_unresolved', OVERLAP_REASON='overlap';
export const SUBAGENT_OFFER_REMEDIES=Object.freeze(['wait','stop','overlap']);
const mapped=(row,id)=>{
  // Later evidence about one publication of this job (v3:495). It names the operation and revision only; it is no terminal and wakes nobody.
  if(row.kind==='publication_evidence'){
    const note=/^op:([-\w]{8,128}~[1-9]\d{0,8}):r(\d{1,9})$/.exec(row.reason??'');
    return note?{kind:'publication_evidence',operation:note[1],revision:Number(note[2])}:{kind:'publication_evidence'};
  }
  if(factKinds.includes(row.kind)){
    const detail=/^[\w.:-]{1,64}$/.test(row.reason??'')?row.reason:null;
    return {kind:row.kind,...(detail?{detail}:{})};
  }
  const a=artifactReason.exec(row.reason??'');
  if(row.kind==='artifact_ready'&&a)return {kind:'artifact_ready',artifact_id:a[1],request_id:id,revision:a[4]==='-'?null:Number(a[4]),sha256:a[2],size:Number(a[3])};
  const q=/^question:(ask|answer|consume|decline|retire):([\w.:-]{1,128})$/.exec(row.reason??'');
  if(q)return {kind:{ask:'question_open',answer:'question_answered',consume:'question_consumed',decline:'question_declined',retire:'question_retired'}[q[1]],question_id:q[2]};
  // A result still unread this long before its kept-until time. reason holds the window; nothing here says it was delivered.
  // The notice names the fetch that still works before the bytes expire: the existing result read, nothing new (v3:379).
  if(row.kind==='result_expiring')return {kind:'result_expiring',expires_within:row.reason==='24h'?'24h':'7d',
    fetch:{cli:`dalan get ${id} --json`,mcp:'dalan_result',artifacts:'dalan artifact ARTIFACT_ID --output PATH'}};
  return {kind:{claimed:'accepted',accepted:'result_accepted',working:'progress'}[row.kind]??row.kind,...(row.kind==='queued'&&row.reason===OVERLAP_REASON?{overlap:true}:{})};
};
export const attemptRef=(id,epoch,claimId)=>claimId==null||epoch==null?null:
  'run_'+createHash('sha256').update(JSON.stringify([id,epoch,claimId])).digest('hex').slice(0,32);

export function setupContinuingEvents(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS continuing_events(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL,
      claim_id TEXT, epoch INTEGER, kind TEXT NOT NULL, at TEXT NOT NULL,
      source TEXT NOT NULL, reason TEXT, lifecycle_id INTEGER UNIQUE
    );
    CREATE INDEX IF NOT EXISTS continuing_events_by_request ON continuing_events(request_id,seq);
    CREATE UNIQUE INDEX IF NOT EXISTS continuing_events_expiry_once ON continuing_events(request_id,reason) WHERE kind='result_expiring';
    CREATE TABLE IF NOT EXISTS continuing_question_declines(
      request_id TEXT NOT NULL, question_id TEXT NOT NULL, epoch INTEGER NOT NULL, decided_at TEXT NOT NULL,
      PRIMARY KEY(request_id,question_id),
      FOREIGN KEY(request_id,question_id) REFERENCES job_questions(request_id,question_id) ON DELETE CASCADE
    );
    CREATE TRIGGER IF NOT EXISTS continuing_events_follow_lifecycle AFTER INSERT ON lifecycle_events BEGIN
      INSERT OR IGNORE INTO continuing_events(request_id,claim_id,epoch,kind,at,source,reason,lifecycle_id)
        VALUES(NEW.request_id,NEW.claim_id,NEW.epoch,NEW.type,NEW.at,NEW.source,
          CASE WHEN NEW.reason GLOB 'question:*:*' THEN substr(NEW.reason,1,160) END,NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS continuing_events_prune_lifecycle AFTER DELETE ON lifecycle_events BEGIN
      DELETE FROM continuing_events WHERE lifecycle_id=OLD.id;
    END;`);
  // Older progress records establish no substantive start or authority.
  if(!db.prepare("SELECT 1 FROM bridge_state WHERE key='continuing-events-backfill-v1'").get()){
    db.exec(`
      INSERT OR IGNORE INTO continuing_events(request_id,claim_id,epoch,kind,at,source,reason,lifecycle_id)
        SELECT request_id,claim_id,epoch,type,at,'backfill',CASE WHEN reason GLOB 'question:*:*' THEN substr(reason,1,160) END,id FROM lifecycle_events ORDER BY id;
      INSERT INTO bridge_state(key,value) VALUES('continuing-events-backfill-v1','1');`);
  }
}

export function continuingEvent(db,id,kind,at,claim,reason=null){
  if(!eventKinds.includes(kind)&&!factKinds.includes(kind))throw Error('invalid continuing event kind');
  db.prepare("INSERT INTO continuing_events(request_id,claim_id,epoch,kind,at,source,reason) VALUES(?,?,?,?,?,'live',?)")
    .run(id,claim?.claim_id??null,claim?.epoch??null,kind,at,reason);
}

/** One artifact_ready per sealed artifact identity; replays and chunks append nothing. */
export function artifactReadyEvent(db,id,claim,{artifact_id,sha256,size,revision=null},at){
  const prefix='artifact:'+artifact_id+':';
  if(db.prepare("SELECT 1 FROM continuing_events WHERE request_id=? AND kind='artifact_ready' AND substr(reason,1,?)=?").get(id,prefix.length,prefix))return false;
  continuingEvent(db,id,'artifact_ready',at,claim,`${prefix}${sha256}:${size}:${revision??'-'}`);
  return true;
}

// v3 Amendment 3 item 4: while a finished job's owner check is open, its completion is not readable yet. A page
// stops before it, so no cursor passes it and the completion is read once the check settles.
function untilCheckSettles(db,id,rows){
  const at=verificationOpen(db,id)?rows.findIndex(row=>row.kind==='completed'):-1;
  return at<0?{rows,held:false}:{rows:rows.slice(0,at),held:true};
}

export function continuingPage(db,id,{after=0,limit=50,kind=null}={}){
  if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>100||
      (kind!==null&&!eventKinds.includes(kind)&&!factKinds.includes(kind)))throw Error('invalid_continuing_cursor');
  const {rows,held}=untilCheckSettles(db,id,db.prepare('SELECT seq,claim_id,epoch,kind,at,source,reason FROM continuing_events WHERE request_id=? AND seq>? ORDER BY seq LIMIT ?').all(id,after,limit+1));
  const scanned=rows.slice(0,limit), has_more=rows.length>limit;
  const events=scanned.flatMap(row=>{
    const projected=mapped(row,id);
    if(!eventKinds.includes(projected.kind)&&!factKinds.includes(projected.kind)||kind!==null&&kind!==projected.kind)return [];
    return [{seq:row.seq,job_id:id,attempt_id:attemptRef(id,row.epoch,row.claim_id),epoch:row.epoch,at:row.at,
      source:row.source,...projected}];
  });
  return {job_id:id,events,next_cursor:scanned.at(-1)?.seq??after,has_more,...(held?{held:{reason:'verification_pending'}}:{})};
}

/** Reason a requester inbox page parks a stored row it cannot show (v3:411: park with a durable reason, never accept). */
export const W2_INBOX_UNPROJECTABLE='w2_inbox_unprojectable_event';

/** W2 scans past unprojectable history without delivering poison or materializing a different route.
 * Facts are shown like events; a row of any other kind is a typed gap the requester's ledger parks. */
export function readContinuingW2Rows(db,id,{after,limit}) {
  // The W2 cursor ledger can record held rows and recheck the same event IDs later.
  // Keep every row at/after the withheld completion held, even on pages whose
  // cursor has already passed that completion.
  const heldFrom=verificationOpen(db,id)
    ?db.prepare("SELECT min(seq) AS seq FROM continuing_events WHERE request_id=? AND kind='completed'").get(id)?.seq:null;
  return db.prepare('SELECT seq,kind,reason FROM continuing_events WHERE request_id=? AND seq>? ORDER BY seq LIMIT ?')
    .all(id,after,limit).map(row=>{
      const kind=mapped(row,id).kind, visible=isContinuingEventKind(kind);
      const eventId='event_'+createHash('sha256').update(JSON.stringify([id,row.seq])).digest('hex');
      if(heldFrom!=null&&row.seq>=heldFrom)return {sequence:row.seq,kind:visible?kind:'unknown',eventId,requestId:id,visible:false,held:'verification_pending'};
      return {sequence:row.seq,kind:visible?kind:'unknown',eventId,visible,...(visible?{}:{gap:W2_INBOX_UNPROJECTABLE})};
    });
}

/** The projected kind of one stored row (unmapped raw kinds pass through; callers test membership). */
export const continuingKindOf=(row,id)=>mapped(row,id).kind;

export const isContinuingEventKind=kind=>eventKinds.includes(kind)||factKinds.includes(kind);

