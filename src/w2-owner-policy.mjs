// W2.1 owner policy for automatic continuation: the owner's IANA time zone, wall-clock quiet intervals and required presence,
// sealed per policy generation (docs/design/target-architecture-v3.md:360). Inbox delivery never reads this; only a start.

/** Presence is a positive indication from a human interaction surface and expires after at most five minutes (v3:360). */
export const PRESENCE_TTL_MS=5*60*1000;
export const MAX_QUIET_INTERVALS=8;
/** Lead-adopted v3-silent defaults (12-14): no quiet intervals and no presence requirement unless the owner sets them. */
export const DEFAULT_QUIET_INTERVALS=Object.freeze([]);
export const DEFAULT_PRESENCE_REQUIRED=false;
/** Session presence, not human presence (v3 Amendment 5 item 2): the Claude Code prompt hook runs `dalan wake present`, a call
 *  a model can also make. It is recorded and shown, and is unqualified for anything v3 gates on a human (v3:476). */
export const PRESENCE_SURFACES=Object.freeze(['user-prompt-hook']);
/** Presence sources qualified to satisfy `presence_required`. v1 has none, so that rule refuses wake on and every start. */
export const QUALIFIED_PRESENCE_SURFACES=Object.freeze([]);
/** False when the policy requires presence that no qualified source can give (v3:61, falsifier v3:64). */
export const presenceSourceQualified=policy=>policy?.presenceRequired!==true||QUALIFIED_PRESENCE_SURFACES.length>0;

/** The owner's continuation budget pools (v3:476 "owner opt-in sets existing budget pools"): auto-starts per rooted chain, per
 *  binding (a session or a T3 thread) and per owner in a rolling 24 hours. A policy that names none of a cap gets the v3:476
 *  proposed ceiling default (W2_LIMITS.continue in src/w2-effects.mjs); a named cap is a positive integer. */
export const POLICY_CAP_FIELDS=Object.freeze({chain:'cap_chain',binding24h:'cap_binding_24h',owner24h:'cap_owner_24h'});
const ATTENTION_CAP_FIELDS=Object.freeze({attentionBinding24h:'attention_cap_binding_24h',attentionOwner24h:'attention_cap_owner_24h'});
const ALL_CAP_FIELDS={...POLICY_CAP_FIELDS,...ATTENTION_CAP_FIELDS};
const POSITIVE=value=>Number.isSafeInteger(value)&&value>=1;

const NAT=value=>Number.isSafeInteger(value)&&value>=0;
const OWNER=/^[A-Za-z0-9_.:@-]{1,128}$/;
const CLOCK=/^([01][0-9]|2[0-3]):([0-5][0-9])$/;

function requireTransaction(db) { if(!db.isTransaction) throw new Error('w2_transaction_required'); }

