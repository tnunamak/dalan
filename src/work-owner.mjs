// Who answers for a finished result or a worker's question (docs/design/result-owner.md). Each job has a line: the agent that sent it, the
// agent that started that one as a helper, the person. When the time of one has passed, the next one hears of it, too. That is worked out
// from the line and the time at each look and never stored, so no crash, update or way back can leave a result without somebody, or with two.
//
// This file only says who hears of what. It starts nobody (src/thread-messages.mjs does) and gives nobody a right to read.
import {consumerCandidates,isSessionNoticeConsumer} from './consumer.mjs';
import {isThreadId,returnThread} from './requester-thread.mjs';
import {correctedSql} from './open-results.mjs';
import {hasHeldFollowup} from './held-followups.mjs';
import {migrateUnreadReturn,moreThanYesterday} from './unread-return.mjs';
import {verificationOpen} from './w2-return-journal.mjs';

/** When the next one in the line hears of something unread. In the last days before this, 98.7 % of results were read within 18 minutes. */
export const HAND_ON_MS=30*60_000;
/** A patch that was read waits for its decision, which often takes an hour, so it is handed on so many times later. */
const READ_FACTOR=48;
/** An agent looks back so far, as far as the list of unread results of a repository. The person's list has no such limit. */
const BACK_MS=7*24*60*60_000;
/** A reply says only what has waited so long: until then the agent may be on its way to it. */
const REPLY_AFTER_MS=10*60_000;
/** The name that a command in a terminal without an agent reads under. */
const PERSONS_NAME='owner-digest';
const PERSON=3, LISTED=50, SAID=3, DAY_MS=24*60*60_000;

/** What never changes about a line, who has taken what, and since when Dalan looks. An older version does not know these tables, so nothing in
 *  them can start an agent. The look begins seven days before the first start: what was unread at the update is in it. */
export function migrateWorkOwner(db,nowMs) {
  db.exec(`CREATE TABLE IF NOT EXISTS job_senders(request_id TEXT PRIMARY KEY, session TEXT, thread TEXT) WITHOUT ROWID; -- the agent that sent the job, whoever is to read it
    CREATE TABLE IF NOT EXISTS thread_parents(thread_id TEXT PRIMARY KEY, parent TEXT) WITHOUT ROWID; -- null: no agent started this thread
    -- One of the line read it (closed 0), and it counts from "at", when it was its turn. Or its owner marked it as read (closed 1).
    CREATE TABLE IF NOT EXISTS work_reads(request_id TEXT PRIMARY KEY, at TEXT NOT NULL, closed INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS unread_turns(agent TEXT PRIMARY KEY, at_ms INTEGER NOT NULL) WITHOUT ROWID; -- when an agent last heard of what is older than a day
    CREATE TABLE IF NOT EXISTS work_owner_since(one INTEGER PRIMARY KEY CHECK(one=1), at TEXT NOT NULL);
    -- Nothing older than this was open at the last look, so the first look after a start begins here. Without it that look begins at work_owner_since.
    CREATE TABLE IF NOT EXISTS work_owner_scan(one INTEGER PRIMARY KEY CHECK(one=1), at TEXT NOT NULL)`);
  migrateUnreadReturn(db);
  const now=new Date(nowMs).toISOString(), from=new Date(nowMs-BACK_MS).toISOString();
  db.prepare('INSERT OR IGNORE INTO work_owner_since VALUES(1,?)').run(from);
  // The clock was ahead at the first start: look from where it should have been. Not while the clock is behind what is stored.
  db.prepare('UPDATE work_owner_since SET at=? WHERE at>? AND NOT EXISTS(SELECT 1 FROM reports WHERE created_at>?)').run(from,from,now);
}

/** Called before each job is stored, also without a sender, so a job never gets the one of an earlier send of its ID that was refused.
 *  A stored job keeps what its first sender said. */
export function recordSender(store,requestId,{session=null,thread=null}) {
  const db=store.db;
  if(typeof requestId!=='string'||store.hasAssignment(requestId)||hasHeldFollowup(db,requestId)) return;
  db.prepare('INSERT INTO job_senders VALUES(?,?,?) ON CONFLICT(request_id) DO UPDATE SET session=excluded.session,thread=excluded.thread')
    .run(requestId,isSessionNoticeConsumer(session)?session:null,isThreadId(thread)?thread:null);
}

