import { assertSingleTenant, enrolledTenantCount, tenantPartitionsUnbuilt } from './w1-tenants.mjs';
// W1 pool cap K and its witnessed configuration (target-architecture-v3 W1.1, W1.3, Amendment 1).
// Store.claim() and the policy work-order grant call (read only, in the grant transaction) assertPoolCapacity before a new charge;
// the owner CLI (`dalan pool show|set-cap|enroll-tenant`) reaches the configuration writes through the admin socket.

// W1 v3-silent: pool identity = the canonical worker name; one pool per configured worker.
// Amendment 6: the default K of a worker's pool is that worker's current live job limit (Store.workerClaimLimit);
// W1_DEFAULT_POOL_CAP_K is only the fallback when no limit is set.
export const W1_DEFAULT_POOL_CAP_K=8;
// Migration and legacy claims are charges like any other grant; no row is filtered by age, origin or schema.
export const W1_LEGACY_CLAIMS_COUNT_AGAINST_K=true;
export const MAX_POOL_CAP_K=64;
// Amendment 1: one owner per bridge. That owner is the pool's one tenant and every seat is bound to it.
export const DEFAULT_TENANT='owner';
// Amendment 1 item 2: the Store records the count of enrolled tenants (1) and checks it when a tenant is enrolled.
export const W1_ENROLLED_TENANTS=1;
// The admin socket's operator key is the bridge owner's authority (the same one `dalan abandon` or `dalan break` use).
export const POOL_CONFIG_ACTOR='operator';
const label=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/.test(value);
const capValue=value=>Number.isSafeInteger(value)&&value>=0&&value<=MAX_POOL_CAP_K;

const refusal=(error,message,details={})=>Object.assign(new Error(JSON.stringify({error,message,...details})),{code:error});

