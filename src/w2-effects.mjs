// W2 effect ledger: the one Store action ledger for automatic continuation and owner alerts (docs/design/target-architecture-v3.md:347).
// One reserve() is the single atomic step both the native and the receiver caller take (v3:356). Caps, window and gates are
// checked in the reservation transaction and a refusal is written as a typed, owner-visible disposition (v3:360, 362).
import { AGENT_MESSAGES_PER_DAY } from './limits.mjs';
import {createHash,randomBytes} from 'node:crypto';
import {continuationPolicyGate,currentOwnerPolicy} from './w2-owner-policy.mjs';
import {verifyInstallation} from './w2-installation.mjs';
import {inObligationTransaction,openW2EffectReconcile} from './w4-obligation-kinds.mjs';

/** v3:360 (continuation) and v3:362 (attention). Default without an enabled binding is zero. The continuation counts are the v3:476
 *  proposed ceiling defaults after opt-in: the owner's sealed policy sets the pools (continuationCaps), and these apply only to a
 *  cap the policy does not name. */
export const W2_LIMITS=Object.freeze({
  continue:Object.freeze({chain:2,binding24h:4,owner24h:8,windowMs:15*60*1000}),
  // A routine alert may take a place only while fewer than four fifths are taken, so the others are kept for real faults.
  // Missed deadlines are real faults, but many can come at once: they take at most half of those kept places (attentionCaps).
  // notes24h: the messages one agent sends its owner that go out at once, counted for each agent; what it writes after them goes
  // out in one bundle an hour. Beside it, a note counts as routine.
  // Alerts and notes have separate totals of owner24h, so neither uses up the other's (ownerTotal). Only a total that the
  // owner has set counts both together.
  attention:Object.freeze({chain24h:2,binding24h:50,routine24h:40,owner24h:50,notes24h:AGENT_MESSAGES_PER_DAY}),
});
/** v3 "Finite autonomous cost" (~476) and W2.4 P1-4: the summed worst-case cost the ledger lets one chain, one binding and one owner
 *  reserve. v3 gives no number, so the named default is the count cap times the wake unit cost of 1: the ceilings only bite when a
 *  binding allows a unit cost above 1 or an effect costs more than 1. Every counted effect adds its reserved cost, an effect whose
 *  outcome is unknown (sending, uncertain) included: unknown acceptance is charged at its worst case, never refunded. */
export const W2_COST_CEILINGS=Object.freeze({
  continue:Object.freeze({chain:2,binding24h:4,owner24h:8}),
});
/** The continuation caps in force for an owner: each cap the owner's current sealed policy names (src/w2-owner-policy.mjs
 *  POLICY_CAP_FIELDS), else the v3:476 default. `source` says which, per cap. */
export function continuationCaps(db,owner) {
  let named={};
  try { named=currentOwnerPolicy(db,owner)?.caps??{}; } catch { named={}; }
  const out={source:{}};
  for(const cap of ['chain','binding24h','owner24h']) {
    const own=Number.isSafeInteger(named[cap])&&named[cap]>=1;
    out[cap]=own?named[cap]:W2_LIMITS.continue[cap]; out.source[cap]=own?'policy':'default';
  }
  return out;
}
/** The alert limits in force: the sealed policy's, else the defaults, and which of the two each one is. */
export function attentionCaps(db,owner) {
  let named={};
  try { named=currentOwnerPolicy(db,owner)?.attentionCaps??{}; } catch { named={}; }
  const out={...W2_LIMITS.attention,source:{}};
  for(const cap of ['binding24h','owner24h']) {
    const own=Number.isSafeInteger(named[cap])&&named[cap]>=1;
    out[cap]=own?named[cap]:W2_LIMITS.attention[cap];
    out.source[cap]=own?'policy':'default';
  }
  const fourFifths=n=>n-Math.ceil(n/5);
  out.routine24h=fourFifths(out.binding24h);
  out.routineOwner24h=fourFifths(out.owner24h);
  const halfOfKept=(all,routine)=>all-Math.floor((all-routine)/2);
  out.deadline24h=halfOfKept(out.binding24h,out.routine24h);
  out.deadlineOwner24h=halfOfKept(out.owner24h,out.routineOwner24h);
  return out;
}
/** The bridge has one owner (v3 one-owner bridge); every ledger row names it. */
export const W2_OWNER='owner';
export const DAY_MS=24*60*60*1000;
/** After the messages of the day, an agent's further ones go out together, one bundle in this time. */
const NOTE_BUNDLE_MS=60*60*1000;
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
/** v3:Amendment 5 item 2: `host_accepted` and `turn_started` are claimed to the owner only once host receipt is live (a verified
 *  host receipt for the route). Until then the owner-facing display shows `sent_unconfirmed` for both. The ledger itself keeps its
 *  states; this constant gates only what is displayed. */
export const HOST_RECEIPT_LIVE=true;
export const UNCLAIMED_STAGE='sent_unconfirmed';
export const displayStage=(state,live=HOST_RECEIPT_LIVE)=>!live&&(state==='host_accepted'||state==='turn_started')?UNCLAIMED_STAGE:state;
/** v3:471: bound report text to 64 KiB. A start read above it holds with this typed reason and leaves the result in the inbox. */
export const REPORT_TEXT_MAX_BYTES=64*1024;
export const START_READ_MAX_BYTES=REPORT_TEXT_MAX_BYTES;
/** States a start read may run in: before the host turn begins (reserved, sending) and after it was accepted. */
export const START_READ_STATES=Object.freeze(['reserved','sending','host_accepted','turn_started']);
export const REPORT_TOO_LARGE='inbox_only:report_too_large';
/** v3:468: three delivery attempts per effect inside its window. Retry only from a definite pre-accept refusal, never after unknown acceptance. */
export const MAX_DELIVERY_ATTEMPTS=3;
/** v3-silent defaults (named): exponential backoff base and bound (attempt n waits base*2^(n-1), at most the bound; a host retry-after
 *  can only lengthen it), and the per-route fair share: retries (attempt 2 or later) one binding may start inside one window. */
export const RETRY_BACKOFF_BASE_MS=Object.freeze({continue:5*1000,attention:0});
export const RETRY_BACKOFF_MAX_MS=2*60*1000;
export const ROUTE_RETRIES_PER_WINDOW=3;
/** The typed disposition of a scheduled retry that the route's fair share refused at start time (v3:476, Amendment 5 item 2). */
export const RETRY_ROUTE_LIMIT_HELD='inbox_only:retry_route_limit';
/** Attention has no backoff of its own: a repeated alert is already spaced by the event that raises it. Its attempt cap and no-retry-after-unknown rules still apply. */
export const retryBackoffMs=(attemptsMade,kind='continue')=>Math.min(RETRY_BACKOFF_MAX_MS,RETRY_BACKOFF_BASE_MS[kind]*2**Math.max(0,attemptsMade-1));

const NAT=value=>Number.isSafeInteger(value)&&value>=0;
const sha=value=>createHash('sha256').update(value).digest('hex');
const DIGEST=/^[0-9a-f]{64}$/;
const NAME=/^[A-Za-z0-9_.:@%-]{1,256}$/;
const COUNTING_SQL=COUNTING_STATES.map(s=>`'${s}'`).join(',');
const requireTransaction=db=>{ if(!db.isTransaction) throw new Error('w2_transaction_required'); };

