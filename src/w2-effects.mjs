// W2 effect ledger: the one Store action ledger for automatic continuation and owner alerts (docs/design/target-architecture-v3.md:347).
// One reserve() is the single atomic step both the native and the receiver caller take (v3:356). Caps, window and gates are
// checked in the reservation transaction and a refusal is written as a typed, owner-visible disposition (v3:360, 362).
import {createHash} from 'node:crypto';
import {continuationPolicyGate} from './w2-owner-policy.mjs';
import {verifyInstallation} from './w2-installation.mjs';

/** v3:360 (continuation) and v3:362 (attention). Default without an enabled binding is zero. */
export const W2_LIMITS=Object.freeze({
  continue:Object.freeze({chain:2,binding24h:4,owner24h:8,windowMs:15*60*1000}),
  attention:Object.freeze({chain24h:2,binding24h:6,owner24h:12}),
});
/** The bridge has one owner (v3 one-owner bridge); every ledger row names it. */
export const W2_OWNER='owner';
export const DAY_MS=24*60*60*1000;
/** v3-silent default (named): how long an attention effect stays valid after it is raised. */
export const ATTENTION_WINDOW_MS=DAY_MS;
/** v3:358 states that count against a cap. rejected_before_accept releases credit; held, suppressed and expired never counted. */
export const COUNTING_STATES=Object.freeze(['reserved','sending','host_accepted','turn_started','used','uncertain']);
export const ALLOWED_TRANSITIONS=Object.freeze({
  reserved:['sending','held','suppressed','expired','retired'],
  sending:['rejected_before_accept','host_accepted','uncertain'],
  host_accepted:['turn_started','uncertain'],
  turn_started:['used'],
  uncertain:['host_accepted','turn_started','used'], // readback only; no edge leaves uncertain to a retry
});
/** v3:471: bound report text to 64 KiB. A start read above it holds with this typed reason and leaves the result in the inbox. */
export const REPORT_TEXT_MAX_BYTES=64*1024;
export const START_READ_MAX_BYTES=REPORT_TEXT_MAX_BYTES;
export const REPORT_TOO_LARGE='inbox_only:report_too_large';

const NAT=value=>Number.isSafeInteger(value)&&value>=0;
const sha=value=>createHash('sha256').update(value).digest('hex');
const DIGEST=/^[0-9a-f]{64}$/;
const NAME=/^[A-Za-z0-9_.:@%-]{1,256}$/;
const COUNTING_SQL=COUNTING_STATES.map(s=>`'${s}'`).join(',');
const requireTransaction=db=>{ if(!db.isTransaction) throw new Error('w2_transaction_required'); };

