// v3 W1.2 "Explicit retirement": the one non-proof way an owner frees the lane of a stop-unproved hold.
// A hold (stop_unproved_holds) opens one debt review. The owner may retire that one named charge, accepting that the old
// run may still be working, only when the pool's retirement policy is on, the cooling floor has passed, the rolling
// 24-hour allowance is left, and the old epoch can no longer obtain mediated writes. Retirement is not stop proof: the
// review records the stop as unknown. At the cutoff an undecided review is retained (the lane stays charged); only an
// explicit linked re-review can try again. Amendment 1 (PR #983): on a one-owner bridge the owner holds both roles, so
// the decision record says it is not independent approval.
// M-347 (Lead ruling B, the one-owner subset of v3:226-230): the review journals its explicit next owner (the bridge's one
// owner); a decision names the charge and the policy generation it saw and carries the owner issuer, the fingerprint of the
// operator key the server verified (the one-owner bridge's owner proof), so an actor string alone cannot decide. A signature
// by a distinct pool operator, the tenant dimension and a second principal are deferred by v3 Amendment 1 item 4.
import { createHash, randomUUID } from 'node:crypto';
import { w1Live } from './w1-chooser.mjs';
import { DEFAULT_TENANT } from './w1-pool.mjs';
import { tenantPartitionsUnbuilt, TENANT_PARTITIONS_UNBUILT } from './w1-tenants.mjs';

// v3 W1.2 proposed numbers.
export const W1_DEFAULT_COOLING_MS=30*60000;
export const W1_DEFAULT_REVIEW_MS=24*3600000;
// v3: "opt-in initial proposed maximum one per rolling 24 hours per pool".
export const W1_DEFAULT_ALLOWANCE_PER_24H=1;
// W1 v3-silent: the bound on pending reviews per pool (v3 says "Admit only bounded pending reviews"); 8 is the brief's default.
export const W1_DEFAULT_MAX_PENDING=8;
const ALLOWANCE_WINDOW_MS=24*3600000;
export const LINKED_REVIEW_REASONS=['new_evidence','late_consent','cooling_completed'];
const ROLES_NOTE='single owner holds both roles; not independent approval';
const DEFERRED_NOTE='signature by a distinct pool operator, the tenant dimension and a second principal: deferred by v3 Amendment 1 item 4 until a second tenant is enrolled';
// v3:228 "explicit next owner": on a one-owner bridge the one enrolled tenant owner owes every decision (Amendment 1 item 2).
const NEXT_OWNER=DEFAULT_TENANT;

export const w1RetirementSchema=`
  CREATE TABLE IF NOT EXISTS w1_retirement_policy(
    pool TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
    cooling_ms INTEGER NOT NULL DEFAULT ${W1_DEFAULT_COOLING_MS}, review_ms INTEGER NOT NULL DEFAULT ${W1_DEFAULT_REVIEW_MS},
    allowance_per_24h INTEGER NOT NULL DEFAULT ${W1_DEFAULT_ALLOWANCE_PER_24H}, max_pending INTEGER NOT NULL DEFAULT ${W1_DEFAULT_MAX_PENDING},
    require_physical_headroom INTEGER NOT NULL DEFAULT 0 CHECK(require_physical_headroom IN (0,1)),
    generation INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS w1_debt_reviews(
    review_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, claim_id TEXT NOT NULL, epoch INTEGER NOT NULL, held_at TEXT NOT NULL, pool TEXT NOT NULL,
    opened_at TEXT NOT NULL, cutoff_at TEXT NOT NULL, cooling_until TEXT NOT NULL,
    previous_review_id TEXT REFERENCES w1_debt_reviews(review_id),
    state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','retired_risk_accepted','retained')),
    reason TEXT, decided_at TEXT, decided_by TEXT, policy_generation INTEGER, audit_json TEXT,
    disposition TEXT, disposition_at TEXT, disposition_json TEXT, next_owner TEXT, issuer TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS w1_debt_reviews_one_open ON w1_debt_reviews(request_id,claim_id) WHERE state='open';
  CREATE INDEX IF NOT EXISTS w1_debt_reviews_pool ON w1_debt_reviews(pool,state,decided_at);
  CREATE TRIGGER IF NOT EXISTS w1_debt_reviews_no_delete BEFORE DELETE ON w1_debt_reviews
    BEGIN SELECT RAISE(ABORT,'w1 debt reviews are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS w1_debt_reviews_decided_immutable BEFORE UPDATE ON w1_debt_reviews
    WHEN OLD.state<>'open' OR NEW.review_id IS NOT OLD.review_id OR NEW.request_id IS NOT OLD.request_id
      OR NEW.claim_id IS NOT OLD.claim_id OR NEW.epoch IS NOT OLD.epoch OR NEW.held_at IS NOT OLD.held_at OR NEW.pool IS NOT OLD.pool
      OR NEW.opened_at IS NOT OLD.opened_at OR NEW.cutoff_at IS NOT OLD.cutoff_at OR NEW.cooling_until IS NOT OLD.cooling_until
      OR NEW.previous_review_id IS NOT OLD.previous_review_id
    BEGIN SELECT RAISE(ABORT,'a decided w1 debt review is immutable'); END;`;

// M-347: databases made before next_owner and issuer gain them (additive; an older binary ignores the columns). An open review
// is an obligation of the bridge's one owner, so it is journaled to that owner now. Idempotent: safe on every open.
export function migrateW1Retirement(db) {
  for(const column of ['next_owner','issuer'])
    if(!db.prepare("SELECT 1 FROM pragma_table_info('w1_debt_reviews') WHERE name=?").get(column)) db.exec(`ALTER TABLE w1_debt_reviews ADD COLUMN ${column} TEXT`);
  db.prepare("UPDATE w1_debt_reviews SET next_owner=? WHERE state='open' AND next_owner IS NULL").run(NEXT_OWNER);
}