export function migrateW2OwnerPolicy(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS w2_owner_policy(
      owner_ref TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>=1), time_zone TEXT NOT NULL,
      quiet_json TEXT NOT NULL, presence_required INTEGER NOT NULL CHECK(presence_required IN (0,1)),
      sealed_at_ms INTEGER NOT NULL, PRIMARY KEY(owner_ref,generation));
    CREATE TABLE IF NOT EXISTS w2_owner_presence(
      owner_ref TEXT NOT NULL, policy_generation INTEGER NOT NULL, surface TEXT NOT NULL,
      observed_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL,
      PRIMARY KEY(owner_ref,policy_generation,surface));
  `);
  // Policies sealed before the cap fields existed name no cap (NULL): they keep the v3:476 defaults.
  const columns=new Set(db.prepare("SELECT name FROM pragma_table_info('w2_owner_policy')").all().map(c=>c.name));
  for(const column of Object.values(ALL_CAP_FIELDS))
    if(!columns.has(column)) db.exec(`ALTER TABLE w2_owner_policy ADD COLUMN ${column} INTEGER CHECK(${column} IS NULL OR ${column}>=1)`);
}

/** The zone name as typed when this runtime's tzdata knows it, or null. Intl may report a current name under an older alias
 *  (Asia/Kolkata as Asia/Calcutta), so the typed name is kept. A bare UTC offset is not an IANA zone and is refused. */
export function canonicalTimeZone(timeZone) {
  if(typeof timeZone!=='string'||timeZone.length===0||timeZone.length>64||/^[+-]/.test(timeZone)) return null;
  try { new Intl.DateTimeFormat('en-US',{timeZone}); return timeZone; }
  catch { return null; }
}

const minutes=value=>{ const m=CLOCK.exec(value); return m?Number(m[1])*60+Number(m[2]):null; };
/** Parsed intervals as [startMinute,endMinute], or null when any entry is invalid. */
export function parseQuietIntervals(quiet) {
  if(!Array.isArray(quiet)||quiet.length>MAX_QUIET_INTERVALS) return null;
  const out=[];
  for(const entry of quiet) {
    if(!entry||typeof entry!=='object'||Object.keys(entry).sort().join()!=='end,start') return null;
    const start=minutes(entry.start), end=minutes(entry.end);
    if(start===null||end===null||start===end) return null;
    out.push([start,end]);
  }
  return out;
}

export function currentOwnerPolicy(db,owner) {
  const row=db.prepare(`SELECT * FROM w2_owner_policy WHERE owner_ref=? ORDER BY generation DESC LIMIT 1`).get(owner);
  if(!row) return null;
  let quiet=null; try { quiet=JSON.parse(row.quiet_json); } catch {}
  const caps=Object.fromEntries(Object.entries(POLICY_CAP_FIELDS).map(([cap,column])=>[cap,POSITIVE(row[column])?row[column]:null]));
  return {owner:row.owner_ref,generation:row.generation,timeZone:row.time_zone,quiet,
    presenceRequired:row.presence_required===1,sealedAt:row.sealed_at_ms,caps,
    attentionCaps:{binding24h:POSITIVE(row.attention_cap_binding_24h)?row.attention_cap_binding_24h:null,owner24h:POSITIVE(row.attention_cap_owner_24h)?row.attention_cap_owner_24h:null}};
}

/** A reseal changes only named policy fields, including each cap (R-166). */
export function sealOwnerPolicy(db,{owner,timeZone,quiet,presenceRequired,caps={},now}) {
  requireTransaction(db);
  if(typeof owner!=='string'||!OWNER.test(owner)||!NAT(now)) throw new Error('w2_owner_policy_invalid_input');
  const previous=currentOwnerPolicy(db,owner);
  if(timeZone===undefined) timeZone=previous?.timeZone;
  if(quiet===undefined) quiet=previous?.quiet??DEFAULT_QUIET_INTERVALS;
  if(presenceRequired===undefined) presenceRequired=previous?.presenceRequired??DEFAULT_PRESENCE_REQUIRED;
  if(!canonicalTimeZone(timeZone)) return {ok:false,reason:'invalid_time_zone'};
  if(!parseQuietIntervals(quiet)) return {ok:false,reason:'invalid_quiet_interval'};
  if(typeof presenceRequired!=='boolean') return {ok:false,reason:'invalid_presence_rule'};
  if(caps===null||typeof caps!=='object'||Array.isArray(caps)) return {ok:false,reason:'invalid_cap'};
  for(const [cap,value] of Object.entries(caps)) {
    if(!Object.hasOwn(ALL_CAP_FIELDS,cap)) return {ok:false,reason:'invalid_cap',cap};
    if(value!==undefined&&value!==null&&!POSITIVE(value)) return {ok:false,reason:'invalid_cap',cap};
  }
  const generation=(previous?.generation??0)+1;
  const stored=quiet.map(({start,end})=>({start,end}));
  const cap=name=>POSITIVE(caps[name])?caps[name]:Object.hasOwn(ATTENTION_CAP_FIELDS,name)
    ?previous?.attentionCaps?.[name==='attentionBinding24h'?'binding24h':'owner24h']??null:previous?.caps?.[name]??null;
  db.prepare(`INSERT INTO w2_owner_policy(owner_ref,generation,time_zone,quiet_json,presence_required,sealed_at_ms,${Object.values(ALL_CAP_FIELDS).join(',')})
    VALUES(${Array(6+Object.keys(ALL_CAP_FIELDS).length).fill('?').join(',')})`).run(owner,generation,timeZone,JSON.stringify(stored),presenceRequired?1:0,now,
    ...Object.keys(ALL_CAP_FIELDS).map(cap));
  return {ok:true,generation};
}

/** Local minute-of-day of an actual instant under the zone's tzdata. Both folds of a repeated hour map to the same wall time,
 *  so both are quiet; a skipped spring-forward wall time has no instant. */
function localMinute(timeZone,nowMs) {
  const parts=new Intl.DateTimeFormat('en-US',{timeZone,hourCycle:'h23',hour:'2-digit',minute:'2-digit'})
    .formatToParts(new Date(nowMs));
  const hour=Number(parts.find(p=>p.type==='hour')?.value), minute=Number(parts.find(p=>p.type==='minute')?.value);
  if(!Number.isInteger(hour)||!Number.isInteger(minute)) throw new Error('w2_local_time_unreadable');
  return hour*60+minute;
}

/** True when the instant is quiet. Any unreadable rule fails closed (quiet). Intervals are half-open [start,end). */
export function isQuietAt(policy,nowMs) {
  try {
    if(!canonicalTimeZone(policy?.timeZone)||!NAT(nowMs)) return true;
    const intervals=parseQuietIntervals(policy.quiet);
    if(!intervals) return true;
    const at=localMinute(policy.timeZone,nowMs);
    return intervals.some(([start,end])=>start<end?at>=start&&at<end:at>=start||at<end);
  } catch { return true; }
}

export function recordPresence(db,{owner,policyGeneration,surface,now}) {
  requireTransaction(db);
  if(!PRESENCE_SURFACES.includes(surface)) return {ok:false,reason:'presence_surface_unqualified'};
  if(typeof owner!=='string'||!OWNER.test(owner)||!NAT(now)) throw new Error('w2_owner_policy_invalid_input');
  const current=currentOwnerPolicy(db,owner);
  if(!current||current.generation!==policyGeneration) return {ok:false,reason:'presence_policy_stale'};
  const expiresAt=now+PRESENCE_TTL_MS;
  db.prepare(`INSERT INTO w2_owner_presence VALUES(?,?,?,?,?) ON CONFLICT(owner_ref,policy_generation,surface)
    DO UPDATE SET observed_at_ms=excluded.observed_at_ms,expires_at_ms=excluded.expires_at_ms`)
    .run(owner,policyGeneration,surface,now,expiresAt);
  return {ok:true,expiresAt};
}

/** The quiet-hours and presence half of the reservation gate. Read-only; call inside the reserve transaction. */
export function continuationPolicyGate(db,{owner,now}) {
  requireTransaction(db);
  const policy=typeof owner==='string'?currentOwnerPolicy(db,owner):null;
  if(!policy) return {ok:false,reason:'inbox_only:policy_missing'};
  if(!canonicalTimeZone(policy.timeZone)||!parseQuietIntervals(policy.quiet)||!NAT(now))
    return {ok:false,reason:'inbox_only:policy_invalid',policyGeneration:policy.generation};
  if(isQuietAt(policy,now)) return {ok:false,reason:'inbox_only:quiet_hours',policyGeneration:policy.generation};
  if(policy.presenceRequired) {
    if(!presenceSourceQualified(policy)) return {ok:false,reason:'inbox_only:presence_source_unqualified',policyGeneration:policy.generation};
    const present=QUALIFIED_PRESENCE_SURFACES.some(surface=>db.prepare(`SELECT 1 FROM w2_owner_presence WHERE owner_ref=?
      AND policy_generation=? AND surface=? AND ?<expires_at_ms`).get(owner,policy.generation,surface,now));
    if(!present) return {ok:false,reason:'inbox_only:presence_missing',policyGeneration:policy.generation};
  }
  return {ok:true,policyGeneration:policy.generation};
}
