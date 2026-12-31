import { localAlertEvent } from './diagnostic-events.mjs';
// An alert is not delivered until the one approved transport returns a receipt.
import { createHash } from 'node:crypto';
import { waitIsOverSql } from './destinations/preparation-wait.mjs';
import { unseenView, statusUnseenCounts } from './owner-unseen.mjs';
import { agentMessages, agentReceipt, deliveryText, noteEvent } from './agent-messages.mjs';
import { placeKey } from './agent-calls.mjs';

const prefix='attention:receipt:';
const digest=text=>createHash('sha256').update(text).digest('hex');
const noReceipt=(message,notifyReason='not_accepted')=>Object.assign(new Error(message),{notifyOutcome:'not_accepted',notifyReason});
const DELIVERY_PAUSED='delivery_paused';
const retryable=new Set(['no_owner_thread','t3_unavailable','not_accepted']);


const routeBinding=threadId=>typeof threadId==='string'&&threadId.length>0
  ?digest('attention:t3-route:v1\0'+threadId):null;
const isAmbiguous=item=>item?.state==='logged'||item?.state==='unresolved'&&item.reason==='send_unconfirmed';

/** Owner-facing advice from local receipt evidence only. It never reconciles or retries a send. */
function attentionRecovery(threadId,available,items,stuck) {
  const readQueue=state=>({state,next_step:'read_queue'});
  if(!threadId) return readQueue('no_route');
  if(available===false) return readQueue('inactive_route');
  const binding=routeBinding(threadId);
  if(available!==true||!binding) return readQueue('unknown');
  const current=item=>item?.route_binding===binding;
  // A later accepted alert cannot settle a separate unresolved alert on the same destination.
  const pending=items.find(item=>current(item)&&isAmbiguous(item));
  if(pending) {
    // Only repeat a bounded local reference already visible in the displayed receipt.
    const ref=pending.condition;
    if(typeof ref==='string'&&ref.length<=128&&/^[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*$/.test(ref)&&!ref.includes(threadId))
      return {state:'ambiguous_send',next_step:'reconcile_send',reference:ref};
    return readQueue('ambiguous_send');
  }
  // Precisely matched unresolved evidence outside the displayed window has no public reference.
  if(current(stuck)&&isAmbiguous(stuck)) return readQueue('ambiguous_send');
  const latest=items[0];
  if(!current(latest)) return readQueue('unknown');
  if(latest.state==='accepted'||latest.state==='written') return readQueue('reader_unverified');
  if(latest.state==='unresolved'&&retryable.has(latest.reason)) return readQueue('definite_non_send');
  return readQueue('unknown');
}
const publicReceipt=item=>{
  if(!item||typeof item!=='object'||Array.isArray(item)) return item;
  const {route_binding,...legacy}=item;
  return legacy;
};
// Receipts live in the one W2 action ledger (w2_effects, kind 'attention'); nothing is written to bridge_state any more.
export const ATTENTION_OWNER='owner';
export const attentionRoute=threadId=>'t3:'+threadId;
/** Worker notes (notify_owner) draw on their own binding, so a chatty worker cannot use up the bridge's own alert budget.
 *  v3 is silent on worker notes; the default is 6 deliveries for each agent in 24 h. */
export const workerNotesRoute=threadId=>'t3-notes:'+threadId;
/** v3-silent default (named): identical keyless worker text is one note inside this window, then a new note. */
export const NOTE_DEDUPE_WINDOW_MS=10*60*1000;
/** When the places for all agents together are used up, a held message is tried again after this long. */
const NOTE_HELD_RETRY_MS=60*60*1000;
/** Alerts of one kind to one thread: the first goes out at once, those of the next ten minutes go out together. */
export const ALERT_GROUP_WINDOW_MS=10*60*1000;
const ALERT_GROUP_NAMES=20;
/** How long a sent group still answers for its members, so that an alert raised in every pass stays one alert. */
const ALERT_GROUP_KEEP_MS=30*24*60*60*1000;
// Bound index/pointer housekeeping separately from the actual group delivery pass.
const ALERT_GROUP_SWEEP_ROWS=128;
/** Opt-in: an owner thread in limits.json is the owner's choice to receive attention there. Anything else stays disabled (default zero).
 *  `notesThreadId` is where the messages of agents go; the owner may choose another thread for them, or none. */
export function bindOwnerAttention(db,effects,threadId,owner=ATTENTION_OWNER,notesThreadId=threadId) {
  if(!db.isTransaction) {
    db.exec('BEGIN IMMEDIATE');
    try { const result=bindOwnerAttention(db,effects,threadId,owner,notesThreadId);db.exec('COMMIT');return result; }
    catch(error) { if(db.isTransaction)db.exec('ROLLBACK');throw error; }
  }
  const route=threadId?attentionRoute(threadId):null, notes=notesThreadId?workerNotesRoute(notesThreadId):null;
  // A changed or removed owner thread disables every other attention route, so a stale route never sends.
  for(const b of db.prepare("SELECT route FROM w2_bindings WHERE owner_ref=? AND kind='attention' AND enabled=1").all(owner))
    if(b.route!==route&&b.route!==notes) effects.bind({owner,kind:'attention',route:b.route,enabled:false,maxUnitCost:0});
  const notesBinding=notes?effects.bind({owner,kind:'attention',route:notes,enabled:true,maxUnitCost:0}):null;
  const alertBinding=route?effects.bind({owner,kind:'attention',route,enabled:true,maxUnitCost:0}):null;
  effects.selectAttentionRoute(owner,'worker_note',notesBinding);
  effects.selectAttentionRoute(owner,'alert',alertBinding);
  return alertBinding;
}
const EVENT_ID=/^[A-Za-z0-9_.:@%-]{1,256}$/;
export const attentionEventId=key=>EVENT_ID.test(key)?key:'h:'+digest(key);
export const LEGACY_ATTENTION_ROUTE='legacy:t3-attention';
/** W2a-53: fold legacy bridge_state receipts into the ledger by their stable condition keys. Idempotent. Anything not proven
 *  accepted becomes `uncertain` (a logged alert is never assumed sent, and nothing is resent); only a definite non-send is a rejection. */
export function backfillAttentionReceipts(db,now=Date.now(),owner=ATTENTION_OWNER) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='bridge_state'").get()) return 0;
  const rows=db.prepare("SELECT key,value FROM bridge_state WHERE key GLOB 'attention:receipt:*'").all();
  if(!rows.length) return 0;
  const bindingId='bind_'+digest(JSON.stringify([owner,'attention',LEGACY_ATTENTION_ROUTE])).slice(0,32);
  db.prepare("INSERT OR IGNORE INTO w2_bindings VALUES(?,?,'attention',?,1,0,0,?,?)").run(bindingId,owner,LEGACY_ATTENTION_ROUTE,now,now);
  const insert=db.prepare(`INSERT OR IGNORE INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,
    body_digest,root_ref,caller,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms) VALUES(?,?,'',0,?,'attention',?,1,?,?,'receiver',0,?,?,?,?,?,?)`);
  let added=0;
  for(const {key,value} of rows) {
    let entry; try { entry=JSON.parse(value); } catch { continue; }
    if(typeof entry?.condition!=='string') continue;
    const eventId=attentionEventId(entry.condition);
    const state=entry.state==='accepted'||entry.state==='written'?'host_accepted'
      :entry.state==='unresolved'&&retryable.has(entry.reason)?'rejected_before_accept':'uncertain';
    const reason=state==='host_accepted'?entry.state:state==='uncertain'?(entry.state==='logged'?'legacy_logged_unconfirmed':'send_unconfirmed'):entry.reason;
    const at=Number.isFinite(Date.parse(entry.at))?Date.parse(entry.at):now;
    added+=insert.run('eff_'+digest(JSON.stringify(['legacy-attention',key])).slice(0,32),owner,eventId,bindingId,
      digest(eventId),'condition:'+eventId,state,reason,at,at,at,at).changes;
  }
  return added;
}
const iso=ms=>new Date(ms).toISOString();
const itemOf=row=>{
  const thread=row.route.startsWith('t3:')?row.route.slice(3):null;
  const base={condition:row.event_id,at:iso(row.updated_ms),reason:null,...(thread?{route_binding:routeBinding(thread)}:{})};
  switch(row.state) {
    case 'host_accepted': case 'turn_started': case 'used': return {...base,state:row.reason==='written'?'written':'accepted'};
    case 'rejected_before_accept': return {...base,state:'unresolved',reason:'not_accepted'};
    case 'suppressed': case 'held': return {...base,state:'suppressed',reason:row.reason};
    default: return {...base,state:'unresolved',reason:'send_unconfirmed'};
  }
};
// `statusRead(key,compute)` is Store.cachedStatusRead on the bridge: the unseen counts scan finished jobs, so /status computes them at
// most once per status window and says when (unseen.computed_at). Left out, the counts are exact as of now.
const exactRead=(key,compute)=>{ const at=Date.now(); return {at,value:compute(at),computed_at:new Date(at).toISOString()}; };
// The two stored records of a group of alerts. One of another shape was damaged from outside; every reader asks here first.
const isText=v=>typeof v==='string';
const isGroup=g=>[g?.eventId,g?.route,g?.kind].every(isText)&&Number.isFinite(g.due)&&Array.isArray(g.members)
  &&g.members.every(m=>isText(m?.index)&&(g.closed===true||isText(m.line)))&&(g.selected===undefined||Array.isArray(g.selected)&&g.selected.every(isText));
