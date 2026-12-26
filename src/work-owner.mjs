// Who answers for a finished result or a worker's question (docs/design/result-owner.md). Each job has a line: the agent that sent it, the
// agent that started that one as a helper, the person. When the time of one has passed, the next one hears of it, too. That is worked out
// from the line and the time at each look and never stored, so no crash, update or way back can leave a result without somebody, or with two.
//
// This file only says who hears of what. It starts nobody (src/thread-messages.mjs does) and gives nobody a right to read.
import {isSessionNoticeConsumer} from './consumer.mjs';
import {isThreadId} from './requester-thread.mjs';
import {decidedSql} from './consumption.mjs';
import {correctedSql} from './open-results.mjs';
import {hasHeldFollowup} from './held-followups.mjs';
import {quoted} from './terminal-safe.mjs';

/** When the next one in the line hears of something unread. In the last days before this, 98.7 % of results were read within 18 minutes. */
export const HAND_ON_MS=30*60_000;
/** A patch that was read waits for its decision, which often takes an hour, so it is handed on so many times later. */
const READ_FACTOR=48;
/** An agent looks back so far, as far as the list of unread results of a repository. The person's list has no such limit. */
const BACK_MS=7*24*60*60_000;
/** A reply says only what has waited so long: until then the agent may be on its way to it. */
const REPLY_AFTER_MS=10*60_000;
const PERSON=3, LISTED=50, SAID=3;

/** What never changes about a line, and when this began. An older version does not know these tables, so nothing in them can start an agent. */
export function migrateWorkOwner(db,nowMs) {
  db.exec(`CREATE TABLE IF NOT EXISTS job_senders(request_id TEXT PRIMARY KEY, session TEXT, thread TEXT) WITHOUT ROWID; -- the agent that sent the job, whoever is to read it
    CREATE TABLE IF NOT EXISTS thread_parents(thread_id TEXT PRIMARY KEY, parent TEXT) WITHOUT ROWID; -- null: no agent started this thread
    CREATE TABLE IF NOT EXISTS work_owner_since(one INTEGER PRIMARY KEY CHECK(one=1), at TEXT NOT NULL)`);
  db.prepare('INSERT OR IGNORE INTO work_owner_since VALUES(1,?)').run(new Date(nowMs).toISOString());
}

/** Called before each job is stored, also without a sender, so a job never gets the one of an earlier send of its ID that was refused.
 *  A stored job keeps what its first sender said. */
export function recordSender(store,requestId,{session=null,thread=null}) {
  const db=store.db;
  if(typeof requestId!=='string'||store.hasAssignment(requestId)||hasHeldFollowup(db,requestId)) return;
  db.prepare('INSERT INTO job_senders VALUES(?,?,?) ON CONFLICT(request_id) DO UPDATE SET session=excluded.session,thread=excluded.thread')
    .run(requestId,isSessionNoticeConsumer(session)?session:null,isThreadId(thread)?thread:null);
}

const READ='EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id)';
// An answer is closed when one of its line reads it, a patch when it is decided. A filing by Dalan's own sweep closes nothing (decidedSql).
const SETTLED=`(${decidedSql('a.request_id')} OR ${correctedSql('a.request_id')} OR EXISTS(SELECT 1 FROM job_deletions x WHERE x.request_id=a.request_id)
  OR EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='consumed' AND e.reason='inbox-mark-read')
  OR ${READ} AND json_extract(r.workspace_evidence,'$.patch_artifact') IS NULL)`;
const FIELDS=`a.request_id,a.consumer,s.session,coalesce((SELECT thread_id FROM thread_returns t WHERE t.request_id=a.request_id),s.thread) thread`;

