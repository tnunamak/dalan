// `dalan inbox`: what of mine finished, is unread, or needs an answer. Pure classification of /owner-states rows;
// bin/dot-worker.mjs does the reads. Nothing here, or in the batch read behind it, records an owner read.

import {notReadWords} from './unread-return.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { verificationSummary } from './forge-verification.mjs';
import { jobTitle } from './job-title.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';
import { isSessionNoticeConsumer } from './consumer.mjs';
import { quoted, REPORT_NOTICE } from './owner-report-return.mjs';
// How many unrecognised receipt IDs the plain-text inbox names; the JSON form lists all of them.
export const UNKNOWN_IDS_SHOWN=5;
export const OLDER_UNREAD_CONTINUATION=Object.freeze({checked:false,next:'dalan inbox --all --since all',
    note:'Older unread results outside this window, and jobs that this Dalan does not know, were not checked and may exist; run the next command, or dalan_inbox with since all, to list them. Nothing was marked read.'});
export const inboxGroups=['finished_unread','question','undecided','cancelled_unread','held_wake','dot_pickup_stall','running'];
export const decideWords='accepted|applied|useful_no_change|useful_negative|not_useful';
export const decideWordList=decideWords.replaceAll('|',', ').replace(/, (\w+)$/,' or $1');
// The command Dalan shows for a decision. WORD is the reader's own choice, and the line run as it is records nothing:
// a list such as a|b pasted into a shell is a pipe, which records the first word.
export const decideLine=(id,cli='dalan')=>`${cli} decide ${id} WORD  # WORD: ${decideWordList}`;
const firstLine=text=>{ const line=jobTitle(text); return line.length>100?line.slice(0,97)+'...':line; };

// A narrow terminal. Width is counted in terminal columns: a wide East Asian character or an emoji takes two, a mark none.
const WIDE=/[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1faff}\u{20000}-\u{3fffd}]/u;
const ZERO_WIDTH=/[\p{M}\u200b-\u200f\u2060\ufeff]/u;
export const displayWidth=text=>{ let n=0; for(const ch of String(text)) n+=ZERO_WIDTH.test(ch)?0:WIDE.test(ch)?2:1; return n; };
// Words, each kept whole, on lines of at most `width` columns, `indent` included. A word longer than a line has a line to itself.
export function wrapWords(text,width,indent='') {
  const room=Math.max(1,width-displayWidth(indent)), out=[];
  let line='';
  for(const word of String(text).split(/\s+/).filter(Boolean)) {
    if(line&&displayWidth(line)+1+displayWidth(word)<=room) line+=` ${word}`;
    else { if(line) out.push(line); line=word; }
  }
  if(line) out.push(line);
  return out.map(each=>indent+each);
}
// The first line of an item in the narrow form: what it is and its ID together, or the ID on its own line when both do not fit.
const headLines=(label,id,width)=>{ const one=terminalSafeLine(`${label}  ${id}`); return displayWidth(one)<=width?[one]:[terminalSafeLine(label),terminalSafeLine(`  ${id}`)]; };
// One action of an item on lines of its own. A command is never wrapped, so a paste has all of it; words that lead up to it wrap.
function actionLines(entry,own,width) {
  const shown=own(entry), lead=/^(.*?: )dalan /s.exec(entry)?.[1];
  if(/^dalan /.test(entry)) return [terminalSafeLine(`  -> ${shown}`)];
  if(lead&&shown.startsWith(lead)) return [
    ...wrapWords(terminalSafeLine(lead.trimEnd()),width,'  -> ').map((line,index)=>index?`     ${line.slice(5)}`:line),
    terminalSafeLine(`     ${shown.slice(lead.length)}`),
  ];
  return wrapWords(terminalSafeLine(shown),width,'     ').map((line,index)=>index?line:`  -> ${line.slice(5)}`);
}