const PATCH="json_extract(r.workspace_evidence,'$.patch_artifact') IS NOT NULL";
/** When the result of job `a` was read, or null; and whether it is closed. For every query that tells somebody about an unread result. */
export const READ_AT='coalesce((SELECT min(c.at) FROM consumption_receipts c WHERE c.request_id=a.request_id),(SELECT w.at FROM work_reads w WHERE w.request_id=a.request_id))';
// A patch is closed when it is decided, an answer also when one of its line reads it (`results`), both by a mark. A filing by Dalan's own sweep
// closes nothing, and neither does the look of any other agent.
// The mark that a correction leaves on its original counts as long as the correction does.
const DECIDED=`EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id AND NOT (d.decision='stale' AND d.via IN ('sweep','revises')))`;
export const SETTLED=`(${DECIDED} OR ${correctedSql('a.request_id')} OR EXISTS(SELECT 1 FROM job_deletions x WHERE x.request_id=a.request_id)
  OR EXISTS(SELECT 1 FROM work_reads w WHERE w.request_id=a.request_id AND w.closed=1)
  OR EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND +e.type='consumed' AND e.reason='inbox-mark-read'))`; // a mark set in an older version
const FIELDS=`a.request_id,a.consumer,s.session,coalesce((SELECT thread_id FROM thread_returns t WHERE t.request_id=a.request_id),s.thread) thread`;

const RESULT=`SELECT ${FIELDS},'' question_id,r.outcome,r.created_at at,${READ_AT} read_at,${PATCH} patch
  FROM reports r CROSS JOIN assignments a USING(request_id) LEFT JOIN job_senders s USING(request_id) WHERE a.status='finished' AND NOT ${SETTLED} AND`;
// A job that Dalan itself ended, because no worker began it in time, is an outcome too. A read before this version leaves its mark in owner_read_at.
const ENDED=`SELECT ${FIELDS},'' question_id,'ended' outcome,a.cancelled_at at,${READ_AT} read_at,0 patch FROM assignments a LEFT JOIN job_senders s USING(request_id)
  WHERE +a.status='cancelled' AND NOT EXISTS(SELECT 1 FROM work_reads w WHERE w.request_id=a.request_id AND w.closed=1)
    AND NOT EXISTS(SELECT 1 FROM job_deletions x WHERE x.request_id=a.request_id) AND`, UNREAD_BEFORE='AND (a.owner_read_at IS NULL OR a.owner_read_at>=?)';
/** What a look reads: by a time, at most a day back once it has looked before, or by the IDs of what was open. */
export const OPEN_SQL={reports:`${RESULT} r.created_at>=?`,ended:`${ENDED} a.cancelled_at>=? ${UNREAD_BEFORE}`,
  uncorrected:`${RESULT} r.request_id IN (SELECT v.prior_id FROM assignments n CROSS JOIN job_revisions v ON v.request_id=n.request_id WHERE n.cancelled_at>=? AND +n.status='cancelled')`,
  known:`${RESULT} r.request_id IN (SELECT value FROM json_each(?))`,known_ended:`${ENDED} a.request_id IN (SELECT value FROM json_each(?)) ${UNREAD_BEFORE}`};