// The owner issuer of a retirement decision: a fingerprint of the operator key, never the key. The server derives it from the
// key it verified on the admin socket; the Store is given the one for its current key (Store option ownerIssuer).
export function ownerIssuerFingerprint(operatorKey) {
  if(typeof operatorKey!=='string'||!operatorKey) throw new Error('owner issuer needs the operator key');
  return `operator_key:${createHash('sha256').update(`dalan-w1-retirement-issuer:${operatorKey}`).digest('hex').slice(0,32)}`;
}

const OWNER_ACTORS=new Set(['operator','owner']);
const refuse=(reason,message,fields={})=>Object.assign(new Error(JSON.stringify({error:reason,kind:'retirement_refused',message,...fields})),{code:reason,retirementRefusal:{reason,...fields}});
const ms=iso=>Date.parse(iso);

// W1 v3-silent: the pool of a held claim is its worker (one owner per bridge, so the fairness domain is that worker's lanes).
const poolOf=hold=>hold.worker;

// The job a hold belongs to. A job the owner cancelled, or the W4 deadline ended as execution_unknown, is terminal: its hold
// still charges the lane (chargesWithoutStopProof) and only stop proof or this retirement frees it. It is never requeued.
const jobOf=(store,id)=>store.db.prepare('SELECT status,cancelled_at,cancelled_reason FROM assignments WHERE request_id=?').get(id)??null;
const isTerminalCancelled=job=>job?.status==='cancelled';
// R-055: a job that finished (under a newer epoch) has ended just as a cancelled one has; retirement frees its old hold only.
const jobEnded=job=>job?.status==='cancelled'||job?.status==='finished';
// Audit ruling R4 (W1-26, W1-32): the provider physical ceiling is the owner-recorded provider_physical_ceiling in limits.json.
// W1 v3-silent: a retired charge may still be running and no stop proof will arrive for it, so it counts against the
// ceiling for good (re-pairing cannot create capacity).
const retiredStillPossiblyRunning=(store,pool)=>store.db.prepare("SELECT count(*) n FROM w1_debt_reviews WHERE pool=? AND state='retired_risk_accepted'").get(pool).n;
// M-106 (v3:228): the latest new relevant observation of the held run after its hold, or null: a call of that claim the bridge
// refused (fenced_call_refusals, tool calls included), late evidence or a late report of that claim, and an issued credential
// of its worker that an owner revoked or that expired (tool grants). Reading it never moves the decision cutoff.
// R-056 (v3:228 "issued bounded mediated credentials"): only a credential issued to this run before its hold counts: for the
// expiry arm, issued no earlier than the held claim was claimed (either worker form), and scoped to this request where the
// scope names one. A grant
// made after the hold (the old epoch is already fenced) or an assignment grant scoped to another job is not one, so
// unrelated grant churn cannot push the cooling floor past the cutoff. New revokes name the exact issuance row and the scoped
// request. Worker-wide grants have no request identity; their timing is only evidence of potential availability. Legacy revokes
// retain the original conservative rule: unless all earlier same-tool, same-worker grants were after the hold, count the revoke.
function lastObservation(store,review) {
  const now=new Date(store.nowMs()).toISOString();
  const grantExpiry="COALESCE(g.expires_at,CASE WHEN json_valid(g.scope) THEN json_extract(g.scope,'$.expires_at') END)";
  const rows=store.db.prepare(`SELECT 'fenced_call_refusal' kind,max(last_at) at FROM fenced_call_refusals WHERE request_id=? AND claim_id=?
    UNION ALL SELECT 'late_evidence',max(created_at) FROM late_evidence WHERE request_id=? AND claim_id=?
    UNION ALL SELECT 'late_report',max(created_at) FROM reports WHERE request_id=? AND claim_id=? AND late=1
    UNION ALL SELECT 'grant_revoked',max(r.at) FROM tool_registry_log r WHERE r.kind='revoke' AND r.worker=?
      AND r.outcome<>'no_grant'
      AND ((r.grant_id IS NULL AND COALESCE((SELECT max(julianday(g.at)<=julianday(?)) FROM tool_registry_log g
        WHERE g.kind='grant' AND g.tool IS r.tool AND g.worker=r.worker AND g.id<r.id),1))
        OR (r.grant_id IS NOT NULL AND (r.request_id IS NULL OR r.request_id=?) AND EXISTS(
          SELECT 1 FROM tool_registry_log g WHERE g.id=r.grant_id AND g.kind='grant' AND g.worker=r.worker AND g.tool IS r.tool
            AND g.id<r.id AND julianday(g.at)<=julianday(?))))
    UNION ALL SELECT 'grant_expired',max(${grantExpiry}) FROM tool_grants g
      WHERE (g.worker=? OR (g.worker=? AND CASE WHEN json_valid(g.scope) THEN json_extract(g.scope,'$.request_id')=? END))
        AND (CASE WHEN json_valid(g.scope) THEN json_extract(g.scope,'$.request_id') END IS NULL
          OR CASE WHEN json_valid(g.scope) THEN json_extract(g.scope,'$.request_id') END=?)
        AND julianday(g.granted_at)>=julianday((SELECT claimed_at FROM claims WHERE request_id=? AND claim_id=? AND epoch=?))
        AND julianday(g.granted_at)<=julianday(?) AND ${grantExpiry} IS NOT NULL AND ${grantExpiry}<=?`)
    .all(review.request_id,review.claim_id,review.request_id,review.claim_id,review.request_id,review.claim_id,
      review.pool,review.held_at,review.request_id,review.held_at,
      review.pool,`@${review.pool}`,review.request_id,review.request_id,
      review.request_id,review.claim_id,review.epoch,review.held_at,now);
  let latest=null;
  for(const row of rows) if(row.at&&ms(row.at)>ms(review.held_at)&&(!latest||ms(row.at)>ms(latest.at))) latest={kind:row.kind,at:row.at};
  return latest;
}
// v3: cooling is 30 minutes after the later of the terminal and fence times and any new observation; the stored floor is the
// fence time (the hold). A linked review keeps that stored floor; the live terms are read again at every decision.
function coolingUntilMs(store,review,policy) {
  const job=jobOf(store,review.request_id);
  const terminal=isTerminalCancelled(job)&&job.cancelled_at?ms(job.cancelled_at)+policy.cooling_ms:0;
  const seen=lastObservation(store,review);
  return Math.max(ms(review.cooling_until),terminal,seen?ms(seen.at)+policy.cooling_ms:0);
}

