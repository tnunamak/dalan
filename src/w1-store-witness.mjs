// v3 W1.3 "One clock, one writer boundary" (rows W1-35, W1-36, W1-37): one private authoritative Store writer.
//
// The Store registers connection-local SQL functions on its own connection when it opens. Triggers in the database call
// them, so a second connection, a raw sqlite3 shell or a legacy writer has no such function and every write to a
// protected table aborts ("no such function"). Triggers also bind the exact previous state: a generation only moves
// forward by the step its transition allows, a decided or resolved row is immutable, a time never moves back, and charge
// history is never deleted. An append-only log (w1_store_witness_log) records each charge transition with its previous
// state, epoch and the witness it was written under.
//
// Rollback: an older Dalan does not register these functions, so a database with these triggers fails every claim write
// in it. SUPPORTED_SCHEMA_VERSION was raised for that reason (schema 88; the wave that rebuilt the W1 tables raised it again, to 89): an older binary refuses a database above its
// own version, and the downgrade guard (scripts/downgrade-guard-test.mjs) covers it.
//
// Where the witness stops (v3-silent, stated so the amendment owner can rule on it): the witness is held by the Store's
// own connection. Code that has the Store handle is inside the trust boundary ("trust the actual Store boundary, not a
// grep"); the log records whether a write ran inside a Store transaction (store_transaction) or directly on the Store
// connection (store_connection).
//
// Inventory of protected W1 writes. `guard` says which trigger set covers the table:
//   store_witness  the Store-connection witness above, plus the transition rules named in `rules`
//   pool_config    the pool configuration witness (src/w1-pool.mjs): exact owner authority and expected generation
//   not_guarded    stated reason: why the table is out of this guard
export const W1_PROTECTED_WRITES=[
  {table:'claims',guard:'store_witness',rules:'insert/update witnessed; no delete; request fixed (worker is fixed by claims_worker_immutable); epoch +1 only with a new claim id; claimed_at never moves back; a revived claim takes epoch+1',
    writers:['claimInTransaction (allocator/seal: grant, takeover)','startNextEpoch (resume, next epoch)','abandonInTransaction / releaseWorkerClaim (revoke/fence, finish)','setClaimDeadlineInTransaction / renewClaim / endLeaseNowInTransaction / refreshClaimActivity / recordToolActivity / recordSuccessfulClaimWork / progressInTransaction / observeClaimActivity (exposure/start/heartbeat)','initializeLeaseClock (startup sweep/clock)','destinationGrantedInTransaction']},
  {table:'stop_unproved_holds',guard:'store_witness',rules:'insert/update witnessed; no delete; keys and held_at fixed forward only; a resolved row (except holder_returned) is immutable apart from its successor link; resolved_at not before held_at',
    writers:['holdStopUnprovedInTransaction (hold/sweep)','resolveStopUnprovedInTransaction (finish/settlement, release)','recordFencedRecovery','takePreviousRunNotice','markStopUnprovedHoldsAlerted (alerted_at only, open rows)']},
  {table:'fenced_call_refusals',guard:'store_witness',rules:'witnessed; no delete',writers:['recordFencedCallRefusal (revoke/fence audit)']},
  {table:'w1_holds',guard:'store_witness',rules:'witnessed; no delete; key columns and since fixed; cleared/expired set once',writers:['recordAllocatorHold','clearAllocatorHold','expireAllocatorHolds (hold/sweep/clock)']},
  {table:'settlement_clock',guard:'store_witness',rules:'witnessed; no delete; the persisted trusted-time high-water never moves back',writers:['createSettlementClock in src/w4-clock.mjs (clock)']},
  {table:'w1_debt_reviews',guard:'store_witness',rules:'witnessed; append-only (no delete); decided row immutable; decided_at not before opened_at',writers:['openDebtReviewInTransaction','retire / retirementDecisionInTransaction','sweepDebtReviews','openLinkedReview (retirement and audit)']},
  {table:'w1_retirement_policy',guard:'pool_config',rules:'owner authority only; generation advances by one; updated_at never moves back; no delete',writers:['setRetirementPolicy (retirement-policy/risk-budget generation)']},
  {table:'w1_pools / w1_tenants / w1_pool_audit',guard:'pool_config',rules:'see src/w1-pool.mjs: witness, generation +1, append-only audit',writers:['setPoolCap','enrollTenant','recordDefaultPools (K/C_t, seat assignment, capability/profile enrollment)']},
  {table:'w1_route_widths / w1_route_width_audit',guard:'pool_config',rules:'owner authority only, inside the configuration witness; generation advances by one; set_at never moves back; append-only audit; no delete',
    writers:['setRouteWidth (seat/profile enrollment: the route reservation width)']},
  {table:'lifecycle_events',guard:'not_guarded',rules:'append-only already (no update, no delete outside authorized retention). The retirement notice intent and the fence/stop audit are revoke_grant events written only by Store methods. A witness trigger would call a connection-local function, so every second connection that seeds a legacy row (scripts/decision-test.mjs) would fail with "no such function"; W1 v3-silent: a raw second connection can still append an event, it cannot change or delete one',
    writers:['Store.lifecycle (retirementDecisionInTransaction notice, holdStopUnprovedInTransaction fence, stop proof)']},
  {table:'w1_exchanges',guard:'store_witness',rules:'witnessed; no delete; a disposed exchange is immutable',writers:['W1Exchanges.open / dispose (finish/settlement)']},
  {table:'w1_domain_pointer / w1_scan',guard:'store_witness',rules:'witnessed; the pointer generation never moves back; the pointer is not deleted',writers:['Store chooser: w1GateInTransaction (allocator pointer and scan)']},
  {table:'w1_service_counter',guard:'not_guarded',rules:'assignment and work-order admission triggers advance it for every writer by design (an enqueue or an admitted pull order by any writer gets a sequence), so a witness here would reject legitimate queue inserts',writers:['w1_service_sequence_* triggers']},
  {table:'assignments',guard:'store_witness',rules:'service_sequence is forward-only: unchanged, a new tail value (the counter last after a bump, from NULL or above the old value), or the pull order admission sequence inside acquisition; no backdating, clearing or invented sequence',
    writers:['w1_service_sequence_enqueue / w1_service_sequence_requeue triggers','w1TakeoverGateInTransaction (tail)','PullQueue acquire (admission sequence)','migrateW1Chooser legacy backfill']},
  {table:'w1_config_generations / w1_config_effect_edges',guard:'pool_config',rules:'exact trusted normalized snapshot and prior digest; append-only history; effects link to a witnessed generation',
    writers:['bindW1StartupConfig','publicationGuidanceOptions','stampExposureInTransaction','markWorkerExposure']},
  {table:'w1_exchange_run_starts',guard:'not_guarded',rules:'one row per hosted acquisition key, written in the same transaction as its hosted_run_caps row and deleted with it (foreign key cascade). It only names the exchange a run cap was issued under, so a replay finds the same exchange; it grants no seat, and the seat is in w1_exchanges, which is witnessed. A forged or missing row can make a replay refuse, never admit work',
    writers:['the hosted run cap write that stores run_cap_exchange (store.mjs)']},
  {table:'w1_store_witness_log',guard:'store_witness',rules:'append-only; written by the triggers above',writers:['the triggers above']},
];
// Existing effective-file inputs; the running server records only the projections it actually uses.
export const W1_FILE_CONFIGURATION=['worker_max_claims','worker_lane_capacity','held_run_retirement','provider_physical_ceiling','requester_allowance'];

