// W1.3 on the product Store: typed allocator holds and a trusted-time high-water.
// These methods are installed on Store.prototype by store.mjs (installAllocatorHolds). Every grant path
// (claim, protocol claim, batch planning, handoff grants) reaches them through Store.assertAllocatorGrant.
//
// Holds live in w1_holds, not in worker_breaks/scoped_worker_breaks: a break row has one open row per worker,
// no realm or capability, and older bridges read every open break as a worker hold, so extending it would
// either widen a hold to the whole worker or break rollback. A new additive table avoids both.

// W1 v3-silent: v3 names no tolerance for anchor disagreement. 5 s is a named constant, large enough for NTP slew and
// sub-second scheduling, small enough to catch a manual step. The W4 authority clock uses it as its step allowance.
export const CLOCK_TOLERANCE_MS=5000;
const HOLD_PROVENANCE=new Set(['verified','unknown']);
const HOLD_PATHS=new Set(['claim','handoff','batch','exchange']);
const text=(v,name,max=256)=>{
  if(typeof v!=='string'||!v.trim()||v.length>max) throw Object.assign(new Error(`invalid ${name}`),{code:'invalid_hold'});
  return v;
};
const typed=(error,fields)=>Object.assign(new Error(JSON.stringify({error,...fields})),{code:error});

export const ALLOCATOR_HOLD_SCHEMA=`
  CREATE TABLE IF NOT EXISTS w1_holds(
    id INTEGER PRIMARY KEY, pool TEXT NOT NULL, realm TEXT NOT NULL, capability TEXT NOT NULL,
    issuer TEXT NOT NULL, authority TEXT NOT NULL, since TEXT NOT NULL, until TEXT NOT NULL,
    until_wall_ms INTEGER NOT NULL, boot_id TEXT, until_monotonic_ms REAL,
    provenance TEXT NOT NULL CHECK(provenance IN ('verified','unknown')),
    cleared_at TEXT, cleared_by TEXT, expired_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS w1_holds_one_open ON w1_holds(pool,realm,capability)
    WHERE cleared_at IS NULL AND expired_at IS NULL;`;