// The stored policy, with `enabled` taken from limits.json held_run_retirement when that names the pool (enabled_source
// says which). W1 v3-silent: the config switch exists so the owner can turn retirement on or off without the CLI; it does
// not change the generation, so a decision still binds the stored policy generation.
// W1-46 (v3 Amendment 1 item 3): the hold reason prefix of an owner abandon of a live claim whose stop is unproved (Store.abandon).
// The abandoned run cannot come back, so its lane is freed only by stop proof or by this retirement.
export const OWNER_ABANDON_HOLD='owner_abandoned';
const ownerAbandoned=hold=>typeof hold?.reason==='string'&&hold.reason.startsWith(`${OWNER_ABANDON_HOLD}:`);
// The /abandon reply for such a hold names only the routes that free its lane on this bridge now, with the checks they take.
export function ownerAbandonRoute(store,hold) {
  const pool=poolOf(hold),policy=retirementPolicy(store,pool),review=openReviewFor(store,hold);
  // W1-46b: a native protocol run has no release tool and never a fence basis; only a stop observation (observe_stop) proves its stop.
  const proof=store.isProtocolJob(hold.request_id)
    ?'Its lane stays held until a stop observer enrolled for this run reports that it stopped (observe_stop); then the job is requeued. If no observer is enrolled for it, only retirement frees it.'
    :`Its lane stays held until the host proves the run stopped; then the job is requeued. The abandoned run cannot release it.`;
  if(!policy.enabled) return `${proof} Retiring a held run without proof is off for ${pool} (it is off by default), so abandoning it again is refused.`;
  if(!review) return `${proof} No retirement review could be opened for it (${pool} already has ${policy.max_pending} pending), so it cannot be retired now.`;
  const blocker=retirementBlocker(store,review,hold,policy,{ignoreCooling:true});
  if(blocker) return `${proof} It cannot be retired now (${blocker.reason}): ${blocker.message}`;
  return `${proof} After its cooling floor ends at ${new Date(coolingUntilMs(store,review,policy)).toISOString()} and before its decision cutoff ${review.cutoff_at}, you may retire it without proof: `+
    `dalan retire decide ${review.review_id} --generation ${policy.generation}, within ${pool}'s risk allowance of ${policy.allowance_per_24h} per 24 hours. `+
    'Retiring it ends the job: it is not run again, so submit a new job for any further work. Abandoning it again does not retire it.';
}

export function retirementPolicy(store,pool) {
  const row=store.db.prepare('SELECT * FROM w1_retirement_policy WHERE pool=?').get(pool);
  const stored=row?{...row,enabled:row.enabled===1,require_physical_headroom:row.require_physical_headroom===1}:
    {pool,enabled:false,cooling_ms:W1_DEFAULT_COOLING_MS,review_ms:W1_DEFAULT_REVIEW_MS,allowance_per_24h:W1_DEFAULT_ALLOWANCE_PER_24H,
      max_pending:W1_DEFAULT_MAX_PENDING,require_physical_headroom:false,generation:0,updated_at:null,updated_by:null};
  const configured=store.limits?.heldRunRetirement?.[pool];
  return typeof configured==='boolean'?{...stored,enabled:configured,enabled_source:'limits.json held_run_retirement'}:{...stored,enabled_source:'policy'};
}