const isMember=m=>isText(m?.group)&&(m.sent===undefined||isText(m.sent));
const readableGroup=value=>{try{const group=JSON.parse(value);return isGroup(group)?group:null;}catch{return null;}};

// The newest alerts, and the newest one that did not arrive. `over` says in SQL which alerts are about a wait that is over.
export const ALERT_ROWS_SQL=over=>`SELECT e.event_id,e.state,e.reason,e.updated_ms,b.route,${over} over FROM w2_effects e JOIN w2_bindings b ON b.binding_id=e.binding_id
  WHERE e.action_kind='attention' ORDER BY e.updated_ms DESC,e.effect_key LIMIT 20`;
export const STUCK_ALERT_SQL=over=>`SELECT e.event_id,e.state,e.reason,e.updated_ms,b.route FROM w2_effects e JOIN w2_bindings b ON b.binding_id=e.binding_id
  WHERE e.action_kind='attention' AND e.state IN ('reserved','sending','uncertain','rejected_before_accept')
    AND NOT (e.state='rejected_before_accept' AND (e.event_id GLOB 'notify:*:batch-*' OR e.event_id GLOB 'unread:*')) AND NOT ${over}
  ORDER BY e.updated_ms DESC,e.effect_key LIMIT 1`;
export function attentionStatus(db,threadId,available=true,effects=null,statusRead=exactRead) {
  // Without the tables of messages and follow-ups nothing can prove that a wait is over, and the alert stays.
  const read=(ask,none)=>{ for(const over of [waitIsOverSql('e.event_id'),'0']) try { return ask(over); } catch { /* the next, then none */ } return none; };
  const rows=read(over=>db?.prepare(ALERT_ROWS_SQL(over)).all(),[])??[];
  const items=rows.map(itemOf);
  // An alert whose wait is over stays in the list, but asks for nothing any more.
  const open=items.filter((_,i)=>!rows[i].over);
  // A group of agent messages that did not arrive is no refused alert: each message itself says that it still waits. The message about
  // unread results is made anew at the next try, under another name.
  const waitingNote=row=>row.state==='rejected_before_accept'&&/^(?:notify:.*:batch-|unread:)/s.test(row.event_id);
  const stuckRow=read(over=>db?.prepare(STUCK_ALERT_SQL(over)).get());
  const stuck=stuckRow&&itemOf(stuckRow);
  // Suppression is visible in items and counters; it never reads as a failed or delivered send.
  const statusItem=stuck??items.find((item,i)=>!rows[i].over&&item.state!=='suppressed'&&!waitingNote(rows[i]));
  // A group is charged once in the effect ledger. Its member receipts are displayed separately,
  // so suppressing or acknowledging the group cannot fabricate individual sends or multiply the day debit.
  let grouped=[];
  if(threadId)try {
    const binding=db.prepare("SELECT binding_id,generation FROM w2_bindings WHERE owner_ref=? AND kind='attention' AND route=? AND enabled=1").get(ATTENTION_OWNER,attentionRoute(threadId));
    if(binding){
      const route=digest(JSON.stringify([ATTENTION_OWNER,binding.binding_id,binding.generation]));
      const groups=db.prepare('SELECT value FROM bridge_state WHERE key GLOB ? ORDER BY key DESC LIMIT 20').all(`attention:group-window:${route}:*`);
      for(const {value} of groups){
        const group=readableGroup(value);if(!group)continue;
        const effect=db.prepare("SELECT state,reason,updated_ms FROM w2_effects WHERE owner_ref=? AND request_id='' AND event_id=? AND action_kind='attention' ORDER BY revision DESC LIMIT 1").get(ATTENTION_OWNER,group.eventId);
        for(const member of group.members){
          const selected=!!group.selected?.includes(member.index), delivered=selected&&['host_accepted','turn_started','used'].includes(effect?.state);
          grouped.push({condition:member.eid,group:group.eventId,at:iso(effect?.updated_ms??member.at),
            state:delivered?'accepted':['suppressed','held'].includes(effect?.state)?'suppressed':selected&&['reserved','sending','uncertain'].includes(effect?.state)?'unresolved':'collected',
            reason:delivered?'collected_message':effect?.reason??null});
          if(grouped.length>=50)break;
        }
        if(grouped.length>=50)break;
      }
    }
  }catch {grouped=[];}
  const suppressed=items.filter(item=>item.state==='suppressed').map(({condition,reason,at})=>({condition,reason,at}));
  // Counters only: the owner thread id and route stay out of status.
  const raw=effects?.status?.(ATTENTION_OWNER,Date.now())?.attention;
  const bindingKind=route=>route.startsWith('t3-notes:')?'worker_notes':route.startsWith('t3:')?'bridge_alerts':
    route===LEGACY_ATTENTION_ROUTE?'legacy':'other';
  const budget=raw?{owner_24h:raw.owner_24h,binding_limit_24h:raw.binding_limit_24h,chain_limit_24h:raw.chain_limit_24h,
    caps_source:raw.caps_source,routine_binding_limit_24h:raw.routine_binding_limit_24h,routine_owner_limit_24h:raw.routine_owner_limit_24h,
    // Older effects producers used 'interrupts' for the same host-acceptance evidence.
    accepted_alerts_24h:raw.accepted_alerts_24h??raw.interrupts_24h??null,cap_suppressed_24h:raw.cap_suppressed_24h??null,
    bindings:raw.bindings.map(({route,accepted_alerts_24h,cap_suppressed_24h,...rest})=>({
      binding:digest(route).slice(0,12),kind:bindingKind(route),...rest,
      accepted_alerts_24h:accepted_alerts_24h??null,cap_suppressed_24h:cap_suppressed_24h??null,
    }))}:null;
  // Messages of agents that wait for their hour, with the number that holds them and who set it.
  let heldMessages=0;
  try { heldMessages=db.prepare(`SELECT count(*) n FROM (SELECT 1 FROM agent_messages WHERE worker>'' AND read_at IS NULL AND state<>'delivered' AND state='held' LIMIT 1000)`).get().n; } catch { heldMessages=0; }
  const agentMessagesView=raw?.agent_messages_24h?{at_once_24h:raw.agent_messages_24h.value,set_by:raw.agent_messages_24h.set_by,why:raw.agent_messages_24h.why,held:heldMessages}:null;
  let unreadReminderStale;
  try {
    // At most one such message a day, found by the start of its key and not by reading every message.
    const told=db.prepare("SELECT state,updated_ms FROM w2_effects WHERE owner_ref=? AND request_id='' AND event_id>='unread:' AND event_id<'unread;' AND +action_kind='attention'").all(ATTENTION_OWNER);
    const heard=Math.max(-1,...told.filter(row=>['host_accepted','turn_started','used'].includes(row.state)).map(row=>row.updated_ms));
    const refused=told.filter(row=>row.state==='rejected_before_accept'&&row.updated_ms>heard).map(row=>row.updated_ms), since=refused.length?Math.min(...refused):null;
    if(since!==null&&Date.now()-since>=2*24*60*60_000) unreadReminderStale={since:iso(since)};
  } catch { /* without the ledger there is no evidence of a refused reminder */ }
  const channel=threadId?'t3':'none';
  return {channel,state:!threadId||!available?'unresolved':statusItem?.state??'ready',
    reason:!threadId?'no_owner_thread':!available?'t3_unavailable':statusItem?.reason??null,
    ...(unreadReminderStale?{unread_reminder_stale:unreadReminderStale}:{}),
    items:items.map(publicReceipt),...(grouped.length?{grouped}:{}),suppressed,budget,...(agentMessagesView?{agent_messages:agentMessagesView}:{}),recovery:attentionRecovery(threadId,available,open,stuck),
    unseen:(read=>({...unseenView(read.value,Date.now(),{channel,suppressed:suppressed.length}),computed_at:read.computed_at}))(
      statusUnseenCounts(db,statusRead))};
}