// Connection-local witness: only this Store's own configuration transition (and the default-row record) may write the
// pool tables. A second connection or a raw sqlite3 writer has no such function or no open witness, so its write aborts.
export function migrateW1Pools(db,witness) {
  db.function('w1_pool_witness',{deterministic:false},()=>witness()?1:0);
  // M-410: enrolled_tenants is a recorded count, not the constant 1. Rebuild a pre-M-410 table whose CHECK
  // pinned it to 1 so a second enrollment can be recorded; rows, keys and the witness/generation triggers
  // (recreated below) are preserved. legacy_alter_table keeps w1_tenants' foreign key naming w1_pools.
  const poolsSql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='w1_pools'").get()?.sql??'';
  if(poolsSql.includes(`CHECK(enrolled_tenants=${W1_ENROLLED_TENANTS})`)) {
    // R-054: w1_tenants rows reference w1_pools by name. The Store migrates inside a transaction, where foreign_keys
    // cannot be switched off, so the parent is never renamed (that would repoint or orphan the children): the rows
    // are parked in a plain table, the old parent is dropped (its children count as deferred violations), the new
    // table takes the name, and re-inserting the rows clears every violation before commit.
    const own=!db.isTransaction;
    const legacyAlterTable=db.prepare('PRAGMA legacy_alter_table').get()?.legacy_alter_table?1:0;
    if(own) db.exec('BEGIN');
    try {
      db.exec(`PRAGMA defer_foreign_keys=ON; PRAGMA legacy_alter_table=ON;
        DROP TRIGGER IF EXISTS w1_pools_witness_insert; DROP TRIGGER IF EXISTS w1_pools_witness_update;
        DROP TRIGGER IF EXISTS w1_pools_no_delete; DROP TRIGGER IF EXISTS w1_pools_generation;
        CREATE TABLE w1_pools_rows_pre_m410 AS SELECT * FROM w1_pools;
        CREATE TABLE w1_pools_m410(
          pool TEXT PRIMARY KEY, cap_k INTEGER CHECK(cap_k IS NULL OR cap_k BETWEEN 0 AND ${MAX_POOL_CAP_K}),
          enrolled_tenants INTEGER NOT NULL CHECK(enrolled_tenants>=1),
          generation INTEGER NOT NULL CHECK(generation>=1), profile TEXT NOT NULL,
          updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
        DROP TABLE w1_pools;
        ALTER TABLE w1_pools_m410 RENAME TO w1_pools;
        INSERT INTO w1_pools(pool,cap_k,enrolled_tenants,generation,profile,updated_by,updated_at)
          SELECT pool,cap_k,enrolled_tenants,generation,profile,updated_by,updated_at FROM w1_pools_rows_pre_m410;
        DROP TABLE w1_pools_rows_pre_m410;`);
      const broken=db.prepare('PRAGMA foreign_key_check').all();
      if(broken.length) throw new Error(`w1_pools rebuild left ${broken.length} broken foreign key(s) in ${broken[0].table}`);
      if(own) db.exec('COMMIT');
    } catch(error) { if(own&&db.isTransaction) db.exec('ROLLBACK'); throw error; }
    finally { db.exec(`PRAGMA legacy_alter_table=${legacyAlterTable?'ON':'OFF'}`); }
  }
  // cap_k NULL: K follows the worker's live job limit. enrolled_tenants is the recorded count of Amendment 1 item 2.
  db.exec(`CREATE TABLE IF NOT EXISTS w1_pools(
      pool TEXT PRIMARY KEY, cap_k INTEGER CHECK(cap_k IS NULL OR cap_k BETWEEN 0 AND ${MAX_POOL_CAP_K}),
      enrolled_tenants INTEGER NOT NULL CHECK(enrolled_tenants>=1),
      generation INTEGER NOT NULL CHECK(generation>=1), profile TEXT NOT NULL,
      updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS w1_tenants(
      pool TEXT NOT NULL REFERENCES w1_pools(pool), tenant TEXT NOT NULL,
      cap_c INTEGER CHECK(cap_c IS NULL OR cap_c BETWEEN 0 AND ${MAX_POOL_CAP_K}),
      generation INTEGER NOT NULL, PRIMARY KEY(pool,tenant));
    CREATE TABLE IF NOT EXISTS w1_pool_audit(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, pool TEXT NOT NULL, kind TEXT NOT NULL, generation INTEGER NOT NULL,
      actor TEXT NOT NULL, at TEXT NOT NULL, previous TEXT, next TEXT NOT NULL);`);
  for(const table of ['w1_pools','w1_tenants','w1_pool_audit']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_witness_insert BEFORE INSERT ON ${table} WHEN w1_pool_witness()=0
        BEGIN SELECT RAISE(ABORT,'${table} requires the pool configuration witness'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'${table} rows are retained history'); END;`);
    if(table==='w1_pool_audit') db.exec(`CREATE TRIGGER IF NOT EXISTS w1_pool_audit_no_update BEFORE UPDATE ON w1_pool_audit
      BEGIN SELECT RAISE(ABORT,'w1_pool_audit is append-only'); END;`);
    else db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_witness_update BEFORE UPDATE ON ${table} WHEN w1_pool_witness()=0
      BEGIN SELECT RAISE(ABORT,'${table} requires the pool configuration witness'); END;`);
  }
  // Generation only moves forward one step per configuration change and never backdates; keys never change.
  db.exec(`CREATE TRIGGER IF NOT EXISTS w1_pools_generation BEFORE UPDATE ON w1_pools
      WHEN NEW.pool<>OLD.pool OR NEW.generation<>OLD.generation+1 OR NEW.updated_at<OLD.updated_at
      BEGIN SELECT RAISE(ABORT,'w1_pools generation must advance by one without backdating'); END;
    CREATE TRIGGER IF NOT EXISTS w1_tenants_generation BEFORE UPDATE ON w1_tenants
      WHEN NEW.pool<>OLD.pool OR NEW.tenant<>OLD.tenant OR NEW.generation<=OLD.generation
      BEGIN SELECT RAISE(ABORT,'w1_tenants generation must advance'); END;`);
}