// Owner-only, witnessed by the current generation. A worker never reaches this (admin socket, operator key).
export function setRetirementPolicy(store,pool,{generation,actor,...changes}) {
  if(!OWNER_ACTORS.has(actor)) throw refuse('not_owner','Only the bridge owner can change the retirement policy.');
  if(typeof pool!=='string'||!/^[a-z][a-z0-9_-]{0,31}$/.test(pool)) throw new Error('invalid pool');
  return store.transaction(()=>{
    const current=retirementPolicy(store,pool);
    if(generation!==current.generation) throw refuse('stale_generation',`The retirement policy for ${pool} is at generation ${current.generation}; show it again and retry with that generation.`,{pool,generation:current.generation});
    const next={...current};
    const int=(name,min,max)=>{
      if(changes[name]===undefined) return;
      if(!Number.isSafeInteger(changes[name])||changes[name]<min||changes[name]>max) throw new Error(`invalid ${name}`);
      next[name]=changes[name];
    };
    const bool=name=>{
      if(changes[name]===undefined) return;
      if(typeof changes[name]!=='boolean') throw new Error(`invalid ${name}`);
      next[name]=changes[name];
    };
    if(changes.enabled!==undefined&&current.enabled_source!=='policy')
      throw refuse('enabled_by_limits_json',`limits.json held_run_retirement sets retirement for ${pool}; change it there and restart the bridge.`,{pool});
    bool('enabled'); bool('require_physical_headroom');
    int('cooling_ms',W1_DEFAULT_COOLING_MS,7*86400000); // v3: a cooling floor; it is never shortened below the proposed 30 minutes
    int('review_ms',60000,30*86400000); int('allowance_per_24h',0,24); int('max_pending',1,256);
    const unknown=Object.keys(changes).filter(k=>!['enabled','require_physical_headroom','cooling_ms','review_ms','allowance_per_24h','max_pending'].includes(k));
    if(unknown.length) throw new Error(`unknown retirement policy field: ${unknown.join(', ')}`);
    store.withPoolWitness(()=>{
      store.db.prepare(`INSERT INTO w1_retirement_policy(pool,enabled,cooling_ms,review_ms,allowance_per_24h,max_pending,require_physical_headroom,generation,updated_at,updated_by)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(pool) DO UPDATE SET enabled=excluded.enabled,cooling_ms=excluded.cooling_ms,review_ms=excluded.review_ms,
        allowance_per_24h=excluded.allowance_per_24h,max_pending=excluded.max_pending,require_physical_headroom=excluded.require_physical_headroom,
        generation=excluded.generation,updated_at=excluded.updated_at,updated_by=excluded.updated_by`)
        .run(pool,(changes.enabled??(store.db.prepare('SELECT enabled FROM w1_retirement_policy WHERE pool=?').get(pool)?.enabled===1))?1:0,next.cooling_ms,next.review_ms,next.allowance_per_24h,next.max_pending,next.require_physical_headroom?1:0,current.generation+1,store.stamp(),actor);
    });
    return retirementPolicy(store,pool);
  });
}

// A review belongs to one hold instance: a run that came back and expired again is held again on the same row, with a new held_at.
const openReviewFor=(store,hold)=>store.db.prepare("SELECT * FROM w1_debt_reviews WHERE request_id=? AND claim_id=? AND held_at=? AND state='open'").get(hold.request_id,hold.claim_id,hold.held_at)??null;
function closeReviewInTransaction(store,review,reason,extra={}) {
  store.db.prepare("UPDATE w1_debt_reviews SET state='retained',reason=?,decided_at=?,decided_by='system',audit_json=? WHERE review_id=? AND state='open'")
    .run(reason,store.stamp(),JSON.stringify({retained:reason,cutoff_at:review.cutoff_at,stop:'unknown',...extra,
      ...(review.disposition?{last_disposition:{reason:review.disposition,at:review.disposition_at}}:{}),...(review.audit_json?{request:JSON.parse(review.audit_json)}:{})}),review.review_id);
}
const pendingCount=(store,pool)=>store.db.prepare("SELECT count(*) n FROM w1_debt_reviews WHERE pool=? AND state='open'").get(pool).n;