/**
 * `effects` is the Store's W2 action ledger (store.w2Effects); `transact` is the Store transaction wrapper, because reserve()
 * must run in one. A send is reserved, marked `sending` before the T3 call, then settled from the T3 outcome. An unconfirmed
 * send stays `uncertain` and is never retried. With no enabled attention binding nothing is sent (default zero).
 */
export function ownerAttention({db,threadId,notesThreadId:firstNotesThread=threadId,admit=()=>{},where=()=>({state:'waiting',reason:null}),notesShut=()=>null,lookAt=async()=>{},send,available=()=>true,paused=()=>false,log,sanitize,stamp,effects,transact=fn=>fn(),owner=ATTENTION_OWNER,statusRead=exactRead}) {
  if(!effects) throw new Error('owner attention requires the W2 action ledger');
  // The T3 thread for the messages of agents. The owner may choose another one, or another client, while Dalan runs.
  let notesThreadId=firstNotesThread;
  const chooseNotesThread=id=>{ if(id===notesThreadId) return; bindOwnerAttention(db,effects,threadId,owner,id); notesThreadId=id; };
  const status=()=>attentionStatus(db,threadId,available(),effects,statusRead);
  async function sendToOwner(message,id) {
    if(!id) throw noReceipt('no owner thread configured','no_owner_thread');
    if(!available()) throw noReceipt('owner thread transport unavailable','t3_unavailable');
    // This is the last synchronous boundary before the transport accepts work.
    if(paused()) throw noReceipt('owner notification not sent while delivery is paused',DELIVERY_PAUSED);
    const receipt=await send({threadId:id,message,mode:'queue'});
    if(!receipt||typeof receipt!=='object'||Array.isArray(receipt)) throw new Error('owner thread returned no acceptance receipt');
    const state=receipt.state??receipt.status;
    if(['not_accepted','refused','denied','rejected'].includes(state)||receipt.off===true)
      throw noReceipt('owner thread refused the send');
    if(receipt.ok===false||receipt.error||['failed','unresolved','uncertain'].includes(state))
      throw new Error('owner thread returned no acceptance receipt');
    if(receipt.written===true||state==='written') return 'written';
    if(receipt.accepted===true||state==='accepted'||state==='queued') return 'accepted';
    throw new Error('owner thread returned no acceptance receipt');
  }
  const accepted=new Set(['host_accepted','turn_started','used']);
  const unresolved=new Set(['reserved','sending','uncertain']);
  // One effect: reserve (Store transaction) -> sending (durable, before the call) -> settle from the outcome.
  // Returns {ok,disposition}. Never sends twice for one key: any existing row other than a fresh reservation means no send here.
  async function effect(eventId,body,route=attentionRoute(threadId),requestId='',routine=false,deadline=false,prepareGroup=null,destination=threadId) {
    const eid=attentionEventId(eventId);
    const reservation=transact(()=>{
      // A definite non-send (rejected_before_accept) may be tried again as the next revision of the same occurrence; any other
      // existing row, uncertain included, is replayed and never sent again.
      const last=db.prepare("SELECT revision,state,reason FROM w2_effects WHERE owner_ref=? AND request_id=? AND event_id=? AND action_kind='attention' ORDER BY revision DESC LIMIT 1").get(owner,requestId,eid);
      // Already delivered, on this route or on a legacy one: final. Report it done so the caller stops raising it.
      if(last&&accepted.has(last.state)) return {state:last.state,replayed:true};
      // A send that began, or may have arrived, is the answer on every route: a changed route or binding must not read as "never sent".
      if(last&&['sending','uncertain'].includes(last.state)) return {state:last.state,replayed:true};
      // Worker notes reach this shared gate after the notification ledger yields. An idle pause spends no attention reservation.
      if(paused()) {
        // Pause proves nothing about an earlier frame. Keep the existing occurrence
        // unresolved so recovery cannot make a new key for the same notice.
        if(last&&unresolved.has(last.state)) return {state:last.state,replayed:true};
        return {state:DELIVERY_PAUSED};
      }
      // A cap-suppressed alert never reached the host: the ledger re-raises it as the next revision once the cap has room.
      const again=last&&(last.state==='rejected_before_accept'||(last.state==='suppressed'&&String(last.reason).startsWith('suppressed:attention_cap')));
      const revision=last?(again?last.revision+1:last.revision):0;
      const group=prepareGroup?.();
      if(prepareGroup&&!group)return {state:'group_empty'};
      if(group)body=group.body;
      const reserved=effects.reserve({owner,requestId,revision,eventId:eid,kind:'attention',
        route,caller:'receiver',bodyDigest:digest(eid),cost:0,routine,deadline});
      if(group&&reserved.state==='reserved'&&!reserved.replayed)group.record();
      return reserved;
    });
    if(reservation.replayed) return {ok:accepted.has(reservation.state),disposition:reservation.state};
    if(reservation.state===DELIVERY_PAUSED) return {ok:false,disposition:DELIVERY_PAUSED};
    if(reservation.state!=='reserved') return {ok:false,disposition:`${reservation.state}:${reservation.reason??''}`};
    const key=reservation.effectKey;
    const started=effects.startSending(key,{reportAttempt:true});
    if(!started.ok||!Number.isSafeInteger(started.attempt)||started.attempt<1) return {ok:false,disposition:'not_sending'};
    const commit=(state,reason)=>effects.transition(key,'sending',state,reason,{attempt:started.attempt});
    // A missed CAS is not a receipt. In particular, late transport evidence
    // is not the separate readback required to resolve an uncertain effect.
    const lost=()=>({ok:false,disposition:effects.get(key)?.state==='uncertain'?'uncertain':'conflict'});
    let outcome;
    try {
      outcome=await sendToOwner(body,destination);
    } catch(error) {
      if(error?.notifyOutcome==='not_accepted') {
        if(!commit('rejected_before_accept',error.notifyReason??'not_accepted')) return lost();
        return {ok:false,disposition:error.notifyReason===DELIVERY_PAUSED?DELIVERY_PAUSED:'rejected_before_accept',notAccepted:true};
      }
      if(!commit('uncertain','send_unconfirmed')) return lost();
      return {ok:false,disposition:'uncertain',error};
    }
    if(!commit('host_accepted',outcome)) return lost();
    return {ok:true,disposition:'host_accepted'};
  }
  // Group only explicit owner-alert occurrences, not requester messages, existing digest pages or worker notes.
  // The state lives in existing durable bridge_state records; the transport/quiet-hours and all daily caps remain in effect().
  // Every read of a group or of a member's record goes through readState, so one of another shape is as unreadable as broken JSON.
  // Only a closed group is without the words of its members.
  const shapes=[['attention:group-window:',isGroup],['attention:group-index:',isMember]];
  const readState=key=>{
    const value=db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key)?.value;
    if(!value)return null;
    const record=JSON.parse(value), shape=shapes.find(([prefix])=>key.startsWith(prefix))?.[1];
    if(shape&&!shape(record))throw new Error('an alert group record has another shape');
    return record;
  };
  // An unreadable record counts as absent where one alert is decided: that alert joins its group again or goes alone. A group that
  // was sent is named in both records (`selected` in its own, `sent` in each member's), so one damaged record repeats nothing.
  const readable=key=>{try{return readState(key);}catch{return null;}};
  const saveState=(key,value)=>db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(value));
  const dropState=key=>db.prepare('DELETE FROM bridge_state WHERE key=?').run(key);
  const latest=eventId=>db.prepare(`SELECT effect_key,state,updated_ms FROM w2_effects WHERE owner_ref=? AND request_id=''
    AND event_id=? AND action_kind='attention' ORDER BY revision DESC LIMIT 1`).get(owner,eventId);
  // effect() starts a reservation in the same step or never, so a row found `reserved` later proves that no send began.
  const unknown=new Set(['sending','uncertain']);
  const neverBegan=row=>row?.state==='reserved'||row?.state==='retired';
  const retire=row=>{if(row.state==='reserved')effects.transition(row.effect_key,'reserved','retired','never_started');};
  const routeKey=()=>{
    const b=db.prepare("SELECT binding_id,generation FROM w2_bindings WHERE owner_ref=? AND kind='attention' AND route=? AND enabled=1").get(owner,attentionRoute(threadId));
    return b?digest(JSON.stringify([owner,b.binding_id,b.generation])):null;
  };
  const memberIndex=eventId=>'attention:group-index:'+digest(JSON.stringify([owner,eventId]));
  const settled=eventId=>{const row=latest(eventId);return Boolean(row)&&(accepted.has(row.state)||unknown.has(row.state));};
  const memberOf=index=>{
    const own=readable(index);
    if(own||!db.prepare('SELECT 1 FROM bridge_state WHERE key=?').get(index))return own;
    for(const {key} of db.prepare("SELECT key FROM bridge_state WHERE key GLOB 'attention:group-window:*'").all()){
      const group=readable(key);
      if(group?.selected?.includes(index)&&settled(group.eventId))return {group:key,route:group.route,sent:group.eventId};
    }
    return null;
  };
  let seen=null;
  function beginGroupPass(){seen=new Set();}
  async function groupedAlert(fields,eventId,{groupKind,routine}) {
    const eid=attentionEventId(eventId), index=memberIndex(eid), route=routeKey();
    const alone=()=>effect(eventId,`${fields.title}\n${fields.message}`,attentionRoute(threadId),'',routine);
    if(!route) return alone();
    seen?.add(index);
    const decision=transact(()=>{
      const prior=memberOf(index);
      if(prior){
        const group=readable(prior.group), eventId=group?group.eventId:prior.sent, result=eventId&&latest(eventId);
        const selected=group?group.selected?.includes(index):true;
        if(result&&accepted.has(result.state)){
          if(selected)return {ok:true,disposition:'host_accepted'};
          dropState(index);return null;
        }
        if(result&&unknown.has(result.state)){
          if(selected)return {ok:false,disposition:'uncertain'};
          dropState(index);return null;
        }
        if(!group){dropState(index);return null;}
        if(!group.closed&&prior.route===route)return {ok:false,disposition:'collected'};
        // Collected for an owner thread that is not the present one, and never sent: it starts again here, and the old group forgets it.
        if(neverBegan(result))retire(result);
        if(!group.closed){group.members=group.members.filter(m=>m.index!==index);saveState(prior.group,group);}
        dropState(index);
      }
      // A direct earlier occurrence keeps its original ledger identity, even if another window has begun.
      if(latest(eid)||seen===null)return null;
      const now=Date.parse(stamp()), prefix=`attention:group-window:${route}:${digest(groupKind)}:`, pointer='attention:group-current:'+prefix;
      let key=readable(pointer), group=key&&readable(key);
      if(!group||group.closed||now>=group.due){
        key=`attention:group-window:${route}:${String(now).padStart(13,'0')}:${digest(JSON.stringify([groupKind,eid]))}`;
        group={eventId:'alert:group:'+digest(key),route,kind:groupKind,due:now+ALERT_GROUP_WINDOW_MS,first:eid,members:[],selected:[]};
        saveState(key,group);saveState(pointer,key);return null;
      }
      if(group.first===eid)return null;
      const member={index,eid,at:now,line:fields.message.replace(/\s+/g,' ').trim(),routine};
      group.members=[...group.members.filter(m=>m.index!==index),member];saveState(key,group);saveState(index,{group:key,route});
      return {ok:false,disposition:'collected'};
    });
    return decision??alone();
  }
  const closeGroup=(key,group)=>transact(()=>{group.closed=true;group.members=group.members.map(({line,...receipt})=>receipt);saveState(key,group);});
  // Where the next clean-up pass goes on. In memory only: it decides nothing, and a stored copy would count as a fact that a backup lacks.
  // After a restart the pass begins at the front again.
  const sweepFrom={index:'',current:''};
  function sweepGroupRecords(kind,visit) {
    const rows=db.prepare('SELECT key,value FROM bridge_state WHERE key GLOB ? AND key>? ORDER BY key LIMIT ?')
      .all('attention:group-'+kind+':*',sweepFrom[kind],ALERT_GROUP_SWEEP_ROWS);
    for(const {key,value} of rows) {
      let record;
      try {record=JSON.parse(value);} catch {continue;}
      visit(key,record);
    }
    sweepFrom[kind]=rows.length===ALERT_GROUP_SWEEP_ROWS?rows.at(-1).key:'';
  }
  async function flushGroups(){
    const route=routeKey(), observed=seen;seen=null;
    if(!route||!observed||!available()||paused())return;
    const now=Date.parse(stamp());
    // One group that cannot be read or sent must not hold back the others. Its error is reported when they are through.
    const failed=[],refs=new Map();
    const windows=db.prepare("SELECT key FROM bridge_state WHERE key GLOB 'attention:group-window:*' ORDER BY key").all();
    let allReadable=true;
    for(const {key} of windows){
      const group=readable(key);
      if(!group){allReadable=false;continue;}
      for(const index of new Set([...group.members.map(m=>m.index),...(group.selected??[])])){
        const keys=refs.get(index)??new Set();keys.add(key);refs.set(index,keys);
      }
    }
    for(const {key} of windows){
      try{await flushGroup(key,route,observed,now,refs,allReadable);}catch(error){failed.push(error);}
    }
    // Sweep once after the group pass, in a transaction. A surviving member's
    // sent event and the ledger's last transition are sufficient proof for
    // an orphan only when the send is confirmed and its quiet time elapsed.
    transact(()=>{
      const exists=db.prepare('SELECT 1 FROM bridge_state WHERE key=?');
      sweepGroupRecords('index',(key,member)=>{
        if(member&&typeof member.group==='string'&&!exists.get(member.group)&&typeof member.sent==='string'){
          const row=latest(member.sent);
          if(accepted.has(row?.state)&&now-row.updated_ms>ALERT_GROUP_KEEP_MS)dropState(key);
        }
      });
      sweepGroupRecords('current',(key,group)=>{
        if(typeof group==='string'&&!exists.get(group))dropState(key);
      });
    });
    if(failed.length)throw failed[0];
  }
  async function flushGroup(key,route,observed,now,refs,allReadable){
    let group;
    // Reported once, then gone: a member that was sent with it still knows that send, and any other goes alone.
    try{group=readState(key);}catch(error){dropState(key);throw error;}
    if(!group)return;
    // A group of an earlier owner thread is never sent any more, so it goes after the same time, closed or not.
    const last=latest(group.eventId);
    const keepFrom=Math.max(group.due,accepted.has(last?.state)?last.updated_ms:group.due);
    if((group.closed||group.route!==route)&&now-keepFrom>ALERT_GROUP_KEEP_MS&&!unknown.has(last?.state)) {
      const pointer=`attention:group-current:attention:group-window:${group.route}:${digest(group.kind)}:`;
      transact(()=>{
        for(const m of group.members){
          const member=readable(m.index);
          if(member?.group===key)dropState(m.index);
          // A malformed index can be removed in the same transaction only
          // when this readable, expiring group was its sole known reference.
          // A concurrent reassignment must have replaced the malformed value.
          else if(!member&&allReadable&&refs.get(m.index)?.size===1&&refs.get(m.index).has(key))dropState(m.index);
          refs.get(m.index)?.delete(key);
        }
        if(readable(pointer)===key)dropState(pointer);
        dropState(key);
      });return;
    }
    if(group.route!==route||group.closed||group.due>now)return;
    const prior=latest(group.eventId);
    // Stopped between reserving and sending: close that row for good and send the group under a new identity.
    if(neverBegan(prior))transact(()=>{
      retire(prior);group.tries=(group.tries??0)+1;group.eventId='alert:group:'+digest(JSON.stringify([key,group.tries]));group.selected=[];saveState(key,group);
    });
    else if(prior&&(accepted.has(prior.state)||unknown.has(prior.state))){closeGroup(key,group);return;}
    // A complete alert pass re-raises each still-active unsent occurrence. Unlike a lost send, an unsent stale member can be discarded.
    // A member whose own record no longer names this group went alone or into another one.
    const mine=m=>readable(m.index)?.group===key;
    const current=group.members.filter(m=>observed.has(m.index)&&mine(m));
    const stale=group.members.filter(m=>!current.includes(m));
    if(stale.length)transact(()=>{for(const m of stale)if(mine(m))dropState(m.index);group.members=current;saveState(key,group);});
    if(!current.length){transact(()=>{group.closed=true;saveState(key,group);});return;}
    const sent=await effect(group.eventId,'',attentionRoute(threadId),'',current.every(m=>m.routine),false,()=>{
      if(routeKey()!==route)return null;
      const listed=current.slice(0,ALERT_GROUP_NAMES).map(m=>m.line), more=current.length-listed.length;
      if(more)listed.push(`and ${more} more`);
      const body=sanitize('Dalan attention',`${group.kind}: ${current.length} more ${current.length===1?'alert':'alerts'}\n${listed.join('\n')}`);
      return {body:`${body.title}\n${body.message}`,record:()=>{
        group.selected=current.map(m=>m.index);saveState(key,group);
        for(const m of current)saveState(m.index,{group:key,route,sent:group.eventId});
      }};
    });
    if(sent.ok||unknown.has(sent.disposition))closeGroup(key,group);
  }
  // Same send as alert(), but reports the ledger's disposition so a caller can tell a definite non-send from an unconfirmed one.
  /** `requestId` names the job an alert is about, so the Store's chain root applies and the per-chain cap (2) can bind.
   *  `routine` marks an alert that repeats by itself while the owner needs to do nothing new: it leaves places for real faults.
   *  `deadline` marks a missed deadline: a real fault that may take only half of those places, since many can come at once.
   *  `groupKind` lets alerts of that kind arrive together. An alert with a job or a deadline goes alone, so its own limit holds. */
  async function alertResult(title,text,idempotencyKey,{requestId='',routine=false,deadline=false,groupKind=null}={}) {
    const fields=sanitize(title,text);
    log(localAlertEvent(text));
    // No destination or no transport is a definite non-send: nothing is reserved, so nothing is counted.
    if(!threadId||!available()) return {ok:false,disposition:'no_channel'};
    return groupKind&&!requestId&&!deadline?groupedAlert(fields,idempotencyKey,{routine,groupKind}):effect(idempotencyKey,`${fields.title}\n${fields.message}`,attentionRoute(threadId),requestId,routine,deadline);
  }
  async function alert(title,text,idempotencyKey,options) { return (await alertResult(title,text,idempotencyKey,options)).ok; }
  // The messages of agents: saved in one step, delivered in the next. src/agent-messages.mjs has the rows and the words.
  const messages=agentMessages(db), inFlight=new Map(), trying=new Map(), nowMs=()=>Date.parse(stamp());
  const ledgerState=event=>{
    const row=db.prepare(`SELECT state FROM w2_effects WHERE owner_ref=? AND request_id='' AND event_id=? AND action_kind='attention'
      ORDER BY revision DESC LIMIT 1`).get(owner,attentionEventId(event));
    return accepted.has(row?.state)?'delivered':row?.state==='suppressed'?'held':!row||['reserved','retired','rejected_before_accept','held'].includes(row.state)?'stored':'uncertain';
  };
  function settleNotes(event,state) {
    const now=nowMs(), roomAt=state==='held'?effects.noteRoomAt(owner,attentionEventId(event),now)??now+NOTE_HELD_RETRY_MS:null;
    transact(()=>{
      // A send that was prepared and never began gives its place of the day back.
      const sent=latest(attentionEventId(event));
      if(state==='stored'&&sent?.state==='reserved') retire(sent);
      messages.settle(event,state,now,roomAt);
    });
  }
  /** The thread for messages may get one now. T3 is asked first where the owner excluded an account or a model. */
  async function notesOpen(fresh=false) {
    const asked=notesThreadId; if(!asked||!available()||paused()) return false;
    try { await lookAt(asked,fresh); } catch(error) { log?.({kind:'agent_message_look_error',reason:String(error?.message).slice(0,200)}); }
    return asked===notesThreadId&&available()&&!paused()&&!notesShut(asked);
  }
  async function deliverNotes(worker,fresh=false) {
    // Nothing is tried without a way out, so nothing is counted and the messages go out as soon as there is one.
    if(!notesThreadId) return;
    // Only messages that were there before T3 was asked go out on its answer. When others came meanwhile, T3 is asked once more for all of them.
    const waiting=()=>messages.waiting(worker,placeKey({client:'t3',thread:notesThreadId})), ids=()=>new Set(waiting().map(row=>row.message_id));
    let known=ids(), event, rows;
    if(!await notesOpen(fresh)) return;
    const now=ids();
    if([...now].some(id=>!known.has(id))) { known=now; if(!await notesOpen(true)) return; }
    transact(()=>{
      rows=waiting().filter(row=>known.has(row.message_id)); // one that is newer still has a delivery of its own
      event=noteEvent(worker,notesThreadId,rows);
      messages.begin(rows,event);
    });
    if(!rows.length) return;
    const work=(async()=>{
      let state;
      try {
        const result=await effect(event,deliveryText(worker,rows),workerNotesRoute(notesThreadId),'',false,false,null,notesThreadId);
        state=result.ok?'delivered':unresolved.has(result.disposition)||result.disposition==='conflict'?'uncertain':
          // Only a daily number suppresses. A repeated answer of the ledger says so without the reason.
          result.disposition==='suppressed'||result.disposition.startsWith('suppressed:suppressed:attention_cap')?'held':'stored';
      } catch(error) { log?.({kind:'agent_message_delivery_error',reason:String(error?.message).slice(0,200)}); state=ledgerState(event); }
      settleNotes(event,state);
    })();
    inFlight.set(event,work);
    try { await work; } finally { inFlight.delete(event); }
  }
  /** Saves the message and tries to deliver it. Every return means that it is saved. */
  async function notify(worker,text,key,about={}) {
    const {message}=sanitize('Dalan message',text), at=stamp();
    // Without a caller key, identical text about the same job is one message per window, not one message forever.
    const dedupe=digest(key??`text:${digest(message)}:${about.requestId?`${about.requestId}:`:''}${Math.floor(Date.parse(at)/NOTE_DEDUPE_WINDOW_MS)}`);
    const {row,added}=transact(()=>{ const kept=messages.store(worker,message,dedupe,at); if(kept.added) admit(kept.row.message_id,about); return kept; });
    if(added) { const mine=deliverNotes(worker,true); trying.set(worker,mine); try { await mine; } finally { if(trying.get(worker)===mine) trying.delete(worker); } }
    else await trying.get(worker);
    // Another message of this agent, or the same words at the same moment, may have taken it along.
    const now=messages.get(row.message_id); if(now.state==='sending') await inFlight.get(now.delivery_event);
    return agentReceipt(messages.get(row.message_id),where(row.message_id));
  }
  /** The daily message about unread results (src/unread-return.mjs), on the route of the workers' notes. */
  const unreadRoute={ready:()=>!!notesThreadId&&available()&&!paused(),open:()=>notesOpen(),
    state:event=>{ const state=ledgerState(event); return state==='held'?'stored':state; },
    tell:async(event,text)=>{ const {message}=sanitize('Dalan message',text); await effect(event,message,workerNotesRoute(notesThreadId),'',false,false,null,notesThreadId); return unreadRoute.state(event); }};
  let started=false;
  /** Each minute: what waited goes out, once there is a route and room and its time has come. */
  async function flushNotes() {
    // A send that an earlier process began: the ledger says whether it can have arrived.
    for(const event of messages.begun()) if(!inFlight.has(event)) settleNotes(event,ledgerState(event));
    if(!notesThreadId||!available()||paused()) return;
    if(!started) { transact(()=>messages.tryAllNow()); started=true; }
    for(const worker of messages.dueWorkers(nowMs(),placeKey({client:'t3',thread:notesThreadId}))) await deliverNotes(worker);
  }
  return {status,alert,alertResult,notify,chooseNotesThread,flushNotes,unreadRoute,beginGroupPass,flushGroups};
}