// Old T3 rows do not inherit a fresh dispatch grant on upgrade. Freeze their
// original event and opaque route identity once; unknowns can only be read back.
const legacyT3Binding=({receipt_id,thread_id,environment_id,target_worker,parent_generation})=>
  sha(JSON.stringify([receipt_id??null,thread_id??null,environment_id??null,target_worker??null,parent_generation??null]));
export function migrateLegacyT3Readback(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS w2_legacy_t3_readback(
    event_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, binding_sha256 TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('accepted','unknown')))`);
  // Called in the Store migration transaction; marker and evidence commit together.
  const marker='w2:legacy-t3-readback-v1';
  if(db.prepare('SELECT 1 FROM bridge_state WHERE key=?').get(marker))return;
  const rows=db.prepare(`SELECT n.id,n.request_id,r.receipt_id,a.thread_id,a.environment_id,a.target_worker,a.parent_generation,
    EXISTS(SELECT 1 FROM legacy_result_acks l
      WHERE l.request_id=n.request_id AND l.event_id=n.id AND l.report_receipt_id=r.receipt_id
        AND l.thread_id=a.thread_id AND l.environment_id=a.environment_id) AS accepted
    FROM notifications n JOIN assignments a USING(request_id) LEFT JOIN reports r USING(request_id)
    WHERE a.delivery_adapter='t3' AND n.kind IN ('t3','blocker','watch','break')
      AND (n.attempts>0 OR n.state IN ('sending','delivered','uncertain','uncertain_terminal'))
      AND NOT EXISTS(SELECT 1 FROM w2_effects e WHERE e.request_id=n.request_id AND e.event_id=n.id AND e.action_kind='continue')`);
  const insert=db.prepare('INSERT OR IGNORE INTO w2_legacy_t3_readback VALUES(?,?,?,?)');
  for(const row of rows.iterate())insert.run(row.id,row.request_id,legacyT3Binding(row),row.accepted?'accepted':'unknown');
  db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(marker,'1');
}

export function legacyT3Readback(db,eventId,row) {
  const bound=db.prepare('SELECT * FROM w2_legacy_t3_readback WHERE event_id=?').get(eventId);
  if(!bound)return null;
  return bound.state==='accepted'&&bound.request_id===row.request_id&&
    bound.binding_sha256===legacyT3Binding({...row,receipt_id:row.report?.receipt_id})
    ?'accepted':'unknown';
}

export function migrateW2Effects(db) {
  upgradeEffectsTable(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS w2_bindings(
      binding_id TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('continue','attention')), route TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK(generation>=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      max_unit_cost INTEGER NOT NULL CHECK(max_unit_cost>=0), created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
      UNIQUE(owner_ref,kind,route));
    CREATE TABLE IF NOT EXISTS w2_approved_attention_routes(
      owner_ref TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('alert','worker_note')),
      binding_id TEXT NOT NULL REFERENCES w2_bindings(binding_id), generation INTEGER NOT NULL,
      PRIMARY KEY(owner_ref,purpose));
    CREATE TABLE IF NOT EXISTS w2_effects(
      effect_key TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, request_id TEXT NOT NULL, revision INTEGER NOT NULL,
      event_id TEXT NOT NULL, action_kind TEXT NOT NULL CHECK(action_kind IN ('continue','attention')),
      binding_id TEXT NOT NULL REFERENCES w2_bindings(binding_id), generation INTEGER NOT NULL,
      body_digest TEXT NOT NULL, root_ref TEXT NOT NULL, caller TEXT NOT NULL CHECK(caller IN ('receiver','native')),
      installation_id TEXT, incarnation INTEGER, session_id TEXT, stop_generation TEXT,
      cost INTEGER NOT NULL CHECK(cost>=0),
      state TEXT NOT NULL CHECK(state IN ('reserved','sending','rejected_before_accept','host_accepted','turn_started','used','uncertain','held','suppressed','expired','retired')),
      reason TEXT, ready_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, reserved_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
      expiry_noted_ms INTEGER, next_attempt_ms INTEGER,
      UNIQUE(owner_ref,request_id,revision,event_id,action_kind));
    CREATE TABLE IF NOT EXISTS w2_attempts(
      effect_key TEXT NOT NULL REFERENCES w2_effects(effect_key), n INTEGER NOT NULL CHECK(n>=1), binding_id TEXT NOT NULL,
      started_ms INTEGER NOT NULL, PRIMARY KEY(effect_key,n));
    CREATE INDEX IF NOT EXISTS w2_attempts_route ON w2_attempts(binding_id,started_ms);
    CREATE INDEX IF NOT EXISTS w2_effects_window ON w2_effects(owner_ref,action_kind,reserved_ms);
    CREATE INDEX IF NOT EXISTS w2_effects_root ON w2_effects(owner_ref,action_kind,root_ref);
    -- The status view's newest effects of one owner: walked backwards from the end of this index, it stops after its LIMIT without sorting the ledger.
    CREATE INDEX IF NOT EXISTS w2_effects_recent ON w2_effects(owner_ref,updated_ms);
    CREATE TABLE IF NOT EXISTS w2_job_chain(
      request_id TEXT PRIMARY KEY, root_id TEXT NOT NULL, depth INTEGER NOT NULL CHECK(depth>=0), parent_id TEXT, at_ms INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS w2_job_chain_no_update BEFORE UPDATE ON w2_job_chain BEGIN SELECT RAISE(ABORT,'w2_job_chain_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS w2_job_chain_no_delete BEFORE DELETE ON w2_job_chain BEGIN SELECT RAISE(ABORT,'w2_job_chain_immutable'); END;
  `);
  if(!db.prepare("SELECT name FROM pragma_table_info('w2_effects')").all().some(c=>c.name==='fence_token')) db.exec('ALTER TABLE w2_effects ADD COLUMN fence_token TEXT');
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
/** v3:456 "a resumed model cannot label its own descendant a fresh human action". A job with no explicit link, whose consumer is
 *  an agent session that Dalan woke (a continue effect on route resume:<harness>:<session> that may have started) within this
 *  window, is a descendant of the job that woke it. The bridge cannot tell a model's submit from a human's in that session, so it
 *  charges both to the waking chain: the safe direction, because a charged job can only be held to the inbox, never woken more.
 *  Named default; v3 gives no number. */
export const WOKEN_SESSION_DESCENDANT_MS=60*60*1000;
const WOKEN_STATES=['sending','host_accepted','turn_started','used','uncertain'];
function wakingJob(db,consumer,now) {
  const m=/^session:([a-z][a-z0-9-]{0,31}):(.+)$/.exec(consumer??'');
  if(!m) return null;
  return db.prepare(`SELECT e.request_id FROM w2_effects e JOIN w2_bindings b ON b.binding_id=e.binding_id
    WHERE e.action_kind='continue' AND b.route=? AND e.reserved_ms>=? AND e.state IN (${WOKEN_STATES.map(()=>'?').join(',')})
    ORDER BY e.reserved_ms DESC LIMIT 1`)
    .get(`resume:${m[1]}:${m[2]}`,now-WOKEN_SESSION_DESCENDANT_MS,...WOKEN_STATES)?.request_id??null;
}
/** v3:456. Called inside the admission transaction, after the job's link row is written. Records the root and the depth once;
 *  a stored row is immutable (trigger), so a later link change or a resumed model cannot relabel the job as a fresh root.
 *  The parent's stored row wins over a re-walk, so a root fixed at admission stays fixed. */