// Opens the one debt review of a hold. Returns the review, or {refused:'review_capacity'} when the pool has its bound of
// pending reviews (the hold itself is unaffected: the lane stays charged, and the sweep opens the review once room frees).
export function openDebtReviewInTransaction(store,hold,{previous=null}={}) {
  if(!store.db.isTransaction) throw new Error('w1 debt review requires a transaction');
  const existing=openReviewFor(store,hold);
  if(existing) return existing;
  // An open review of an earlier hold instance of this claim (the run came back, then expired again) ended with that hold.
  const stale=store.db.prepare("SELECT * FROM w1_debt_reviews WHERE request_id=? AND claim_id=? AND state='open'").get(hold.request_id,hold.claim_id);
  if(stale) closeReviewInTransaction(store,stale,'charge_resolved: holder_returned',{lane:'released by its own resolution'});
  // A hold gets one original review. Only an explicit linked re-review (openLinkedReview) opens another.
  if(!previous&&store.db.prepare('SELECT 1 FROM w1_debt_reviews WHERE request_id=? AND claim_id=? AND held_at=?').get(hold.request_id,hold.claim_id,hold.held_at)) return null;
  const pool=poolOf(hold),policy=retirementPolicy(store,pool);
  if(pendingCount(store,pool)>=policy.max_pending) return {refused:'review_capacity',pool,max_pending:policy.max_pending};
  const now=store.nowMs();
  // The cooling floor counts from the hold (the fence time); a linked review keeps it, never extending it retroactively.
  // W1 v3-silent: the decision cutoff counts from when the review opens; normally that is the hold time itself.
  const cooling=previous?previous.cooling_until:new Date(ms(hold.held_at)+policy.cooling_ms).toISOString();
  const review={review_id:`w1rev_${randomUUID()}`,request_id:hold.request_id,claim_id:hold.claim_id,epoch:hold.epoch,pool,
    opened_at:new Date(now).toISOString(),cutoff_at:new Date(now+policy.review_ms).toISOString(),cooling_until:cooling,previous_review_id:previous?.review_id??null};
  // v3:228: the obligation is journaled with its one original cutoff and an explicit next owner.
  store.db.prepare(`INSERT INTO w1_debt_reviews(review_id,request_id,claim_id,epoch,held_at,pool,opened_at,cutoff_at,cooling_until,previous_review_id,next_owner)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(review.review_id,review.request_id,review.claim_id,review.epoch,hold.held_at,review.pool,review.opened_at,review.cutoff_at,review.cooling_until,review.previous_review_id,NEXT_OWNER);
  return store.db.prepare('SELECT * FROM w1_debt_reviews WHERE review_id=?').get(review.review_id);
}

const usedAllowance=(store,pool)=>store.db.prepare("SELECT count(*) n FROM w1_debt_reviews WHERE pool=? AND state='retired_risk_accepted' AND decided_at>?")
  .get(pool,new Date(store.nowMs()-ALLOWANCE_WINDOW_MS).toISOString()).n;

// Why this charge cannot be retired now, or null. Shared by a decision and by the cutoff (which records the reason).
// ignoreCooling: the checks that do not wait on the floor, so a reply can name a blocker the floor would otherwise hide.
function retirementBlocker(store,review,hold,policy,{ignoreCooling=false}={}) {
  const now=store.nowMs();
  if(!policy.enabled) return {reason:'disabled',message:`Retirement is off for ${review.pool} (it is off by default). The lane stays charged until ${ownerAbandoned(hold)?'its stop is proved (the owner abandoned it, so the run cannot come back)':'the run releases or comes back'}.`};
  // v3 W1.3 "One clock": while the clock cannot bound the current time, no seat is released. This applies with the switch off too.
  if(!store.clockAllowsRelease()) return {reason:'clock_unverified',message:'The bridge cannot trust its clock, so no seat is released: the lane stays charged until the clock is verified again.'};
  // Audit ruling R1 (W1-27): Amendment 1 defers two-principal approval until a second tenant enrolls. With two or more enrolled
  // tenants (src/w1-tenants.mjs) the one-owner-both-roles path is not enough and nothing builds the second principal: refuse.
  // M-238 (Amendment 1 item 5): whatever the W1 switch says, as assertSingleTenant does for a fresh grant.
  const tenants=tenantPartitionsUnbuilt(store);
  if(tenants) return {reason:TENANT_PARTITIONS_UNBUILT,message:`This bridge has ${tenants.length} enrolled tenants. Tenant partitions and two-principal approval are not built, so no retirement is possible.`,enrolled_tenants:tenants.length};
  const coolingUntil=coolingUntilMs(store,review,policy);
  if(!ignoreCooling&&now<coolingUntil) return {reason:'cooling',message:`The cooling floor runs until ${new Date(coolingUntil).toISOString()}; the lane stays charged until then.`,cooling_until:new Date(coolingUntil).toISOString()};
  if(usedAllowance(store,review.pool)>=policy.allowance_per_24h) return {reason:'allowance_exhausted',message:`${review.pool} has used its ${policy.allowance_per_24h} retirement(s) for the rolling 24 hours; this charge stays.`};
  if(w1Live()) {
    // Audit ruling R4: retirement needs positive proof of physical headroom: an owner-recorded provider ceiling that still has room.
    const ceiling=store.limits?.providerPhysicalCeiling?.[review.pool];
    if(!Number.isSafeInteger(ceiling)) return {reason:'physical_ceiling_unproven',message:`No provider physical ceiling is recorded for ${review.pool} (provider_physical_ceiling in limits.json), so there is no proof of physical headroom and this charge stays.`};
    const running=store.workerOccupiedClaims(review.pool)+retiredStillPossiblyRunning(store,review.pool);
    if(running+1>ceiling) return {reason:'physical_ceiling_exceeded',message:`${review.pool} has ${running} executions that may still be running against a provider ceiling of ${ceiling}; one more would pass it, so this charge stays.`,ceiling,possibly_running:running};
  } else if(policy.require_physical_headroom) {
    // W1 v3-silent: with the switch off this bridge records no positive physical-headroom proof, so a policy that requires one always refuses.
    return {reason:'physical_ceiling_unproven',message:'This pool requires proof of physical headroom before a retirement, and none is recorded.'};
  }
  // v3: refuse if the old epoch can still obtain mediated writes or a shared credential might authorize overlapping
  // work. The claim must still be the held, expired epoch (not revived). A live write or command tool grant of the worker
  // or of this job (fenceRefusal outside_effect_tools) is such a credential, so retirement is refused until it is revoked.
  // Revoking it does not free the lane by itself (W1-20): a run that was shown the tool, or called it, carries the disclosure mark
  // (fenceRefusal exposed_unproven), which a revoke does not take back. The lane then leaves only by the host's stop proof or by
  // retirement, as the held_stop_unproved notice (src/alerts.mjs) says. Only a run never shown the tool is freed on the fence.
  const claim=store.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(review.request_id,review.claim_id);
  const refusal=claim?store.fenceRefusal(claim):null;
  if(!claim||claim.epoch!==review.epoch||!store.leaseExpired(claim)||!hold||refusal?.startsWith('outside_effect_tools'))
    return {reason:'old_epoch_unfenced',message:refusal?.startsWith('outside_effect_tools')
      ?`The old run can still use ${refusal.slice('outside_effect_tools: '.length)}. Revoke that grant first: no charge is retired while the run can still use a tool that acts outside the claim. Revoking it does not free the lane by itself. The lane is freed when the host shows the run stopped, or when you retire the charge (retirement is off by default: dalan retire policy set, then dalan retire decide). Only a run that was never shown the tool is freed on the revoke alone, and that is not proof it stopped.`
      :'The held epoch is not fenced (it is live again or no longer held).',...(refusal?{fence_refused:refusal}:{})};
  return null;
}

// Store.retirementDecisionInTransaction, the #997 seam on an owner release of a run without stop proof. hold is the open
// stop_unproved_holds row, or the claim row of an expired claim the sweep has not held yet; by is '<actor>: <reason>'.
// Returns the basis text (retire then ends the job and resolves the hold owner_released), or throws a typed refusal: the
// transaction rolls back, the hold stays, and the caller journals the refusal on the review in its own transaction
// (journalRetirementRefusal). M-348: only `dalan retire decide` (retire below) names the policy generation and the owner
// issuer, so a plain `dalan abandon` of a held claim reaches this seam and is always refused.
export function retirementDecisionInTransaction(store,hold,by) {
  if(!store.db.isTransaction) throw new Error('w1 retirement requires a transaction');
  const actor=String(by).split(':',1)[0];
  const request=store.w1RetirementRequest??{};
  const fields={request_id:hold.request_id,claim_id:hold.claim_id,epoch:hold.epoch};
  // A worker cannot propose, sign or approve a retirement; only the owner (operator key on the admin socket) can.
  if(!OWNER_ACTORS.has(actor)) throw refuse('not_owner','Only the bridge owner can retire a held charge.',fields);
  // An expired claim the sweep has not held yet has no hold, so its cooling floor has not started.
  if(hold.held_at===undefined||!store.stopUnprovedHold(hold.request_id,hold.claim_id))
    throw refuse('cooling','This run has not been held yet; its cooling time starts when the bridge holds it. Try again after the cooling time.',fields);
  // W1 v3-silent: when the old epoch is now fenced with no outside effect (for example the outside-effect grant was
  // revoked), the sweep releases the lane on that basis (epoch_fenced_no_outside_effect, a release basis, never stop
  // proof); a retirement would spend the allowance for nothing.
  const live=store.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(hold.request_id,hold.claim_id);
  // For a job that was cancelled, the sweep also reads the reason stored when it was held. Where that keeps the lane, only
  // this decision can free it, so it is not refused as needless.
  const cancelled=jobOf(store,hold.request_id)?.status==='cancelled';
  if(live&&store.leaseExpired(live)&&store.expiredEpochReleasable(live)&&(!cancelled||store.heldLaneFreesAlone({...live,fence_refused:hold.fence_refused})))
    throw refuse('epoch_fenced_no_outside_effect','The old epoch is fenced and has no outside effect, so the bridge releases this lane on its next sweep. That release is not proof the run stopped. No retirement is needed.',fields);
  let review=openReviewFor(store,hold);
  if(!review) {
    const opened=openDebtReviewInTransaction(store,hold);
    if(opened?.refused) throw refuse('review_capacity',`${opened.pool} already has ${opened.max_pending} pending debt reviews.`,fields);
    if(!opened) throw refuse('review_retained','This charge\'s review was retained at its cutoff. Open a linked re-review first: dalan retire relink REVIEW_ID --reason new_evidence|late_consent|cooling_completed',fields);
    review=opened;
  }
  const scoped={...fields,review_id:review.review_id};
  if(request.reviewId!==undefined&&request.reviewId!==review.review_id) throw refuse('review_mismatch','That review is not the open review of this charge.',scoped);
  const policy=retirementPolicy(store,review.pool);
  if(store.nowMs()>=ms(review.cutoff_at)) throw refuse('review_cutoff_passed','The review cutoff has passed; the sweep retains it. Open a linked re-review to try again.',scoped);
  // M-348 (v3:230 refuses a stale role/policy generation): a decision names the generation it saw. A stale one is refused here; a
  // missing one (a plain abandon) after the eligibility checks below, so the reply still names the real blocker first.
  if(request.generation!==undefined&&request.generation!==policy.generation) throw refuse('stale_generation',`The retirement policy is at generation ${policy.generation}.`,{...scoped,generation:policy.generation});
  const blocker=retirementBlocker(store,review,hold,policy);
  if(blocker) { const {reason,message,...extra}=blocker; throw refuse(reason,message,{...scoped,...extra}); }
  if(request.generation===undefined) throw refuse('generation_required',`A retirement must name the policy generation it decides under. Run dalan retire decide ${review.review_id} --generation ${policy.generation}; abandoning the claim does not retire it.`,{...scoped,generation:policy.generation});
  // M-347 (v3:228, v3:230): the obligation names who owes the decision, and only the owner issuer may make it.
  if(!review.next_owner) throw refuse('next_owner_missing','This review names no next owner, so no decision can be bound to it. Let it reach its cutoff, then open a linked re-review.',scoped);
  if(!store.ownerIssuer||request.issuer!==store.ownerIssuer) throw refuse('issuer_unverified','Only the bridge owner, proved by the operator key, can retire a held charge.',scoped);
  const at=store.stamp();
  const seen=lastObservation(store,review);
  const audit={roles:ROLES_NOTE,deferred:DEFERRED_NOTE,decision:by,next_owner:review.next_owner,issuer:request.issuer,tenant:NEXT_OWNER,
    charge:{...fields,pool:review.pool,held_at:hold.held_at},held_at:hold.held_at,hold_reason:hold.reason,
    possibly_continuing:hold.fence_refused??null,residual:hold.residual??null,stop:'unknown',cooling_until:review.cooling_until,
    cooling_floor:new Date(coolingUntilMs(store,review,policy)).toISOString(),last_observation:seen,cutoff_at:review.cutoff_at,
    allowance:{per_24h:policy.allowance_per_24h,used_before:usedAllowance(store,review.pool)},policy_generation:policy.generation,enabled_source:policy.enabled_source,
    releases:'exactly this one lane; the job ends and is not run again; the old job record, epoch and exposure history stay',notice:'owner notice intent: lifecycle revoke_grant',
    ...(review.audit_json?{request:JSON.parse(review.audit_json)}:{})};
  // Commit by the exact charge generation: this review of this epoch and hold instance, still open.
  const committed=store.db.prepare(`UPDATE w1_debt_reviews SET state='retired_risk_accepted',reason='retired_risk_accepted',decided_at=?,decided_by=?,policy_generation=?,audit_json=?,issuer=?
    WHERE review_id=? AND state='open' AND epoch=? AND held_at=?`).run(at,actor,policy.generation,JSON.stringify(audit),request.issuer,review.review_id,hold.epoch,hold.held_at).changes;
  if(committed!==1) throw refuse('charge_changed','The held charge changed while the decision was made; show the review again.',scoped);
  // W2 notice intent. This base has no W2 owner-notice outbox, so the intent is an owner-visible lifecycle control event.
  store.lifecycle(hold.request_id,'revoke_grant',actor,`retired_risk_accepted: review ${review.review_id}; stop unknown; ${ROLES_NOTE}`,
    {claim_id:hold.claim_id,epoch:hold.epoch,worker:hold.worker},{scope:`claim:${hold.claim_id}@${hold.epoch}`,outcome:'done'});
  return `retired_risk_accepted review=${review.review_id}`;
}

// v3: a refused or ineligible decision is journaled as a typed disposition on the open review (the hold stays; at the
// cutoff the review is retained with it). Runs in its own transaction, after the refused one rolled back.
export function journalRetirementRefusal(store,error) {
  const refusal=error?.retirementRefusal;
  if(!refusal?.review_id) return;
  try {
    store.transaction(()=>store.db.prepare("UPDATE w1_debt_reviews SET disposition=?,disposition_at=?,disposition_json=? WHERE review_id=? AND state='open'")
      .run(refusal.reason,store.stamp(),JSON.stringify(refusal),refusal.review_id));
  } catch { /* The refusal itself stands; a failed journal write must not replace it. */ }
}

const publicReview=row=>row&&({...row,audit:row.audit_json?JSON.parse(row.audit_json):null,audit_json:undefined,
  disposition_json:undefined,...(row.disposition_json?{disposition_detail:JSON.parse(row.disposition_json)}:{})});

// Retirement releases the seat only. The old job receipt, epoch and exposure history stay; the job is never reissued.
// M-087 (v3:212, 226, 228): a job that has not ended is settled terminal here (cancelled as retired_risk_accepted) instead of
// requeued, so no new run is granted the lineage the old run may still be working on; further work needs a new job. A job
// that already ended (owner cancel, or the W4 deadline as execution_unknown) keeps its end. Only the one hold is resolved
// (owner_released), and the decision checks run first.
function retireHeldCharge(store,hold,actor) {
  const basis=retirementDecisionInTransaction(store,hold,`${actor}: retired_risk_accepted`);
  const id=hold.request_id;
  if(!jobEnded(jobOf(store,id))) {
    store.db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')").run(id,
      `[bridge] retired_risk_accepted: the owner retired held epoch ${hold.epoch} without proof that its run stopped. The job has ended and will not run again; submit a new job for any further work.`,
      store.stamp(),hold.worker);
    // The hold is still open, so the cancel keeps the lane charged; the resolution below frees exactly that one lane.
    store.cancelInTransaction(id,'retired_risk_accepted',actor);
    if(store.isProtocolJob(id)) store.protocolEventInTransaction(id,'cancelled',{reason:'retired_risk_accepted'});
  }
  store.resolveStopUnprovedInTransaction(id,hold.claim_id,'owner_released',`${actor}: retired_risk_accepted; ${basis}`);
  store.laneFreed();
  return {request_id:id,status:jobOf(store,id)?.status??'cancelled',released:{claim_id:hold.claim_id,epoch:hold.epoch,actor,reason:'retired_risk_accepted'}};
}

// `dalan retire decide`: one named review, never a batch. Exact replay returns the original decision, with no extra release.
// issuer: the owner issuer the server derived from the operator key it verified (ownerIssuerFingerprint).
export function retire(store,reviewId,{actor,generation,issuer}) {
  if(!OWNER_ACTORS.has(actor)) throw refuse('not_owner','Only the bridge owner can retire a held charge.');
  // R-063 (v3:230 "exact replay reads the original decision"): an already-decided review is read back for an owner actor
  // before the issuer check, so a key rotation cannot turn a replay into a refusal. Every other path still needs the issuer.
  const unverified=()=>refuse('issuer_unverified','Only the bridge owner, proved by the operator key, can retire a held charge.');
  const verified=!!store.ownerIssuer&&issuer===store.ownerIssuer;
  const named=typeof reviewId==='string'&&/^w1rev_[0-9a-f-]{36}$/.test(reviewId);
  if(!named) throw verified?refuse('review_not_found','Name exactly one review ID (dalan retire list).'):unverified();
  if(!Number.isSafeInteger(generation)) throw new Error('retire decide requires --generation');
  try {
    return store.transaction(()=>{
      const review=store.db.prepare('SELECT * FROM w1_debt_reviews WHERE review_id=?').get(reviewId);
      if(review?.state==='retired_risk_accepted'&&review.policy_generation===generation)
        return {replay:true,review:publicReview(review)};
      if(review?.state==='retired_risk_accepted') {
        if(!verified) throw unverified();
        throw refuse('stale_generation','A decided retirement can only be replayed with the generation it recorded.',
          {review_id:reviewId,generation:review.policy_generation});
      }
      if(!verified) throw unverified();
      if(!review) throw refuse('review_not_found',`No review ${reviewId}.`);
      if(review.state==='retained') throw refuse('review_retained',`Review ${reviewId} was retained (${review.reason}). Open a linked re-review to try again.`,{review_id:reviewId});
      const hold=store.stopUnprovedHold(review.request_id,review.claim_id);
      if(!hold||hold.held_at!==review.held_at) throw refuse('charge_not_held','That charge is no longer held, so there is nothing to retire.',{review_id:reviewId});
      store.w1RetirementRequest={reviewId,generation,issuer};
      let released;
      try { released=retireHeldCharge(store,hold,actor); } finally { store.w1RetirementRequest=null; }
      return {replay:false,review:publicReview(store.db.prepare('SELECT * FROM w1_debt_reviews WHERE review_id=?').get(reviewId)),released};
    });
  } catch(error) { journalRetirementRefusal(store,error); throw error; }
}

// v3: a fresh, explicitly requested linked re-review of a still-retained charge. New ID and cutoff; the previous stays.
export function openLinkedReview(store,previousReviewId,{actor,reason}) {
  if(!OWNER_ACTORS.has(actor)) throw refuse('not_owner','Only the bridge owner can open a linked re-review.');
  if(!LINKED_REVIEW_REASONS.includes(reason)) throw new Error(`reason must be one of ${LINKED_REVIEW_REASONS.join(', ')}`);
  return store.transaction(()=>{
    const previous=store.db.prepare('SELECT * FROM w1_debt_reviews WHERE review_id=?').get(previousReviewId);
    if(!previous) throw refuse('review_not_found',`No review ${previousReviewId}.`);
    if(previous.state!=='retained') throw refuse('review_not_retained',`Review ${previousReviewId} is ${previous.state}; only a retained review can be re-reviewed.`);
    const hold=store.stopUnprovedHold(previous.request_id,previous.claim_id);
    if(!hold||hold.held_at!==previous.held_at) throw refuse('charge_not_held','That charge is no longer held, so there is nothing to retire.');
    if(openReviewFor(store,hold)) throw refuse('review_open','This charge already has an open review.');
    // Only the latest review of the charge links forward; stale evidence cannot reopen an older decision.
    const latest=store.db.prepare('SELECT review_id FROM w1_debt_reviews WHERE request_id=? AND claim_id=? ORDER BY opened_at DESC,rowid DESC LIMIT 1').get(hold.request_id,hold.claim_id);
    if(latest.review_id!==previousReviewId) throw refuse('review_superseded',`Review ${previousReviewId} already has a later review (${latest.review_id}).`);
    const opened=openDebtReviewInTransaction(store,hold,{previous});
    if(opened?.refused) throw refuse('review_capacity',`${opened.pool} already has ${opened.max_pending} pending debt reviews.`);
    store.db.prepare("UPDATE w1_debt_reviews SET audit_json=? WHERE review_id=? AND state='open'").run(JSON.stringify({linked_reason:reason,requested_by:actor}),opened.review_id);
    return publicReview(store.db.prepare('SELECT * FROM w1_debt_reviews WHERE review_id=?').get(opened.review_id));
  });
}

// W4 terminal settlement of a held job as execution_unknown (Store.heldJobDeadline), in the settlement's own transaction:
// the hold's debt review exists, opened now if the hold's own open was refused for capacity. The decision cutoff stays the
// one original cutoff of that review; it is never reset.
export function journalTerminalSettlementInTransaction(store,hold) {
  return openDebtReviewInTransaction(store,hold);
}

// Server maintenance: open reviews for holds that lack one (capacity freed, or holds made before this table), close
// reviews of charges that ended another way, and retain reviews at their cutoff. Never frees a lane.
export function sweepDebtReviews(store,limit=50) {
  return store.transaction(()=>{
    const done={opened:[],retained:[]};
    // Due decisions in order of original cutoff, then the order the reviews were journaled (v3: stable sequence).
    for(const review of store.db.prepare("SELECT * FROM w1_debt_reviews WHERE state='open' ORDER BY cutoff_at,rowid LIMIT ?").all(limit)) {
      const current=store.stopUnprovedHold(review.request_id,review.claim_id);
      const hold=current?.held_at===review.held_at?current:null;
      const resolved=hold?null:current?{resolution:'holder_returned'}:store.db.prepare('SELECT resolution FROM stop_unproved_holds WHERE request_id=? AND claim_id=?').get(review.request_id,review.claim_id);
      // W1 v3-silent: a charge that ended another way (the run released or came back, or stop was proved) closes its
      // review at once as retained with that resolution; nothing was retired.
      if(!hold) { closeReviewInTransaction(store,review,`charge_resolved: ${resolved?.resolution??'unknown'}`,{lane:'released by its own resolution'}); done.retained.push(review.review_id); continue; }
      if(store.nowMs()<ms(review.cutoff_at)) continue;
      // v3 W1.3: an untrusted clock cannot say the cutoff passed. The review stays open and the clock fault stays visible (settlement.clock).
      if(!store.clockAllowsRelease()) continue;
      // At the cutoff: retained with why it was not retired. Reaching the cutoff never frees the lane.
      const blocker=retirementBlocker(store,review,hold,retirementPolicy(store,review.pool));
      closeReviewInTransaction(store,review,blocker?.reason??review.disposition??'consent_missing',{lane:'still charged'});
      done.retained.push(review.review_id);
    }
    // Holds without any review yet (oldest first). A hold whose review was decided gets no automatic new one.
    for(const hold of store.db.prepare(`SELECT h.* FROM stop_unproved_holds h WHERE h.resolved_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM w1_debt_reviews r WHERE r.request_id=h.request_id AND r.claim_id=h.claim_id AND r.held_at=h.held_at) ORDER BY h.held_at LIMIT ?`).all(limit)) {
      const opened=openDebtReviewInTransaction(store,hold);
      if(opened&&!opened.refused) done.opened.push(opened.review_id);
    }
    return done;
  });
}

export function listDebtReviews(store,{state=null}={}) {
  const rows=state?store.db.prepare('SELECT * FROM w1_debt_reviews WHERE state=? ORDER BY cutoff_at,rowid').all(state)
    :store.db.prepare('SELECT * FROM w1_debt_reviews ORDER BY cutoff_at,rowid').all();
  const pools=[...new Set(rows.map(r=>r.pool))];
  return {reviews:rows.map(publicReview),policies:pools.map(pool=>retirementPolicy(store,pool))};
}