// One owner-states row to an inbox item, or null when the owner has nothing to do for it. A wake held because the parent
// stopped is not owner work: it marks the item the request already has, and only a request with no other item gets its own
// held_wake line, so the owner can see why a result or question did not reach the parent.
export function inboxItem(state) {
  const v=state.inbox;
  if(!v||state.error) return null;
  if(state.status==='cancelled'&&v.cancelled_by_owner===true)return null;
  const item=ownerItem(state,v), held=v.held_wake;
  // Additive JSON: independent observations; null means the owner-state source did not supply that fact.
  const evidence=state.status==='finished'?{
    // A notice that could not be confirmed is unknown, not false: it keeps its reason and the way to recover it.
    notice_delivered:v.delivered_t3!==true&&v.delivery_unknown?null:typeof v.delivered_t3==='boolean'?v.delivered_t3:null,
    ...(v.delivered_t3!==true&&v.delivery_unknown?{notice_delivery:v.delivery_unknown}:{}),
    ...(state.verification_evidence?{verification_evidence:state.verification_evidence}:{}),
    result_consumed:typeof v.consumed==='boolean'?v.consumed:null,
    ...(['attested_exit','observed_cases','none'].includes(v.verification?.evidence)?{verification:v.verification}:{}),
    ...(v.requester_pickup?{requester_pickup:v.requester_pickup}:{}),
    ...(typeof v.superseded_by==='string'?{superseded_by:v.superseded_by}:{}),
    ...(v.completion?{completion:v.completion}:{}),
  }:{};
  if(!held) {
    // Given up on: no later send is promised, and the reason rides with the unread result.
    const retired=v.wake_retired?{wake_retired:{reason:v.wake_retired.reason}}:{};
    return item?{...item,...evidence,...retired}:item;
  }
  const wake_held={kind:held.kind,reason:held.reason,detail:held.detail,since:held.since};
  if(item) return {...item,...evidence,wake_held};
  return {group:'held_wake',request_id:state.request_id,worker:v.target_worker,title:firstLine(v.brief),status:state.status,...evidence,wake_held,updated_at:held.since,next:[`dalan get ${state.request_id}`]};
}
function ownerItem(state,v) {
  const base={request_id:state.request_id,worker:v.target_worker,title:firstLine(v.brief),...(v.moved_notice?{moved_notice:v.moved_notice}:{})};
  const failure=v.failure_type?{failure_type:v.failure_type,failure_type_source:v.failure_type_source}:{};
  const get=`dalan get ${state.request_id}`;
  // A known decision already cleared a noticed result; preserve that and the old never-notified unread accounting.
  if(state.status==='finished'&&v.consumed!==true&&!(v.delivered_t3===true&&v.decision!=null)) return {group:'finished_unread',...base,...failure,status:v.outcome==='blocked'?'blocked':'finished',finished_at:v.finished_at,updated_at:v.finished_at,next:[get]};
  // Only observed consumption may advance to a decision prompt. An already known decision does not re-enter review, and a
  // corrected result asks for none: what counts is the correction.
  if(state.status==='finished'&&v.consumed===true&&v.decision===null&&typeof v.superseded_by!=='string') return {group:'undecided',...base,...failure,status:v.outcome==='blocked'?'blocked':'finished',finished_at:v.finished_at,updated_at:v.finished_at,next:[decideLine(state.request_id)]};
  if(state.status==='cancelled'&&!v.read&&!v.cancelled_by_owner) return {group:'cancelled_unread',...base,...failure,...(v.failure_type==='expired'?{expired:true}:{}),status:state.status,reason:v.cancelled_reason,updated_at:v.cancelled_at,next:[get]};
  if (v.waiting_on_answer) {
    const q=v.waiting_on_answer, waiting=v.waiting_on_answers??[q];
    return {group:'question',...base,status:'waiting_on_answer',question_id:q.question_id,
      // The wait notice leads; the first line of the question itself still follows it, as the inbox always showed it. The
      // mark stands behind the quoted words in the text; text_is would call Dalan's own words the worker's too.
      text:v.unanswered_blocker?`${q.message}: ${quoted(firstLine(v.unanswered_blocker.text))}`:q.message,updated_at:q.since,waiting_on_answer:q,waiting_on_answers:waiting,
      next:[`dalan questions ${state.request_id} --json`,...waiting.map(question=>question.human_only
        ? 'A human must take the required operator action.'
        : `dalan answer ${state.request_id} ${question.question_id} "..." --json`)]};
  }
  // Dalan's own words, with those of the command quoted in them. The job waits until a person does one of the two.
  if(v.command_failed) return {group:'question',...base,status:'blocker',text:v.command_failed.text,updated_at:v.command_failed.at,
    next:[`start the runner again: dalan worker run ${v.target_worker} -- COMMAND`,`drop the job: dalan cancel ${state.request_id}`]};
  if(!['finished','cancelled','checking'].includes(state.status)&&v.unanswered_blocker) {
    const question=/^\s*QUESTION:/im.test(v.unanswered_blocker.text);
    const next=question?[
      `dalan questions ${state.request_id} --json`,
      'If the question has a non-clarification purpose, it is human-only: take the required operator action yourself.',
      `Otherwise, answer the matching open question using its listed question_id: dalan answer ${state.request_id} QUESTION_ID "..." --json`,
      `Only for a legacy progress note, after the lookup shows no matching identified question: dalan note ${state.request_id} "..." --json`,
    ]:[`${get} --json`];
    return {group:'question',...base,status:question?'question':'blocker',text:firstLine(v.unanswered_blocker.text),text_is:REPORT_NOTICE,updated_at:v.unanswered_blocker.at,next};
  }
  if(state.status==='queued'&&v.dot_pickup_stall) {
    const {at,alternate_offer,continuity}=v.dot_pickup_stall;
    return {group:'dot_pickup_stall',...base,status:state.status,updated_at:at,alternate_offer,continuity,next:[get]};
  }
  // Nothing to do, but the job has gone round several times and the sender should be able to see that.
  if(!['finished','cancelled','checking'].includes(state.status)&&v.attempts_so_far>=3)
    return {group:'running',...base,status:state.status,attempts_so_far:v.attempts_so_far,updated_at:v.created_at,next:[get]};
  return null;
}