export function recordJobChain(db,{requestId,parentId=null,consumer=null,now}) {
  if(!Number.isSafeInteger(now))throw new TypeError('w2_ledger_time_required');
  requireTransaction(db);
  const own=db.prepare('SELECT 1 FROM w2_job_chain WHERE request_id=?').get(requestId);
  if(own) return;
  if(!parentId) parentId=wakingJob(db,consumer,now);
  const parent=parentId&&db.prepare('SELECT root_id,depth FROM w2_job_chain WHERE request_id=?').get(parentId);
  const {root,depth}=parent?{root:parent.root_id,depth:parent.depth+1}:walkChain(db,requestId);
  db.prepare('INSERT INTO w2_job_chain(request_id,root_id,depth,parent_id,at_ms) VALUES(?,?,?,?,?)').run(requestId,root,depth,parentId,now);
}

/** A ledger table written before `retired` existed carries the old state CHECK: copy it into the current shape once. */
function upgradeEffectsTable(db) {
  const sql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='w2_effects'").get()?.sql;
  if(!sql) return;
  if(sql.includes("'retired'")) {
    if(!sql.includes('next_attempt_ms')) db.exec('ALTER TABLE w2_effects ADD COLUMN next_attempt_ms INTEGER');
    return;
  }
  // Rebuild as hold/drop/create/reinsert: the new table is created under the final name w2_effects and filled from a plain
  // holding copy, never renamed into place. Renaming the old table first would rewrite child foreign keys to the old name
  // (M-153); renaming a new table over a dropped parent leaves the drop's deferred child-key debt standing at COMMIT inside
  // the migration's own transaction (R-188). Re-inserting the parent rows under the child-named table pays that debt.
  // Dropping the old parent fails while child rows reference it, so foreign keys must be off for the rebuild (SQLite
  // 12-step procedure); that toggle is a no-op inside a transaction, where deferring is the best available.
  const fkWasOn=Boolean(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys);
  const ownTxn=!db.isTransaction;
  if(db.isTransaction) db.exec('PRAGMA defer_foreign_keys=ON');
  else if(fkWasOn) db.exec('PRAGMA foreign_keys=OFF');
  try {
  if(ownTxn) db.exec('BEGIN IMMEDIATE');
  db.exec('DROP INDEX IF EXISTS w2_effects_window; DROP INDEX IF EXISTS w2_effects_root');
  db.exec(`CREATE TABLE w2_effects_hold AS SELECT effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,
      body_digest,root_ref,caller,installation_id,incarnation,session_id,stop_generation,cost,state,reason,ready_ms,expires_ms,
      reserved_ms,updated_ms FROM w2_effects;
    DROP TABLE w2_effects;
    CREATE TABLE w2_effects(
      effect_key TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, request_id TEXT NOT NULL, revision INTEGER NOT NULL,
      event_id TEXT NOT NULL, action_kind TEXT NOT NULL CHECK(action_kind IN ('continue','attention')),
      binding_id TEXT NOT NULL REFERENCES w2_bindings(binding_id), generation INTEGER NOT NULL,
      body_digest TEXT NOT NULL, root_ref TEXT NOT NULL, caller TEXT NOT NULL CHECK(caller IN ('receiver','native')),
      installation_id TEXT, incarnation INTEGER, session_id TEXT, stop_generation TEXT,
      cost INTEGER NOT NULL CHECK(cost>=0),
      state TEXT NOT NULL CHECK(state IN ('reserved','sending','rejected_before_accept','host_accepted','turn_started','used','uncertain','held','suppressed','expired','retired')),
      reason TEXT, ready_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, reserved_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
      expiry_noted_ms INTEGER, next_attempt_ms INTEGER,
      UNIQUE(owner_ref,request_id,revision,event_id,action_kind));
    INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,installation_id,
      incarnation,session_id,stop_generation,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms)
      SELECT effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,installation_id,
      incarnation,session_id,stop_generation,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms FROM w2_effects_hold;
    DROP TABLE w2_effects_hold;`);
  if(ownTxn) db.exec('COMMIT');
  } catch(e) { if(ownTxn&&db.isTransaction) db.exec('ROLLBACK'); throw e; }
  finally { if(fkWasOn&&!db.isTransaction) db.exec('PRAGMA foreign_keys=ON'); }
}

const bindingIdOf=(owner,kind,route)=>'bind_'+sha(JSON.stringify([owner,kind,route])).slice(0,32);
const effectKeyOf=(owner,requestId,revision,eventId,kind,generation)=>
  'eff_'+sha(JSON.stringify([owner,requestId,revision,eventId,kind,generation])).slice(0,32);

/** A requester's T3 thread as a continuation binding: `t3:<thread>`. A T3 result or question starts a turn in that thread, so it
 *  is a continuation (v3:61, 64) and takes the same reserve as a resume wake. T3 has no Dalan-paired installation: the T3 host
 *  is reached through its own authenticated transport, so the installation gate does not apply to this route. */
export const T3_ROUTE_PREFIX='t3:';
export const isT3Route=route=>typeof route==='string'&&route.startsWith(T3_ROUTE_PREFIX);
/** A thread id longer than a route name allows is named by its digest, so every thread has exactly one binding. */
export const t3RouteOf=threadId=>{
  const plain=T3_ROUTE_PREFIX+threadId;
  return NAME.test(plain)?plain:`${T3_ROUTE_PREFIX}sha256:${sha(String(threadId)).slice(0,32)}`;
};

/** The reservation gates, wired to the owner policy and the paired installation (both transaction-only, both return {ok}|{ok:false,reason}).
 *  Continuation needs quiet hours/presence and a verified installation (a T3 thread route needs no installation: see isT3Route).
 *  Attention is an alert, not a start: only the quiet-hours part of the policy applies and no installation is needed. */
// Brand carried by the default gates and their check function (R-34): wrapping the gates object (spread,
// Object.assign, Object.create, or reusing its check) carries the brand/identity forward, so the wall-clock
// refusal in createW2Effects cannot be dodged by wrapping. A hand-written check that merely delegates to
// w2Gates.check is a custom gate: its author owns whether it needs wall time, as with any custom gates.
const W2_GATES_REQUIRE_WALL_CLOCK=Symbol('w2GatesRequireWallClock');
export const w2Gates=Object.freeze({
  [W2_GATES_REQUIRE_WALL_CLOCK]:true,
  check(db,{binding,installationId=null,incarnation=null,credential=null,wallNow,needCredential=true}) {
    if(binding.kind==='attention') {
      const policy=continuationPolicyGate(db,{owner:binding.owner_ref,now:wallNow});
      return !policy.ok&&policy.reason==='inbox_only:quiet_hours'?{state:'held',reason:policy.reason}:null;
    }
    const policy=continuationPolicyGate(db,{owner:binding.owner_ref,now:wallNow});
    if(!policy.ok) return {state:'held',reason:policy.reason};
    if(isT3Route(binding.route)) return null;
    if(typeof installationId!=='string') return {state:'held',reason:'inbox_only:installation_missing'};
    const installation=verifyInstallation(db,{installationId,incarnation,credential,now:wallNow,needCredential});
    if(!installation.ok) return {state:'held',reason:`inbox_only:${installation.reason}`};
    if(installation.owner!==binding.owner_ref) return {state:'held',reason:'inbox_only:installation_owner_mismatch'};
    // Same-UID is visibly unqualified but still allowed to continue (v3:374 ruling); the continuation owner checks qualification at accept.
    return null;
  },
});
Object.defineProperty(w2Gates.check,W2_GATES_REQUIRE_WALL_CLOCK,{value:true});