// Registered by the Store on its own connection before any migration or write.
export function registerStoreWitness(db,{stamp}) {
  db.function('w1_store_witness',{deterministic:false},()=>1);
  db.function('w1_store_witness_mode',{deterministic:false},()=>db.isTransaction?'store_transaction':'store_connection');
  db.function('w1_store_witness_at',{deterministic:false},()=>stamp());
}

const refuse=text=>`SELECT RAISE(ABORT,'${text}')`;
const OWNER_AUTHORITIES="'operator','owner'";

// Witness for insert and update, and a refusal for delete, on one table.
function guard(table,{update=true,noDelete=true,deleteWitness=false}={}) {
  const sql=[`CREATE TRIGGER IF NOT EXISTS w1_witness_${table}_insert BEFORE INSERT ON ${table} WHEN w1_store_witness()=0
    BEGIN ${refuse(`${table} requires the Store witness`)}; END;`];
  if(update) sql.push(`CREATE TRIGGER IF NOT EXISTS w1_witness_${table}_update BEFORE UPDATE ON ${table} WHEN w1_store_witness()=0
    BEGIN ${refuse(`${table} requires the Store witness`)}; END;`);
  if(noDelete) sql.push(`CREATE TRIGGER IF NOT EXISTS w1_witness_${table}_delete BEFORE DELETE ON ${table}
    BEGIN ${refuse(`${table} rows are retained history`)}; END;`);
  else if(deleteWitness) sql.push(`CREATE TRIGGER IF NOT EXISTS w1_witness_${table}_delete BEFORE DELETE ON ${table} WHEN w1_store_witness()=0
    BEGIN ${refuse(`${table} requires the Store witness`)}; END;`);
  return sql.join('\n');
}