// '72h', '3d', an RFC3339 time, or 'all' (null: no limit) to a cutoff in ms since the epoch. Anything else throws.
export function parseWhen(text,now=Date.now()) {
  if(text==='all') return null;
  const rel=/^(\d+)([hd])$/.exec(text??'');
  if(rel) return now-Number(rel[1])*(rel[2]==='h'?3600000:86400000);
  const ms=/^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)$/.test(text??'')?Date.parse(text):NaN;
  if(Number.isNaN(ms)) throw new Error(`invalid time '${text}': use Nh, Nd, an RFC3339 time (--since also takes all)`);
  return ms;
}
const stale=(item,cutoff)=>cutoff!==null&&item.group!=='question'&&item.group!=='running'&&Date.parse(item.updated_at)<cutoff;

// What buildInbox needs of one row, for a reader that only lists: a row it would not count becomes its id alone, so that
// the reader still sees an answer for every id. The brief is shortened to the title the list shows.
export function listedState(state) {
  if(state.error) return state;
  const counted=state.status==='finished'&&state.inbox&&!state.inbox.consumed&&state.inbox.delivered_t3
    ||state.status==='checking'&&state.verification_evidence;
  if(!counted&&!inboxItem(state)) return {request_id:state.request_id,settled:true};
  const {last_blocker,...row}=state;
  return row.inbox&&'brief' in row.inbox?{...row,inbox:{...row.inbox,brief:firstLine(row.inbox.brief)}}:row;
}

// Old receipt-only results are counted, not listed, when they were fetched. Stream rows and unanswered questions are
// not age-filtered. A windowed read may never fetch an older receipt-only result at all (the recent-window route
// omits it), so hidden_older alone cannot prove none exist: every windowed inbox therefore carries an explicit,
// unchecked continuation instead of silently implying the window is the whole unread list. It marks nothing read.
export function buildInbox(states,scope,{cutoff=null,streamIds=new Set()}={}) {
  const all=states.map(inboxItem).filter(Boolean).sort((a,b)=>String(a.updated_at).localeCompare(String(b.updated_at)));
  const items=all.filter(i=>streamIds.has(i.request_id)||!stale(i,cutoff)), hidden_older=all.length-items.length;
  // Keep the actual outcome for terminal presentation without changing the JSON item.
  const failed=new Set(states.filter(s=>s.status==='finished'&&['failed','refused_by_provider'].includes(s.inbox?.outcome)).map(s=>s.request_id));
  for(const item of items) if(failed.has(item.request_id)) Object.defineProperty(item,'humanFailed',{value:true});
  const delivered_t3=states.filter(s=>!s.error&&s.status==='finished'&&s.inbox&&!s.inbox.consumed&&s.inbox.delivered_t3).length;
  const unknown=states.filter(s=>s.error).map(s=>s.request_id);
  const counts=Object.fromEntries(inboxGroups.map(g=>[g,items.filter(i=>i.group===g).length]));
  const verification_pending=states.filter(s=>!s.error&&s.status==='checking'&&s.verification_evidence)
    .map(s=>({request_id:s.request_id,verification_evidence:s.verification_evidence}));
  const older_unread_continuation=cutoff===null?null:OLDER_UNREAD_CONTINUATION;
  return {scope,total:items.length,counts,hidden_older,delivered_t3,items,...(verification_pending.length?{verification_pending}:{}),
    ...(older_unread_continuation?{older_unread_continuation}:{}),...(unknown.length?{unknown}:{})};
}


// A passive inbox read must not hide a finished result because the bridge is slow. Before any page has answered, pages may
// run up to the hard cap. Once one page has answered, the rest get budgetMs more (or less, if the hard cap comes first).
// Pages still pending then count as failed and are aborted, so no open request keeps the process from printing and exiting.
//
// The hard cap is under the 10 s kill of the SessionStart hook that runs `dalan inbox --notice`. That process also spends
// time before this read: node start-up and imports (about 0.3 s, over 1 s on a loaded host) and one /owner-inbox/recent call
// (2-8 s seen at load 85, though it is not on the hook's critical path when it fails fast). For the notice it is the
// whole-process ceiling, counted from process start, so the output is printed with about 4 s to spare. A caller whose total wait must be shorter passes its own hardCapMs.
export const INBOX_READ_HARD_CAP_MS = 6000;
// W2b-73: the notice's own read budget, counted from when the notice begins reading (after start-up and imports).
export const INBOX_NOTICE_READ_BUDGET_MS = 5500;
// When the notice's read must stop: its read budget from originMs or the whole-process ceiling, whichever comes first.
export const noticeReadDeadline = (originMs, {readBudgetMs = INBOX_NOTICE_READ_BUDGET_MS, capMs = INBOX_READ_HARD_CAP_MS} = {}) =>
  Math.min(capMs, originMs + readBudgetMs);