/** Called by pairInstallation/depairInstallation inside their transaction. Live callers must wrap it and override `now`
 *  with the ledger clock (`fence:(db,args)=>w2EffectFence(db,{...args,now:store.nowMs()})`, as src/w2-wake-service.mjs
 *  does), because pair/depair's own `now` is wall time and the fence stamps ledger `updated_ms`. Unstarted work is held;
 *  an effect already `sending` may have been accepted, so it stays counted as uncertain. */
// A row that was ever fenced stays fenced: a retry holds this marker (plus random hex, so no caller can name it) until its own claim.
const RETRY_PENDING='pending:';
export function w2EffectFence(db,{installationId,incarnation,reason='installation_fenced',now}) {
  if(!Number.isSafeInteger(now))throw new TypeError('w2_ledger_time_required');
  requireTransaction(db);
  const typed=`inbox_only:${reason==='incarnation_superseded'||reason==='depaired'?'installation_fenced':reason}`;
  const held=db.prepare(`UPDATE w2_effects SET state='held',reason=?,updated_ms=? WHERE installation_id=? AND incarnation<=? AND state='reserved'`)
    .run(typed,now,installationId,incarnation).changes;
  const sending=db.prepare(`SELECT effect_key FROM w2_effects WHERE installation_id=? AND incarnation<=? AND state='sending'`).all(installationId,incarnation);
  const uncertain=db.prepare(`UPDATE w2_effects SET state='uncertain',reason=?,updated_ms=? WHERE installation_id=? AND incarnation<=? AND state='sending'`)
    .run(typed,now,installationId,incarnation).changes;
  // W4 effect_reconcile: each newly unknown effect gets its deadline row in this transaction.
  for(const {effect_key} of sending) openW2EffectReconcile(db,effect_key);
  return {held,uncertain};
}

