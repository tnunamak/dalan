// W1.3 on the product Store: typed allocator holds and a trusted-time high-water.
// These methods are installed on Store.prototype by store.mjs (installAllocatorHolds). Every grant path
// (claim, protocol claim, batch planning, handoff grants) reaches them through Store.assertAllocatorGrant.
//
// Holds live in w1_holds, not in worker_breaks/scoped_worker_breaks: a break row has one open row per worker,
// no realm or capability, and older bridges read every open break as a worker hold, so extending it would
// either widen a hold to the whole worker or break rollback. A new additive table avoids both.

// W1 v3-silent: v3 names no tolerance for anchor disagreement and the lease code has none. 5 s is a
// named constant, large enough for NTP slew and sub-second scheduling, small enough to catch a manual step.
export const CLOCK_TOLERANCE_MS=5000;
const HIGH_WATER_KEY='w1_trusted_time_high_water';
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
  // this.wallClockNow is the raw system wall clock (set in the Store constructor). nowMs is a logical clock
  // anchored at start, so it cannot see a later step; the raw clock can.
  readHighWater() {
    const row=this.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(HIGH_WATER_KEY);
    if(!row) return null;
    try { const v=JSON.parse(row.value); return Number.isFinite(v?.wall_ms)?v:null; } catch { return null; }
  },
  // Compare the wall clock with the persisted high-water and the same-boot monotonic relationship.
  // Pure read unless write is true and the clock is trusted (then the high-water advances).
  // v3 W1.3 "One clock, one writer boundary": on a running bridge the W4 authority clock (src/w4-clock.mjs) is the one
  // trusted time. Its unverified or draining states (a suspend, a new boot, a step behind its anchor) freeze W1 rights too,
  // which the W1 high-water alone cannot see. The W1 high-water still advances and still refuses a step below it.
  assessClock({write=false}={}) {
    const own=this.assessW1Clock({write});
    const authority=this.settlement?.authorityClock?.();
    if(!authority||!own.verified) return own;
    const v=authority.read();
    if(v.status==='verified') return own;
    return {...own,verified:false,reason:`w4_${v.reason??v.status}`,authority:v.status};
  },
  assessW1Clock({write=false}={}) {
    const wall=this.wallClockNow(), mono=this.monotonicNow(), boot=this.leaseBootId??null;
    const hw=this.readHighWater();
    let reason=null;
    if(hw) {
      if(wall<hw.wall_ms-CLOCK_TOLERANCE_MS) reason='wall_below_high_water';
      else if(boot!==null&&hw.boot_id===boot&&Number.isFinite(hw.monotonic_ms)) {
        // Same boot: wall time must have advanced with the monotonic clock. Only a step back is refused;
        // a forward jump cannot be told from a legitimate catch-up and only raises the high-water.
        const expected=hw.wall_ms+(mono-hw.monotonic_ms);
        if(wall<expected-CLOCK_TOLERANCE_MS) reason='anchors_disagree';
      }
    }
    if(reason) return {verified:false,reason,wall_ms:wall,high_water_ms:hw.wall_ms,boot_id:boot};
    if(write) {
      const next={wall_ms:Math.max(wall,hw?.wall_ms??0),boot_id:boot,monotonic_ms:mono};
      // Persist at most once a second: the anchor only needs to stay within tolerance of itself.
      if(!hw||wall-hw.wall_ms>=1000||hw.boot_id!==boot)
        this.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(HIGH_WATER_KEY,JSON.stringify(next));
    }
    return {verified:true,reason:null,wall_ms:wall,high_water_ms:Math.max(wall,hw?.wall_ms??0),boot_id:boot};
  },
  // New rights, release and launch freeze while the clock is not trusted.
  clockVerified({write=false}={}) { return this.assessClock({write}).verified; },
  assertTrustedClock() {
    const clock=this.assessClock({write:true});
    if(!clock.verified) throw typed('clock_unverified',{message:'The bridge cannot trust its clock: wall time is below the persisted high-water or disagrees with the monotonic clock. New grants are refused and no lease or hold is released until trusted time is again at or above the high-water.',reason:clock.reason,high_water:new Date(clock.high_water_ms).toISOString()});
  },

  // ---- holds ----
  holdDeadlinePassed(hold) {
    // Expiry is asserted only when the authority clock's lower bound reaches the hold's own cutoff (v3 W1.3).
    const authority=this.settlement?.authorityClock?.();
    if(authority) return authority.provedReached(hold.until_wall_ms);
    if(this.leaseBootId&&hold.boot_id===this.leaseBootId&&Number.isFinite(hold.until_monotonic_ms)) return this.monotonicNow()>=hold.until_monotonic_ms;
    return this.nowMs()>=hold.until_wall_ms;
  },
  openAllocatorHolds() { return this.db.prepare('SELECT * FROM w1_holds WHERE cleared_at IS NULL AND expired_at IS NULL ORDER BY id').all(); },
  // A hold is live until its own deadline passes with a trusted clock; while the clock is unverified it stays live.
  liveAllocatorHolds() {
    const frozen=!this.clockVerified();
    return this.openAllocatorHolds().filter(h=>frozen||!this.holdDeadlinePassed(h));
  },
  recordAllocatorHold({pool,realm,capability,issuer,authority,until,provenance='verified'}) { return this.transaction(()=>{
    text(pool,'pool');text(realm,'realm');text(capability,'capability');text(issuer,'issuer');text(authority,'authority');
    if(!HOLD_PROVENANCE.has(provenance)) throw Object.assign(new Error('invalid provenance'),{code:'invalid_hold'});
    const untilMs=Date.parse(until);
    if(!Number.isFinite(untilMs)) throw Object.assign(new Error('until must be an RFC 3339 time'),{code:'invalid_hold'});
    this.assertTrustedClock();
    const now=this.nowMs();
    if(!(untilMs>now)) throw Object.assign(new Error('until must be in the future'),{code:'invalid_hold'});
    // Retire a hold whose deadline already passed so the one-open index does not block its successor.
    this.expireAllocatorHolds();
    if(this.liveAllocatorHolds().some(h=>h.pool===pool&&h.realm===realm&&h.capability===capability))
      throw typed('allocator_hold_exists',{message:'A hold is already open for this pool, realm and capability.',pool,realm,capability});
    const boot=this.leaseBootId??null;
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
    if(!this.clockVerified()) return [];
    const done=[];
    for(const h of this.openAllocatorHolds()) if(this.holdDeadlinePassed(h)) {
      this.db.prepare('UPDATE w1_holds SET expired_at=? WHERE id=? AND expired_at IS NULL AND cleared_at IS NULL').run(this.stamp(),h.id);
      done.push(h.id);
    }
    return done;
  },
  // The one gate every allocator path calls. A verified hold refuses its own (pool, realm, capability) only.
  // An unknown-provenance hold suppresses automatic exchange for that route, not an ordinary poll or grant.
  allocatorHoldFor(pool,realm,capability,path='claim') {
    return this.liveAllocatorHolds().find(h=>h.pool===pool&&h.realm===realm&&h.capability===capability&&
      (h.provenance==='verified'||path==='exchange'))??null;
  },
  assertNoAllocatorHold(pool,realm,capability,path='claim') {
    if(!HOLD_PATHS.has(path)) throw new Error(`unknown allocator path ${path}`);
    const hold=this.allocatorHoldFor(pool,realm,capability,path);
    if(hold) throw typed('allocator_hold',{message:`A ${hold.provenance} allocator hold on ${realm}/${capability} is in force until ${hold.until}. This affects only that realm and capability.`,
      pool,realm,capability,until:hold.until,hold_id:hold.id,path});
  },
  // W1 v3-silent: the product has no provider-realm field on a worker profile, so the realm is the worker's
  // own name and the capability is the job's execution kind. A hold can be recorded under any other names.
  allocatorKey(worker,execution) { return {pool:worker,realm:worker,capability:execution??'none'}; },
  // Grant gate for one job: the clock first (refuse new rights on an untrusted clock), then the typed hold.
  assertAllocatorGrant(worker,execution,path='claim') {
    this.assertTrustedClock();
    const {pool,realm,capability}=this.allocatorKey(worker,execution);
    this.assertNoAllocatorHold(pool,realm,capability,path);
  },
  allocatorStatus() {
    const clock=this.assessClock();
    const holds=this.openAllocatorHolds().map(h=>({id:h.id,pool:h.pool,realm:h.realm,capability:h.capability,issuer:h.issuer,authority:h.authority,
      since:h.since,until:h.until,provenance:h.provenance,state:clock.verified&&this.holdDeadlinePassed(h)?'elapsed':'active'}));
    return {allocator_holds:holds,clock:{state:clock.verified?'trusted':'clock_unverified',...(clock.verified?{}:{reason:clock.reason}),
      high_water:clock.high_water_ms?new Date(clock.high_water_ms).toISOString():null}};
  },
};

export function installAllocatorHolds(StoreClass) { Object.assign(StoreClass.prototype,allocatorHoldMethods); }