// What the session-start notice does at a decision point, on the performance.now() clock. nowMs against capMs is the
// whole-process ceiling (origin: process start); nowMs - originMs against readBudgetMs is the read itself (origin: the
// notice's read start, 0 for a caller that has none). Either one exhausted is a timeout.
// The receipt walks before the page read are synchronous and can cross the cap after an earlier check, so the
// caller re-checks here after building its owned set: past the cap it prints the timeout notice even when
// nothing is owned, instead of staying silent. A page error is the wall timer only when the cap is exhausted
// or it carries the dalan.admin_timed_out mark; a bare ETIMEDOUT (a connect timeout) is an ordinary error.
// The same check guards the legacy return and the catch-all, so a slow local walk that then throws, or a
// legacy answer that lands past the cap, still prints the timeout notice instead of staying silent.
export function inboxNoticeOutcome({nowMs, capMs = INBOX_READ_HARD_CAP_MS, originMs = 0, readBudgetMs = INBOX_NOTICE_READ_BUDGET_MS, ownedSize, error = null, legacy = false}) {
  if (nowMs >= capMs || nowMs - originMs >= readBudgetMs || error?.[Symbol.for('dalan.admin_timed_out')]) return 'timeout';
  if (legacy || error) return legacy ? 'legacy' : 'error';
  return ownedSize === 0 ? 'empty' : 'read';
}
export async function readInboxPages(receipts,readPage,{budgetMs=3000,concurrency=3,hardCapMs=INBOX_READ_HARD_CAP_MS,originMs}={}) {
  const pages=[];
  for(let i=0;i===0||i<receipts.length;i+=500) pages.push(receipts.slice(i,i+500));
  // originMs is on the performance.now() clock; 0 is the start of this process.
  let deadline=(originMs??performance.now())+hardCapMs, firstAnswered=false, closed=false, timer, settle, deadlineEnded=false;
  const results=new Array(pages.length), abort=new AbortController(), ended=new Promise(resolve=>{settle=resolve;});
  const arm=()=>{
    clearTimeout(timer);
    timer=setTimeout(()=>{
      // Timer granularity must not turn a nearly exhausted read into a silent error.
      if(performance.now()<deadline) { arm(); return; }
      deadlineEnded=true; settle();
    },Math.max(0,Math.ceil(deadline-performance.now())));
  };
  arm();
  let cursor=0;
  Promise.all(Array.from({length:Math.min(concurrency,pages.length)},async()=>{
    while(!closed&&cursor<pages.length) {
      const time=Math.ceil(deadline-performance.now());
      if(time<=0) { deadlineEnded=true; return; }
      const index=cursor++, page=pages[index];
      try {
        const result=await readPage(page.map(x=>({id:x.id,capability:x.token})),time,abort.signal);
        if(!Array.isArray(result?.states)) throw new Error('invalid inbox page');
        const owned=new Set(page.map(x=>x.id)), states=[];
        for(const state of result.states) if(owned.delete(state?.request_id)) states.push(state);
        if(closed) return;
        results[index]={states,missing:owned.size};
        if(!firstAnswered) { firstAnswered=true; deadline=Math.min(deadline,performance.now()+budgetMs); arm(); }
      } catch(error) { if(!closed) results[index]={error}; }
    }
  })).then(settle);
  await ended;
  closed=true; clearTimeout(timer); abort.abort();
  const states=[], failed=[];
  let unresolved=0, resolvedPages=0;
  for(const [index,page] of pages.entries()) {
    const part=results[index];
    if(part?.states) {
      resolvedPages++;
      for(const state of part.states) states.push(state);
      if(!part.missing) continue;
    }
    failed.push(index+1);
    unresolved+=part?.missing??page.length;
  }
  const partial = failed.length ? {partial_read:{failed_pages:failed,unresolved_receipts:unresolved}} : {};
  if (resolvedPages > 0) return {states,...partial};
  if (pages.every((_, index) => results[index]?.error?.http_status === 404)) return {legacy:true,states:[]};
  const error = results.find(part => part?.error && part.error.http_status !== 404)?.error
    ?? Object.assign(new Error(`inbox read timed out: no page answered within ${hardCapMs} ms`),{code:'ETIMEDOUT',...(deadlineEnded?{[Symbol.for('dalan.admin_timed_out')]:true}:{})});
  return {states,...partial,error};
}

// `own` puts the reader's own Dalan command in the fixed advice, and only there: a title or a question is not Dalan's text.
// What an agent wrote with notify_owner, for the CLI: marked as its words, with the two things the owner can do.
export const withAgentWords=message=>({...message,text_is:REPORT_NOTICE,
  next:[`dalan get ${message.message_id}`,`dalan tell --reply ${message.message_id} "..."`]});