// Every charge of the pool across subjects, aliases, connections and legacy claims, each counted once by request id
// (audit ruling W1-05). Retained charges (v3 lines 211, 480: a seat still charged after its run ended without stop
// proof) all come from rows read here: a held claim stays a live claim; a cancelled job with an open stop_unproved hold
// and a check run without stop proof come from Store.chargesWithoutStopProof; an open hold row is read directly. There is
// no other retained-charge source, so K needs no separate count. Request id -> claim subject.
// `stops` is a caller-supplied chargesWithoutStopProof(pool) snapshot (R-20): when given, it is used as-is and
// the lane-charges read is not repeated; callers that pass nothing read as before.
function poolCharges(store,pool,stops=null) {
  const charged=new Map();
  for(const row of store.liveWorkerClaimRows(pool)) charged.set(row.request_id,row.subject);
  // W1-05 (v3 W1.1: "migration/legacy claims ... count"): a claim written before claims.worker existed carries the column default
  // 'unknown'. It is still a held seat, so it counts against the pool its job targets (the default, first configured
  // pool when no target is recorded: NULL or the empty migration default), with the same lease rule as a live claim.
  // CROSS JOIN keeps the open assignments as the driving table: the planner would otherwise start from claims through the
  // (worker,state) returning-poll index, a low-cardinality equality that reads the claim history.
  for(const claim of store.db.prepare("SELECT c.* FROM assignments a CROSS JOIN claims c ON c.request_id=a.request_id WHERE a.status='claimed' AND c.state='active' AND c.worker='unknown' AND (a.target_worker=? OR (? AND (a.target_worker IS NULL OR a.target_worker='')))").all(pool,pool===store.workers.workers.keys().next().value?1:0))
    if(!store.leaseExpired(claim)||!store.expiredEpochReleasable(claim)) charged.set(claim.request_id,claim.subject);
  const subjectOf=store.db.prepare('SELECT subject FROM claims WHERE request_id=?');
  for(const {request_id} of stops??store.chargesWithoutStopProof(pool))
    if(!charged.has(request_id)) charged.set(request_id,subjectOf.get(request_id)?.subject??null);
  // An open stop_unproved hold keeps its claim live, so it is normally already counted above; never count it twice.
  for(const {request_id,subject} of store.db.prepare('SELECT request_id,subject FROM stop_unproved_holds WHERE worker=? AND resolved_at IS NULL').all(pool))
    if(!charged.has(request_id)) charged.set(request_id,subject);
  return charged;
}

// The pool as configured, with the K in force: the owner's recorded K, otherwise the worker's live job limit.
function readPool(store,pool) {
  const row=store.db.prepare('SELECT * FROM w1_pools WHERE pool=?').get(pool);
  const tenants=store.db.prepare('SELECT tenant,cap_c,generation FROM w1_tenants WHERE pool=? ORDER BY tenant').all(pool);
  const base=row?{...row,recorded:true,tenants}:{pool,cap_k:null,enrolled_tenants:W1_ENROLLED_TENANTS,generation:0,profile:poolProfile(pool),
    updated_by:'default',updated_at:null,recorded:false,tenants:[{tenant:DEFAULT_TENANT,cap_c:null,generation:0}]};
  const configured=base.cap_k,live=store.workerClaimLimit(pool);
  return {...base,cap_k_configured:configured,cap_k:configured??(Number.isFinite(live)?live:W1_DEFAULT_POOL_CAP_K),cap_k_source:configured===null?'worker_limit':'configured'};
}
// W1 v3-silent: the pool's approved compatibility profile is its worker; the per-job profile (execution and required
// capabilities) is the chooser's fairness domain, not a separate cap.
const poolProfile=pool=>`worker:${pool}`;

function writeAudit(store,pool,kind,generation,actor,previous,next) {
  store.db.prepare('INSERT INTO w1_pool_audit(pool,kind,generation,actor,at,previous,next) VALUES(?,?,?,?,?,?,?)')
    .run(pool,kind,generation,actor,store.stamp(),previous===null?null:JSON.stringify(previous),JSON.stringify(next));
}
const snapshot=state=>({cap_k:state.cap_k_configured,tenants:state.tenants.map(({tenant,cap_c})=>({tenant,cap_c}))});

