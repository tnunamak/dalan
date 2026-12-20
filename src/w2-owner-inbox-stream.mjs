// The owner's inbox as one server-side stream (v3 line 366, Amendment 5). The bridge, not a client receipt file,
// remembers how far the owner has read. A position acknowledges reading only: it never records consumption.
import {createHash} from 'node:crypto';
import {continuingKindOf} from './continuing-events.mjs';
import {inboxItem} from './inbox.mjs';
import {createW2InboxPositions,INBOX_DISPOSITION_MAP} from './w2-inbox-question.mjs';
import {readW2Return} from './w2-return-journal.mjs';
import {W2_OWNER} from './w2-effects.mjs';
import {PARKED_LIST_LIMIT} from './w2-inbox-question.mjs';

// One-owner bridge: the local operator-authenticated admin is the owner of the stream.
export const OWNER_INBOX_OWNER='bridge-local-admin';
export const OWNER_INBOX_INSTALLATION='bridge-local';
// With no installation paired the stream keeps one constant scope: installation 'bridge-local', generation 1.
// With one paired, its id and incarnation are the scope (inboxScopeFor); a re-pair is a new generation and starts a fresh
// position (nothing is lost, only re-read).
export const OWNER_INBOX_SCOPE_GENERATION=1;
export const OWNER_INBOX_PAGE_LIMIT=64;
export const streamRef=generation=>createHash('sha256').update(`w2-owner-inbox-v1:g${generation}`).digest('hex').slice(0,40);
/** Effect states parked on the inbox page (v3 sets no list): refused before the host accepted, held for a stated reason, or
 *  accepted-unknown. Each stays in the effects ledger; the inbox only shows it, with its durable reason. */
export const OWNER_INBOX_PARKED_EFFECT_STATES=Object.freeze(['held','rejected_before_accept','uncertain']);
// The earlier refusal is retained as audit, but a newer revision settles
// what the owner needs to recover. Use the same predicate in status counts.
export const PARKED_EFFECT_IS_LATEST=`NOT EXISTS(SELECT 1 FROM w2_effects newer
  WHERE newer.owner_ref=e.owner_ref AND newer.request_id=e.request_id AND newer.event_id=e.event_id
    AND newer.action_kind=e.action_kind AND newer.revision>e.revision)`;
const INBOX_KINDS=['completed','cancelled','blocked','question_open','result_expiring'];

/** How a scanned event maps to a stored disposition (the ledger written in the acknowledging transaction). */
export const OWNER_INBOX_DISPOSITION_MAP=INBOX_DISPOSITION_MAP;

/** A job whose owner check is still open is held: not shown, but the cursor passes it and the page lists it until it settles (v3 Amendment 3 item 4). */
export const OWNER_INBOX_HELD='verification_pending';

/** Typed gap reasons: an item the owner may need that cannot be shown. Never skipped silently, never invented. */
export const OWNER_INBOX_GAPS=Object.freeze(['malformed_event','job_expired','state_unreadable','terminal_journal_missing','terminal_journal_conflict']);

function classify(store,row) {
  const id=row.request_id, eventId='event_'+createHash('sha256').update(JSON.stringify([id,row.seq])).digest('hex');
  const base={sequence:row.seq,eventId,requestId:id};
  const kind=continuingKindOf(row,id);
  if(!INBOX_KINDS.includes(kind)) return {...base,kind:'unknown',visible:false,gap:'malformed_event'};
  if(!store.hasAssignment(id)&&!store.pullQueue.row(id)) return {...base,kind,visible:false,gap:'job_expired'};
  // A current result cannot resurrect a previous question from the same
  // job. Keep that sequence as a suppressed historical fact, not an action.
  if(kind==='question_open') {
    const questionId=row.reason?.startsWith('question:reminder:')?row.reason.slice('question:reminder:'.length):row.reason?.slice('question:ask:'.length);
    if(!store.w2QuestionCurrent(id,questionId,row.epoch,row.claim_id)) return {...base,kind,visible:false};
  }
  if(kind==='cancelled'&&store.w2CancellationActor(id)==='owner')return {...base,kind,visible:false};
  if(['completed','blocked','result_expiring'].includes(kind)&&store.newerRevision(id))
    return {...base,kind,visible:false};
  // The owner's check is still open: the result is not terminal. Hold the event: it is recorded as held and listed.
  if(store.verificationSettling(id)) return {...base,kind,visible:false,held:OWNER_INBOX_HELD};
  let item;
  try {
    const reminderPrefix='question:reminder:';
    if (row.reason?.startsWith(reminderPrefix) &&
      !store.questionReminderCurrent(id,row.reason.slice(reminderPrefix.length))) return {...base,kind,visible:false};
    const askPrefix='question:ask:';
    if (row.reason?.startsWith(askPrefix) &&
      !store.waitingOnOwnerAnswer(id,row.reason.slice(askPrefix.length))) return {...base,kind,visible:false};
    const w2=readW2Return(store.db,id,{at:store.nowMs(),now:()=>store.nowMs()});
    if(w2?.state==='gap') return {...base,kind,visible:false,gap:w2.reason};
    item=inboxItem({request_id:id,status:store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status??'queued',inbox:store.ownerInbox(id)});
  } catch { return {...base,kind,visible:false,gap:'state_unreadable'}; }
  // No inbox item now means the owner already read or answered it: the audience filter, not a gap.
  return {...base,kind,visible:item!==null};
}