// Read the existing owner list route. Paging is opt-in so older bridges and the default
// 20-message display retain their original response shape. Each cursor names a strict suffix.
export async function readAgentMessagePages(readPage,{all=false}={}) {
  const items=[];
  let total=0, cursor=null, legacy=false;
  const seen=new Set();
  try {
    do {
      const route=all?'/agent-messages?page=1'+(cursor?
        '&before_at='+encodeURIComponent(cursor.created_at)+'&before_id='+encodeURIComponent(cursor.message_id):''):'/agent-messages';
      const got=await readPage(route);
      if(!Number.isSafeInteger(got?.total)||got.total<0||!Array.isArray(got.messages))
        throw new Error('invalid agent message page');
      total=got.total;
      items.push(...got.messages.map(withAgentWords));
      if(!all) break;
      if(!Object.hasOwn(got,'next_cursor')) { legacy=true; break; }
      cursor=got.next_cursor;
      if(cursor!==null) {
        if(typeof cursor?.created_at!=='string'||typeof cursor?.message_id!=='string'||!got.messages.length)
          throw new Error('invalid agent message page cursor');
        const key=JSON.stringify([cursor.created_at,cursor.message_id]);
        if(seen.has(key)) throw new Error('agent message page cursor did not advance');
        seen.add(key);
      }
    } while(cursor!==null);
    return all||total||items.length?{agent_messages:{total,items,...(legacy&&total>items.length?{older_bridge:true}:{}),
      ...(all&&!legacy&&total!==items.length?{listing_changed:true}:{})}}:{};
  } catch(error) {
    const note=String(error?.message??error).slice(0,200);
    return {agent_messages:items.length?{total,items,partial_read:note}:{error:note}};
  }
}

function agentMessageLines(found,own,width) {
  if(!found) return [];
  if(found.error) return [terminalSafeLine(`messages from agents could not be read: ${found.error}`)];
  const lines=found.items.map(m=>{
    const wide=`${terminalSafeLine(`message  ${m.message_id}  ${m.worker}  ${m.state}  ${m.written_at}  ${quoted(firstLine(m.text))}`)}  read: ${own(m.next[0])}  answer: ${own(m.next[1])}`;
    if(!width||displayWidth(wide)<=width) return wide;
    // Narrow: the ID, then each of the two commands on a line of its own, then who wrote it and the preview.
    return [...headLines('message',m.message_id,width),`  read: ${own(m.next[0])}`,`  answer: ${own(m.next[1])}`,
      ...wrapWords(terminalSafeLine(`${m.worker}  ${m.state}  ${m.written_at}  ${quoted(firstLine(m.text))}`),width,'    ')].join('\n');
  });
  if(found.partial_read) lines.push(terminalSafeLine(`messages from agents partially read: ${found.partial_read}`));
  else if(found.listing_changed) lines.push(`Unread messages changed while listing; ${found.total} unread at the last page. Run ${own('dalan inbox --all')} again for the latest list.`);
  else if(found.total>found.items.length) lines.push(`and ${found.total-found.items.length} older unread messages from agents (${found.older_bridge?'older bridge; update it to use ':''}${own('dalan inbox --all')})`);
  return lines;
}