// Records the default row of every configured worker's pool when the Store opens, so later configuration has a
// generation to witness and a claim (or its refusal) never writes configuration. The default K follows the live limit.
export function recordDefaultPools(store) {
  for(const pool of store.workers.workers.keys()) {
    if(readPool(store,pool).recorded) continue;
    store.withPoolWitness(()=>{
      store.db.prepare('INSERT INTO w1_pools(pool,cap_k,enrolled_tenants,generation,profile,updated_by,updated_at) VALUES(?,NULL,?,1,?,?,?)')
        .run(pool,W1_ENROLLED_TENANTS,poolProfile(pool),'default',store.stamp());
      store.db.prepare('INSERT INTO w1_tenants(pool,tenant,cap_c,generation) VALUES(?,?,NULL,1)').run(pool,DEFAULT_TENANT);
      writeAudit(store,pool,'default',1,'default',null,snapshot(readPool(store,pool)));
    });
  }
}

// Free charges in a pool, read only. Keeps worker lane advice (Store.freeLanes) within K.
// With one tenant enrolled, K is the only cap (Amendment 1): a recorded C_t partitions nothing.
export function poolRoom(store,pool,stops=null) {
  // Audit ruling 12-15 R1: with two or more enrolled tenants no fresh seat is granted, so the advice offers none.
  if(tenantPartitionsUnbuilt(store))return 0;
  return Math.max(0,readPool(store,pool).cap_k-poolCharges(store,pool,stops).size);
}

// R-057 (v3:210, 212; Amendment 1 item 4): the only exemption from the tenant gate is held-work resume: the request's own
// live claim, lease unexpired, so the same epoch. A charged request that would get a new epoch (requeued after a stop that
// was not proved, or its lease expired) is a fresh grant and passes the gate; being charged is not an exemption.
const heldResume=(store,id)=>{
  const live=store.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active'").get(id);
  return !!live&&!store.leaseExpired(live);
};
// M-410: the tenant gate on its own, enforced regardless of the W1 switch (the K cap stays switch-gated).
export function assertTenantGate(store,id,pool) {
  if(!store.db.isTransaction) throw new Error('pool admission requires a transaction');
  const status=store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status;
  if(status!=='queued'&&status!=='claimed') return;
  if(status==='claimed'&&heldResume(store,id)) return;
  assertSingleTenant(store,{pool,request_id:id});
}
// Lane advice with the switch off: no seat is offered while the tenant condition is unbuilt, else unbounded here.
export function tenantGateRoom(store) { return tenantPartitionsUnbuilt(store)?0:Infinity; }

// The K gate for a new charge. A request that already holds a charge (an exact retry, a held resume or a takeover of a
// claim that is still charged) adds none, so it is not tested here. Every other admission check runs as well: conjunctive.
export function assertPoolCapacity(store,id,pool,subject,capacity) {
  if(!store.db.isTransaction) throw new Error('pool admission requires a transaction');
  const status=store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status;
  // A missing, finished or cancelled request gets its own refusal from the claim path.
  if(status!=='queued'&&status!=='claimed') return;
  // Audit ruling 12-15 R1 (W1-01, W1-02, W1-04): a fresh charge with two or more enrolled tenants fails closed. Only a
  // same-epoch held resume is exempt (R-057); a charged request that takes a new epoch adds no seat but is still a fresh grant.
  if(!(status==='claimed'&&heldResume(store,id))) assertSingleTenant(store,{pool,request_id:id});
  const charged=poolCharges(store,pool);
  if(charged.has(id)) return;
  const state=readPool(store,pool), total=charged.size;
  if(total<state.cap_k) return;
  // When K is the worker's own live limit, the existing worker and lane caps enforce that limit too. Where one of them
  // refuses this grant, its refusal (capacity_full) keeps its code and advice. The lane cap is consulted only for a
  // request with no active claim: such a grant always reaches that cap (an idle resume does not).
  if(state.cap_k_source==='worker_limit'&&(store.workerClaimSlotRefusal(pool,id)||
    !store.db.prepare("SELECT 1 FROM claims WHERE request_id=? AND state='active'").get(id)&&store.laneClaimRefusal(subject,pool,id,capacity)!==null)) return;
  throw refusal('capacity_unavailable',`Pool ${pool} has ${total} of ${state.cap_k} charged seats in use; this claim waits until a seat is released. Nothing about this request changed.`,
    {worker:pool,pool,cap_k:state.cap_k,charged:total,request_id:id,fix:'wait for a running job to finish, or have the owner raise the pool cap with dalan pool set-cap'});
}