export function createW2Effects({db,clock,wallClock,rootOf,readyOf,gates=w2Gates,costCeilings=W2_COST_CEILINGS,notesPerDay=()=>undefined}) {
  // The default gates judge quiet hours and credentials on wall time; silently reusing the ledger clock for them
  // would judge both on ledger time after a host sleep, so the caller must name its wall clock (R-30a). The brand/check identity above makes this hold for a wrapped default gates object too (R-34).
  const usesDefaultGates=gates===w2Gates||gates?.[W2_GATES_REQUIRE_WALL_CLOCK]===true
    ||gates?.check===w2Gates.check||gates?.check?.[W2_GATES_REQUIRE_WALL_CLOCK]===true;
  if(usesDefaultGates&&typeof wallClock!=='function') throw new TypeError('w2_clocks_required');
  wallClock??=clock;
  const row=effectKey=>db.prepare('SELECT * FROM w2_effects WHERE effect_key=?').get(effectKey);
  const view=(r,replayed)=>({state:r.state,reason:r.reason??null,effectKey:r.effect_key,replayed,expiresMs:r.expires_ms,
    generation:r.generation,bindingId:r.binding_id,rootRef:r.root_ref,costCharged:COUNTING_STATES.includes(r.state)?r.cost:0});
  const attemptsOf=r=>db.prepare(`SELECT count(*) n FROM w2_attempts a JOIN w2_effects e ON e.effect_key=a.effect_key
    WHERE e.owner_ref=? AND e.request_id=? AND e.event_id=? AND e.action_kind=?`).get(r.owner_ref,r.request_id,r.event_id,r.action_kind).n;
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

  // Only bindOwnerAttention calls this after applying the separately
  // approved current owner configuration; a bare enabled binding is not
  // proof that its route was selected for any earlier alert.
  function selectAttentionRoute(owner,purpose,binding) {
    requireTransaction(db);
    db.prepare('DELETE FROM w2_approved_attention_routes WHERE owner_ref=? AND purpose=?').run(owner,purpose);
    if(binding?.enabled===1&&binding.owner_ref===owner&&binding.kind==='attention')
      db.prepare('INSERT INTO w2_approved_attention_routes VALUES(?,?,?,?)').run(owner,purpose,binding.binding_id,binding.generation);
  }
  function approvedAttentionMove(written,binding) {
    if(!binding||binding.enabled!==1)return false;
    const prior=db.prepare('SELECT route FROM w2_bindings WHERE binding_id=? AND owner_ref=?').get(written.binding_id,written.owner_ref);
    const purpose=prior?.route.startsWith('t3-notes:')?'worker_note':'alert';
    return !!db.prepare(`SELECT 1 FROM w2_approved_attention_routes WHERE owner_ref=? AND purpose=?
      AND binding_id=? AND generation=?`).get(written.owner_ref,purpose,binding.binding_id,binding.generation);
  }
  /** The caps of v3:360/362, counted from the ledger. A typed reason, or null when there is room. */
  // A note counts against the agent that wrote it: its event ID is notify:AGENT:KEY (src/agent-messages.mjs).
  const noteAuthor=eventId=>String(eventId).slice(0,String(eventId).lastIndexOf(':')+1);
  // Over all threads for messages, so a new thread brings no new places; an alert is never counted as a message.
  const notesOf=(owner,author,since)=>db.prepare(`SELECT count(*) n,min(reserved_ms) oldest,max(reserved_ms) newest FROM w2_effects WHERE owner_ref=? AND action_kind='attention'
    AND state IN (${COUNTING_SQL}) AND reserved_ms>? AND substr(event_id,1,?)=?
    AND binding_id IN (SELECT binding_id FROM w2_bindings WHERE owner_ref=? AND kind='attention' AND route GLOB 't3-notes:*')`).get(owner,since,author.length,author,owner);
  /** What counts against owner24h for a note or for an alert. */
  const ownerTotal=(owner,note,since,limits)=>db.prepare(`SELECT count(*) n FROM w2_effects WHERE owner_ref=? AND action_kind='attention'
    AND state IN (${COUNTING_SQL}) AND reserved_ms>? AND (?=1 OR (binding_id IN (SELECT binding_id FROM w2_bindings WHERE owner_ref=? AND kind='attention'
    AND route GLOB 't3-notes:*'))=?)`).get(owner,since,limits.source.owner24h==='policy'?1:0,owner,note?1:0).n;
  /** How many of an agent's messages go out at once in a day. What it writes after it read a message of the owner is an answer:
   *  each message of the owner that it read makes room for one more, so an answer takes no place. */
  function notesAtOnce(owner,author,since) {
    const worker=/^notify:(.+):$/s.exec(author)?.[1];
    let answers=0;
    if(worker) try { answers=db.prepare(`SELECT count(*) n FROM messages WHERE target_worker=? AND status='acknowledged' AND acknowledged_at>?`).get(worker,new Date(since).toISOString()).n; } catch { /* a ledger without messages */ }
    return (notesPerDay()?.value??attentionCaps(db,owner).notes24h)+answers;
  }
  /** When the author of this note may have one delivered again: when a place of its day is free, or an hour after its last one.
   *  So the first message in an hour always goes out at once, and nothing waits longer than an hour. Null when there is room now. */
  function noteRoomAt(owner,eventId,now=clock()) {
    const author=noteAuthor(eventId), used=notesOf(owner,author,now-DAY_MS);
    if(used.n<notesAtOnce(owner,author,now-DAY_MS)) return null;
    const at=Math.min(used.oldest+DAY_MS,used.newest+NOTE_BUNDLE_MS)+1;
    return at>now?at:null;
  }
  function capRefusal({owner,kind,binding,rootRef,eventId,now,cost=0,routine=false,deadline=false}) {
    const limits=kind==='continue'?continuationCaps(db,owner):attentionCaps(db,owner);
    const count=(where,args)=>db.prepare(`SELECT count(*) n FROM w2_effects WHERE owner_ref=? AND action_kind=? AND state IN (${COUNTING_SQL}) AND ${where}`)
      .get(owner,kind,...args).n;
    const since=now-DAY_MS;
    if(kind==='continue') {
      if(count('root_ref=?',[rootRef])>=limits.chain) return 'inbox_only:budget_exhausted:chain';
      if(count('binding_id=? AND reserved_ms>?',[binding.binding_id,since])>=limits.binding24h) return 'inbox_only:budget_exhausted:binding';
      if(count('reserved_ms>?',[since])>=limits.owner24h) return 'inbox_only:budget_exhausted:owner';
      // Summed worst-case cost, over the same scopes. The effect itself is not in a counting state yet, so it is added here.
      // The default ceilings are the count caps times the unit cost of 1, so they follow the owner's caps.
      const ceilings=costCeilings===W2_COST_CEILINGS?limits:costCeilings.continue;
      const spent=(where,args)=>db.prepare(`SELECT COALESCE(SUM(cost),0) n FROM w2_effects WHERE owner_ref=? AND action_kind=? AND state IN (${COUNTING_SQL}) AND ${where}`)
        .get(owner,kind,...args).n;
      if(spent('root_ref=?',[rootRef])+cost>ceilings.chain) return 'inbox_only:budget_exhausted:cost_chain';
      if(spent('binding_id=? AND reserved_ms>?',[binding.binding_id,since])+cost>ceilings.binding24h) return 'inbox_only:budget_exhausted:cost_binding';
      if(spent('reserved_ms>?',[since])+cost>ceilings.owner24h) return 'inbox_only:budget_exhausted:cost_owner';
    } else {
      if(count('root_ref=? AND reserved_ms>?',[rootRef,since])>=limits.chain24h) return 'suppressed:attention_cap_chain';
      const note=binding.route.startsWith('t3-notes:'), low=routine||note;
      const onBinding=count('binding_id=? AND reserved_ms>?',[binding.binding_id,since]), onOwner=ownerTotal(owner,note,since,limits);
      if(note?noteRoomAt(owner,eventId,now)!==null:onBinding>=limits.binding24h) return 'suppressed:attention_cap_binding';
      if(low&&onBinding>=limits.routine24h) return 'suppressed:attention_cap_routine';
      if(deadline&&onBinding>=limits.deadline24h) return 'suppressed:attention_cap_deadline';
      if(onOwner>=limits.owner24h) return 'suppressed:attention_cap_owner';
      if(low&&onOwner>=limits.routineOwner24h) return 'suppressed:attention_cap_routine';
      if(deadline&&onOwner>=limits.deadlineOwner24h) return 'suppressed:attention_cap_deadline';
    }
    return null;
  }

  /** v3:468: why a retry of this occurrence is refused now, or null. `last` is the newest effect row. With `schedule`, the backoff is
   *  not a refusal: retry() writes it as the next attempt time instead. */
  function retryRefusal(last,now,{schedule=false}={}) {
    if(['sending','uncertain'].includes(last.state)) return 'retry_after_unknown_acceptance';
    if(last.state!=='rejected_before_accept') return 'retry_not_after_rejection';
    const made=attemptsOf(last);
    if(made>=MAX_DELIVERY_ATTEMPTS) return 'retry_attempts_exhausted';
    const earliest=last.updated_ms+retryBackoffMs(made,last.action_kind);
    // The 15 minute window is the continuation's. An alert's own 24 h window is v3-silent and legacy backfilled alerts carry none.
    if(last.action_kind==='continue'&&(now>=last.expires_ms||earliest>=last.expires_ms)) return 'retry_window_expired';
    if(!schedule&&now<earliest) return 'retry_backoff';
    const since=now-(last.action_kind==='continue'?W2_LIMITS.continue.windowMs:ATTENTION_WINDOW_MS);
    const routeRetries=db.prepare('SELECT count(*) n FROM w2_attempts WHERE binding_id=? AND n>=2 AND started_ms>?').get(last.binding_id,since).n;
    if(routeRetries>=ROUTE_RETRIES_PER_WINDOW) return 'retry_route_limit';
    return null;
  }

  /** `fenced` (v3:404 "reject heartbeat-only takeover"): the first reserve of the occurrence gets a fence token, returned once as
   *  `fence` and never to a replay. markSending then needs that token (and the binding generation it was reserved under). */
  function reserve({owner,requestId,revision=0,eventId,kind,route,caller,bodyDigest,cost,installationId=null,incarnation=null,credential=null,sessionId=null,stopGeneration=null,fenced=false,routine=false,deadline=false}) {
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
    const written=db.prepare('SELECT * FROM w2_effects WHERE owner_ref=? AND request_id=? AND event_id=? AND action_kind=? ORDER BY revision DESC LIMIT 1')
      .get(owner,requestId,eventId,kind);
    // v3:475: a retired occurrence keeps its dedup row and is never fresh again, on any route, revision or digest.
    if(written?.state==='retired') return {state:'refused',reason:'occurrence_retired',replayed:false};
    const moving=written&&written.binding_id!==binding?.binding_id;
    if(moving&&!(kind==='attention'&&written.state==='rejected_before_accept'&&approvedAttentionMove(written,binding)))
      return {state:'refused',reason:'occurrence_route_switch_refused',replayed:false};
    // Backfilled legacy non-sends had no permit window; an actual prepared
    // attempt never gets a new window just because its route changed.
    if(kind==='attention'&&written?.state==='rejected_before_accept'&&written.expires_ms>written.ready_ms&&now>=written.expires_ms)
      return {state:'refused',reason:'retry_window_expired',replayed:false};
    const existing=db.prepare('SELECT * FROM w2_effects WHERE owner_ref=? AND request_id=? AND revision=? AND event_id=? AND action_kind=?')
      .get(owner,requestId,revision,eventId,kind);
    if(existing) {
      if(binding&&binding.binding_id===existing.binding_id&&binding.generation===existing.generation&&existing.body_digest===bodyDigest) {
        // Native and receiver are two callers of one reserve: only the caller that acquired the reservation may replay it.
        if(existing.caller!==caller) return {state:'refused',reason:'occurrence_taken_by_other_caller',replayed:false};
        // A retry scheduled after a pre-accept refusal replaced the old fence with a pending marker nobody holds (the first claimant is
        // done with it). The next claim of the same caller, binding and digest swaps it for a fresh token, once; any later replay gets
        // none and cannot start.
        if(fenced&&existing.state==='reserved'&&existing.fence_token?.startsWith(RETRY_PENDING)&&existing.next_attempt_ms!==null) {
          if(now<existing.next_attempt_ms)return {state:'refused',reason:'retry_backoff',replayed:false};
          const exactHost=installationId===existing.installation_id&&incarnation===existing.incarnation&&sessionId===existing.session_id;
          if(!exactHost||cost!==existing.cost)return {state:'refused',reason:'retry_attempt_binding_changed',replayed:false};
          const stopped=existing.session_id===null?stopGeneration===null:DIGEST.test(String(stopGeneration));
          if(!stopped)return {state:'refused',reason:'retry_stop_unverified',replayed:false};
          const gated=gates?.check?.(db,{binding,installationId,incarnation,credential,wallNow:wallClock()});
          if(gated)return {state:gated.state,reason:gated.reason,replayed:false};
          const fence=randomBytes(16).toString('hex');
          db.prepare('UPDATE w2_effects SET fence_token=?,stop_generation=? WHERE effect_key=? AND fence_token=?')
            .run(fence,stopGeneration,existing.effect_key,existing.fence_token);
          return {...view(row(existing.effect_key),true),fence};
        }
        return view(existing,true);
      }
      return {state:'refused',reason:'occurrence_conflict',replayed:false};
    }
    // v3:468: a new revision of an occurrence is a retry. It needs a definite pre-accept refusal before it, an unspent attempt budget
    // and the backoff time; it never starts after unknown acceptance and never extends the permit time.
    if(written&&!existing) {
      // An alert that a cap suppressed never reached the host, so it has no attempt to retry: once the cap has room it may be raised
      // again as the next revision. While the cap still binds, the existing suppressed row is the answer and nothing is written.
      const capSuppressed=kind==='attention'&&written.state==='suppressed'&&String(written.reason).startsWith('suppressed:attention_cap');
      if(capSuppressed) {
        if(binding?.enabled===1&&capRefusal({owner,kind,binding,rootRef:written.root_ref,eventId,now,routine,deadline})) return view(written,true);
      } else {
        const refusal=retryRefusal(written,now);
        if(refusal) return {state:'refused',reason:refusal,replayed:false};
      }
    }
    // v3:356: a job sealed `native_followed` (the MCP Tasks route) is exclusive native compatibility: no receiver continuation is
    // ever armed for it, whatever binding or route asks. The mark is the immutable return record sealed at admission.
    if(kind==='continue'&&caller==='receiver'&&requestId!==''&&
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='w2_return_binding'").get()&&
      db.prepare("SELECT 1 FROM w2_return_binding WHERE request_id=? AND mode='native_followed'").get(requestId))
      return {state:'inbox_only',reason:'inbox_only:native_followed_exclusive',replayed:false};
    // 2. default zero.
    if(!binding||binding.enabled!==1) return {state:'inbox_only',reason:'inbox_only:no_binding',replayed:false};
    const limits=W2_LIMITS[kind];
    const rootRef=requestId===''?`condition:${eventId}`:rootOf(requestId);
    const anchored=kind==='attention'&&written?.state==='rejected_before_accept'&&written.expires_ms>written.ready_ms;
    const readyRaw=kind==='continue'?readyOf(requestId,eventId):anchored?written.ready_ms:now;
    const ready=NAT(readyRaw)?readyRaw:null;
    const expires=anchored?written.expires_ms:(ready??now)+(kind==='continue'?limits.windowMs:ATTENTION_WINDOW_MS); // anchored on durable readiness: a retry never renews it
    const write=(state,reason)=>{
      const key=effectKeyOf(owner,requestId,revision,eventId,kind,binding.generation);
      const fence=fenced&&state==='reserved'?randomBytes(16).toString('hex'):null;
      db.prepare(`INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,
        installation_id,incarnation,session_id,stop_generation,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms,fence_token)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(key,owner,requestId,revision,eventId,kind,binding.binding_id,binding.generation,bodyDigest,rootRef,caller,installationId,incarnation,
          sessionId,stopGeneration,cost,state,reason,ready??now,expires,now,now,fence);
      return {...view(row(key),false),...(fence?{fence}:{})};
    };
    if(kind==='continue') {
      // 3. finite cost: unknown or unbounded cost is inbox only.
      if(binding.max_unit_cost===0||cost>binding.max_unit_cost) return write('held','inbox_only:cost_unbounded');
      // 4. the window runs from durable readiness and never resets on reconnect or retry.
      if(ready===null) return write('held','inbox_only:not_ready');
      if(now>=ready+limits.windowMs) return write('held','inbox_only:window_expired');
    }
    // 5. quiet hours, presence, installation and incarnation.
    const refused=gates?.check?.(db,{binding,installationId,incarnation,credential,wallNow:wallClock()});
    if(refused) return write(refused.state==='suppressed'?'suppressed':'held',refused.reason);
    // 6. caps, counted in this transaction. Attention windows are rolling 24 h; the continuation chain cap is for the whole chain.
    const capped=capRefusal({owner,kind,binding,rootRef,eventId,now,cost,routine,deadline});
    if(capped) return write('suppressed',capped);
    // 7.
    return write('reserved',null);
  }

  /** Why this effect may not start an attempt now, or null. Attempts are counted per occurrence across revisions. */
  function sendRefusal(effectKey,now=clock(),{fence}={}) {
    const current=row(effectKey);
    if(!current||current.state!=='reserved') return 'not_reserved';
    if(current.fence_token) {
      if(current.fence_token.startsWith(RETRY_PENDING)) return 'fence_required'; // a retry waits for its own claim; nobody holds a fence yet
      // v3:404: only the holder of the fence starts, and only under the binding generation it was reserved under.
      if(typeof fence!=='string') return 'fence_required';
      if(fence!==current.fence_token) return 'fence_mismatch';
    }
    if(current.fence_token||current.action_kind==='attention') {
      const bound=db.prepare('SELECT enabled,generation FROM w2_bindings WHERE binding_id=?').get(current.binding_id);
      if(!bound||bound.enabled!==1||bound.generation!==current.generation) return 'epoch_fenced';
    }
    if(now>=current.expires_ms) return 'window_expired';
    if(attemptsOf(current)>=MAX_DELIVERY_ATTEMPTS) return 'retry_attempts_exhausted';
    if(current.next_attempt_ms!==null&&now<current.next_attempt_ms) return 'retry_backoff';
    return null;
  }

  /** reserved -> sending, durable before the first invocation, with the attempt recorded first (a crash between the two over-counts,
   *  never under-counts). False when not reserved, past the window (then retired), out of attempts or before the next attempt time. */
  function markSending(effectKey,options) { return startSending(effectKey,options).ok; }
  /** markSending with its cause: {ok:true}, or {ok:false,reason} where reason is the typed refusal (window_expired, retry_route_limit, ...). */
  function startSending(effectKey,{fence,reportAttempt=false}={}) {
    const now=clock(), refusal=sendRefusal(effectKey,now,{fence});
    if(refusal==='window_expired') {
      db.prepare("UPDATE w2_effects SET state='retired',reason='inbox_only:window_expired',updated_ms=? WHERE effect_key=? AND state='reserved'").run(now,effectKey);
    }
    if(refusal) return {ok:false,reason:refusal};
    const current=row(effectKey), n=attemptsOf(current)+1;
    // M-083: scheduling checked the route share before any of these retries had started, so recheck started
    // retries (n>=2) at start time; otherwise four retries scheduled together all start inside the window.
    if(n>=2) {
      const since=now-(current.action_kind==='continue'?W2_LIMITS.continue.windowMs:ATTENTION_WINDOW_MS);
      const routeRetries=db.prepare('SELECT count(*) n FROM w2_attempts WHERE binding_id=? AND n>=2 AND started_ms>?').get(current.binding_id,since).n;
      if(routeRetries>=ROUTE_RETRIES_PER_WINDOW) {
        // R-075: this start is definitely refused before any host call. Record that as the authoritative typed disposition: the row
        // leaves `reserved`, so it stops counting against the turn and cost budgets and no longer shows as a pending send.
        db.prepare("UPDATE w2_effects SET state='held',reason=?,next_attempt_ms=NULL,updated_ms=? WHERE effect_key=? AND state='reserved'").run(RETRY_ROUTE_LIMIT_HELD,now,effectKey);
        return {ok:false,reason:'retry_route_limit'};
      }
    }
    db.prepare('INSERT INTO w2_attempts(effect_key,n,binding_id,started_ms) VALUES(?,?,?,?)').run(effectKey,n,current.binding_id,now);
    const moved=db.prepare("UPDATE w2_effects SET state='sending',next_attempt_ms=NULL,updated_ms=? WHERE effect_key=? AND state='reserved'").run(now,effectKey).changes===1;
    if(!moved) db.prepare('DELETE FROM w2_attempts WHERE effect_key=? AND n=?').run(effectKey,n);
    return moved?{ok:true,...(reportAttempt?{attempt:n}:{})}:{ok:false,reason:'not_reserved'};
  }

  /** v3:468: try an effect again after a definite pre-accept refusal (rejected_before_accept), never after unknown acceptance. The
   *  ledger refuses a fourth attempt, an attempt past the window, a route over its fair retry share, and a retry with no cap room or
   *  failing the reservation gates. Backoff (exponential, bounded) and the host's retry-after become next_attempt_ms; markSending
   *  enforces it. The permit time never moves. */
  function retry(effectKey,{retryAfterMs=0,installationId,incarnation,credential=null,needCredential=true}={}) {
    requireTransaction(db);
    if(!NAT(retryAfterMs)) throw new Error('w2_retry_invalid_input');
    const last=row(effectKey), now=clock();
    if(!last) return {ok:false,reason:'retry_unknown_effect'};
    const newest=db.prepare('SELECT * FROM w2_effects WHERE owner_ref=? AND request_id=? AND event_id=? AND action_kind=? ORDER BY revision DESC LIMIT 1')
      .get(last.owner_ref,last.request_id,last.event_id,last.action_kind);
    if(newest.effect_key!==last.effect_key) return {ok:false,reason:'retry_not_latest_revision'};
    const refusal=retryRefusal(last,now,{schedule:true});
    if(refusal) return {ok:false,reason:refusal};
    const next=Math.max(now,last.updated_ms+retryBackoffMs(attemptsOf(last),last.action_kind),now+retryAfterMs);
    if(last.action_kind==='continue'&&next>=last.expires_ms) return {ok:false,reason:'retry_window_expired'};
    const binding=db.prepare('SELECT * FROM w2_bindings WHERE binding_id=?').get(last.binding_id);
    if(!binding||binding.enabled!==1||binding.generation!==last.generation) return {ok:false,reason:'retry_binding_changed'};
    const gated=gates?.check?.(db,{binding,installationId:installationId??last.installation_id,incarnation:incarnation??last.incarnation,credential,wallNow:wallClock(),needCredential});
    if(gated) return {ok:false,reason:gated.reason};
    const capped=capRefusal({owner:last.owner_ref,kind:last.action_kind,binding,rootRef:last.root_ref,eventId:last.event_id,now,cost:last.cost});
    if(capped) return {ok:false,reason:capped};
    const moved=db.prepare("UPDATE w2_effects SET state='reserved',reason=NULL,fence_token=CASE WHEN fence_token IS NULL THEN NULL ELSE ? END,next_attempt_ms=?,updated_ms=? WHERE effect_key=? AND state='rejected_before_accept'")
      .run(RETRY_PENDING+randomBytes(8).toString('hex'),next,now,effectKey).changes===1;
    return moved?{ok:true,effectKey,attempt:attemptsOf(last)+1,nextAttemptMs:next}:{ok:false,reason:'retry_not_after_rejection'};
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

  /** Compare-and-set along an allowed edge, optionally bound to the exact started attempt. */
  function transition(effectKey,from,to,reason=null,{attempt}={}) {
    if(!ALLOWED_TRANSITIONS[from]?.includes(to)) throw new Error('w2_effect_transition_refused');
    if(attempt!==undefined&&(!NAT(attempt)||attempt===0))throw new Error('w2_effect_attempt_invalid');
    const write=()=>db.prepare(`UPDATE w2_effects SET state=?,reason=COALESCE(?,reason),updated_ms=? WHERE effect_key=? AND state=?`
      +(attempt===undefined?'':' AND ?=(SELECT MAX(n) FROM w2_attempts WHERE effect_key=w2_effects.effect_key)'))
      .run(to,reason,clock(),effectKey,from,...(attempt===undefined?[]:[attempt])).changes===1;
    if(to!=='uncertain') return write();
    // W4 effect_reconcile: an effect whose acceptance is unknown gets its deadline row in the same transaction.
    return inObligationTransaction(db,()=>{ const changed=write(); if(changed) openW2EffectReconcile(db,effectKey); return changed; });
  }

  /** Recheck at turn start (v3:358/375): window, exact size and digest, current authority. A typed refusal, never earlier bytes.
   *  v3:412 "missing/oversize/withdrawn/invalid holds before host dispatch": the read may run on a reserved effect (the wake path
   *  reads before it makes the effect `sending`), not only after the host accepted. `authorize` may name why it refuses
   *  ({qualified:false,reason:'withdrawn'}); the default is authority_changed. */
  function startRead({effectKey,reference,size,sha256,authorize,loadBytes}) {
    const deny=reason=>({state:'withheld',reason});
    const current=row(effectKey);
    if(!current||!START_READ_STATES.includes(current.state)) return deny('effect_not_accepted');
    if(clock()>=current.expires_ms) return deny('window_expired');
    // v3:471: report text over 64 KiB is never delivered to the woken turn. The effect keeps its accepted state; the typed reason is
    // recorded on it and the result stays in the inbox.
    const tooLarge=()=>{
      db.prepare('UPDATE w2_effects SET reason=?,updated_ms=? WHERE effect_key=?').run(REPORT_TOO_LARGE,clock(),effectKey);
      return {state:'held',reason:REPORT_TOO_LARGE};
    };
    if(NAT(size)&&size>START_READ_MAX_BYTES) return tooLarge();
    if(!NAT(size)||typeof sha256!=='string'||!DIGEST.test(sha256)) return deny('reference_invalid');
    let authority; try { authority=authorize?.(current,'start'); } catch { authority=null; }
    if(authority?.qualified!==true) return deny(/^[a-z_]{1,40}$/.test(authority?.reason??'')?authority.reason:'authority_changed');
    let bytes; try { bytes=loadBytes(reference); } catch { return deny('reference_unavailable'); }
    if(Buffer.isBuffer(bytes)&&bytes.length>START_READ_MAX_BYTES) return tooLarge();
    if(!Buffer.isBuffer(bytes)||bytes.length!==size||sha(bytes)!==sha256) return deny('reference_changed');
    return {state:'ready',bytes:Buffer.from(bytes)};
  }

  /** Measure the cap's rolling reservation window. Host acceptance is not evidence that a person saw a notice.
   * A superseded suppression remains in the receipt history but no longer counts as cap-held. */
  function attentionMeasured(owner,since) {
    const byBinding=new Map();
    const total={accepted_alerts_24h:0,cap_suppressed_24h:0};
    for(const {binding_id,...counts} of db.prepare(`SELECT e.binding_id,
      count(*) FILTER (WHERE e.state IN ('host_accepted','turn_started','used')) AS accepted_alerts_24h,
      count(*) FILTER (WHERE e.state='suppressed' AND e.reason GLOB 'suppressed:attention_cap*'
        AND NOT EXISTS (SELECT 1 FROM w2_effects newer WHERE newer.owner_ref=e.owner_ref
          AND newer.request_id=e.request_id AND newer.event_id=e.event_id
          AND newer.action_kind=e.action_kind AND newer.revision>e.revision)) AS cap_suppressed_24h
      FROM w2_effects e WHERE e.owner_ref=? AND e.action_kind='attention' AND e.reserved_ms>?
      GROUP BY e.binding_id`).all(owner,since)) {
      byBinding.set(binding_id,counts);
      total.accepted_alerts_24h+=counts.accepted_alerts_24h;
      total.cap_suppressed_24h+=counts.cap_suppressed_24h;
    }
    return {total,byBinding};
  }

  /** For `dalan status`: counters used and remaining per kind, and the last 20 dispositions (v3:360 "exact distinct reason"). */
  function status(owner,now=clock()) {
    const since=now-DAY_MS;
    const out={};
    for(const kind of ['continue','attention']) {
      const limits=kind==='continue'?continuationCaps(db,owner):attentionCaps(db,owner);
      const ownerLimit=limits.owner24h, bindingLimit=limits.binding24h;
      const measured=kind==='attention'?attentionMeasured(owner,since):null;
      const bindings=db.prepare('SELECT * FROM w2_bindings WHERE owner_ref=? AND kind=? ORDER BY route').all(owner,kind).map(b=>{
        const n=db.prepare(`SELECT count(*) n FROM w2_effects WHERE binding_id=? AND state IN (${COUNTING_SQL}) AND reserved_ms>?`).get(b.binding_id,since).n;
        // Notes are counted for each agent, so what is left is told for the agent that used most.
        const notes=kind==='attention'&&b.route.startsWith('t3-notes:');
        const most=!notes?n:Math.max(0,...Object.values(db.prepare(`SELECT event_id FROM w2_effects WHERE binding_id=? AND state IN (${COUNTING_SQL}) AND reserved_ms>?`).all(b.binding_id,since)
          .reduce((sum,row)=>{const author=noteAuthor(row.event_id);sum[author]=(sum[author]??0)+1;return sum;},{})));
        return {route:b.route,enabled:b.enabled===1,generation:b.generation,max_unit_cost:b.max_unit_cost,used_24h:n,remaining_24h:Math.max(0,(notes?notesPerDay()?.value??limits.notes24h:bindingLimit)-most),
          ...(measured?(measured.byBinding.get(b.binding_id)??{accepted_alerts_24h:0,cap_suppressed_24h:0}):{})};
      });
      // For attention this is the total that ownerTotal counts for an alert: without the notes, unless the owner has set one total for both.
      const used=bindings.reduce((sum,b)=>kind==='attention'&&limits.source.owner24h!=='policy'&&b.route.startsWith('t3-notes:')?sum:sum+b.used_24h,0);
      out[kind]={owner_24h:{used,limit:ownerLimit,remaining:Math.max(0,ownerLimit-used)},binding_limit_24h:bindingLimit,
        ...(kind==='continue'?{chain_limit:limits.chain,window_minutes:W2_LIMITS.continue.windowMs/60000,caps_source:limits.source}:{agent_messages_24h:notesPerDay()??{value:limits.notes24h,set_by:null,why:null},chain_limit_24h:limits.chain24h,caps_source:limits.source,routine_binding_limit_24h:limits.routine24h,routine_owner_limit_24h:limits.routineOwner24h,...measured.total}),bindings};
    }
    const hostRows=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='w2_host_receipts'").get();
    out.recent=db.prepare(`SELECT e.effect_key,e.request_id,e.event_id,e.action_kind kind,e.state,e.reason,e.updated_ms,b.route FROM w2_effects e
      JOIN w2_bindings b ON b.binding_id=e.binding_id WHERE e.owner_ref=? ORDER BY e.updated_ms DESC,e.rowid DESC LIMIT 20`).all(owner)
      .map(r=>{
        const compatibility=r.kind!=='continue'||r.route.startsWith('t3:');
        let observations;
        if(hostRows&&!compatibility) {
          const accepted=db.prepare('SELECT accepted_ms FROM w2_host_acceptances WHERE effect_key=?').get(r.effect_key);
          const receipts=db.prepare(`SELECT stage,payload_b64,verified_ms FROM w2_host_receipts WHERE effect_key=?
            AND stage IN ('receiver_stored','turn_started') ORDER BY verified_ms DESC, rowid DESC LIMIT 12`).all(r.effect_key);
          const executed=receipts.find(x=>{
            if(x.stage!=='turn_started')return false;
            try { const evidence=JSON.parse(Buffer.from(x.payload_b64,'base64url')).execution;
              return evidence?.kind==='host_run'&&/^[-A-Za-z0-9_]{8,128}$/.test(evidence.run_id??''); }catch{return false;}
          });
          const stored=receipts.find(x=>x.stage==='receiver_stored');
          const watch=db.prepare('SELECT fetched_ms FROM w2_resume_fetch_watch WHERE effect_key=?').get(r.effect_key);
          observations={host_accepted_ledger_ms:accepted?.accepted_ms??null,receiver_input_stored_verified_ledger_ms:stored?.verified_ms??null,
            matching_turn_verified_ledger_ms:executed?.verified_ms??null,owner_read_observed_ledger_ms:watch?.fetched_ms??null,
            explicit_owner_use_recorded:r.state==='used'};
        }
        // Legacy input-marker receipts and T3 acknowledgments did not prove execution. Preserve their ledger/charge as written.
        const live=!compatibility&&HOST_RECEIPT_LIVE&&!(observations&&r.state==='turn_started'&&observations.matching_turn_verified_ledger_ms===null);
        const reason=r.route.startsWith('t3:')&&r.reason?.startsWith('host_accepted:t3')?
          r.reason.replace('host_accepted:t3','transport_accepted:t3'):r.reason;
        return {request_id:r.request_id||null,event_id:r.event_id,kind:r.kind,state:displayStage(r.state,live),reason,route:r.route,
          ledger_updated_ms:r.updated_ms,...(observations?{observations}:{})};
      }); // Ledger observation times only; cross-host lag cannot be inferred.
    return out;
  }

  // Owner job readback only. This is this job's retained ledger debit, not a provider bill or a rolling pool balance.
  function jobAccounting(owner,requestId) {
    const charged=db.prepare(`SELECT count(*) AS records,
      count(CASE WHEN action_kind='continue' AND state IN (${COUNTING_SQL}) THEN 1 END) AS turns,
      coalesce(sum(CASE WHEN action_kind='continue' AND state IN (${COUNTING_SQL}) THEN cost END),0) AS cost,
      count(CASE WHEN action_kind='attention' AND state IN (${COUNTING_SQL}) THEN 1 END) AS notices
      FROM w2_effects WHERE owner_ref=? AND request_id=?`).get(owner,requestId);
    if(!charged.records) return null;
    const last=db.prepare(`SELECT action_kind AS kind,state,reason,updated_ms AS recorded_at_ms FROM w2_effects
      WHERE owner_ref=? AND request_id=? AND state IN ('held','suppressed','retired','expired') AND reason IS NOT NULL
      ORDER BY updated_ms DESC,rowid DESC LIMIT 1`).get(owner,requestId);
    return {last_held:last?{...last}:null,charged_cap:{continue:{effects:charged.turns,reserved_cost_units:charged.cost},
      attention:{effects:charged.notices}}};
  }

  return {bind,selectAttentionRoute,reserve,markSending,startSending,sendRefusal,retry,transition,startRead,status,jobAccounting,retireExpired,noteRoomAt,get:row};
}