// `width` is the terminal's width in columns, for an interactive read. Without it every item keeps its one line, as piped
// text always has. With it, a line that fits keeps that form and a wider item is laid out over a few lines.
export function formatInbox(inbox,own=text=>text,{width}={}) {
  width=Number.isSafeInteger(width)&&width>0?width:undefined;
  const hidden=inbox.hidden_older?`${inbox.older_unread_continuation?'at least ':''}${inbox.hidden_older} older item${inbox.hidden_older===1?'':'s'} hidden (--since all to show)`:'';
  const continuation=inbox.older_unread_continuation?
    `older unread results outside this window, and jobs that this Dalan does not know, were not checked and may exist; run ${own(inbox.older_unread_continuation.next)} to list them (nothing was marked read)`:'';
  const partial=inbox.partial_read?`Inbox partially read: could not check ${inbox.partial_read.unresolved_receipts} receipt(s) on ${inbox.partial_read.failed_pages.length} page(s). Try again for the full inbox.`:'';
  const gaps=(inbox.inbox_gaps??[]).map(g=>terminalSafeLine(`gap  ${g.requestId??'-'}  ${g.reason}  (an item the bridge could not show; it is not lost)`));
  if(inbox.inbox_more) gaps.push('More results wait: run the same command again.');
  if(inbox.inbox_stream_error) gaps.push('Could not read all results: run the same command again.');
  // The line about older results names the same command; one is enough.
  if(inbox.inbox_recent_more&&!continuation) gaps.push(`Older jobs were not checked: ${own('dalan inbox --all --since all')}`);
  // A finished job whose owner check is still open is waiting, not lost: the result shows here when the check settles.
  const byPending=new Map((inbox.verification_pending??[]).map(h=>[h.request_id,h.verification_evidence]));
  const waiting=(inbox.inbox_held??[]).map(h=>terminalSafeLine(`held  ${h.request_id??'-'}  ${byPending.has(h.request_id)?verificationSummary(byPending.get(h.request_id)):h.reason}  (result unavailable until verification settles)`));
  const heldIds=new Set((inbox.inbox_held??[]).map(h=>h.request_id));
  gaps.push(...waiting,...(inbox.verification_pending??[]).filter(h=>!heldIds.has(h.request_id)).map(h=>terminalSafeLine(`checking  ${h.request_id}  ${verificationSummary(h.verification_evidence)}`)));
  // A wake or alert the bridge could not send stays parked with the reason it recorded; the result itself is still listed.
  gaps.push(...(inbox.inbox_parked_effects??[]).map(p=>terminalSafeLine(`parked  ${p.requestId??'-'}  ${p.state}  ${p.reason}  (a ${p.kind} the bridge did not send; the result is not lost)`)));
  if(Number.isSafeInteger(inbox.inbox_parked_more)&&inbox.inbox_parked_more>0) gaps.push(`and ${inbox.inbox_parked_more} more parked`);
  gaps.push(...agentMessageLines(inbox.agent_messages,own,width));
  // The whole computer's number, the same as in `dalan status`; the list below may be a part of it.
  const notRead=notReadWords(inbox.not_read);
  if(notRead) gaps.push(`On this computer: ${notRead} (waiting for the person)${inbox.not_read.items_omitted>0?`; ${inbox.not_read.items_omitted} not shown here. All of them: ${own('dalan status --all --json')}`:''}`);
  // A receipt the bridge no longer recognises (for example after its retention ended) is a stated limit, never an empty inbox.
  const shown=(inbox.unknown??[]).slice(0,UNKNOWN_IDS_SHOWN), more=(inbox.unknown?.length??0)-shown.length;
  const unrecognised=shown.length?`${inbox.unknown.length} receipt${inbox.unknown.length===1?'':'s'} the bridge does not recognise, so ${inbox.unknown.length===1?'its':'their'} work is not listed: ${shown.join(', ')}${more>0?` and ${more} more`:''}`:'';
  if(!inbox.total) return [partial||(gaps.length||unrecognised||inbox.inbox_recent_more?'':'inbox empty'),...gaps,unrecognised,hidden,continuation].filter(Boolean).join('\n');
  const lines=partial?[partial]:[];
  lines.push(...gaps);
  for(const g of inboxGroups) for(const i of inbox.items.filter(x=>x.group===g)) {
    const held=i.wake_held?` [wake held: ${i.wake_held.reason}${i.wake_held.detail&&i.wake_held.detail!==i.wake_held.reason?`, ${i.wake_held.detail}`:''}; it sends when the parent runs again]`:
      i.wake_retired?` [wake not sent: ${i.wake_retired.reason}; the result is unread here]`:'';
    const superseded=i.superseded_by?` [superseded by ${i.superseded_by}; kept as evidence, not sent to the parent]`:'';
    const pickup=i.requester_pickup;
    const pickupFacts=pickup?[pickup.host_start.state==='observed'?'host start observed':'host start unknown',
      pickup.requester_read.state==='observed'?'result read observed':'result read not observed']:[];
    const pickupHint=pickup&&pickup.notification.state!=='not_requested'?[
      pickup.notification.state==='accepted'?'notice accepted':
        pickup.notification.state==='held'?`notice held: ${pickup.notification.reason}`:
          `notice acceptance unknown: ${pickup.notification.reason}`,
      ...pickupFacts,
      'the result is recoverable here',
    ].join('; '):null;
    // The persisted delivery disposition is independent of pickup evidence.
    const uncertain=i.group==='finished_unread'&&i.notice_delivery?.delivery==='unknown';
    const delivered=uncertain?` [${[
      `notice delivery unknown: ${i.notice_delivery.uncertain_reason??'no reason recorded'}`,
      'the result is recoverable here',...pickupFacts,
    ].join('; ')}]`:pickupHint?` [${pickupHint}]`:
      i.group==='finished_unread'&&i.notice_delivered===true?' [notice delivered; result read not observed]':'';
    const verification=i.verification_evidence?` [${verificationSummary(i.verification_evidence)}]`:'';
    // Two facts that stay apart: what Dalan's own checks saw, and the worker's own word that it did not finish.
    const tests=i.completion?.tests, checks=tests?` [Dalan's checks: ${tests==='none'?'none ran':tests}]`:'';
    const partial=i.completion?.partial?` [the worker's summary calls this partial: ${i.completion.partial}]`:'';
    const patchNote=i.completion?.patch_note?` [${i.completion.patch_note}]`:'';
    const moved=i.moved_notice?` [${i.moved_notice}]`:'';
    const why=(i.group==='cancelled_unread'?` (${i.reason??'cancelled'})`:i.group==='question'?` ${i.text_is&&!i.waiting_on_answer?quoted(i.text):i.text}`:i.group==='dot_pickup_stall'?
      ` (ready with a free Dot lane in repeated samples; time between samples unverified${i.alternate_offer?`; also offerable to ${i.alternate_offer}`:''})`:'')+checks+partial+patchNote+delivered+superseded+held+verification+moved;
    const state=g==='running'?`${i.attempts_so_far} attempts so far`:`${i.humanFailed?'failed':i.status}  ${i.updated_at??''}`;
    const detail=`${i.worker?i.worker+'  ':''}${state}${i.title?'  '+i.title:''}${why}`;
    const wide=terminalSafeLine(`${g}  ${i.request_id}  ${detail}  -> ${i.next.map(own).join(' | ')}`);
    if(!width||displayWidth(wide)<=width) { lines.push(wide); continue; }
    // Narrow: what it is and its ID, then each thing to do on its own line, then the rest, wrapped at words.
    lines.push(...headLines(g,i.request_id,width),...i.next.flatMap(entry=>actionLines(entry,own,width)),...wrapWords(terminalSafeLine(detail),width,'    '));
  }
  const counts=`This inbox window: ${inbox.total} item${inbox.total===1?'':'s'}: ${inboxGroups.map(g=>`${inbox.counts[g]} ${g}`).join(', ')}${hidden?`; ${hidden}`:''}${continuation?`; ${continuation}`:''}${unrecognised?`; ${unrecognised}`:''}`;
  if(!width||displayWidth(counts)<=width) lines.push(counts);
  else {
    // Narrow: only the groups that hold something, wrapped; the notes after them each start a line, and a command stays whole.
    lines.push(...wrapWords(`This inbox window: ${inbox.total} item${inbox.total===1?'':'s'}: ${inboxGroups.filter(g=>inbox.counts[g]).map(g=>`${inbox.counts[g]} ${g}`).join(', ')}`,width));
    if(hidden) lines.push(...wrapWords(hidden,width,'  '));
    if(continuation) lines.push(`  ${continuation}`);
    if(unrecognised) lines.push(...wrapWords(unrecognised,width,'  '));
  }
  return lines.join('\n');
}