// One witnessed configuration transition: exact owner authority and the expected pool generation (0 before the pool
// was first recorded). The change commits one generation step and one audit row, or nothing.
function configure(store,pool,expectedGeneration,actor,kind,change) {
  if(actor!==POOL_CONFIG_ACTOR) throw refusal('config_authority_required','Only the bridge owner can change pool configuration.',{pool});
  if(!label(pool)) throw refusal('invalid_pool','Pool must be a worker name.',{pool});
  if(!Number.isSafeInteger(expectedGeneration)||expectedGeneration<0) throw refusal('generation_conflict','Pass the current pool generation from dalan pool show.',{pool});
  return store.transaction(()=>{
    if(!store.workers.workers.has(pool)) throw refusal('invalid_pool',`No configured worker is named ${pool}.`,{pool});
    const current=readPool(store,pool);
    if(current.generation!==expectedGeneration) throw refusal('generation_conflict',`Pool ${pool} is at generation ${current.generation}, not ${expectedGeneration}; read it again with dalan pool show.`,
      {pool,generation:current.generation,expected_generation:expectedGeneration});
    const next={cap_k_configured:current.cap_k_configured,tenants:current.tenants.map(t=>({...t}))};
    change(next,current);
    const generation=current.generation+1, at=store.stamp();
    store.withPoolWitness(()=>{
      // M-410: record the enrolled-tenant count this transition leaves behind, never a constant.
      if(current.recorded) store.db.prepare('UPDATE w1_pools SET cap_k=?,enrolled_tenants=?,generation=?,updated_by=?,updated_at=? WHERE pool=?').run(next.cap_k_configured,Math.max(current.enrolled_tenants,next.tenants.length),generation,actor,at,pool);
      else store.db.prepare('INSERT INTO w1_pools(pool,cap_k,enrolled_tenants,generation,profile,updated_by,updated_at) VALUES(?,?,?,?,?,?,?)')
        .run(pool,next.cap_k_configured,next.tenants.length,generation,poolProfile(pool),actor,at);
      for(const tenant of next.tenants) {
        const was=current.recorded?current.tenants.find(t=>t.tenant===tenant.tenant):null;
        if(!was) store.db.prepare('INSERT INTO w1_tenants(pool,tenant,cap_c,generation) VALUES(?,?,?,?)').run(pool,tenant.tenant,tenant.cap_c,generation);
        else if(was.cap_c!==tenant.cap_c) store.db.prepare('UPDATE w1_tenants SET cap_c=?,generation=? WHERE pool=? AND tenant=?').run(tenant.cap_c,generation,pool,tenant.tenant);
      }
      writeAudit(store,pool,kind,generation,actor,current.recorded?snapshot(current):null,snapshot(next));
    });
    return poolStatus(store,pool);
  });
}

// capK null returns K to the worker's live job limit. A cap cut below current charges is accepted: it refuses fresh
// grants until charges fall under K and frees nothing.
export function setPoolCap(store,pool,capK,expectedGeneration,actor) {
  if(capK!==null&&!capValue(capK)) throw refusal('invalid_cap',`K must be an integer from 0 to ${MAX_POOL_CAP_K}, or live to follow the worker's job limit.`,{pool});
  return configure(store,pool,expectedGeneration,actor,'set_cap',next=>{ next.cap_k_configured=capK; });
}