export const allocatorHoldMethods={
  // W1.3 trusted time is the W4 authority clock (src/w4-clock.mjs), the same instance the settlement drain advances: one
  // persisted high-water and a fixed elapsed anchor with a cumulative drift allowance, so slow drift is caught, not only a
  // step. A Store used as a library that never ran a drain has no clock row yet and reads plain wall time, as W4 does.
  // 'draining' means the clock fits again and overdue work is still being ended: release may proceed, new rights wait.
  assessClock() {
    const v=this.settlement.readClock();
    return {state:v.status,verified:v.status==='verified',releasable:v.status!=='unverified',reason:v.reason??null,
      lower_ms:Number.isFinite(v.L)?Math.floor(v.L):null};
  },
  // Release (lease expiry, hold expiry) freezes while the clock cannot bound the current time.
  clockAllowsRelease() { return this.assessClock().releasable; },
  // New rights wait until the clock is verified and any overdue drain is done.
  assertTrustedClock() {
    const clock=this.assessClock();
    if(!clock.verified) throw typed('clock_unverified',{message:clock.state==='draining'
      ? 'The bridge clock was verified again and overdue jobs are still being ended. New grants are refused and no deadline moved; they resume when that drain finishes.'
      : 'The bridge cannot trust its clock: wall time is below the protected high-water or has moved away from the elapsed clock. New grants are refused and no lease or hold is released until the clock is verified again. Read settlement.clock in `dalan status --json`.',
      reason:clock.state==='draining'?'overdue_draining':clock.reason,
      lower:clock.lower_ms===null?null:new Date(clock.lower_ms).toISOString()});
  },

  // ---- holds ----
  holdDeadlinePassed(hold) {
    // M-351: expire only when the trusted lower bound reaches the cutoff; wall/monotonic time at the cutoff
    // is within clock uncertainty of it and does not prove the cutoff passed.
    const lower=this.assessClock().lower_ms;
    if(lower!==null) return lower>=hold.until_wall_ms;
    if(this.leaseBootId&&hold.boot_id===this.leaseBootId&&Number.isFinite(hold.until_monotonic_ms)) return this.monotonicNow()>=hold.until_monotonic_ms;
    return this.nowMs()>=hold.until_wall_ms;
  },
  openAllocatorHolds() { return this.db.prepare('SELECT * FROM w1_holds WHERE cleared_at IS NULL AND expired_at IS NULL ORDER BY id').all(); },
  // A hold is live until its own deadline passes with a trusted clock; while the clock is unverified it stays live.
  liveAllocatorHolds() {
    const frozen=!this.clockAllowsRelease();
    return this.openAllocatorHolds().filter(h=>frozen||!this.holdDeadlinePassed(h));
  },
  recordAllocatorHold({pool,realm,capability,issuer,authority,until,provenance='verified'}) { return this.transaction(()=>{
    text(pool,'pool');text(realm,'realm');text(capability,'capability');text(issuer,'issuer');text(authority,'authority');
    // A worker's realm is its own name (allocatorKey), so a realm naming no configured worker can never match a
    // grant path and would sit unenforced; refuse it here instead of recording a hold that does nothing.
    if(this.workers?.workers&&!this.workers.workers.has(realm))
      throw typed('hold_realm_unknown',{message:`Realm "${realm}" names no configured worker, so this hold would never be enforced; record it under a configured worker's name or configure that worker first.`,pool,realm,capability});
    // The pool is the worker too (allocatorKey), so a pool that differs from the realm never matches a grant either.
    if(pool!==realm)
      throw typed('hold_pool_unknown',{message:`Pool "${pool}" differs from realm "${realm}", and a worker's pool is its own name, so this hold would never be enforced; record it with the pool equal to the worker's name.`,pool,realm,capability});
    if(!HOLD_PROVENANCE.has(provenance)) throw Object.assign(new Error('invalid provenance'),{code:'invalid_hold'});
    const untilMs=Date.parse(until);
    if(!Number.isFinite(untilMs)) throw Object.assign(new Error('until must be an RFC 3339 time'),{code:'invalid_hold'});
    // M-353(b): persist the hold even on an untrusted clock; expiry (liveAllocatorHolds/expireAllocatorHolds)
    // and clearing (clearAllocatorHold) stay frozen until the clock is verified again. On an untrusted clock
    // the future check uses the trusted lower bound, not the untrusted wall time.
    const clock=this.assessClock(), now=this.nowMs();
    const reference=clock.verified?now:(clock.lower_ms??now);
    if(!(untilMs>reference)) throw Object.assign(new Error('until must be in the future'),{code:'invalid_hold'});
    // Retire a hold whose deadline already passed so the one-open index does not block its successor.
    this.expireAllocatorHolds();
    const existing=this.liveAllocatorHolds().find(h=>h.pool===pool&&h.realm===realm&&h.capability===capability);
    const boot=this.leaseBootId??null;
    if(existing) {
      // M-353(a): a verified hold upgrades an open unknown hold on the same key (only the unknown hold's
      // issuer could clear it, so it must not block the verified one); anything else still conflicts.
      if(!(provenance==='verified'&&existing.provenance==='unknown'))
        throw typed('allocator_hold_exists',{message:'A hold is already open for this pool, realm and capability.',pool,realm,capability});
      // Replace, not rewrite: a hold row keeps its scope/deadline (w1-store-witness trigger), so the unknown
      // hold is closed as superseded and the verified hold is inserted below as its successor.
      this.db.prepare('UPDATE w1_holds SET cleared_at=?,cleared_by=? WHERE id=?')
        .run(this.stamp(),`superseded-by-verified:${issuer}/${authority}`,existing.id);
    }
    this.settlement.saveClockInTransaction();
    const {lastInsertRowid}=this.db.prepare(`INSERT INTO w1_holds(pool,realm,capability,issuer,authority,since,until,until_wall_ms,boot_id,until_monotonic_ms,provenance)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(pool,realm,capability,issuer,authority,this.stamp(),new Date(untilMs).toISOString(),untilMs,boot,
      boot?this.monotonicDeadlineFor(untilMs):null,provenance);
    return this.allocatorHold(Number(lastInsertRowid));
  }); },
  allocatorHold(id) { return this.db.prepare('SELECT * FROM w1_holds WHERE id=?').get(id)??null; },
  // Only the issuer under the same authority, before expiry, clears a hold. Anything else leaves it typed and in place.
  clearAllocatorHold(id,{issuer,authority}={}) { return this.transaction(()=>{
    const hold=this.allocatorHold(id);
    if(!hold||hold.cleared_at||hold.expired_at) throw typed('allocator_hold_not_open',{message:'No open hold with this id.',id});
    if(hold.issuer!==issuer||hold.authority!==authority) throw typed('allocator_hold_clear_refused',{message:'Only the issuer under the same authority clears a hold.',id});
    this.assertTrustedClock();
    if(this.holdDeadlinePassed(hold)) throw typed('allocator_hold_not_open',{message:'The hold already reached its own expiry.',id});
    this.db.prepare('UPDATE w1_holds SET cleared_at=?,cleared_by=? WHERE id=?').run(this.stamp(),`${issuer}/${authority}`,id);
    return this.allocatorHold(id);
  }); },
  // Bounded maintenance: marks a hold expired at its own cutoff, never earlier, and not at all on an untrusted clock.
  expireAllocatorHolds() {
    if(!this.clockAllowsRelease()) return [];
    const done=[];
    for(const h of this.openAllocatorHolds()) if(this.holdDeadlinePassed(h)) {
      this.db.prepare('UPDATE w1_holds SET expired_at=? WHERE id=? AND expired_at IS NULL AND cleared_at IS NULL').run(this.stamp(),h.id);
      done.push(h.id);
    }
    return done;
  },
  // The one gate every allocator path calls. A verified hold refuses its own (pool, realm, capability) only.
  // An unknown-provenance hold suppresses automatic exchange for that route, not an ordinary poll or grant. Both automatic
  // exchanges, the finish exchange and the poll exchange (src/server.mjs runHandoff, handOffOnPoll), are bridge-run
  // claims on the 'handoff' path, and nothing else claims on it, so 'handoff' is an exchange path here.
  allocatorHoldFor(pool,realm,capability,path='claim') {
    return this.liveAllocatorHolds().find(h=>h.pool===pool&&h.realm===realm&&h.capability===capability&&
      (h.provenance==='verified'||path==='exchange'||path==='handoff'))??null;
  },
  assertNoAllocatorHold(pool,realm,capability,path='claim') {
    if(!HOLD_PATHS.has(path)) throw new Error(`unknown allocator path ${path}`);
    const hold=this.allocatorHoldFor(pool,realm,capability,path);
    if(hold) throw typed('allocator_hold',{message:`A ${hold.provenance} allocator hold on ${realm}/${capability} is in force until ${hold.until}. This affects only that realm and capability.`,
      pool,realm,capability,until:hold.until,hold_id:hold.id,path});
  },
  // W1 v3-silent: the product has no provider-realm field on a worker profile, so the realm is the worker's
  // own name and the capability is the job's execution kind. recordAllocatorHold refuses a realm naming no configured worker.
  allocatorKey(worker,execution) { return {pool:worker,realm:worker,capability:execution??'none'}; },
  // Grant gate for one job: the clock first (refuse new rights on an untrusted clock), then the typed hold.
  assertAllocatorGrant(worker,execution,path='claim') {
    this.assertTrustedClock();
    const {pool,realm,capability}=this.allocatorKey(worker,execution);
    this.assertNoAllocatorHold(pool,realm,capability,path);
  },
  // recordAllocatorHold now refuses a pool that differs from the realm. A row recorded by an earlier release can still
  // differ; it never matches allocatorKey, so status keeps showing it as 'unenforced', not 'active'.
  allocatorStatus() {
    const clock=this.assessClock();
    const holds=this.openAllocatorHolds().map(h=>({id:h.id,pool:h.pool,realm:h.realm,capability:h.capability,issuer:h.issuer,authority:h.authority,
      since:h.since,until:h.until,provenance:h.provenance,state:clock.releasable&&this.holdDeadlinePassed(h)?'elapsed':h.realm!==h.pool?'unenforced':'active',
      ...(h.realm!==h.pool?{unenforced_reason:'pool_realm_mismatch: a worker\'s pool and realm are both its own name, so a hold whose pool differs from its realm matches no grant path'}:{})}));
    return {allocator_holds:holds,clock:{state:clock.verified?'trusted':clock.state==='draining'?'draining':'clock_unverified',
      ...(clock.verified?{}:{reason:clock.state==='draining'?'overdue_draining':clock.reason}),
      lower:clock.lower_ms===null?null:new Date(clock.lower_ms).toISOString(),source:'settlement.clock'}};
  },
};

export function installAllocatorHolds(StoreClass) { Object.assign(StoreClass.prototype,allocatorHoldMethods); }
