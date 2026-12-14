// `dalan inbox`: what of mine finished, is unread, or needs an answer. Pure classification of /owner-states rows;
// bin/dot-worker.mjs does the reads. Nothing here, or in the batch read behind it, records an owner read.

import { terminalSafeLine } from './terminal-safe.mjs';
export const inboxGroups=['finished_unread','question','undecided','cancelled_unread','held_wake'];
export const decideWords='accepted|applied|useful_no_change|useful_negative|not_useful';
const firstLine=text=>{ const line=String(text).split('\n').find(l=>l.trim())?.trim()??''; return line.length>100?line.slice(0,97)+'...':line; };

// One owner-states row to an inbox item, or null when the owner has nothing to do for it. A wake held because the parent
// stopped is not owner work: it marks the item the request already has, and only a request with no other item gets its own
// held_wake line, so the owner can see why a result or question did not reach the parent.
export function inboxItem(state) {
  const v=state.inbox;
  if(!v||state.error) return null;
  const item=ownerItem(state,v), held=v.held_wake;
  // Additive JSON: independent observations; null means the owner-state source did not supply that fact.
  const evidence=state.status==='finished'?{
    notice_delivered:typeof v.delivered_t3==='boolean'?v.delivered_t3:null,
    result_consumed:typeof v.consumed==='boolean'?v.consumed:null,
  }:{};
  if(!held) return item?{...item,...evidence}:item;
  const wake_held={kind:held.kind,reason:held.reason,detail:held.detail,since:held.since};
  if(item) return {...item,...evidence,wake_held};
  return {group:'held_wake',request_id:state.request_id,worker:v.target_worker,title:firstLine(v.brief),status:state.status,...evidence,wake_held,updated_at:held.since,next:[`dalan get ${state.request_id}`]};
}
function ownerItem(state,v) {
  const base={request_id:state.request_id,worker:v.target_worker,title:firstLine(v.brief)};
  const failure=v.failure_type?{failure_type:v.failure_type,failure_type_source:v.failure_type_source}:{};
  const get=`dalan get ${state.request_id}`;
  // A known decision already cleared a noticed result; preserve that and the old never-notified unread accounting.
  if(state.status==='finished'&&v.consumed!==true&&!(v.delivered_t3===true&&v.decision!=null)) return {group:'finished_unread',...base,...failure,status:v.outcome==='blocked'?'blocked':'finished',finished_at:v.finished_at,updated_at:v.finished_at,next:[get]};
  // Only observed consumption may advance to a decision prompt. An already known decision does not re-enter review.
  if(state.status==='finished'&&v.consumed===true&&v.decision===null) return {group:'undecided',...base,...failure,status:v.outcome==='blocked'?'blocked':'finished',finished_at:v.finished_at,updated_at:v.finished_at,next:[`dalan decide ${state.request_id} ${decideWords}`]};
  if(state.status==='cancelled'&&!v.read&&!v.cancelled_by_owner) return {group:'cancelled_unread',...base,...failure,...(v.failure_type==='expired'?{expired:true}:{}),status:state.status,reason:v.cancelled_reason,updated_at:v.cancelled_at,next:[get]};
  if(state.status!=='finished'&&state.status!=='cancelled'&&v.unanswered_blocker) {
    const question=/^\s*QUESTION:/im.test(v.unanswered_blocker.text);
    const next=question?[
      `dalan questions ${state.request_id} --json`,
      'If the question has a non-clarification purpose, it is human-only: take the required operator action yourself.',
      `Otherwise, answer the matching open question using its listed question_id: dalan answer ${state.request_id} QUESTION_ID "..." --json`,
      `Only for a legacy progress note, after the lookup shows no matching identified question: dalan note ${state.request_id} "..." --json`,
    ]:[`${get} --json`];
    return {group:'question',...base,status:question?'question':'blocker',text:firstLine(v.unanswered_blocker.text),updated_at:v.unanswered_blocker.at,next};
  }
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
const stale=(item,cutoff)=>cutoff!==null&&item.group!=='question'&&Date.parse(item.updated_at)<cutoff;

// Unread finished results older than the window are counted, not listed. Unanswered questions are always listed.
export function buildInbox(states,scope,{cutoff=null}={}) {
  const all=states.map(inboxItem).filter(Boolean).sort((a,b)=>String(a.updated_at).localeCompare(String(b.updated_at)));
  const items=all.filter(i=>!stale(i,cutoff)), hidden_older=all.length-items.length;
  const delivered_t3=states.filter(s=>!s.error&&s.status==='finished'&&s.inbox&&!s.inbox.consumed&&s.inbox.delivered_t3).length;
  const unknown=states.filter(s=>s.error).map(s=>s.request_id);
  const counts=Object.fromEntries(inboxGroups.map(g=>[g,items.filter(i=>i.group===g).length]));
  return {scope,total:items.length,counts,hidden_older,delivered_t3,items,...(unknown.length?{unknown}:{})};
}


// Keep passive reads bounded without changing wait/mark-read behavior. The
// caller supplies the non-consuming route, not a fallback to a result fetch.
export async function readInboxPages(receipts,readPage,{budgetMs=3000,concurrency=3}={}) {
  const pages=[];
  for(let i=0;i===0||i<receipts.length;i+=500) pages.push(receipts.slice(i,i+500));
  const deadline=performance.now()+budgetMs, results=new Array(pages.length);
  let cursor=0;
  await Promise.all(Array.from({length:Math.min(concurrency,pages.length)},async()=>{
    while(cursor<pages.length) {
      const time=Math.floor(deadline-performance.now());
      if(time<=0) return;
      const index=cursor++, page=pages[index];
      try {
        const result=await readPage(page.map(x=>({id:x.id,capability:x.token})),time);
        if(!Array.isArray(result?.states)) throw new Error('invalid inbox page');
        const owned=new Set(page.map(x=>x.id)), states=[];
        for(const state of result.states) if(owned.delete(state?.request_id)) states.push(state);
        results[index]={states,missing:owned.size};
      } catch(error) { results[index]={error}; }
    }
  }));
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
  const error = results.find(part => part?.error && part.error.http_status !== 404)?.error;
  return {states,...partial,...(error ? {error} : {})};
}

export function formatInbox(inbox) {
  const hidden=inbox.hidden_older?`${inbox.hidden_older} older item${inbox.hidden_older===1?'':'s'} hidden (--since all to show)`:'';
  const partial=inbox.partial_read?`Inbox partially read: could not check ${inbox.partial_read.unresolved_receipts} receipt(s) on ${inbox.partial_read.failed_pages.length} page(s). Try again for the full inbox.`:'';
  if(!inbox.total) return [partial||'inbox empty',hidden].filter(Boolean).join('\n');
  const lines=partial?[partial]:[];
  for(const g of inboxGroups) for(const i of inbox.items.filter(x=>x.group===g)) {
    const held=i.wake_held?` [wake held: ${i.wake_held.reason}${i.wake_held.detail?`, ${i.wake_held.detail}`:''}; it sends when the parent runs again]`:'';
    const delivered=i.group==='finished_unread'&&i.notice_delivered===true?' [notice delivered; result read not observed]':'';
    const why=(i.group==='cancelled_unread'?` (${i.reason??'cancelled'})`:i.group==='question'?` ${i.text}`:'')+delivered+held;
    lines.push(terminalSafeLine(`${g}  ${i.request_id}  ${i.worker}  ${i.status}  ${i.updated_at??''}  ${i.title}${why}  -> ${i.next.join(' | ')}`));
  }
  lines.push(`${inbox.total} item${inbox.total===1?'':'s'}: ${inboxGroups.map(g=>`${inbox.counts[g]} ${g}`).join(', ')}${hidden?`; ${hidden}`:''}`);
  return lines.join('\n');
}