export function installStoreWitness(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS w1_store_witness_log(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, witness TEXT NOT NULL, operation TEXT NOT NULL, subject_table TEXT NOT NULL,
      request_id TEXT NOT NULL, claim_id TEXT, previous_state TEXT, previous_epoch INTEGER, state TEXT, epoch INTEGER);
    CREATE TRIGGER IF NOT EXISTS w1_store_witness_log_insert BEFORE INSERT ON w1_store_witness_log WHEN w1_store_witness()=0
      BEGIN ${refuse('w1_store_witness_log requires the Store witness')}; END;
    CREATE TRIGGER IF NOT EXISTS w1_store_witness_log_no_update BEFORE UPDATE ON w1_store_witness_log
      BEGIN ${refuse('w1_store_witness_log is append-only')}; END;
    CREATE TRIGGER IF NOT EXISTS w1_store_witness_log_no_delete BEFORE DELETE ON w1_store_witness_log
      BEGIN ${refuse('w1_store_witness_log is append-only')}; END;`);

  // claims: every charge-bearing write is witnessed, with the exact previous state bound.
  db.exec(`${guard('claims')}
    CREATE TRIGGER IF NOT EXISTS w1_claims_transition BEFORE UPDATE ON claims
      WHEN NEW.request_id IS NOT OLD.request_id
        OR NEW.epoch<OLD.epoch OR NEW.epoch>OLD.epoch+1
        OR (NEW.claim_id IS NOT OLD.claim_id)<>(NEW.epoch>OLD.epoch)
        OR NEW.claimed_at<OLD.claimed_at
        OR (OLD.state<>'active' AND NEW.state='active' AND NEW.epoch<>OLD.epoch+1)
      BEGIN ${refuse('a claim keeps its request; its epoch moves one step forward with its claim id and never backdates')}; END;
    CREATE TRIGGER IF NOT EXISTS w1_claims_log_insert AFTER INSERT ON claims BEGIN
      INSERT INTO w1_store_witness_log(at,witness,operation,subject_table,request_id,claim_id,state,epoch)
        VALUES(w1_store_witness_at(),w1_store_witness_mode(),'claim_grant','claims',NEW.request_id,NEW.claim_id,NEW.state,NEW.epoch); END;
    CREATE TRIGGER IF NOT EXISTS w1_claims_log_update AFTER UPDATE OF state,epoch,claim_id,claimant,subject,lane_key,abandoned_at ON claims
      WHEN NEW.state IS NOT OLD.state OR NEW.epoch IS NOT OLD.epoch OR NEW.claim_id IS NOT OLD.claim_id OR NEW.claimant IS NOT OLD.claimant
        OR NEW.subject IS NOT OLD.subject OR NEW.lane_key IS NOT OLD.lane_key OR NEW.abandoned_at IS NOT OLD.abandoned_at BEGIN
      INSERT INTO w1_store_witness_log(at,witness,operation,subject_table,request_id,claim_id,previous_state,previous_epoch,state,epoch)
        VALUES(w1_store_witness_at(),w1_store_witness_mode(),
          CASE WHEN NEW.epoch>OLD.epoch THEN 'claim_takeover' WHEN NEW.state='abandoned' AND OLD.state<>'abandoned' THEN 'claim_abandon' ELSE 'claim_change' END,
          'claims',NEW.request_id,NEW.claim_id,OLD.state,OLD.epoch,NEW.state,NEW.epoch); END;`);

  // stop_unproved_holds: a hold is reopened only after holder_returned, never backdated, never deleted.
  db.exec(`${guard('stop_unproved_holds')}
    CREATE TRIGGER IF NOT EXISTS w1_holds_insert_order BEFORE INSERT ON stop_unproved_holds
      WHEN NEW.held_at<COALESCE((SELECT max(held_at) FROM stop_unproved_holds WHERE request_id=NEW.request_id),'')
      BEGIN ${refuse('a stop_unproved hold cannot be backdated before an earlier hold of the same job')}; END;
    CREATE TRIGGER IF NOT EXISTS w1_holds_transition BEFORE UPDATE ON stop_unproved_holds
      WHEN NEW.request_id IS NOT OLD.request_id OR NEW.claim_id IS NOT OLD.claim_id OR NEW.epoch IS NOT OLD.epoch
        OR NEW.worker IS NOT OLD.worker OR NEW.subject IS NOT OLD.subject OR NEW.held_at<OLD.held_at
        OR (NEW.resolved_at IS NOT NULL AND NEW.resolved_at<NEW.held_at)
        OR (OLD.resolved_at IS NOT NULL AND OLD.resolution<>'holder_returned'
          AND (NEW.resolved_at IS NOT OLD.resolved_at OR NEW.resolution IS NOT OLD.resolution OR NEW.resolved_by IS NOT OLD.resolved_by
            OR NEW.reason IS NOT OLD.reason OR NEW.held_at IS NOT OLD.held_at OR NEW.residual IS NOT OLD.residual
            OR (OLD.successor_claim_id IS NOT NULL AND NEW.successor_claim_id IS NOT OLD.successor_claim_id)))
      BEGIN ${refuse('a stop_unproved hold keeps its keys, never backdates, and a resolved hold is immutable')}; END;
    CREATE TRIGGER IF NOT EXISTS w1_holds_log_insert AFTER INSERT ON stop_unproved_holds BEGIN
      INSERT INTO w1_store_witness_log(at,witness,operation,subject_table,request_id,claim_id,state,epoch)
        VALUES(w1_store_witness_at(),w1_store_witness_mode(),'hold_open','stop_unproved_holds',NEW.request_id,NEW.claim_id,NEW.resolution,NEW.epoch); END;
    CREATE TRIGGER IF NOT EXISTS w1_holds_log_update AFTER UPDATE ON stop_unproved_holds
      WHEN NEW.resolved_at IS NOT OLD.resolved_at OR NEW.resolution IS NOT OLD.resolution OR NEW.held_at IS NOT OLD.held_at BEGIN
      INSERT INTO w1_store_witness_log(at,witness,operation,subject_table,request_id,claim_id,previous_state,previous_epoch,state,epoch)
        VALUES(w1_store_witness_at(),w1_store_witness_mode(),
          CASE WHEN NEW.resolved_at IS NULL AND OLD.resolved_at IS NOT NULL THEN 'hold_reopen' WHEN NEW.resolved_at IS NOT NULL THEN 'hold_resolve' ELSE 'hold_change' END,
          'stop_unproved_holds',NEW.request_id,NEW.claim_id,OLD.resolution,OLD.epoch,NEW.resolution,NEW.epoch); END;`);

  db.exec(guard('fenced_call_refusals'));

  db.exec(`${guard('w1_holds')}
    CREATE TRIGGER IF NOT EXISTS w1_holds_alloc_transition BEFORE UPDATE ON w1_holds
      WHEN NEW.id IS NOT OLD.id OR NEW.pool IS NOT OLD.pool OR NEW.realm IS NOT OLD.realm OR NEW.capability IS NOT OLD.capability
        OR NEW.issuer IS NOT OLD.issuer OR NEW.authority IS NOT OLD.authority OR NEW.since IS NOT OLD.since OR NEW.until IS NOT OLD.until
        OR (OLD.cleared_at IS NOT NULL AND NEW.cleared_at IS NOT OLD.cleared_at) OR (OLD.expired_at IS NOT NULL AND NEW.expired_at IS NOT OLD.expired_at)
      BEGIN ${refuse('an allocator hold keeps its scope and deadline; it is cleared or expired once')}; END;`);

  // Debt reviews: the existing append-only and decided-immutable triggers stay; add the witness and no backdated decision.
  db.exec(`${guard('w1_debt_reviews',{noDelete:false})}
    CREATE TRIGGER IF NOT EXISTS w1_debt_reviews_decision_time BEFORE UPDATE ON w1_debt_reviews
      WHEN NEW.decided_at IS NOT NULL AND NEW.decided_at<OLD.opened_at
      BEGIN ${refuse('a w1 debt review decision cannot be backdated before the review opened')}; END;`);

  // Retirement policy is configuration: the pool configuration witness, owner authority and one generation step.
  db.exec(`CREATE TRIGGER IF NOT EXISTS w1_retirement_policy_witness_insert BEFORE INSERT ON w1_retirement_policy
      WHEN w1_pool_witness()=0 OR NEW.updated_by NOT IN (${OWNER_AUTHORITIES})
      BEGIN ${refuse('w1_retirement_policy requires the owner configuration witness')}; END;
    CREATE TRIGGER IF NOT EXISTS w1_retirement_policy_witness_update BEFORE UPDATE ON w1_retirement_policy
      WHEN w1_pool_witness()=0 OR NEW.updated_by NOT IN (${OWNER_AUTHORITIES}) OR NEW.pool IS NOT OLD.pool
        OR NEW.generation<>OLD.generation+1 OR NEW.updated_at<OLD.updated_at
      BEGIN ${refuse('w1_retirement_policy needs the owner witness and advances one generation without backdating')}; END;
    CREATE TRIGGER IF NOT EXISTS w1_retirement_policy_no_delete BEFORE DELETE ON w1_retirement_policy
      BEGIN ${refuse('w1_retirement_policy rows are retained history')}; END;`);

  // Route widths are seat/profile enrollment configuration: the pool configuration witness and owner authority, one generation
  // step, no backdating (the generation and delete triggers are in src/w1-route-width.mjs); an audit row only with the witness.
  db.exec(`CREATE TRIGGER IF NOT EXISTS w1_route_widths_witness_insert BEFORE INSERT ON w1_route_widths
      WHEN w1_pool_witness()=0 OR NEW.set_by NOT IN (${OWNER_AUTHORITIES})
      BEGIN ${refuse('w1_route_widths requires the owner configuration witness')}; END;
    CREATE TRIGGER IF NOT EXISTS w1_route_widths_witness_update BEFORE UPDATE ON w1_route_widths
      WHEN w1_pool_witness()=0 OR NEW.set_by NOT IN (${OWNER_AUTHORITIES})
      BEGIN ${refuse('w1_route_widths requires the owner configuration witness and one generation step')}; END;
    CREATE TRIGGER IF NOT EXISTS w1_route_width_audit_witness_insert BEFORE INSERT ON w1_route_width_audit
      WHEN w1_pool_witness()=0 OR NEW.actor NOT IN (${OWNER_AUTHORITIES})
      BEGIN ${refuse('w1_route_width_audit requires the owner configuration witness')}; END;`);

  db.exec(`${guard('w1_exchanges')}
    CREATE TRIGGER IF NOT EXISTS w1_exchanges_disposed BEFORE UPDATE ON w1_exchanges
      WHEN NEW.finish_key IS NOT OLD.finish_key OR NEW.request_id IS NOT OLD.request_id OR NEW.opened_at IS NOT OLD.opened_at
        OR (OLD.disposition IS NOT NULL AND (NEW.disposition IS NOT OLD.disposition OR NEW.disposed_at IS NOT OLD.disposed_at OR NEW.taken_request_id IS NOT OLD.taken_request_id))
      BEGIN ${refuse('a w1 exchange keeps its identity and a disposed exchange is immutable')}; END;`);

  db.exec(`${guard('w1_domain_pointer',{deleteWitness:false})}
    CREATE TRIGGER IF NOT EXISTS w1_domain_pointer_forward BEFORE UPDATE ON w1_domain_pointer
      WHEN NEW.domain IS NOT OLD.domain OR NEW.generation<OLD.generation
      BEGIN ${refuse('the w1 chooser pointer generation cannot move back')}; END;
    ${guard('w1_scan',{noDelete:false,deleteWitness:true})}`);

  // assignments.service_sequence (M-133): forward-only. The enqueue/requeue triggers assign sequences for every
  // writer by design, so this trigger cannot call w1_store_witness(): SQLite resolves the function when the
  // statement is prepared, and a second connection's legitimate enqueue would abort with "no such function".
  // Instead only the moves the real writers make are allowed: unchanged; a new tail (NEW is the counter's last
  // after its bump, from NULL or above OLD: enqueue, requeue, takeover, legacy backfill); or, inside pull-order
  // acquisition, the order's admission sequence while the order is still queued and unlinked and the child has
  // just taken the tail (OLD is the counter's last). That window exists only inside the acquiring transaction,
  // which holds the write lock. Backdating, clearing and invented sequences abort on every connection.
  // R-060: a new tail must also be a value no other row holds. The writers take the tail from a counter they just bumped, so
  // nobody else has it; a raw move of an old row onto the current tail would duplicate it and is refused.
  // R-061: the trigger is replaced when its stored definition differs (an older database may hold a version made before
  // policy_work_orders.service_sequence existed, which aborts pull-order acquisition), not kept by IF NOT EXISTS.
  if(db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='service_sequence'").get()
      && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='w1_service_counter'").get()) {
    const admission=db.prepare("SELECT 1 FROM pragma_table_info('policy_work_orders') WHERE name='service_sequence'").get()
      ? `OR (OLD.service_sequence IS (SELECT last FROM w1_service_counter WHERE singleton=1)
          AND EXISTS(SELECT 1 FROM policy_work_orders WHERE request_id=NEW.request_id AND state='queued'
            AND child_request_id IS NULL AND service_sequence=NEW.service_sequence))` : '';
    db.exec('CREATE INDEX IF NOT EXISTS assignments_w1_service_sequence ON assignments(service_sequence)');
    const forward=`CREATE TRIGGER w1_assignments_service_sequence_forward BEFORE UPDATE OF service_sequence ON assignments
      WHEN NOT (NEW.service_sequence IS OLD.service_sequence
        OR (NEW.service_sequence IS (SELECT last FROM w1_service_counter WHERE singleton=1)
          AND (OLD.service_sequence IS NULL OR NEW.service_sequence>OLD.service_sequence)
          AND NOT EXISTS(SELECT 1 FROM assignments WHERE service_sequence=NEW.service_sequence AND rowid<>OLD.rowid))
        ${admission})
      BEGIN ${refuse('assignments.service_sequence cannot move back; only a new tail or the order admission sequence is allowed')}; END;`;
    const squash=text=>String(text).replace(/\s+/g,' ').trim();
    const stored=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='w1_assignments_service_sequence_forward'").get()?.sql;
    if(stored===undefined||squash(stored)!==squash(forward)) {
      if(stored!==undefined) db.exec('DROP TRIGGER w1_assignments_service_sequence_forward');
      db.exec(forward);
    }
  }
}

// The W4 settlement clock table is created after the Store migrates (createSettlement), so its guard is installed there.
export function installClockWitness(db) {
  // The persisted trusted-time high-water (the W4 settlement clock row) only moves forward.
  db.exec(`${guard('settlement_clock')}
    CREATE TRIGGER IF NOT EXISTS w1_clock_high_water_forward BEFORE UPDATE ON settlement_clock
      WHEN NEW.high_water_ms<OLD.high_water_ms
      BEGIN ${refuse('the trusted-time high-water cannot move back')}; END;`);
}

// The process that already validated and loaded the effective settings supplies an exact projection.
// A keyed digest keeps even small/guessable policy values out of durable evidence. Timestamps are
// diagnostics only: current authority is the caller's verified owner and the consumed snapshot.
// Canonicalize the typed in-memory projection before passing it to the
// existing digest function. Object insertion order and collection order are
// not policy. Type tags keep a Map/Set distinct from a lookalike JSON value.
function canonicalConfig(value, parents=new Set()) {
  if(value===null) return ['null'];
  if(typeof value==='undefined') return ['undefined'];
  if(typeof value==='string'||typeof value==='boolean') return [typeof value,value];
  if(typeof value==='number') return ['number',Object.is(value,-0)?'-0':String(value)];
  if(typeof value!=='object'||parents.has(value)) throw new Error('unsupported W1 configuration value');
  const child=v=>canonicalConfig(v,parents);
  const byJSON=(a,b)=>{ const x=JSON.stringify(a),y=JSON.stringify(b); return x<y?-1:x>y?1:0; };
  parents.add(value);
  try {
    if(Array.isArray(value)) return ['array',Array.from(value,child)];
    if(value instanceof Map) return ['map',[...value].map(([k,v])=>[child(k),child(v)]).sort(byJSON)];
    if(value instanceof Set) return ['set',[...value].map(child).sort(byJSON)];
    if(Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)
      throw new Error('unsupported W1 configuration object');
    return ['object',Object.keys(value).sort().map(k=>[k,child(value[k])])];
  } finally { parents.delete(value); }
}

// These SQL triggers enforce Store protocol and append-only structure, not
// authentication against a process with write access to the SQLite file.
export function openConfigWitness(db,{stamp,digest}) {
  let pending=null;
  const same=(...actual)=>pending!==null&&actual.length===pending.length&&actual.every((value,i)=>value===pending[i]);
  db.function('w1_config_witness',{varargs:true},(...args)=>same(...args)?1:0);
  db.exec(`CREATE TABLE IF NOT EXISTS w1_config_generations(
    source TEXT NOT NULL, scope TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0),
    digest TEXT NOT NULL, previous_digest TEXT, recorded_at TEXT NOT NULL,
    PRIMARY KEY(source,scope,generation)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS w1_config_effect_edges(
      source TEXT NOT NULL, scope TEXT NOT NULL, generation INTEGER NOT NULL, request_id TEXT NOT NULL,
      claim_id TEXT NOT NULL, kind TEXT NOT NULL, recorded_at TEXT NOT NULL,
      PRIMARY KEY(source,scope,generation,request_id,claim_id,kind),
      FOREIGN KEY(source,scope,generation) REFERENCES w1_config_generations(source,scope,generation)) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS w1_config_generation_exact BEFORE INSERT ON w1_config_generations
      WHEN w1_config_witness('generation',NEW.source,NEW.scope,NEW.generation,NEW.digest,NEW.previous_digest,NEW.recorded_at)=0
        OR NEW.generation<>COALESCE((SELECT max(generation) FROM w1_config_generations WHERE source=NEW.source AND scope=NEW.scope),0)+1
        OR NEW.previous_digest IS NOT (SELECT digest FROM w1_config_generations WHERE source=NEW.source AND scope=NEW.scope ORDER BY generation DESC LIMIT 1)
        OR NEW.recorded_at<COALESCE((SELECT recorded_at FROM w1_config_generations WHERE source=NEW.source AND scope=NEW.scope ORDER BY generation DESC LIMIT 1),'')
      BEGIN ${refuse('W1 configuration requires the current exact snapshot witness')}; END;
    CREATE TRIGGER IF NOT EXISTS w1_config_effect_exact BEFORE INSERT ON w1_config_effect_edges
      WHEN w1_config_witness('edge',NEW.source,NEW.scope,NEW.generation,NEW.request_id,NEW.claim_id,NEW.kind,NEW.recorded_at)=0
      BEGIN ${refuse('W1 effect edge requires the current exact configuration witness')}; END;
    ${['w1_config_generations','w1_config_effect_edges'].map(table=>['UPDATE','DELETE'].map(op=>
      `CREATE TRIGGER IF NOT EXISTS ${table}_no_${op.toLowerCase()} BEFORE ${op} ON ${table}
       BEGIN ${refuse('W1 configuration evidence is append-only')}; END;`).join('')).join('')}`);
  const write=(kind,values,sql)=>{
    if(!db.isTransaction||pending!==null)throw new Error('W1 configuration witness requires one Store transaction');
    pending=[kind,...values];
    try { db.prepare(sql).run(...values); } finally { pending=null; }
  };
  return {
    observe(source,scope,issuer,snapshot) {
      const hash=digest(canonicalConfig([source,scope,issuer,snapshot]));
      const prior=db.prepare('SELECT generation,digest,recorded_at FROM w1_config_generations WHERE source=? AND scope=? ORDER BY generation DESC LIMIT 1').get(source,scope);
      const generation=(prior?.generation??0)+(prior?.digest===hash?0:1);
      const now=stamp(), at=prior?.recorded_at>now?prior.recorded_at:now;
      if(prior?.digest!==hash)write('generation',[source,scope,generation,hash,prior?.digest??null,at],
        'INSERT INTO w1_config_generations VALUES(?,?,?,?,?,?)');
      return {source,scope,generation};
    },
    bind({source,scope,generation},requestId,claimId,kind) {
      write('edge',[source,scope,generation,requestId,claimId,kind,stamp()],
        'INSERT OR IGNORE INTO w1_config_effect_edges VALUES(?,?,?,?,?,?,?)');
    },
  };
}