// Records C_t for the enrolled tenant (it partitions nothing while one tenant is enrolled), or refuses a second tenant.
// Amendment 1 item 4: a second tenant is refused until C_t is recorded for every enrolled tenant with sum(C_t) <= K,
// the tenant dimension of D is in the chooser, and two-principal approval is enforced. The last two are not built in
// v1, so a second enrollment is always refused, with every unmet condition named.
// W1 v3-silent: the refusal code is tenant_enrollment_refused; the reasons are named below.
export function enrollTenant(store,pool,tenant,capC,expectedGeneration,actor) {
  if(!label(tenant)) throw refusal('invalid_tenant','Tenant must be a short name.',{pool});
  if(capC!==null&&!capValue(capC)) throw refusal('invalid_cap',`C_t must be an integer from 0 to ${MAX_POOL_CAP_K}.`,{pool});
  return configure(store,pool,expectedGeneration,actor,'enroll_tenant',(next,current)=>{
    const row=next.tenants.find(t=>t.tenant===tenant);
    if(row) { row.cap_c=capC; return; }
    const caps=[...next.tenants.map(t=>t.cap_c),capC];
    // A recorded count that disagrees with the rows (it can only be written outside the Store) is the same typed refusal, with its own reason.
    const reasons=[...(current.enrolled_tenants!==current.tenants.length?['tenant_count_record_mismatch']:[]),
      ...(caps.some(c=>c===null)?['tenant_caps_missing']:[]),
      ...(caps.every(c=>c!==null)&&caps.reduce((sum,c)=>sum+c,0)>current.cap_k?['tenant_caps_exceed_k']:[]),
      'tenant_fairness_domain_not_in_chooser','two_principal_approval_not_enforced'];
    throw refusal('tenant_enrollment_refused',`Pool ${pool} has ${current.enrolled_tenants} enrolled tenant${current.enrolled_tenants===1?'':'s'}; a second tenant is refused until every rule that partitions it is in force.`,
      {pool,enrolled_tenants:current.enrolled_tenants,tenant,cap_k:current.cap_k,tenants:[...next.tenants.map(({tenant,cap_c})=>({tenant,cap_c})),{tenant,cap_c:capC}],reasons});
  });
}

export function poolStatus(store,pool) {
  const state=readPool(store,pool), charged=poolCharges(store,pool);
  // With one tenant, C_t = K; a recorded C_t is shown but is not a partition in force.
  const tenants=state.tenants.map(t=>({tenant:t.tenant,cap_c:state.cap_k,cap_c_recorded:t.cap_c,generation:t.generation,charges:charged.size}));
  return {pool,cap_k:state.cap_k,cap_k_source:state.cap_k_source,cap_k_configured:state.cap_k_configured,generation:state.generation,recorded:state.recorded,
    profile:state.profile,...(state.cap_k_configured===null&&store.w1StartupConfig&&store.w1StartupPoolLimits?.get(pool)===state.cap_k?{cap_k_config_generation:store.w1StartupConfig.generation}:{}),enrolled_tenants:Math.max(enrolledTenantCount(store),state.enrolled_tenants),tenant_partitions_unbuilt:!!tenantPartitionsUnbuilt(store),updated_by:state.updated_by,updated_at:state.updated_at,
    charges:charged.size,over_cap:charged.size>state.cap_k,tenants};
}

export function poolsView(store) {
  const names=new Set([...store.workers.workers.keys(),...store.db.prepare('SELECT pool FROM w1_pools').all().map(r=>r.pool)]);
  const audit=store.db.prepare('SELECT seq,pool,kind,generation,actor,at,previous,next FROM w1_pool_audit ORDER BY seq DESC LIMIT 20').all()
    .map(r=>({...r,previous:r.previous===null?null:JSON.parse(r.previous),next:JSON.parse(r.next)}));
  // W1-42: the owner's check that every seat is accounted for. Counts for every state; the names only of what is a violation
  // (unmarked, unaccounted), so a long history does not flood the view.
  const accounting=pool=>{ const a=store.chargeAccounting(pool); return {counts:Object.fromEntries(Object.entries(a).map(([k,v])=>[k,v.length])),unmarked:a.unmarked,unaccounted:a.unaccounted}; };
  return {pools:[...names].sort().map(pool=>({...poolStatus(store,pool),charge_accounting:accounting(pool)})),audit};
}