/**
 * The scope of the inbox position for one caller (v3 W2.4 P1-2: "One independently scoped position per installation and scope
 * generation"). The installation id and its incarnation come from the paired installation. A caller naming an installation
 * that is not active is refused. With none named: the single active installation, else the constants.
 */
// The scope of a caller that names no installation, from the active installations' rows: the single one, else the constants.
// owner-unseen counts held items in this same scope, so the status count and the inbox page cannot disagree.
export const defaultInboxScope=rows=>rows.length===1?{installation:rows[0].installation_id,generation:rows[0].incarnation}
  :{installation:OWNER_INBOX_INSTALLATION,generation:OWNER_INBOX_SCOPE_GENERATION};
export function inboxScopeFor({db,installationId=null}) {
  const rows=db?.prepare("SELECT installation_id,incarnation FROM w2_installations WHERE owner_ref=? AND state='active' ORDER BY paired_at_ms,installation_id").all(W2_OWNER)??[];
  if(installationId===null) return defaultInboxScope(rows);
  const row=rows.find(r=>r.installation_id===installationId);
  if(!row) throw new Error('w2_inbox_not_authorized');
  return {installation:row.installation_id,generation:row.incarnation};
}

const soleActiveInstallation=db=>{
  const rows=db.prepare("SELECT installation_id FROM w2_installations WHERE owner_ref=? AND state='active' LIMIT 2").all(W2_OWNER);
  return rows.length===1?rows[0].installation_id:null;
};

export function ownerInboxStream(store,caller={}) {
  const {installation,generation}=inboxScopeFor({db:store.db,installationId:caller.installationId??null});
  const scope={owner:OWNER_INBOX_OWNER,installation,stream:streamRef(generation),filter:'*'};
  const sql=`SELECT seq,request_id,kind,reason,claim_id,epoch FROM continuing_events
      WHERE seq>? AND (kind IN ('completed','cancelled','blocked','result_expiring') OR reason GLOB 'question:ask:*' OR reason GLOB 'question:reminder:*') ORDER BY seq LIMIT ?`;
  const positions=createW2InboxPositions({db:store.db,authorize:bound=>bound.owner===scope.owner&&bound.installation===scope.installation&&bound.stream===scope.stream&&bound.filter===scope.filter,now:()=>store.nowMs(),
    // A held event comes back through its stored sequence: classify it again against the current state of its job.
    recheck:(_,{sequence,eventId,requestId})=>{
      const row=store.db.prepare(sql).get(sequence-1,1);
      // The held row was pruned: keep its stored event id so the caller can park it as a job_expired
      // gap instead of refusing the whole page for an id mismatch.
      if(row?.seq!==sequence) return {sequence,kind:'unknown',eventId:eventId??'event_'+createHash('sha256').update(JSON.stringify([requestId,sequence])).digest('hex'),...(requestId?{requestId}:{}),visible:false,gap:'job_expired'};
      return classify(store,row);
    },
    readRows:(_,{after,limit})=>store.db.prepare(sql).all(after,limit).map(row=>classify(store,row))});
  // Failed or held effects of this owner, oldest first, listed on every page until the ledger settles them (v3 W2.4 P2-4).
  // They are not events: they have no position and an acknowledgement cannot accept them.
  const parkedEffects=limit=>{
    const marks=OWNER_INBOX_PARKED_EFFECT_STATES.map(()=>'?').join(',');
    const args=[W2_OWNER,...OWNER_INBOX_PARKED_EFFECT_STATES];
    const total=store.db.prepare(`SELECT count(*) AS n FROM w2_effects e WHERE e.owner_ref=? AND e.state IN (${marks}) AND ${PARKED_EFFECT_IS_LATEST}`).get(...args).n;
    const rows=store.db.prepare(`SELECT effect_key,request_id,event_id,action_kind,state,reason,reserved_ms FROM w2_effects e
      WHERE e.owner_ref=? AND e.state IN (${marks}) AND ${PARKED_EFFECT_IS_LATEST} ORDER BY reserved_ms,e.rowid LIMIT ?`).all(...args,limit);
    return {list:rows.map(r=>({effectKey:r.effect_key,...(r.request_id?{requestId:r.request_id}:{}),eventId:r.event_id,kind:r.action_kind,state:r.state,reason:r.reason??'unrecorded',since:r.reserved_ms})),total,more:total>rows.length};
  };
  return {
    scope:{installation,generation},
    read:({limit=OWNER_INBOX_PAGE_LIMIT}={})=>{
      const page=positions.read(scope,{limit});
      const parked=parkedEffects(PARKED_LIST_LIMIT-(page.gaps??[]).length);
      return {...page,installation,scope_generation:generation,parked_total:(page.parked_total??0)+parked.total,
        ...(parked.list.length?{parked_effects:parked.list}:{}),
        ...(parked.more?{parked_truncated:true,parked_effects_truncated:true}:{})};
    },
    // A receipt made under another installation or an earlier generation is refused before it touches any position.
    acknowledge:receipt=>{
      // An older client sends no installation field. With exactly one installation active, its receipt is that installation's,
      // at its current generation; with none or several active there is no one to attribute it to, so it keeps the default.
      const bare=receipt?.installation==null&&soleActiveInstallation(store.db)===installation;
      if((bare?installation:receipt?.installation??OWNER_INBOX_INSTALLATION)!==installation||(receipt?.scope_generation??(bare?generation:OWNER_INBOX_SCOPE_GENERATION))!==generation)
        throw new Error('w2_inbox_not_authorized');
      return store.inTransaction(()=>positions.acknowledge(scope,receipt));
    },
  };
}