export function createWorkOwner({store,visit,handOnMs=HAND_ON_MS,replyAfterMs=Math.min(REPLY_AFTER_MS,handOnMs)}) {
  const db=store.db;
  store.inTransaction(()=>migrateWorkOwner(db,store.nowMs()));
  const parentOf=thread=>db.prepare('SELECT parent FROM thread_parents WHERE thread_id=?').get(thread);
  // What the owner excluded from messages is no place to hand on to either (`dalan wake threads never`).
  const excluded=thread=>!!db.prepare('SELECT 1 FROM thread_message_settings WHERE key IN (?,?)').get(`never:thread:${thread}`,`never:${thread}`);
  /** The line of a job: whose names the sender has, and those of the agent above it. Null: there is none, or Dalan does not know it. */
  function line({consumer,session,thread}) {
    const from=thread??returnThread({consumer,env:{}});
    // A Claude Code helper runs inside the session that started it, so the two have the same session and thread.
    if(consumer.startsWith('subagent:')) return {sender:null,above:session||from?{session,thread:from}:null};
    const own=isSessionNoticeConsumer(consumer)?consumer:session, parent=from===null?null:parentOf(from)?.parent??null;
    return {sender:own||from?{session:own,thread:from}:null,above:parent!==null&&!excluded(parent)?{session:null,thread:parent}:null};
  }
  const same=(one,who)=>one!==null&&(one.session!==null&&one.session===who.consumer||one.thread!==null&&one.thread===who.thread);
  // A result that is open stays known. One that was closed opens again only when its correction is cancelled. So each look reads the last day of
  // reports and cancellations, and what was open before.
  // The first look after a start begins at the oldest result that was open, at least a day back. A date later than that comes from a clock that was
  // ahead, and does not count.
  let known=null, lookedAt=0;
  function results(now) {
    const since=db.prepare('SELECT at FROM work_owner_since WHERE one=1').get().at, scan=db.prepare('SELECT at FROM work_owner_scan WHERE one=1').get()?.at;
    const first=scan>since&&Date.parse(scan)<=now-DAY_MS?scan:since, from=known===null?first:new Date(Math.min(now-DAY_MS,lookedAt-DAY_MS)).toISOString();
    const query=(sql,...args)=>db.prepare(sql).all(...args);
    const start=new Date(Date.parse(since)+BACK_MS).toISOString(), ids=JSON.stringify([...known??[]]);
    const rows=[...query(OPEN_SQL.reports,from),...query(OPEN_SQL.ended,from,start).filter(row=>![null,'owner'].includes(store.w2CancellationActor(row.request_id))),
      ...query(OPEN_SQL.uncorrected,from),...query(OPEN_SQL.known,ids),...query(OPEN_SQL.known_ended,ids,start)].filter(row=>row.patch||row.read_at===null||Date.parse(row.read_at)>now);
    const found=new Map(rows.map(row=>[row.request_id,row])); known=new Set(found.keys()); lookedAt=now;
    keepScan(scan,rows.reduce((least,row)=>Math.min(least,Date.parse(row.at)),now-DAY_MS));
    return [...found.values()];
  }
  /** Back at once, because a cancelled correction opens an old original again; forward once a day. Without the write the next first look only reads more. */
  function keepScan(scan,oldest) {
    if(db.isTransaction||scan!==undefined&&oldest>=Date.parse(scan)&&oldest-Date.parse(scan)<DAY_MS) return;
    try { db.prepare('INSERT INTO work_owner_scan VALUES(1,?) ON CONFLICT(one) DO UPDATE SET at=excluded.at').run(new Date(oldest).toISOString()); } catch { /* the store is busy or closing */ }
  }
  /** How far an item has gone along its line: 1 the sender, 2 the agent above it, 3 the person. It never goes back: from a read on, time only
   *  counts more slowly, for the decision. */
  function placed(row,now) {
    const {sender,above}=line(row), began=Date.parse(row.at), read=row.read_at===null||Date.parse(row.read_at)>now?null:Math.max(began,Date.parse(row.read_at));
    const age=Math.max(0,now-began), step=read===null?Math.floor(age/handOnMs):Math.floor((read-began)/handOnMs)+Math.floor(Math.max(0,now-read)/(handOnMs*READ_FACTOR));
    const reached=row.human||sender===null&&above===null?PERSON:step===0?1:step===1&&above!==null?2:PERSON;
    return {...row,read:read!==null,sender,above,age,reached};
  }
  /** Everything that is open, oldest first. */
  function open() {
    const now=store.nowMs();
    // A question that nobody answers in time ends its job, and then the end of the job is a result like any other.
    const questions=db.prepare(`SELECT DISTINCT ${FIELDS} FROM assignments a CROSS JOIN job_questions q USING(request_id) LEFT JOIN job_senders s USING(request_id)
      WHERE a.status IN ('queued','claimed') AND q.answered_at IS NULL`).all()
      .flatMap(row=>store.waitingOnOwnerAnswers(row.request_id).map(q=>({...row,read_at:null,question_id:q.question_id,human:q.human_only===true,at:q.since})));
    return [...results(now),...questions].map(row=>placed(row,now)).sort((a,b)=>{ const x=a.at+a.request_id, y=b.at+b.request_id; return x<y?-1:x>y?1:0; });
  }
  /** While Dalan still checks a result it is nobody's yet. This may write, so it is asked only about what is going to be said. */
  const ready=rows=>rows.filter(row=>row.question_id!==''||!store.verificationSettling(row.request_id));
  const asWho=({consumer=null,thread=null})=>({consumer:isSessionNoticeConsumer(consumer)?consumer:null,thread:isThreadId(thread)?thread:null});
  /** What one agent hears of, for seven days. `consumer` is its session, `thread` its T3 thread. */
  function forAgent(asked,{all=false}={}) {
    const who=asWho(asked); if(who.consumer===null&&who.thread===null) return [];
    return ready(open().filter(row=>all||row.age<BACK_MS).flatMap(row=>same(row.sender,who)?[{...row,helper:false}]:row.reached>=2&&same(row.above,who)?[{...row,helper:true}]:[]).sort((a,b)=>Number(a.read)-Number(b.read))); // a new answer stands before patches that only wait for a decision
  }
  const brief=row=>row.question_id?`${row.request_id} (${row.human?'a question that only a person may decide: show it to them':'the worker asks something'}: dalan questions ${row.request_id})`
    :`${row.request_id} (${row.outcome==='ended'?'no worker finished it, and it was ended':['completed','blocked','failed'].includes(row.outcome)?row.outcome:'finished'}${row.read?', read but not decided: dalan decide':': dalan get'} ${row.request_id}${row.helper?'; a helper of yours sent it':''})`;
  const words=(rows,said=SAID)=>`Dalan: ${rows.length} waiting for you, the unread first: ${rows.slice(0,said).map(brief).join('; ')}${rows.length>said?`; and ${rows.length-said} more: dalan inbox --turn --all`:''}. `+
    `Said until each is read, answered or decided.${rows.some(row=>!row.question_id)?' Used a result already: dalan inbox --mark-read ID.':''}`;
  /** On its first day an item is said at each turn. What is older is said once a day, together with the rest. */
  function today(who,rows) {
    const fresh=rows.filter(row=>row.age<DAY_MS); if(fresh.length===rows.length) return rows;
    const {consumer,thread}=asWho(who), agent=thread??consumer, now=store.nowMs(), at=db.prepare('SELECT at_ms FROM unread_turns WHERE agent=?').get(agent)?.at_ms;
    if(at<=now&&at>now-DAY_MS) return fresh;
    try { store.inTransaction(()=>{ db.prepare('INSERT INTO unread_turns VALUES(?,?) ON CONFLICT(agent) DO UPDATE SET at_ms=excluded.at_ms').run(agent,now); db.prepare('DELETE FROM unread_turns WHERE at_ms<?').run(now-BACK_MS); }); }
    catch { /* the store is busy: it is said once more */ }
    return rows;
  }
  /** What an agent hears as its turn begins. It names jobs, states and commands only, never a word that a worker wrote. */
  const turnLine=(who,{all=false}={})=>{ const rows=all?forAgent(who,{all:true}):today(who,forAgent(who)); return rows.length?words(rows,all?rows.length:SAID):null; };
  /** The same with a reply of Dalan, for a long turn and for agents without a hook. Only what has waited a while. */
  const replyLine=who=>{ const rows=today(who,forAgent(who).filter(row=>row.age>=replyAfterMs&&!row.read)); return rows.length?words(rows):null; };
  /** What stands before the person until somebody closes it. A patch that was read and never decided is a number of its own. */
  function forPerson({all=false}={}) {
    const rows=ready(open().filter(row=>row.reached===PERSON)), unread=rows.filter(row=>!row.read).sort((a,b)=>Number(!!b.human)-Number(!!a.human)); // first what only a person may decide
    const results=unread.filter(row=>!row.question_id), count=results.length, shown=all?unread:unread.slice(0,LISTED), items_omitted=unread.length-shown.length;
    return {count:unread.length,undecided:rows.length-unread.length,
      unread_results:{count,...(count?{oldest_at:results.reduce((least,row)=>row.at<least?row.at:least,results[0].at)}:{}),more_than_yesterday:moreThanYesterday(db,count,store.nowMs())},
      items_omitted,...(items_omitted?{items_next:"dalan status --all --json"}:{}),
      items:shown.map(row=>({request_id:row.request_id,...(row.question_id?{question_id:row.question_id,...(row.human?{only_a_person:true}:{})}:{outcome:row.outcome}),
      since:row.at,...(row.sender??row.above?{sent_by:(row.sender??row.above).thread??(row.sender??row.above).session}:{})}))};
  }
  /** What an agent has not read, for the call to it (src/agent-calls.mjs). */
  const unreadFor=who=>forAgent(who).filter(row=>!row.read);
  /** Is this agent the sender of the job, or the one above it once the sender's time has passed? A message about the job goes the same way. */
  function isFor(requestId,asked) {
    const who=asWho(asked), row=db.prepare(`SELECT ${FIELDS} FROM assignments a LEFT JOIN job_senders s USING(request_id) WHERE a.request_id=?`).get(requestId);
    if(!row||who.consumer===null&&who.thread===null) return false;
    const {sender,above}=line(row); return same(sender,who)||sender===null&&same(above,who);
  }
  /** Every result that nobody of its line has read, whoever it is with now. */
  const unread=()=>ready(open().filter(row=>row.question_id===''&&!row.read));
  // A caller must prove this job's read capability first. Use the recorded sender, since a return address or a parent is another thread.
  function unreadFromThread(requestId,thread) {
    if(!isThreadId(thread)) return false;
    const row=db.prepare(`${RESULT} r.request_id=? AND s.thread=?`).get(requestId,thread);
    return !!row&&(row.read_at===null||Date.parse(row.read_at)>store.nowMs())&&!verificationOpen(db,requestId);
  }
  /** T3 knows which thread started another one, and never changes it. It is asked once for each thread whose result was not read in time.
   *  Until it has answered nobody is known above the sender, so the person comes next. A thread that T3 cannot tell about is asked again after
   *  a minute, then ever more rarely, and holds up no other thread. */
  const unanswered=new Map();
  async function learnParents(most=5) {
    const now=store.nowMs(), threads=new Set(open().filter(row=>row.reached>1&&row.sender?.thread&&!parentOf(row.sender.thread)&&!(unanswered.get(row.sender.thread)?.next>now)).map(row=>row.sender.thread));
    for(const id of [...threads].slice(0,most)) {
      let parent; try { await visit(id,async({view})=>{ parent=view?.parent; }); } catch { /* T3 is away or does not know the thread */ }
      if(parent===undefined) { const wait=Math.min(60*60_000,2*(unanswered.get(id)?.wait??30_000)); unanswered.set(id,{wait,next:now+wait}); continue; }
      unanswered.delete(id); db.prepare('INSERT OR IGNORE INTO thread_parents VALUES(?,?)').run(id,parent);
    }
  }
  /** Somebody who proved the owner key reads a result, by these names. For one of the line it counts from its turn on, so
   *  an early look by the agent above takes nothing from the sender, and nobody is told later of what they read. The look of anyone else changes
   *  nothing. Runs in the transaction of the read. */
  function took(requestId,names) {
    const row=db.prepare(`SELECT ${FIELDS},a.status,coalesce(r.created_at,a.cancelled_at) at FROM assignments a LEFT JOIN reports r USING(request_id) LEFT JOIN job_senders s USING(request_id)
      WHERE a.request_id=? AND a.status IN ('finished','cancelled')`).get(requestId); if(!row?.at) return;
    const now=store.nowMs(), {sender,above}=line(row), person=names.length>0&&names.every(name=>name===PERSONS_NAME), is=one=>one!==null&&(one.session!==null&&names.includes(one.session)||one.thread!==null&&consumerCandidates({thread:one.thread,env:{}}).some(name=>names.includes(name)));
    const turn=names.includes(row.consumer)||is(sender)?0:is(above)?1:!person?null:sender===null&&above===null?0:above===null?1:2; if(turn===null) return;
    db.prepare('INSERT INTO work_reads VALUES(?,?,0) ON CONFLICT(request_id) DO UPDATE SET at=min(at,excluded.at)').run(requestId,new Date(Math.max(now,Date.parse(row.at)+turn*handOnMs)).toISOString());
  }
  /** One of the line has read it, or it was marked: nobody needs to be started for it. */
  const taken=requestId=>!!db.prepare('SELECT 1 FROM work_reads WHERE request_id=? AND (closed=1 OR at<=?)').get(requestId,store.stamp());
  /** `dalan inbox --mark-read`: its owner says that it is done with, whether or not somebody read it before. */
  const mark=requestId=>db.prepare('INSERT INTO work_reads VALUES(?,?,1) ON CONFLICT(request_id) DO UPDATE SET closed=1').run(requestId,store.stamp());
  /** A deleted job leaves nothing here; job_deletions closes it. */
  const forget=requestId=>{ for(const table of ['job_senders','work_reads','unread_returns']) db.prepare(`DELETE FROM ${table} WHERE request_id=?`).run(requestId); };
  return {turnLine,replyLine,unreadFor,isFor,forPerson,unread,unreadFromThread,learnParents,took,taken,mark,forget};
}