// A scoped server read names its exact consumer on every returned row.
export function sessionNoticeStates(states,consumer) {
  return isSessionNoticeConsumer(consumer)?states.filter(state=>state?.notice_consumer===consumer&&!state.error):[];
}

// Session-start notices. A notice is local attention, not an owner read: an empty marker file per finished job, made with an
// exclusive create before anything prints, so concurrent session starts announce each job at most once. A job already read is
// no longer unread, so it is never announced. Markers older than the window are removed; their jobs are outside it too.
export const noticeWindowMs=7*86400000;
const noticeGroups=new Set(['finished_unread','cancelled_unread']);
// Which of these ids have no notice marker yet. The startup notice pages past a page whose jobs
// were all announced already instead of re-reading their states; ids outside the marker shape
// claimNotices accepts are never announced, so they do not count as unannounced either.
export function unannouncedNoticeIds(dir,ids) {
  return ids.filter(id=>/^[-\w]{8,128}$/.test(id)&&!fs.existsSync(path.join(dir,id)));
}
export function claimNotices(dir,items,{now=Date.now()}={}) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  for(const name of fs.readdirSync(dir)) {
    const file=path.join(dir,name);
    try { if(fs.lstatSync(file).mtimeMs<now-noticeWindowMs) fs.unlinkSync(file); } catch {}
  }
  const fresh=[];
  for(const item of items) {
    if(!noticeGroups.has(item.group)||!/^[-\w]{8,128}$/.test(item.request_id)) continue;
    try { fs.closeSync(fs.openSync(path.join(dir,item.request_id),'wx',0o600)); fresh.push(item); }
    catch(error) { if(error.code!=='EEXIST') throw error; }
  }
  return fresh;
}
// The session-start notice after a read that succeeded. A read that itself took its whole budget (nowMs - originMs, so
// slow start-up does not count) with nothing new is not silent: the session is told the check was slow and found nothing
// new, in the same voice as the timeout notice. Within budget an empty read stays quiet; a slow read that found jobs
// announces them as usual.
export const INBOX_SLOW_EMPTY_NOTICE='The inbox check was slow and found nothing new. Run `dalan inbox` to see everything.';
export function noticeAfterRead(fresh,{nowMs,originMs=0,readBudgetMs=INBOX_NOTICE_READ_BUDGET_MS}={}) {
  const items=fresh.map(i=>({request_id:i.request_id,status:i.status,title:i.title,updated_at:i.updated_at}));
  if(!fresh.length&&nowMs-originMs>=readBudgetMs) return {notice:INBOX_SLOW_EMPTY_NOTICE,items};
  return {notice:formatNotice(fresh),items};
}
// One line for every job announced at this session start.
export function formatNotice(items,{shown=5}={}) {
  if(!items.length) return null;
  const listed=items.slice(0,shown).map(i=>`${i.request_id}${i.status==='finished'?'':` (${i.status})`} "${i.title.length>60?i.title.slice(0,57)+'...':i.title}"`);
  const more=items.length>shown?`, and ${items.length-shown} more`:'';
  const ended=items.filter(i=>i.group==='cancelled_unread'||i.status==='cancelled'||i.status==='ended').length;
  const finished=items.length-ended;
  const counts=[finished?`${finished} finished job${finished===1?'':'s'}`:'',ended?`${ended} ended job${ended===1?'':'s'}`:''].filter(Boolean).join(' and ');
  const read=finished?(ended?' Read a finished result with dalan_result or dalan get ID;':' Read one with dalan_result or dalan get ID;'):'';
  return terminalSafeLine(`Dalan: ${counts} you have not read: ${listed.join(', ')}${more}.${read}${finished?' list':' List'} all with dalan_inbox or dalan inbox --all.`);
}