export function createWorkOwner({store,visit,handOnMs=HAND_ON_MS,replyAfterMs=Math.min(REPLY_AFTER_MS,handOnMs)}) {
  const db=store.db;
  store.inTransaction(()=>migrateWorkOwner(db,store.nowMs()));
  const parentOf=thread=>db.prepare('SELECT parent FROM thread_parents WHERE thread_id=?').get(thread);
  // What the owner excluded from messages is no place to hand on to either (`dalan wake threads never`).
  const excluded=thread=>!!db.prepare('SELECT 1 FROM thread_message_settings WHERE key IN (?,?)').get(`never:thread:${thread}`,`never:${thread}`);
  /** The line of a job: whose names the sender has, and those of the agent above it. Null: there is none, or Dalan does not know it. */
  function line({consumer,session,thread}) {
    const from=thread??(consumer.startsWith('t3:')?consumer.slice(3):null);
    // A Claude Code helper runs inside the session that started it, so the two have the same session and thread.
    if(consumer.startsWith('subagent:')) return {sender:null,above:session||from?{session,thread:from}:null};
    const own=isSessionNoticeConsumer(consumer)?consumer:session, parent=from===null?null:parentOf(from)?.parent??null;
    return {sender:own||from?{session:own,thread:from}:null,above:parent!==null&&!excluded(parent)?{session:null,thread:parent}:null};
  }
  const same=(one,who)=>one!==null&&(one.session!==null&&one.session===who.consumer||one.thread!==null&&one.thread===who.thread);
  /** Everything that is open, oldest first, with how far it has gone along its line: 1 the sender, 2 the agent above it, 3 the person. */
  function open({back=BACK_MS}={}) {
    const now=store.nowMs(), began=db.prepare('SELECT at FROM work_owner_since').get().at, first=back===null?began:new Date(now-back).toISOString(), since=began>first?began:first;
    const results=db.prepare(`SELECT ${FIELDS},'' question_id,r.outcome,r.created_at at,${READ} read,json_extract(r.workspace_evidence,'$.patch_artifact') IS NOT NULL patch,
        (SELECT max(e.at) FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='consumed') looked FROM reports r CROSS JOIN assignments a USING(request_id) LEFT JOIN job_senders s USING(request_id)
      WHERE a.status='finished' AND r.created_at>=:since AND NOT ${SETTLED}`).all({since}).filter(row=>!store.verificationSettling(row.request_id));
    // A question that nobody answers in time ends its job, and then the end of the job is a result like any other.
    const questions=db.prepare(`SELECT DISTINCT ${FIELDS} FROM job_questions q JOIN assignments a USING(request_id) LEFT JOIN job_senders s USING(request_id)
      WHERE a.status IN ('queued','claimed') AND q.answered_at IS NULL AND q.asked_at>=?`).all(since)
      .flatMap(row=>store.waitingOnOwnerAnswers(row.request_id).map(q=>({...row,read:0,question_id:q.question_id,human:q.human_only===true,at:q.since})));
    return [...results,...questions].map(row=>{
      const {sender,above}=line(row), age=Math.max(0,now-Date.parse(row.at)), step=Math.floor(age/(handOnMs*(row.read?READ_FACTOR:1)));
      const reached=row.human||sender===null&&above===null?PERSON:step===0?1:step===1&&above!==null?2:PERSON;
      // What stood before the person was taken from the list by whoever read it after that.
      const person=Date.parse(row.at)+(sender===null&&above===null?0:handOnMs*(above===null?1:2)), taken=!row.patch&&typeof row.looked==='string'&&Date.parse(row.looked)>=person;
      return taken?null:{...row,sender,above,age,reached};
    }).filter(Boolean).sort((a,b)=>a.at<b.at?-1:a.at>b.at?1:0);
  }
  const asWho=({consumer=null,thread=null})=>({consumer:isSessionNoticeConsumer(consumer)?consumer:null,thread:isThreadId(thread)?thread:null});
  /** What one agent hears of. `consumer` is its session, `thread` its T3 thread. */
  function forAgent(asked) {
    const who=asWho(asked); if(who.consumer===null&&who.thread===null) return [];
    return open().flatMap(row=>same(row.sender,who)?[{...row,helper:false}]:row.reached>=2&&same(row.above,who)?[{...row,helper:true}]:[]);
  }
  const brief=row=>row.question_id?`${row.request_id} (${row.human?'a question that only a person may decide: show it to them':'the worker asks something'}: dalan questions ${row.request_id})`
    :`${row.request_id} (${['completed','blocked','failed'].includes(row.outcome)?row.outcome:'ended'}${row.read?', read but not decided: dalan decide':': dalan get'} ${row.request_id}${row.helper?'; a helper of yours sent it':''})`;
  const words=rows=>`Dalan: ${rows.length} waiting for you, the oldest first: ${rows.slice(0,SAID).map(brief).join('; ')}${rows.length>SAID?`; and ${rows.length-SAID} more: dalan inbox`:''}. `+
    'Said until each is read, answered or decided. Used it already: dalan inbox --mark-read ID.';
  /** What an agent hears as its turn begins. It names jobs, states and commands only, never a word that a worker wrote. */
  const turnLine=who=>{ const rows=forAgent(who); return rows.length?words(rows):null; };
  /** The same with a reply of Dalan, for a long turn and for agents without a hook. Only what has waited a while. */
  const replyLine=who=>{ const rows=forAgent(who).filter(row=>row.age>=replyAfterMs&&!row.read); return rows.length?words(rows):null; };
  function forPerson() {
    const rows=open({back:null}).filter(row=>row.reached===PERSON);
    return {count:rows.length,items:rows.slice(0,LISTED).map(row=>({request_id:row.request_id,...(row.question_id?{question_id:row.question_id,...(row.human?{only_a_person:true}:{})}:{outcome:row.outcome,...(row.read?{undecided:true}:{})}),
      since:row.at,...(row.sender??row.above?{sent_by:(row.sender??row.above).thread??(row.sender??row.above).session}:{})}))};
  }
  /** T3 knows which thread started another one, and never changes it. It is asked once for each thread whose result was not read in time.
   *  Until it has answered nobody is known above the sender, so the person comes next. */
  async function learnParents(most=5) {
    const threads=new Set(open().filter(row=>row.reached>1&&row.sender?.thread&&!parentOf(row.sender.thread)).map(row=>row.sender.thread));
    for(const id of [...threads].slice(0,most)) await visit(id,async({view})=>{
      if(view.parent!==undefined) db.prepare('INSERT OR IGNORE INTO thread_parents VALUES(?,?)').run(id,view.parent);
    });
  }
  /** Cancelling ends a question, and its job looks like one that nobody began. So a cancel has to name the question. This says so, or null.
   *  It is one line that begins with the question: many senders read only the first or the last line of a reply. */
  function questionBeforeCancel(requestId,reason) {
    const waiting=store.waitingOnOwnerAnswers(requestId).filter(q=>!(typeof reason==='string'&&reason.includes(q.question_id)));
    if(!waiting.length) return null;
    const {question_id}=waiting[0], text=db.prepare('SELECT text FROM job_questions WHERE request_id=? AND question_id=?').get(requestId,question_id).text;
    return `Not cancelled: its worker waits for an answer to ${quoted(text.slice(0,1500))}. Answer it: dalan questions ${requestId}. To cancel all the same, name the question in the reason: dalan cancel ${requestId} --reason ${JSON.stringify(`${question_id}: no longer needed`)}`;
  }
  /** Whether one of these names is an agent of the job's line, so its read counts. The caller has proved the owner key already. */
  function readsFor(requestId,names) {
    const row=db.prepare(`SELECT ${FIELDS} FROM assignments a LEFT JOIN job_senders s USING(request_id) WHERE a.request_id=?`).get(requestId); if(!row) return false;
    const {sender,above}=line(row);
    return [sender,above].some(one=>one!==null&&(one.session!==null&&names.includes(one.session)||one.thread!==null&&names.includes(`t3:${one.thread}`)));
  }
  return {turnLine,replyLine,forPerson,learnParents,questionBeforeCancel,readsFor};
}
