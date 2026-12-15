// The owner's inbox as one server-side stream (v3 line 366, Amendment 5). The bridge, not a client receipt file,
// remembers how far the owner has read. A position acknowledges reading only: it never records consumption.
import {createHash} from 'node:crypto';
import {continuingKindOf,OWNER_EVENT_SOURCE} from './continuing-events.mjs';
import {inboxItem} from './inbox.mjs';
import {createW2InboxPositions,INBOX_DISPOSITION_MAP} from './w2-inbox-question.mjs';
import {readW2Return} from './w2-return-journal.mjs';
import {W2_OWNER} from './w2-effects.mjs';

// One-owner bridge: the local operator-authenticated admin is the owner of the stream.
export const OWNER_INBOX_OWNER='bridge-local-admin';
export const OWNER_INBOX_INSTALLATION='bridge-local';
// v3 is silent on audience/binding scope generations and the bridge has none yet: constant 1. Bump it when the
// owner's audience or binding scope changes; a new generation starts a fresh position (nothing is lost, only re-read).
export const OWNER_INBOX_SCOPE_GENERATION=1;
export const OWNER_INBOX_PAGE_LIMIT=64;
const STREAM=`w2-owner-inbox-v1:g${OWNER_INBOX_SCOPE_GENERATION}`;
const INBOX_KINDS=['completed','cancelled','blocked','question_open'];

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
  // The owner's check is still open: the result is not terminal. Hold the event: it is recorded as held and listed.
  if(store.verificationSettling(id)) return {...base,kind,visible:false,held:OWNER_INBOX_HELD};
  let item;
  try {
    const w2=readW2Return(store.db,id,{at:store.nowMs(),now:()=>store.nowMs()});
    if(w2?.state==='gap') return {...base,kind,visible:false,gap:w2.reason};
    item=inboxItem({request_id:id,status:store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status??'queued',inbox:store.ownerInbox(id)});
  } catch { return {...base,kind,visible:false,gap:'state_unreadable'}; }
  // No inbox item now means the owner already read or answered it: the audience filter, not a gap.
  return {...base,kind,visible:item!==null};
}

// v3:482: the position is keyed on the paired receiver installation and its active incarnation. A restore advances the
// incarnation, so a cursor read under the older one can no longer acknowledge (its witness binds this key). With no
// installation paired, the one-owner label stays. Perfect clones are not claimed (v3:482).
export const inboxInstallationRef=db=>{
  const row=db.prepare("SELECT installation_id,incarnation FROM w2_installations WHERE owner_ref=? AND state='active' ORDER BY paired_at_ms DESC,installation_id LIMIT 1").get(W2_OWNER);
  return row?`${row.installation_id}_i${row.incarnation}`:OWNER_INBOX_INSTALLATION;
};

export function ownerInboxStream(store) {
  const scope={owner:OWNER_INBOX_OWNER,installation:inboxInstallationRef(store.db),stream:createHash('sha256').update(STREAM).digest('hex').slice(0,40),filter:'*'};
  const sql=`SELECT seq,request_id,kind,reason FROM ${OWNER_EVENT_SOURCE}
      WHERE seq>? AND (kind IN ('completed','cancelled','blocked') OR reason GLOB 'question:ask:*') ORDER BY seq LIMIT ?`;
  const positions=createW2InboxPositions({db:store.db,authorize:bound=>bound===scope,now:()=>store.nowMs(),
    // A held event comes back through its stored sequence: classify it again against the current state of its job.
    recheck:(_,{sequence})=>{
      const row=store.db.prepare(sql).get(sequence-1,1);
      if(row?.seq!==sequence) return {sequence,kind:'unknown',eventId:'event_'+createHash('sha256').update(JSON.stringify(['gone',sequence])).digest('hex'),visible:false,gap:'job_expired'};
      return classify(store,row);
    },
    readRows:(_,{after,limit})=>store.db.prepare(`SELECT seq,request_id,kind,reason FROM ${OWNER_EVENT_SOURCE}
      WHERE seq>? AND (kind IN ('completed','cancelled','blocked') OR reason GLOB 'question:ask:*') ORDER BY seq LIMIT ?`)
      .all(after,limit).map(row=>classify(store,row))});
  return {
    read:({limit=OWNER_INBOX_PAGE_LIMIT}={})=>positions.read(scope,{limit}),
    acknowledge:receipt=>store.inTransaction(()=>positions.acknowledge(scope,receipt)),
  };
}