export function migrateW2Effects(db) {
  upgradeEffectsTable(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS w2_bindings(
      binding_id TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('continue','attention')), route TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK(generation>=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      max_unit_cost INTEGER NOT NULL CHECK(max_unit_cost>=0), created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
      UNIQUE(owner_ref,kind,route));
    CREATE TABLE IF NOT EXISTS w2_effects(
      effect_key TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, request_id TEXT NOT NULL, revision INTEGER NOT NULL,
      event_id TEXT NOT NULL, action_kind TEXT NOT NULL CHECK(action_kind IN ('continue','attention')),
      binding_id TEXT NOT NULL REFERENCES w2_bindings(binding_id), generation INTEGER NOT NULL,
      body_digest TEXT NOT NULL, root_ref TEXT NOT NULL, caller TEXT NOT NULL CHECK(caller IN ('receiver','native')),
      installation_id TEXT, incarnation INTEGER, session_id TEXT, stop_generation TEXT,
      cost INTEGER NOT NULL CHECK(cost>=0),
      state TEXT NOT NULL CHECK(state IN ('reserved','sending','rejected_before_accept','host_accepted','turn_started','used','uncertain','held','suppressed','expired','retired')),
      reason TEXT, ready_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, reserved_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
      expiry_noted_ms INTEGER,
      UNIQUE(owner_ref,request_id,revision,event_id,action_kind));
    CREATE INDEX IF NOT EXISTS w2_effects_window ON w2_effects(owner_ref,action_kind,reserved_ms);
    CREATE INDEX IF NOT EXISTS w2_effects_root ON w2_effects(owner_ref,action_kind,root_ref);
    CREATE TABLE IF NOT EXISTS w2_job_chain(
      request_id TEXT PRIMARY KEY, root_id TEXT NOT NULL, depth INTEGER NOT NULL CHECK(depth>=0), parent_id TEXT, at_ms INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS w2_job_chain_no_update BEFORE UPDATE ON w2_job_chain BEGIN SELECT RAISE(ABORT,'w2_job_chain_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS w2_job_chain_no_delete BEFORE DELETE ON w2_job_chain BEGIN SELECT RAISE(ABORT,'w2_job_chain_immutable'); END;
  `);
}

/** Longest link walk we trust. A chain that does not end inside it is not given a root: the caller gets the job's own id,
 *  which makes it its own root and the cap count conservative only for that one job. */
export const MAX_CHAIN_WALK=64;
/** The root and depth of a job by the link graph: follows and revises links, then a held `after` follow-up, each to its prior job. */
export function walkChain(db,requestId) {
  const tables=['job_follows','job_revisions','held_followups'].filter(name=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  if(!tables.length) return {root:requestId,depth:0};
  const up=db.prepare(`SELECT COALESCE(${tables.map(name=>`(SELECT prior_id FROM ${name} WHERE request_id=?1)`).join(',')}) prior_id`);
  let current=requestId, depth=0;
  for(;depth<MAX_CHAIN_WALK;depth++) {
    const next=up.get(current)?.prior_id;
    if(!next||next===requestId) break;
    current=next;
  }
  return {root:current,depth};
}
/** v3:456. Called inside the admission transaction, after the job's link row is written. Records the root and the depth once;
 *  a stored row is immutable (trigger), so a later link change or a resumed model cannot relabel the job as a fresh root.
 *  The parent's stored row wins over a re-walk, so a root fixed at admission stays fixed. */
export function recordJobChain(db,{requestId,parentId=null,now=Date.now()}) {
  requireTransaction(db);
  const own=db.prepare('SELECT 1 FROM w2_job_chain WHERE request_id=?').get(requestId);
  if(own) return;
  const parent=parentId&&db.prepare('SELECT root_id,depth FROM w2_job_chain WHERE request_id=?').get(parentId);
  const {root,depth}=parent?{root:parent.root_id,depth:parent.depth+1}:walkChain(db,requestId);
  db.prepare('INSERT INTO w2_job_chain(request_id,root_id,depth,parent_id,at_ms) VALUES(?,?,?,?,?)').run(requestId,root,depth,parentId,now);
}

/** A ledger table written before `retired` existed carries the old state CHECK: copy it into the current shape once. */
function upgradeEffectsTable(db) {
  const sql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='w2_effects'").get()?.sql;
  if(!sql||sql.includes("'retired'")) return;
  db.exec('DROP INDEX IF EXISTS w2_effects_window; DROP INDEX IF EXISTS w2_effects_root; ALTER TABLE w2_effects RENAME TO w2_effects_pre_retired');
  db.exec(`CREATE TABLE w2_effects(
      effect_key TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, request_id TEXT NOT NULL, revision INTEGER NOT NULL,
      event_id TEXT NOT NULL, action_kind TEXT NOT NULL CHECK(action_kind IN ('continue','attention')),
      binding_id TEXT NOT NULL REFERENCES w2_bindings(binding_id), generation INTEGER NOT NULL,
      body_digest TEXT NOT NULL, root_ref TEXT NOT NULL, caller TEXT NOT NULL CHECK(caller IN ('receiver','native')),
      installation_id TEXT, incarnation INTEGER, session_id TEXT, stop_generation TEXT,
      cost INTEGER NOT NULL CHECK(cost>=0),
      state TEXT NOT NULL CHECK(state IN ('reserved','sending','rejected_before_accept','host_accepted','turn_started','used','uncertain','held','suppressed','expired','retired')),
      reason TEXT, ready_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, reserved_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
      expiry_noted_ms INTEGER,
      UNIQUE(owner_ref,request_id,revision,event_id,action_kind));
    INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,installation_id,
      incarnation,session_id,stop_generation,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms)
      SELECT effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,installation_id,
      incarnation,session_id,stop_generation,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms FROM w2_effects_pre_retired;
    DROP TABLE w2_effects_pre_retired;`);
}

const bindingIdOf=(owner,kind,route)=>'bind_'+sha(JSON.stringify([owner,kind,route])).slice(0,32);
const effectKeyOf=(owner,requestId,revision,eventId,kind,generation)=>
  'eff_'+sha(JSON.stringify([owner,requestId,revision,eventId,kind,generation])).slice(0,32);

/** The reservation gates, wired to the owner policy and the paired installation (both transaction-only, both return {ok}|{ok:false,reason}).
 *  Continuation needs quiet hours/presence and a verified installation. Attention is an alert, not a start: only the
 *  quiet-hours part of the policy applies and no installation is needed. */
export const w2Gates=Object.freeze({
  check(db,{binding,installationId=null,incarnation=null,credential=null,now}) {
    if(binding.kind==='attention') {
      const policy=continuationPolicyGate(db,{owner:binding.owner_ref,now});
      return !policy.ok&&policy.reason==='inbox_only:quiet_hours'?{state:'held',reason:policy.reason}:null;
    }
    const policy=continuationPolicyGate(db,{owner:binding.owner_ref,now});
    if(!policy.ok) return {state:'held',reason:policy.reason};
    if(typeof installationId!=='string') return {state:'held',reason:'inbox_only:installation_missing'};
    const installation=verifyInstallation(db,{installationId,incarnation,credential,now});
    if(!installation.ok) return {state:'held',reason:`inbox_only:${installation.reason}`};
    if(installation.owner!==binding.owner_ref) return {state:'held',reason:'inbox_only:installation_owner_mismatch'};
    // Same-UID is visibly unqualified but still allowed to continue (v3:374 ruling); the continuation owner checks qualification at accept.
    return null;
  },
});

/** Called by pairInstallation/depairInstallation inside their transaction. Nothing live calls those yet; the first caller passes
 *  `fence: w2EffectFence` (the installation owner wires it). Unstarted work is held; an effect already `sending` may have been
 *  accepted, so it stays counted as uncertain. */
export function w2EffectFence(db,{installationId,incarnation,reason='installation_fenced',now=Date.now()}) {
  requireTransaction(db);
  const typed=`inbox_only:${reason==='incarnation_superseded'||reason==='depaired'?'installation_fenced':reason}`;
  const held=db.prepare(`UPDATE w2_effects SET state='held',reason=?,updated_ms=? WHERE installation_id=? AND incarnation<=? AND state='reserved'`)
    .run(typed,now,installationId,incarnation).changes;
  const uncertain=db.prepare(`UPDATE w2_effects SET state='uncertain',reason=?,updated_ms=? WHERE installation_id=? AND incarnation<=? AND state='sending'`)
    .run(typed,now,installationId,incarnation).changes;
  return {held,uncertain};
}

export function createW2Effects({db,clock,rootOf,readyOf,gates=w2Gates}) {
  const row=effectKey=>db.prepare('SELECT * FROM w2_effects WHERE effect_key=?').get(effectKey);
  const view=(r,replayed)=>({state:r.state,reason:r.reason??null,effectKey:r.effect_key,replayed,expiresMs:r.expires_ms,
    generation:r.generation,bindingId:r.binding_id,rootRef:r.root_ref,costCharged:COUNTING_STATES.includes(r.state)?r.cost:0});
  const bindingFor=(owner,kind,route)=>db.prepare('SELECT * FROM w2_bindings WHERE owner_ref=? AND kind=? AND route=?').get(owner,kind,route);

  function bind({owner,kind,route,enabled,maxUnitCost}) {
    if(typeof owner!=='string'||!NAME.test(owner)||!['continue','attention'].includes(kind)||typeof route!=='string'||!NAME.test(route)||
      typeof enabled!=='boolean'||!NAT(maxUnitCost)) throw new Error('w2_binding_invalid_input');
    const now=clock(), prior=bindingFor(owner,kind,route);
    if(!prior) {
      db.prepare('INSERT INTO w2_bindings VALUES(?,?,?,?,1,?,?,?,?)').run(bindingIdOf(owner,kind,route),owner,kind,route,enabled?1:0,maxUnitCost,now,now);
    } else if(prior.enabled!==(enabled?1:0)||prior.max_unit_cost!==maxUnitCost) {
      db.prepare('UPDATE w2_bindings SET generation=generation+1,enabled=?,max_unit_cost=?,updated_ms=? WHERE binding_id=?')
        .run(enabled?1:0,maxUnitCost,now,prior.binding_id);
    }
    return bindingFor(owner,kind,route);
  }

  function reserve({owner,requestId,revision=0,eventId,kind,route,caller,bodyDigest,cost,installationId=null,incarnation=null,credential=null,sessionId=null,stopGeneration=null}) {
    requireTransaction(db);
    if(typeof owner!=='string'||!NAME.test(owner)||typeof requestId!=='string'||(requestId===''&&kind!=='attention')||
      typeof eventId!=='string'||!NAME.test(eventId)||!['continue','attention'].includes(kind)||typeof route!=='string'||
      !['receiver','native'].includes(caller)||typeof bodyDigest!=='string'||!DIGEST.test(bodyDigest)||!NAT(cost)||!NAT(revision))
      throw new Error('w2_reserve_invalid_input');
    const now=clock(), binding=bindingFor(owner,kind,route);
    // 1. the uniqueness root has one row; same generation and digest is a replay (counted once), anything else is a conflict.
    // v3:452: an occurrence that has an effect row stays on its binding. A reserve through any other binding or route (a missing or
    // disabled one included) is refused, never started elsewhere. There is no reroute command: if one is ever built it must be an
    // owner command that needs a recorded rejected_before_accept on the old effect. One kept exception: an alert whose last effect
    // is a definite non-send (rejected_before_accept) may go to the owner's newly selected alert route, as owner attention's
    // upgrade path already does. A continuation never switches.
    const written=db.prepare('SELECT binding_id,state FROM w2_effects WHERE owner_ref=? AND request_id=? AND event_id=? AND action_kind=? ORDER BY revision DESC LIMIT 1')
      .get(owner,requestId,eventId,kind);
    // v3:475: a retired occurrence keeps its dedup row and is never fresh again, on any route, revision or digest.
    if(written?.state==='retired') return {state:'refused',reason:'occurrence_retired',replayed:false};
    if(written&&written.binding_id!==binding?.binding_id&&!(kind==='attention'&&written.state==='rejected_before_accept'))
      return {state:'refused',reason:'occurrence_route_switch_refused',replayed:false};
    const existing=db.prepare('SELECT * FROM w2_effects WHERE owner_ref=? AND request_id=? AND revision=? AND event_id=? AND action_kind=?')
      .get(owner,requestId,revision,eventId,kind);
    if(existing) {
      if(binding&&binding.binding_id===existing.binding_id&&binding.generation===existing.generation&&existing.body_digest===bodyDigest) {
        // Native and receiver are two callers of one reserve: only the caller that acquired the reservation may replay it.
        if(existing.caller!==caller) return {state:'refused',reason:'occurrence_taken_by_other_caller',replayed:false};
        return view(existing,true);
      }
      return {state:'refused',reason:'occurrence_conflict',replayed:false};
    }
    // 2. default zero.
    if(!binding||binding.enabled!==1) return {state:'inbox_only',reason:'inbox_only:no_binding',replayed:false};
    const limits=W2_LIMITS[kind];
    const rootRef=requestId===''?`condition:${eventId}`:rootOf(requestId);
    const readyRaw=kind==='continue'?readyOf(requestId,eventId):now;
    const ready=NAT(readyRaw)?readyRaw:null;
    const expires=(ready??now)+(kind==='continue'?limits.windowMs:ATTENTION_WINDOW_MS);
    const write=(state,reason)=>{
      const key=effectKeyOf(owner,requestId,revision,eventId,kind,binding.generation);
      db.prepare(`INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,
        installation_id,incarnation,session_id,stop_generation,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(key,owner,requestId,revision,eventId,kind,binding.binding_id,binding.generation,bodyDigest,rootRef,caller,installationId,incarnation,
          sessionId,stopGeneration,cost,state,reason,ready??now,expires,now,now);
      return view(row(key),false);
    };
    if(kind==='continue') {
      // 3. finite cost: unknown or unbounded cost is inbox only.
      if(binding.max_unit_cost===0||cost>binding.max_unit_cost) return write('held','inbox_only:cost_unbounded');
      // 4. the window runs from durable readiness and never resets on reconnect or retry.
      if(ready===null) return write('held','inbox_only:not_ready');
      if(now>=ready+limits.windowMs) return write('held','inbox_only:window_expired');
    }
    // 5. quiet hours, presence, installation and incarnation.
    const refused=gates?.check?.(db,{binding,installationId,incarnation,credential,now});
    if(refused) return write(refused.state==='suppressed'?'suppressed':'held',refused.reason);
    // 6. caps, counted in this transaction. Attention windows are rolling 24 h; the continuation chain cap is for the whole chain.
    const count=(where,args)=>db.prepare(`SELECT count(*) n FROM w2_effects WHERE owner_ref=? AND action_kind=? AND state IN (${COUNTING_SQL}) AND ${where}`)
      .get(owner,kind,...args).n;
    const since=now-DAY_MS;
    if(kind==='continue') {
      if(count('root_ref=?',[rootRef])>=limits.chain) return write('suppressed','inbox_only:budget_exhausted:chain');
      if(count('binding_id=? AND reserved_ms>?',[binding.binding_id,since])>=limits.binding24h) return write('suppressed','inbox_only:budget_exhausted:binding');
      if(count('reserved_ms>?',[since])>=limits.owner24h) return write('suppressed','inbox_only:budget_exhausted:owner');
    } else {
      if(count('root_ref=? AND reserved_ms>?',[rootRef,since])>=limits.chain24h) return write('suppressed','suppressed:attention_cap_chain');
      if(count('binding_id=? AND reserved_ms>?',[binding.binding_id,since])>=limits.binding24h) return write('suppressed','suppressed:attention_cap_binding');
      if(count('reserved_ms>?',[since])>=limits.owner24h) return write('suppressed','suppressed:attention_cap_owner');
    }
    // 7.
    return write('reserved',null);
  }

  /** reserved -> sending, durable before the first invocation. False when not reserved, or when the window has passed (then expired). */
  function markSending(effectKey) {
    const now=clock(), current=row(effectKey);
    if(!current||current.state!=='reserved') return false;
    if(now>=current.expires_ms) {
      db.prepare("UPDATE w2_effects SET state='retired',reason='inbox_only:window_expired',updated_ms=? WHERE effect_key=? AND state='reserved'").run(now,effectKey);
      return false;
    }
    return db.prepare("UPDATE w2_effects SET state='sending',updated_ms=? WHERE effect_key=? AND state='reserved'").run(now,effectKey).changes===1;
  }

  /** v3:475 sweep, run from the bridge's maintenance tick. A reserved effect past its permit time is retired: an irreversible
   *  no-dispatch state (no edge leaves it, markSending refuses it). The row stays as the dedup fence. An effect whose acceptance is
   *  unknown (sending, uncertain) only gets its expiry noted: unknown stays unknown, never a negative. The permit time never moves. */
  function retireExpired(now=clock()) {
    const retired=db.prepare("UPDATE w2_effects SET state='retired',reason='inbox_only:window_expired',updated_ms=? WHERE state='reserved' AND expires_ms<=?")
      .run(now,now).changes;
    const noted=db.prepare("UPDATE w2_effects SET expiry_noted_ms=? WHERE state IN ('sending','uncertain') AND expires_ms<=? AND expiry_noted_ms IS NULL")
      .run(now,now).changes;
    return {retired,noted};
  }

  /** Compare-and-set along an allowed edge. False when the row is not in `from`; throws on an edge that does not exist. */
  function transition(effectKey,from,to,reason=null) {
    if(!ALLOWED_TRANSITIONS[from]?.includes(to)) throw new Error('w2_effect_transition_refused');
    return db.prepare('UPDATE w2_effects SET state=?,reason=COALESCE(?,reason),updated_ms=? WHERE effect_key=? AND state=?')
      .run(to,reason,clock(),effectKey,from).changes===1;
  }

  /** Recheck at turn start (v3:358/375): window, exact size and digest, current authority. A typed refusal, never earlier bytes. */
  function startRead({effectKey,reference,size,sha256,authorize,loadBytes}) {
    const deny=reason=>({state:'withheld',reason});
    const current=row(effectKey);
    if(!current||!['host_accepted','turn_started'].includes(current.state)) return deny('effect_not_accepted');
    if(clock()>=current.expires_ms) return deny('window_expired');
    // v3:471: report text over 64 KiB is never delivered to the woken turn. The effect keeps its accepted state; the typed reason is
    // recorded on it and the result stays in the inbox.
    const tooLarge=()=>{
      db.prepare('UPDATE w2_effects SET reason=?,updated_ms=? WHERE effect_key=?').run(REPORT_TOO_LARGE,clock(),effectKey);
      return {state:'held',reason:REPORT_TOO_LARGE};
    };
    if(NAT(size)&&size>START_READ_MAX_BYTES) return tooLarge();
    if(!NAT(size)||typeof sha256!=='string'||!DIGEST.test(sha256)) return deny('reference_unavailable');
    let authority; try { authority=authorize?.(current,'start'); } catch { authority=null; }
    if(authority?.qualified!==true) return deny('authority_changed');
    let bytes; try { bytes=loadBytes(reference); } catch { return deny('reference_unavailable'); }
    if(Buffer.isBuffer(bytes)&&bytes.length>START_READ_MAX_BYTES) return tooLarge();
    if(!Buffer.isBuffer(bytes)||bytes.length!==size||sha(bytes)!==sha256) return deny('reference_changed');
    return {state:'ready',bytes:Buffer.from(bytes)};
  }

  /** For `dalan status`: counters used and remaining per kind, and the last 20 dispositions (v3:360 "exact distinct reason"). */
  function status(owner,now=clock()) {
    const since=now-DAY_MS;
    const out={};
    for(const kind of ['continue','attention']) {
      const limits=W2_LIMITS[kind];
      const used=db.prepare(`SELECT count(*) n FROM w2_effects WHERE owner_ref=? AND action_kind=? AND state IN (${COUNTING_SQL}) AND reserved_ms>?`).get(owner,kind,since).n;
      const ownerLimit=limits.owner24h, bindingLimit=limits.binding24h;
      const bindings=db.prepare('SELECT * FROM w2_bindings WHERE owner_ref=? AND kind=? ORDER BY route').all(owner,kind).map(b=>{
        const n=db.prepare(`SELECT count(*) n FROM w2_effects WHERE binding_id=? AND state IN (${COUNTING_SQL}) AND reserved_ms>?`).get(b.binding_id,since).n;
        return {route:b.route,enabled:b.enabled===1,generation:b.generation,max_unit_cost:b.max_unit_cost,used_24h:n,remaining_24h:Math.max(0,bindingLimit-n)};
      });
      out[kind]={owner_24h:{used,limit:ownerLimit,remaining:Math.max(0,ownerLimit-used)},binding_limit_24h:bindingLimit,
        ...(kind==='continue'?{chain_limit:limits.chain,window_minutes:limits.windowMs/60000}:{chain_limit_24h:limits.chain24h}),bindings};
    }
    out.recent=db.prepare(`SELECT e.request_id,e.event_id,e.action_kind kind,e.state,e.reason,e.updated_ms,b.route FROM w2_effects e
      JOIN w2_bindings b ON b.binding_id=e.binding_id WHERE e.owner_ref=? ORDER BY e.updated_ms DESC,e.rowid DESC LIMIT 20`).all(owner)
      .map(r=>({request_id:r.request_id||null,event_id:r.event_id,kind:r.kind,state:r.state,reason:r.reason,route:r.route,at:new Date(r.updated_ms).toISOString()}));
    return out;
  }

  return {bind,reserve,markSending,transition,startRead,status,retireExpired,get:row};
}