const INBOX_TIMEOUT_NOTICE='The inbox could not be read in time. Run `dalan inbox` to try again.';
export async function scanSessionInboxNotice({consumer,noticeDir,readRecentWindow,nativeInboxReceipts,readPage,wallNow=Date.now,monotonicNow=()=>performance.now(),originMs=0,deadlineMs=INBOX_READ_HARD_CAP_MS}) {
  const timeoutNotice=()=>({notice:INBOX_TIMEOUT_NOTICE,items:[],error:'inbox read timed out'});
  if(!consumer) return {notice:null,items:[]};
  try {
    // A bridge that cannot attest this scope must not fall back to an owner-wide notice.
    // Pages are oldest-first: page past jobs already announced (or already read, so never
    // announced) until a page yields a fresh notice or the window is exhausted, so jobs past
    // one page are reached instead of the same first page being re-fetched at every start.
    const producer=consumer.slice(consumer.lastIndexOf(':')+1);
    const observedAt=wallNow(), cutoff=observedAt-noticeWindowMs;
    let native, after=null, offset=0;
    const seenPages=new Set();
    for(;;) {
      const recent=await readRecentWindow(cutoff,deadlineMs,consumer,offset,after);
      if(recent?.timed_out||monotonicNow()>=deadlineMs) return timeoutNotice();
      if(!recent||recent.ids.size===0) return {notice:null,items:[]};
      const next=recent.next_cursor;
      const validNext=next&&typeof next.at==='string'&&typeof next.id==='string'&&recent.ids.has(next.id);
      const pageKey=validNext?JSON.stringify([next.at,next.id]):[...recent.ids].join('\n');
      // Old servers ignoring offsets, or any server repeating a cursor,
      // cannot make the hook spin until timeout.
      if(seenPages.has(pageKey)) return noticeAfterRead([],{nowMs:monotonicNow(),originMs});
      seenPages.add(pageKey);
      const candidates=unannouncedNoticeIds(noticeDir,[...recent.ids]);
      const local=new Map(recent.receipts.map(r=>[r.id,r]));
      const owned=[];
      if(candidates.length) {
        if(candidates.some(id=>!local.has(id))) native??=new Map(nativeInboxReceipts(producer).map(r=>[r.id,r]));
        for(const id of candidates) {
          const receipt=local.get(id)??native?.get(id);
          if(receipt) owned.push(receipt);
        }
      }
      // Even one synchronous walk can run across the cap.
      if(inboxNoticeOutcome({nowMs:monotonicNow(),originMs,ownedSize:owned.length})==='timeout') return timeoutNotice();
      let fresh=[];
      if(owned.length) {
        const read=await readInboxPages(owned,readPage,{originMs,hardCapMs:deadlineMs-originMs});
        if((read.legacy||read.error)&&inboxNoticeOutcome({nowMs:monotonicNow(),originMs,ownedSize:owned.length,error:read.error??null,legacy:read.legacy===true})==='timeout') return timeoutNotice();
        if(read.legacy||read.error) return {notice:null,items:[],error:read.legacy?'bridge predates dalan inbox':String(read.error.message)};
        const items=buildInbox(sessionNoticeStates(read.states,consumer),consumer,{cutoff}).items.filter(i=>noticeGroups.has(i.group));
        if(items.length) fresh=claimNotices(noticeDir,items,{now:observedAt});
      }
      if(fresh.length||!recent.more) return noticeAfterRead(fresh,{nowMs:monotonicNow(),originMs});
      if(validNext) after=next;
      else if(after) return noticeAfterRead([],{nowMs:monotonicNow(),originMs}); // never mix cursor and offset mid-scan
      offset+=recent.ids.size; // older scoped servers may still use offsets
    }
  } catch(error) { return inboxNoticeOutcome({nowMs:monotonicNow(),originMs,ownedSize:1,error})==='timeout'?timeoutNotice():{notice:null,items:[],error:String(error?.message??error)}; }
}
