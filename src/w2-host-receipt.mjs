// W2 host receipt (docs/design/target-architecture-v3.md:358,368,373,374). The bridge side of one automatic continuation:
// the paired installation logs in with its key, the Store accepts the start in one transaction, the installation starts the
// owner turn, then reports a signed receipt. Every state after `sending` is written here, through the effect ledger's
// compare-and-set (src/w2-effects.mjs). A `sending` row whose runner has gone is an authoritative "not accepted": acceptance
// is only ever a Store transaction, so nothing can accept it later.
import {createHash,randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {continuationPolicyGate} from './w2-owner-policy.mjs';
import {authenticateInstallation,holdInstallation,verifyInstallation,verifyReceiptSignature} from './w2-installation.mjs';
import {priorUse} from './owner-use.mjs';
import {retryBackoffMs} from './w2-effects.mjs';

/** v3:373: delivery to the host is capped at 3 attempts per 15 minutes, and only while the Store proves no acceptance. */
export const DELIVERY_ATTEMPTS=3;
export const DELIVERY_WINDOW_MS=15*60*1000;
export const W2_HOST_RECEIPT_PROTOCOL_VERSION=1;
export const RECEIPT_STAGES=Object.freeze(['turn_started','receiver_stored','uncertain','preaccept_rejected']);

const NAT=value=>Number.isSafeInteger(value)&&value>=0;
const DIGEST=/^[0-9a-f]{64}$/;
const sha=value=>createHash('sha256').update(value).digest('hex');
const requireTransaction=db=>{ if(!db.isTransaction) throw new Error('w2_transaction_required'); };

export function migrateW2HostReceipt(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS w2_host_acceptances(
      acceptance_seq INTEGER PRIMARY KEY AUTOINCREMENT, effect_key TEXT NOT NULL UNIQUE, installation_id TEXT NOT NULL,
      incarnation INTEGER NOT NULL, accepted_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS w2_host_receipts(
      receipt_id TEXT PRIMARY KEY, effect_key TEXT NOT NULL, installation_id TEXT NOT NULL, incarnation INTEGER NOT NULL,
      kid TEXT NOT NULL, stage TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('receipt','query')),
      payload_b64 TEXT NOT NULL, signature TEXT NOT NULL, observed_at_ms INTEGER, verified_ms INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS w2_host_receipts_effect ON w2_host_receipts(effect_key);
    CREATE TABLE IF NOT EXISTS w2_host_attempts(effect_key TEXT NOT NULL, attempt_ms INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS w2_host_attempts_effect ON w2_host_attempts(effect_key,attempt_ms);
    CREATE TABLE IF NOT EXISTS w2_resume_fetch_watch(
      effect_key TEXT PRIMARY KEY, request_id TEXT NOT NULL, installation_id TEXT NOT NULL, started_ms INTEGER NOT NULL,
      deadline_ms INTEGER NOT NULL, fetched_ms INTEGER, missed_ms INTEGER);
    CREATE INDEX IF NOT EXISTS w2_resume_fetch_watch_open ON w2_resume_fetch_watch(request_id) WHERE fetched_ms IS NULL AND missed_ms IS NULL;
    CREATE TABLE IF NOT EXISTS w2_resume_reads(request_id TEXT PRIMARY KEY, read_ms INTEGER NOT NULL);
  `);
}

/** How long a woken turn has to read the result or question it was woken for (named default; v3 is silent). */
export const RESUME_FETCH_WINDOW_MS=10*60*1000;
export const RESUME_NO_FETCH='resume_no_fetch';

/** A verified turn_started starts a watch: the woken turn must read that request within RESUME_FETCH_WINDOW_MS. A fast turn,
 *  or a receipt read back after a restart, may have read it already: a read since the reservation closes the watch at once. */
function watchResumeFetch(db,row,now) {
  const read=db.prepare('SELECT read_ms FROM w2_resume_reads WHERE request_id=?').get(row.request_id)?.read_ms;
  db.prepare('INSERT OR IGNORE INTO w2_resume_fetch_watch VALUES(?,?,?,?,?,?,NULL)')
    .run(row.effect_key,row.request_id,row.installation_id,now,now+RESUME_FETCH_WINDOW_MS,read>=row.reserved_ms?read:null);
}

/** An authorized owner read of a request (`/get`, including the recover read). Any reader of the id ends the watch: this proves
 *  that a fetch was absent, not which turn fetched. The last read of a request that has a wake is kept for a watch not yet
 *  open. Keeps no transcript text. */
export function noteResumeFetch(db,{requestId,now}) {
  db.prepare(`INSERT INTO w2_resume_reads SELECT ?,? WHERE EXISTS(SELECT 1 FROM w2_effects WHERE request_id=? AND action_kind='continue')
    ON CONFLICT(request_id) DO UPDATE SET read_ms=excluded.read_ms`).run(requestId,now,requestId);
  return db.prepare('UPDATE w2_resume_fetch_watch SET fetched_ms=? WHERE request_id=? AND fetched_ms IS NULL AND missed_ms IS NULL')
    .run(now,requestId).changes;
}
// Equals MASTER_ROUTE of src/w2-wake-service.mjs (which imports this module; a test pins the two together).
export const OWNER_SWITCH_ROUTE='harness:claude';

/** Close every watch past its deadline with no fetch: the effect records the typed reason (its state stays turn_started) and
 *  the installation is held unqualified, so wakes stop until the owner runs `dalan wake on` again. A wake reserved before the
 *  latest off-to-on switch still records its reason but does not hold again: the owner already decided after it. Both times
 *  come from the effect ledger's clock (reserved_ms, the master binding's updated_ms), never the wall clock, which jumps when
 *  the host resumes from sleep. `wake on` while wake is already on does not move that time, so a second turn that also read
 *  nothing holds again: new evidence, and holding fails closed. */
export function sweepResumeFetch(db,{now}) {
  requireTransaction(db);
  const missed=db.prepare(`SELECT w.*,e.reserved_ms FROM w2_resume_fetch_watch w LEFT JOIN w2_effects e ON e.effect_key=w.effect_key
    WHERE w.fetched_ms IS NULL AND w.missed_ms IS NULL AND w.deadline_ms<=?`).all(now);
  const lastOn=db.prepare("SELECT updated_ms FROM w2_bindings WHERE kind='continue' AND route=? AND enabled=1").get(OWNER_SWITCH_ROUTE)?.updated_ms??0;
  for(const w of missed) {
    db.prepare('UPDATE w2_resume_fetch_watch SET missed_ms=? WHERE effect_key=?').run(now,w.effect_key);
    db.prepare("UPDATE w2_effects SET reason=?,updated_ms=? WHERE effect_key=? AND state='turn_started'").run(RESUME_NO_FETCH,now,w.effect_key);
    // A watch whose effect row is gone has no reservation time. Its deadline (after the reservation) at or before the latest
    // `wake on` still proves the owner decided after it; otherwise hold (fail closed).
    const reserved=w.reserved_ms??(w.deadline_ms<=lastOn?-Infinity:Infinity);
    if(reserved>=lastOn) holdInstallation(db,{installationId:w.installation_id,reason:RESUME_NO_FETCH,effectKey:w.effect_key,now});
  }
  return missed.length;
}

/** The stop generation of a stopped session: its id and the uuid of its transcript's last record, as one digest. A session
 *  that someone resumed by hand after the wake was reserved has a different one, so the host accept refuses it. */
export function readStopGeneration(sessionId,transcriptPath) {
  let fd;
  try {
    fd=fs.openSync(transcriptPath,'r');
    const size=fs.fstatSync(fd).size, length=Math.min(size,1<<20), buffer=Buffer.alloc(length);
    if(fs.readSync(fd,buffer,0,length,size-length)!==length||fs.fstatSync(fd).size!==size)return null;
    const lines=buffer.toString('utf8').split('\n');
    for(let i=lines.length-1;i>=0;i--) {
      if(!lines[i].trim())continue;
      const record=JSON.parse(lines[i]); // an incomplete latest record cannot attest a stop
      if(!record||typeof record!=='object')return null;
      if(record.sessionId!==undefined&&record.sessionId!==sessionId)return null;
      if(record.type!=='user'&&record.type!=='assistant'&&record.uuid===undefined)continue;
      // A path and a UUID from a different transcript are not evidence that
      // the named conversation is the one the native host can continue.
      if(record.sessionId!==sessionId||typeof record.uuid!=='string'||!record.uuid)return null;
      return sha(`${sessionId}\n${record.uuid}`);
    }
  } catch { return null; } finally { if(fd!==undefined) fs.closeSync(fd); }
  return null;
}

const effectRow=(db,key)=>db.prepare('SELECT * FROM w2_effects WHERE effect_key=?').get(key);
const bindingRow=(db,id)=>db.prepare('SELECT * FROM w2_bindings WHERE binding_id=?').get(id);

/** The atomic host accept (v3:358). Checks, in this transaction: the installation's current credential and incarnation, that
 *  the effect is still `sending` for exactly this installation, generation, body, session and stop generation, that the binding
 *  is still enabled at the same generation (a revoke bumps it), the 15-minute window, and quiet hours and presence now.
 *  A refusal of a `sending` effect is final: it becomes rejected_before_accept and releases its credit.
 *  Only the exact authenticated attempt, or a durable fence on its original installation, can record a definitive
 *  negative acceptance. Wrong callback material is not proof of a refund. Trusted local delivery may also recheck
 *  the reservation's exact route and policy evidence synchronously in this transaction. The wake service also rechecks
 *  the route here inside the acceptance transaction: reserving a start is not permission to accept it after a catalog,
 *  qualification or owner-switch change. */
export function hostAccept(db,effects,{installationId,incarnation,credential,effectKey,generation,bodyDigest,sessionId,stopGeneration,
  currentStopGeneration,protectedWork=false,authorizeStart=null,authorityAtAccept,now,wallNow,checkRoute}) {
  if(!Number.isSafeInteger(wallNow)) throw new TypeError('w2_wall_time_required');
  requireTransaction(db);
  const row=typeof effectKey==='string'?effectRow(db,effectKey):null;
  if(!row) return {ok:false,stage:'preaccept_rejected',reason:'effect_unknown'};
  if(row.state!=='sending') return {ok:false,stage:'preaccept_rejected',reason:`effect_${row.state}`};
  const refuse=reason=>{
    effects.transition(effectKey,'sending','rejected_before_accept',`preaccept_rejected:${reason}`);
    return {ok:false,stage:'preaccept_rejected',reason};
  };
  const unproved=reason=>({ok:false,stage:'acceptance_unverified',reason});
  if(row.installation_id!==installationId||row.incarnation!==incarnation) return unproved('installation_mismatch');
  if(generation!==row.generation||bodyDigest!==row.body_digest) return unproved('effect_mismatch');
  if(sessionId!==row.session_id) return unproved('session_mismatch');
  if(!DIGEST.test(String(row.stop_generation))||stopGeneration!==row.stop_generation) return unproved('stop_generation_mismatch');
  const installation=verifyInstallation(db,{installationId,incarnation,credential,now:wallNow});
  if(!installation.ok) {
    if(['installation_revoked','incarnation_superseded'].includes(installation.reason))return refuse(installation.reason);
    return unproved(installation.reason);
  }
  if(installation.owner!==row.owner_ref) return unproved('installation_owner_mismatch');
  // A same-UID setup may continue ordinary work; protected work needs the isolated account.
  if(protectedWork===true&&!installation.qualified) return refuse('installation_unqualified');
  const binding=bindingRow(db,row.binding_id);
  if(!binding||binding.enabled!==1) return refuse('binding_revoked');
  if(binding.generation!==row.generation) return refuse('binding_changed');
  if(!NAT(now)||now>=row.expires_ms) return refuse('window_expired');
  if(currentStopGeneration!==row.stop_generation) return refuse('session_moved_on');
  if(authorizeStart) {
    let current=false;
    try { current=authorizeStart()===true; } catch { /* Authority could not be read. */ }
    if(!current) return refuse('binding_changed');
  }
  const policy=continuationPolicyGate(db,{owner:row.owner_ref,now:wallNow});
  if(!policy.ok) return refuse(policy.reason.replace(/^inbox_only:/,''));
  if(checkRoute) {
    let qualification;
    try { qualification=checkRoute(); } catch { /* no verified current route */ }
    if(qualification?.ok!==true) return refuse(qualification?.reason??'route_unqualified');
  }
  if(authorityAtAccept!==undefined) {
    let proof;
    try { proof=authorityAtAccept(); } catch { return unproved('route_unverified'); }
    if(proof?.ok!==true) {
      if(proof?.ok===false&&['route_unqualified','policy_changed'].includes(proof.reason))return refuse(proof.reason);
      return unproved('route_unverified');
    }
  }
  if(!effects.transition(effectKey,'sending','host_accepted','host_accepted')) return {ok:false,stage:'preaccept_rejected',reason:'effect_changed'};
  const seq=db.prepare('INSERT INTO w2_host_acceptances(effect_key,installation_id,incarnation,accepted_ms) VALUES(?,?,?,?)')
    .run(effectKey,installationId,incarnation,now).lastInsertRowid;
  return {ok:true,stage:'host_accepted',acceptance_seq:Number(seq)};
}

function decodeSigned({payload_b64:payloadB64,signature,kid}) {
  if(typeof payloadB64!=='string'||payloadB64.length>8192||typeof signature!=='string'||typeof kid!=='string') return null;
  const bytes=Buffer.from(payloadB64,'base64url');
  try { const payload=JSON.parse(bytes.toString('utf8')); return payload&&typeof payload==='object'?{bytes,payload}:null; } catch { return null; }
}

// Promote the ledger from a verified host stage. Only edges that exist are tried; a stage never moves an effect backwards.
function applyStage(effects,row,stage,reason) {
  const key=row.effect_key;
  if(stage==='turn_started') {
    if(row.state==='host_accepted') return effects.transition(key,'host_accepted','turn_started','turn_started');
    if(row.state==='uncertain') return effects.transition(key,'uncertain','turn_started','turn_started:readback');
    return false;
  }
  if(stage==='uncertain'||stage==='not_observed')
    return row.state==='host_accepted'?effects.transition(key,'host_accepted','uncertain',`uncertain:${reason}`):false;
  return false;
}

// Current owner/installation/binding, not merely a signature that was once valid.
function readbackAuthority(db,row,wallNow) {
  if(!row)return 'effect_unknown';
  const install=verifyInstallation(db,{installationId:row.installation_id,incarnation:row.incarnation,now:wallNow,needCredential:false});
  if(!install.ok)return install.reason;
  if(install.owner!==row.owner_ref)return 'installation_owner_mismatch';
  const binding=bindingRow(db,row.binding_id);
  if(!binding||binding.enabled!==1)return 'binding_revoked';
  if(binding.generation!==row.generation||binding.owner_ref!==row.owner_ref||binding.kind!==row.action_kind)return 'binding_changed';
  return null;
}
const sameReadback=(a,b)=>b&&['effect_key','generation','body_digest','installation_id','incarnation','binding_id','session_id']
  .every(key=>a[key]===b[key]);

/** Store a signed receipt from the installation and promote the effect. Verified against the current-incarnation key, and
 *  bound to the exact effect, generation and body: a receipt for anything else is refused and changes nothing. */
export function recordReceipt(db,effects,signed,{now,wallNow,source='receipt',queryId=null,expectedEffectKey=null}) {
  if(!Number.isSafeInteger(wallNow)) throw new TypeError('w2_wall_time_required');
  requireTransaction(db);
  const decoded=decodeSigned(signed??{});
  if(!decoded) return {ok:false,reason:'receipt_malformed'};
  const {bytes,payload}=decoded;
  if(payload.v!==W2_HOST_RECEIPT_PROTOCOL_VERSION||payload.kid!==signed.kid) return {ok:false,reason:'receipt_malformed'};
  if(source==='query'&&(typeof queryId!=='string'||payload.query_id!==queryId)) return {ok:false,reason:'query_id_mismatch'};
  if(source!=='query'&&Object.hasOwn(payload,'query_id')) return {ok:false,reason:'receipt_malformed'};
  if(expectedEffectKey!==null&&payload.effect_key!==expectedEffectKey) return {ok:false,reason:'receipt_effect_mismatch'};
  const allowed=source==='query'?[...RECEIPT_STAGES,'host_accepted','not_observed']:RECEIPT_STAGES;
  if(!allowed.includes(payload.stage)) return {ok:false,reason:'receipt_stage_invalid'};
  const proof=verifyReceiptSignature(db,{installationId:payload.installation_id,incarnation:payload.incarnation,kid:payload.kid,
    payload:bytes,signature:signed.signature,now:wallNow});
  if(!proof.ok) return proof;
  const row=effectRow(db,payload.effect_key);
  if(!row) return {ok:false,reason:'effect_unknown'};
  if(row.installation_id!==payload.installation_id||row.incarnation!==payload.incarnation||row.generation!==payload.generation||
    row.body_digest!==payload.body_digest) return {ok:false,reason:'receipt_effect_mismatch'};
  const refused=readbackAuthority(db,row,wallNow);
  if(refused)return {ok:false,reason:refused};
  if(payload.session_id!==row.session_id) return {ok:false,reason:'receipt_session_mismatch'};
  if(['turn_started','receiver_stored','host_accepted'].includes(payload.stage)) {
    const accepted=db.prepare('SELECT * FROM w2_host_acceptances WHERE effect_key=?').get(row.effect_key);
    if(!accepted||accepted.installation_id!==row.installation_id||accepted.incarnation!==row.incarnation||
      payload.acceptance_seq!==accepted.acceptance_seq) return {ok:false,reason:'receipt_acceptance_mismatch'};
  }
  // An input append, transport ACK or old installer receipt cannot attest execution of a matching run.
  if(payload.stage==='turn_started'&&(payload.execution?.kind!=='host_run'||
    typeof payload.execution.run_id!=='string'||!/^[-A-Za-z0-9_]{8,128}$/.test(payload.execution.run_id)))
    return {ok:false,reason:'receipt_execution_unproven'};
  const receiptId=source==='query'?`q_${queryId}`:payload.receipt_id;
  if(typeof receiptId!=='string'||!/^[A-Za-z0-9_-]{8,64}$/.test(receiptId)) return {ok:false,reason:'receipt_malformed'};
  if(source==='receipt'&&payload.session_id!==row.session_id)return {ok:false,reason:'receipt_session_mismatch'};
  const prior=db.prepare('SELECT effect_key,source,payload_b64,signature FROM w2_host_receipts WHERE receipt_id=?').get(receiptId);
  if(prior&&(prior.effect_key!==row.effect_key||prior.source!==source||prior.payload_b64!==signed.payload_b64||prior.signature!==signed.signature))
    return {ok:false,reason:'receipt_replay_mismatch'};
  const inserted=db.prepare(`INSERT OR IGNORE INTO w2_host_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(receiptId,row.effect_key,
    payload.installation_id,payload.incarnation,payload.kid,payload.stage,source,signed.payload_b64,signed.signature,
    NAT(payload.observed_at_ms)?payload.observed_at_ms:null,now).changes===1;
  if(!inserted) {
    const prior=db.prepare('SELECT effect_key,source,payload_b64,signature FROM w2_host_receipts WHERE receipt_id=?').get(receiptId);
    if(prior?.effect_key!==row.effect_key||prior.source!==source||prior.payload_b64!==signed.payload_b64||prior.signature!==signed.signature)
      return {ok:false,reason:'receipt_id_conflict'};
    return {ok:true,replayed:true,state:effectRow(db,row.effect_key).state};
  }
  const promoted=applyStage(effects,row,payload.stage,String(payload.reason??payload.stage).slice(0,120));
  // The owner may record its use (Store.integrated) before this receipt arrives, while the effect was host_accepted or
  // uncertain and markContinuationUsed had nothing to mark. Then the turn is used now, in this transaction, with no watch.
  if(promoted&&payload.stage==='turn_started') {
    if(priorUse(db,row.request_id)) markUsed(effects,effectRow(db,row.effect_key)); else watchResumeFetch(db,row,now);
  }
  return {ok:true,replayed:false,stage:payload.stage,state:effectRow(db,row.effect_key).state};
}

/** v3:358 "a pending reservation whose start never reached the host is released". Run at bridge start: no runner survives the
 *  bridge's stdio, so a `sending` row can no longer be accepted. Also return current host-accepted rows whose exact
 *  observer reply was lost, including an unexpired uncertain row with its acceptance still recorded. */
export function reconcileAfterRestart(db,effects,{skipT3=false}={}) { // no time parameter: the transitions stamp from the effects clock
  requireTransaction(db);
  // A T3 thread start (route t3:<thread>) never goes through the runner. Its `sending` call may have reached T3 before the
  // restart, so it is unknown, never a release; and no runner can read it back.
  const runnerRoute="binding_id NOT IN (SELECT binding_id FROM w2_bindings WHERE route GLOB 't3:*')";
  if(!skipT3) for(const {effect_key:key} of db.prepare(`SELECT effect_key FROM w2_effects WHERE state='sending' AND action_kind='continue' AND NOT (${runnerRoute})`).all())
    effects.transition(key,'sending','uncertain','uncertain:bridge_restarted');
  const sending=db.prepare(`SELECT effect_key FROM w2_effects WHERE state='sending' AND action_kind='continue' AND ${runnerRoute}`).all();
  for(const {effect_key:key} of sending) effects.transition(key,'sending','rejected_before_accept','rejected_before_accept:bridge_restarted');
  for(const {effect_key:key} of db.prepare(`SELECT effect_key FROM w2_effects WHERE action_kind='continue'
    AND state='host_accepted' ${skipT3?`AND ${runnerRoute}`:''} AND NOT EXISTS(SELECT 1 FROM w2_bindings b
      WHERE b.binding_id=w2_effects.binding_id AND b.enabled=1 AND b.generation=w2_effects.generation)`).all())
    holdReadback(effects,key,'receipt_binding_changed');
  return db.prepare(`SELECT effect_key FROM w2_effects WHERE action_kind='continue' AND ${runnerRoute}
    AND EXISTS(SELECT 1 FROM w2_bindings b WHERE b.binding_id=w2_effects.binding_id AND b.enabled=1 AND b.generation=w2_effects.generation)
    AND (state='host_accepted' OR (state='uncertain' AND expiry_noted_ms IS NULL AND EXISTS(SELECT 1 FROM w2_host_acceptances a
      WHERE a.effect_key=w2_effects.effect_key AND a.installation_id=w2_effects.installation_id AND a.incarnation=w2_effects.incarnation)))`).all().map(r=>r.effect_key);
}

/** The reason a turn becomes used: the owner use receipt (Store.integrated). A read is not use (v3:476). */
export const USED_OWNER_INTEGRATED='used:owner_integrated';
// turn_started -> used. A turn that never read its request keeps that fact next to the use.
function markUsed(effects,row) {
  return effects.transition(row.effect_key,'turn_started','used',
    row.reason&&row.reason!=='turn_started'?`${USED_OWNER_INTEGRATED};${row.reason}`:USED_OWNER_INTEGRATED);
}

/** The owner recorded its use of the continued result: a started turn is now used (v3:358 `used`, v3:476). */
export function markContinuationUsed(db,effects,{requestId}) {
  requireTransaction(db);
  return db.prepare("SELECT effect_key,reason FROM w2_effects WHERE request_id=? AND action_kind='continue' AND state='turn_started'").all(requestId)
    .filter(r=>markUsed(effects,r)).length;
}

/** Count one delivery attempt; 0 when this occurrence already had 3.
 *  One occurrence, one count (R-073): attempts made before the effect had a ledger row sit in w2_host_attempts and attempts after it
 *  in w2_attempts (which also carries the binding for the route share), so a row's count is the larger of the two. With a row, the
 *  attempt is written to the ledger here, in this transaction, before the runner is reached (lb91-133): a crash before the runner
 *  reports, or a second call meanwhile, reads it as used. The pre-row counter has no window (lb91-135): an occurrence that spent its
 *  attempts before any row existed stays exhausted once the 15 minutes roll over. */
export function takeDeliveryAttempt(db,{effectKey,now}) { return reserveDeliveryAttempt(db,{effectKey,now}).attempt; }

const occurrenceAttempts=(db,row)=>db.prepare(`SELECT count(*) n FROM w2_attempts a JOIN w2_effects e ON e.effect_key=a.effect_key
  WHERE e.owner_ref=? AND e.request_id=? AND e.event_id=? AND e.action_kind=?`).get(row.owner_ref,row.request_id,row.event_id,row.action_kind).n;

/** Bring the occurrence's ledger count up to `attempt` under `row`'s key. Attempts made before the row existed are folded in with
 *  the time they were made (w2_host_attempts), so the route share and its window read when they really started (lb91-134); their
 *  binding is the occurrence's, the only one it may ever start on (v3:452). Never adds a row the occurrence already counts, under
 *  this key or an earlier revision's. Returns the last row written, or null. */
function ledgerAttemptsUpTo(db,{row,attempt,at}) {
  const times=db.prepare('SELECT attempt_ms FROM w2_host_attempts WHERE effect_key=? ORDER BY attempt_ms,rowid').all(row.effect_key).map(r=>r.attempt_ms);
  let made=occurrenceAttempts(db,row), last=null;
  let n=db.prepare('SELECT COALESCE(MAX(n),0) n FROM w2_attempts WHERE effect_key=?').get(row.effect_key).n;
  for(;made<attempt;made++) {
    n++;
    last={effectKey:row.effect_key,n,bindingId:row.binding_id,startedMs:times[made]??at};
    db.prepare('INSERT INTO w2_attempts(effect_key,n,binding_id,started_ms) VALUES(?,?,?,?)').run(last.effectKey,last.n,last.bindingId,last.startedMs);
  }
  return last;
}

/** takeDeliveryAttempt with the ledger row it reserved ({effectKey,n,bindingId,startedMs}), or null when it wrote none. */
function reserveDeliveryAttempt(db,{effectKey,now}) {
  requireTransaction(db);
  // Before any reservation there is no row to bind to, so w2_host_attempts is the only durable counter.
  const preRow=db.prepare('SELECT count(*) n FROM w2_host_attempts WHERE effect_key=?').get(effectKey).n;
  const row=effectRow(db,effectKey);
  if(row) {
    const total=Math.max(occurrenceAttempts(db,row),preRow);
    if(total>=DELIVERY_ATTEMPTS) return {attempt:0,reservation:null};
    return {attempt:total+1,reservation:ledgerAttemptsUpTo(db,{row,attempt:total+1,at:now})};
  }
  if(preRow>=DELIVERY_ATTEMPTS) return {attempt:0,reservation:null};
  db.prepare('INSERT INTO w2_host_attempts VALUES(?,?)').run(effectKey,now);
  return {attempt:preRow+1,reservation:null};
}

/** Record that a start failed before the host accepted it, durably, under this occurrence's ledger counter. When that was the last
 *  allowed attempt, also settle the reserved row as held: nothing more may start, and a later authorized call finds it so. */
function recordFailedAttempt(db,effects,{effectKey,row,attempt,at,reason}) {
  // Bring the ledger count up to this attempt: attempts made before the row existed are folded in here when the row appeared during
  // the call, so the ledger count is never behind the driver's and a call after the last attempt reads none remaining.
  ledgerAttemptsUpTo(db,{row,attempt,at});
  if(attempt>=DELIVERY_ATTEMPTS) effects.transition(effectKey,'reserved','held',reason);
}

// --- the bridge-side driver: talks JSON lines to the installation runner over its stdio --------------------------------------

/** Where and how the runner runs. Isolated: the root-owned copy under the `dalan-wake` account, which starts the owner turn
 *  through the root-owned sudo helper. Same-UID: this bridge's own copy, visibly unqualified (v3:374). */
export function runnerCommand({isolation,runnerFile,stateDir,resumeCli,execPath=process.execPath,home=os.homedir()}) {
  if(isolation==='isolated-account') return {argv:['sudo','-n','-u','dalan-wake','/opt/dalan-wake/bin/node','/opt/dalan-wake/w2-wake-runner.mjs'],
    tail:['--state-dir','/var/lib/dalan-wake'],ownerExec:'sudo',env:{}};
  // The runner gets no other environment, so name this bridge's home: without it the woken turn reads the recorded default
  // home, which is a different bridge whenever this one runs from another home, and finds no such session. The bridge's home
  // is its HOME (src/server.mjs): the service unit sets HOME, and `dalan` sets HOME to DALAN_HOME before it starts a bridge.
  return {argv:[execPath,runnerFile],tail:['--state-dir',stateDir],ownerExec:'direct',
    env:{DALAN_RESUME_RUN_CLI:resumeCli,...(home?{DALAN_HOME:home}:{})}};
}

function lines(stream,onLine) {
  let buffer='';
  stream.setEncoding('utf8');
  stream.on('data',chunk=>{
    buffer+=chunk;
    if(buffer.length>1<<20) { buffer=''; return; }
    let i; while((i=buffer.indexOf('\n'))>=0) { const line=buffer.slice(0,i).trim(); buffer=buffer.slice(i+1); if(line) onLine(line); }
  });
}

/** Spawn the runner with `args` and answer its messages with `handle(message) -> reply|null`. Resolves with its last `done`
 *  or `error` message and exit code. A hard timeout kills it; whatever the Store recorded stands. */
export function talkToRunner(command,args,handle,{spawnImpl=spawn,timeoutMs=120000}={}) {
  return new Promise(resolve=>{
    let child, last=null, settled=false;
    const finish=code=>{ if(!settled) { settled=true; clearTimeout(timer); resolve({final:last,code}); } };
    try {
      child=spawnImpl(command.argv[0],[...command.argv.slice(1),...args,...command.tail],
        {stdio:['pipe','pipe','ignore'],shell:false,env:{PATH:process.env.PATH,...command.env}});
    } catch { resolve({final:null,code:null}); return; }
    const timer=setTimeout(()=>{ try { child.kill('SIGKILL'); } catch {} finish(null); },timeoutMs);
    child.on('error',()=>finish(null));
    child.on('close',code=>finish(code));
    child.stdin.on('error',()=>{});
    lines(child.stdout,line=>{
      let message; try { message=JSON.parse(line); } catch { return; }
      // The last line is the command's result: a `done`/`error`, or a bare signed answer from `query`.
      if(message?.op==='done'||message?.op==='error'||(message&&!message.op&&message.payload_b64)) { last=message; return; }
      let reply=null;
      try { reply=handle(message); } catch { reply={op:'refused',reason:'bridge_error'}; }
      if(reply&&!child.stdin.destroyed) child.stdin.write(JSON.stringify(reply)+'\n');
    });
  });
}

/** One automatic continuation start, end to end. `claim(credentialContext)` runs inside the Store transaction that also
 *  verifies the runner's key proof, so the ledger's gates see the fresh credential. It reserves the effect and makes it
 *  `sending`, returning {state:'sending', effectKey} or a refusal {state, reason}.
 *  Returns {state:'delivered'} only when the Store shows turn_started; else {state:'held'|'uncertain', reason}. */
export async function deliverContinuation({store,effects,command,installation,expectedKey,generation,bodyDigest,sessionId,
  stopGeneration,prompt,claim,currentStopGeneration,protectedWork=false,authorizeStart=null,checkRoute,authorityAtAccept,now,wallNow,talk=talkToRunner,queryId=()=>randomBytes(16).toString('base64url')}) {
  if(typeof now!=='function'||typeof wallNow!=='function')throw new TypeError('w2_clocks_required');
  const tx=fn=>store.transaction(fn);
  const db=store.db;
  // lb91-133: for a reserved row, the attempt is already in the ledger when the runner is spawned. markSending (inside the claim)
  // writes the started attempt itself, so the reservation is dropped first, in the claim's own transaction, and the attempt counts
  // once. A refused claim keeps it: a runner was spent on it. A claim that throws rolls the drop back with everything else.
  let reservation=null;
  const claimAttempt=claim;
  claim=context=>{
    const held=reservation; reservation=null;
    if(held) db.prepare('DELETE FROM w2_attempts WHERE effect_key=? AND n=?').run(held.effectKey,held.n);
    const r=claimAttempt(context);
    if(held&&r?.state!=='sending') db.prepare('INSERT OR IGNORE INTO w2_attempts(effect_key,n,binding_id,started_ms) VALUES(?,?,?,?)')
      .run(held.effectKey,held.n,held.bindingId,held.startedMs);
    return r;
  };
  for(;;) {
    const existing=effectRow(db,expectedKey);
    if(existing&&existing.state!=='reserved') return outcome(existing);
    const taken=tx(()=>reserveDeliveryAttempt(db,{effectKey:expectedKey,now:now()}));
    const attempt=taken.attempt; reservation=taken.reservation;
    if(!attempt) {
      // Out of attempts: a reserved row (older than the settling below) is closed now, so it stops counting as pending.
      if(existing) tx(()=>effects.transition(expectedKey,'reserved','held','inbox_only:delivery_attempts_exhausted'));
      return {state:'held',reason:'inbox_only:delivery_attempts_exhausted'};
    }
    let nonce=null, credential=null, reserved=false, accepted=false, unprovedAccept=false;
    const {final}=await talk(command,['start','--effect-key',expectedKey,'--generation',String(generation),'--body-digest',bodyDigest,
      '--session',sessionId,'--stop-generation',stopGeneration,'--prompt',prompt,'--owner-exec',command.ownerExec],message=>{
      if(message.op==='hello') {
        if(message.installation_id!==installation.installationId||message.incarnation!==installation.incarnation||
          message.kid!==installation.kid||message.effect_key!==expectedKey) return {op:'refused',reason:'installation_mismatch'};
        nonce=randomBytes(32).toString('base64url');
        return {op:'challenge',nonce};
      }
      if(message.op==='auth'&&nonce) {
        const used=nonce; nonce=null;
        try {
          return tx(()=>{
            const auth=authenticateInstallation(db,{installationId:installation.installationId,incarnation:installation.incarnation,
              kid:installation.kid,nonce:used,signature:message.signature,now:wallNow()});
            if(!auth.ok) return {op:'refused',reason:auth.reason};
            const r=claim({installationId:installation.installationId,incarnation:installation.incarnation,credential:auth.credential,
              sessionId,stopGeneration});
            if(r.state!=='sending') return {op:'refused',reason:r.reason??`effect_${r.state}`};
            // A different key means the ledger and this start disagree on the occurrence: undo the whole claim.
            if(r.effectKey!==expectedKey) throw Object.assign(new Error('effect_key_mismatch'),{refusal:'effect_key_mismatch'});
            reserved=true; credential=auth.credential;
            return {op:'credential',credential:auth.credential};
          });
        } catch(error) { return {op:'refused',reason:error.refusal??'bridge_error'}; }
      }
      if(message.op==='accept'&&reserved&&!accepted) {
        // The authenticated pipe is scoped to the occurrence it reserved, not any key the peer returns.
        if(message.credential!==credential||message.effect_key!==expectedKey) {
          unprovedAccept=true;
          return {op:'accept_result',ok:false,stage:'acceptance_unverified',reason:'attempt_binding_mismatch'};
        }
        const current=currentStopGeneration();
        const result=tx(()=>hostAccept(db,effects,{installationId:installation.installationId,
          incarnation:installation.incarnation,credential:message.credential,effectKey:expectedKey,generation:message.generation,
          bodyDigest:message.body_digest,sessionId:message.session_id,stopGeneration:message.stop_generation,currentStopGeneration:current,
          protectedWork,authorizeStart,authorityAtAccept,now:now(),wallNow:wallNow(),checkRoute}));
        accepted=result.stage!=='acceptance_unverified';
        if(!accepted)unprovedAccept=true;
        return {op:'accept_result',...result};
      }
      if(message.op==='receipt') {
        const r=tx(()=>recordReceipt(db,effects,message,{now:now(),wallNow:wallNow(),expectedEffectKey:expectedKey}));
        return {op:'receipt_result',ok:r.ok,...(r.ok?{}:{reason:r.reason})};
      }
      if(message.op==='bye') return null;
      return {op:'refused',reason:'unexpected_message'};
    });
    const row=effectRow(db,expectedKey);
    if(!row||row.state==='reserved') {
      // The runner never got as far as a reservation (not paired, sudo refused, died, stale state file).
      // Nothing was accepted, but respawning in this loop burns every attempt in milliseconds and loses the
      // real reason behind delivery_attempts_exhausted. Return pending once per call, keep the reason, and
      // let the caller's retry wait out the ledger backoff (a reserved row records it as next_attempt_ms,
      // the same field effects.retry schedules; markSending enforces it).
      if(final?.stage==='not_observed'||final===null) {
        const why=String(final?.reason??final?.error??(final===null?'runner_died_before_reserve':'not_observed')).slice(0,120);
        const reason=/^(inbox_only|suppressed):/.test(why)?why:`inbox_only:host_${why}`;
        // The attempt is durable before this returns, the last one included (R-073): a later call must not read an attempt remaining.
        if(row) tx(()=>recordFailedAttempt(db,effects,{effectKey:expectedKey,row,attempt,at:now(),reason}));
        if(attempt>=DELIVERY_ATTEMPTS) return {state:'held',reason};
        const retryInMs=retryBackoffMs(attempt);
        if(row) tx(()=>db.prepare('UPDATE w2_effects SET next_attempt_ms=?,reason=? WHERE effect_key=? AND state=?')
          .run(now()+retryInMs,reason,expectedKey,'reserved'));
        return {state:'pending',reason,retryInMs};
      }
      if(!row) {
      // A ledger refusal from the claim already carries its typed reason; only a runner-side failure is a host_ reason.
      const why=String(final?.reason??final?.error??'refused');
      return {state:'held',reason:/^(inbox_only|suppressed):/.test(why)?why:`inbox_only:host_${why}`};
      }
      return outcome(row);
    }
    if(row.state==='sending') {
      // The runner left without an accept. The Store is the only place acceptance happens, so this is a pre-accept negative.
      tx(()=>unprovedAccept
        ?effects.transition(expectedKey,'sending','uncertain','uncertain:acceptance_binding_unverified')
        :effects.transition(expectedKey,'sending','rejected_before_accept','rejected_before_accept:runner_left'));
      return outcome(effectRow(db,expectedKey));
    }
    if(row.state==='host_accepted') await readBack({store,effects,command,row,queryId:queryId(),talk,now,wallNow});
    return outcome(effectRow(db,expectedKey));
  }
}

/** v3:373 query(effect_key, generation, body_digest): ask the installation, read-only, what it observed, and settle a missing
 *  receipt from its signed answer. No answer, or not_observed after an acceptance, leaves the effect uncertain: never resent. */
function holdReadback(effects,key,reason) {
  return effects.transition(key,'host_accepted','uncertain',`uncertain:readback_${reason}`);
}

export async function readBack({store,effects,command,row,queryId,talk=talkToRunner,now,wallNow}) {
  if(typeof now!=='function'||typeof wallNow!=='function')throw new TypeError('w2_clocks_required');
  if(typeof queryId!=='string'||!/^[A-Za-z0-9_-]{8,62}$/.test(queryId))return {ok:false,reason:'query_id_invalid'};
  const started=wallNow();
  const gate=()=>{
    const current=effectRow(store.db,row.effect_key);
    return !sameReadback(row,current)?'receipt_effect_mismatch':readbackAuthority(store.db,current,wallNow());
  };
  const refused=store.transaction(()=>{
    const reason=gate();
    // A re-bound or disabled route no longer vouches for this accepted effect: it stays uncertain, never resent.
    if(reason==='binding_changed'||reason==='binding_revoked') { holdReadback(effects,row.effect_key,'receipt_binding_changed'); return 'receipt_binding_changed'; }
    return reason;
  });
  if(refused)return {ok:false,reason:refused};
  const {final}=await talk(command,['query','--effect-key',row.effect_key,'--generation',String(row.generation),
    '--body-digest',row.body_digest,'--query-id',queryId,'--session',row.session_id],()=>null,{timeoutMs:30000});
  return store.transaction(()=>{
    const refused=gate();
    if(refused)return {ok:false,reason:refused};
    const received=wallNow();
    const payload=decodeSigned(final??{})?.payload;
    const exact=payload&&payload.effect_key===row.effect_key&&payload.generation===row.generation&&payload.body_digest===row.body_digest&&
      payload.installation_id===row.installation_id&&payload.incarnation===row.incarnation;
    const fresh=NAT(started)&&NAT(received)&&received>=started&&received-started<60000;
    const answer=!fresh?{ok:false,reason:'query_window_expired'}:exact?
      recordReceipt(store.db,effects,final,{now:now(),wallNow:received,source:'query',queryId,expectedEffectKey:row.effect_key}):
      {ok:false,reason:payload?'receipt_effect_mismatch':'no_answer'};
    if(!answer.ok&&effectRow(store.db,row.effect_key)?.state==='host_accepted')
      holdReadback(effects,row.effect_key,answer.reason);
    return answer;
  });
}

function outcome(row) {
  if(row.state==='turn_started'||row.state==='used') return {state:'delivered',effectKey:row.effect_key};
  if(['host_accepted','uncertain'].includes(row.state)) return {state:'uncertain',reason:row.reason??row.state,effectKey:row.effect_key};
  return {state:'held',reason:row.reason??row.state,effectKey:row.effect_key};
}
