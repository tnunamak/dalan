import {createHash} from 'node:crypto';
import {PickupEvidence,migratePickupEvidence,confirmedCapacityMs} from './pickup-evidence.mjs';
import {pickupDigestView} from './pickup-digest.mjs';

// Pickup is about a queued job; start is about one lease. Neither is a queue poll.
export function migrateDispatchDeadlines(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pickup_deadlines (
      id INTEGER PRIMARY KEY,
      request_id TEXT NOT NULL,
      worker TEXT NOT NULL,
      wake_id TEXT NOT NULL,
      capacity_state TEXT NOT NULL CHECK(capacity_state IN ('known','unknown')),
      opened_at TEXT NOT NULL,
      bound_ms INTEGER NOT NULL,
      paused_ms INTEGER NOT NULL DEFAULT 0,
      paused_since TEXT,
      lapsed_at TEXT,
      closed_at TEXT,
      closed_reason TEXT,
      claim_id TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS pickup_current_job ON pickup_deadlines(request_id) WHERE closed_at IS NULL;
    CREATE INDEX IF NOT EXISTS pickup_current_worker ON pickup_deadlines(worker,opened_at,id) WHERE closed_at IS NULL;
    CREATE TABLE IF NOT EXISTS start_deadlines (
      claim_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      worker TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      bound_ms INTEGER NOT NULL,
      observable INTEGER NOT NULL,
      started_at TEXT,
      lapsed_at TEXT,
      closed_at TEXT,
      policy TEXT
    );
    CREATE INDEX IF NOT EXISTS start_current_worker ON start_deadlines(worker,opened_at,claim_id) WHERE closed_at IS NULL;
  `);
  migratePickupEvidence(db);
}

export function pickupAge(row,now) {
  const paused=Date.parse(row.paused_since);
  return Math.max(0,(Number.isFinite(paused)?paused:now)-Date.parse(row.opened_at)-row.paused_ms);
}

const settlementKey='dispatch_deadline_local_observation:v1';
const milestoneSources={
  pickup_registered:['accepted_wake'],
  grant_recorded:['claim_grant'],
  work_started:['workspace_work','registered_check_launch','worker_checkpoint','worker_notes'],
};
const count=n=>Number.isSafeInteger(n)&&n>=0;
const stamp=value=>typeof value==='string'&&value.length===24&&Number.isFinite(Date.parse(value));
function settlementRecord(raw) {
  if(raw===undefined) return null;
  if(typeof raw!=='string'||raw.length>1024) return undefined;
  let row;
  try { row=JSON.parse(raw); } catch { return undefined; }
  if(!stamp(row?.observed_at)||!count(row.closure_sequence)||typeof row.pickup_pending!=='boolean'||
    typeof row.start_pending!=='boolean') return undefined;
  const closure=row.last_closure;
  if(!row.closure_sequence) {
    if(closure!==null) return undefined;
  } else if(!stamp(closure?.at)||!count(closure.pickup_closed)||!count(closure.start_closed)||
    !(closure.pickup_closed||closure.start_closed)) return undefined;
  // A prior v1 sweep-only snapshot remains readable without manufacturing a milestone.
  let milestones;
  if(row.milestones!==undefined) {
    if(!row.milestones||typeof row.milestones!=='object'||Array.isArray(row.milestones)) return undefined;
    milestones={};
    for(const [stage,sources] of Object.entries(milestoneSources)) {
      const value=row.milestones[stage];
      if(value===undefined) continue;
      if(!stamp(value?.at)||!count(value.sequence)||value.sequence===0||!sources.includes(value.source)) return undefined;
      milestones[stage]={sequence:value.sequence,at:value.at,source:value.source};
    }
  }
  // Retain only the bounded, non-sensitive facts defined by this version of the snapshot.
  return {observed_at:row.observed_at,closure_sequence:row.closure_sequence,pickup_pending:row.pickup_pending,
    start_pending:row.start_pending,last_closure:closure===null?null:{at:closure.at,pickup_closed:closure.pickup_closed,start_closed:closure.start_closed},
    ...(milestones===undefined?{}:{milestones})};
}

// Private bounded reader for the existing legacy lapse records. It does not make work due.
const roundIndexes=`
  CREATE INDEX IF NOT EXISTS pickup_lapsed_round ON pickup_deadlines(worker,lapsed_at,opened_at,id)
    WHERE closed_at IS NULL AND lapsed_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS start_lapsed_round ON start_deadlines(worker,lapsed_at,opened_at,claim_id)
    WHERE closed_at IS NULL AND started_at IS NULL AND observable=1 AND lapsed_at IS NOT NULL;`;
const roundSelection=`
  WITH pickup_prefix AS (
    SELECT 'pickup' AS kind,id AS pickup_id,wake_id,NULL AS claim_id,request_id,opened_at,lapsed_at
    FROM pickup_deadlines INDEXED BY pickup_lapsed_round
    WHERE worker=$worker AND closed_at IS NULL AND lapsed_at IS NOT NULL AND lapsed_at<=$cutoff
    ORDER BY lapsed_at,opened_at,id LIMIT $lookahead
  ), start_prefix AS (
    SELECT 'start' AS kind,NULL AS pickup_id,NULL AS wake_id,claim_id,request_id,opened_at,lapsed_at
    FROM start_deadlines INDEXED BY start_lapsed_round
    WHERE worker=$worker AND closed_at IS NULL AND started_at IS NULL AND observable=1
      AND lapsed_at IS NOT NULL AND lapsed_at<=$cutoff
    ORDER BY lapsed_at,opened_at,claim_id LIMIT $lookahead
  )
  SELECT * FROM pickup_prefix UNION ALL SELECT * FROM start_prefix
  ORDER BY lapsed_at,opened_at,kind,pickup_id,claim_id LIMIT $lookahead;`;
function canonicalRoundStamp(value) {
  return stamp(value)&&new Date(value).toISOString()===value;
}
const hasId=value=>typeof value==='string'&&value.trim().length>0;
const roundItemFields=['kind','pickup_id','wake_id','claim_id','request_id','opened_at','lapsed_at'];
function readableRoundItem(row,cutoff) {
  return hasId(row?.request_id)&&canonicalRoundStamp(row.opened_at)&&canonicalRoundStamp(row.lapsed_at)&&
    row.opened_at<=row.lapsed_at&&row.lapsed_at<=cutoff&&
    (row.kind==='pickup'
      ? Number.isSafeInteger(row.pickup_id)&&row.pickup_id>0&&hasId(row.wake_id)&&row.claim_id===null
      : row.kind==='start'&&row.pickup_id===null&&row.wake_id===null&&hasId(row.claim_id));
}

const localRoundKey='dispatch_deadline_round_observations:v1';
const localRoundLimit=64;
const localRoundBasis='recorded_legacy_lapse';
const roundDigestPattern=/^[0-9a-f]{64}$/u;
function readLocalDepartureObservation(value,round) {
  if(!value||round.count===0||value.worker!==round.worker||value.round_digest!==round.digest||
    !canonicalRoundStamp(value.observed_at)||value.observed_at<round.observed_at||value.more!==round.more) return undefined;
  const {pickup_closed,start_recorded,start_closed_without_work}=value.counts??{};
  if(![pickup_closed,start_recorded,start_closed_without_work].every(n=>count(n)&&n<=round.count)||
    pickup_closed+start_recorded+start_closed_without_work!==round.count) return undefined;
  const residue=value.residual_at_cutoff;
  if(residue!==undefined&&residue!=='remaining_recorded'&&residue!=='none_recorded') return undefined;
  return {worker:round.worker,round_digest:round.digest,observed_at:value.observed_at,more:round.more,
    ...(residue===undefined?{}:{residual_at_cutoff:residue}),
    counts:{pickup_closed,start_recorded,start_closed_without_work}};
}
function publicDepartureReceipt(receipt) {
  // A receipt written before the residual read has no hindsight. Replays never add fresh evidence to it.
  return {...receipt,residual_at_cutoff:receipt.residual_at_cutoff??'not_observed'};
}
function readLocalEmptyObservation(value,round) {
  if(!value||round.count!==0||round.more||value.worker!==round.worker||value.round_digest!==round.digest||
    value.cutoff!==round.cutoff||value.basis!==round.basis||
    !canonicalRoundStamp(value.observed_at)||value.observed_at<round.observed_at) return undefined;
  return {worker:round.worker,round_digest:round.digest,cutoff:round.cutoff,observed_at:value.observed_at,basis:round.basis};
}
function publicRoundReceipt({departure_observation,empty_observation,...receipt}) { return receipt; }
function readLocalRoundObservations(raw) {
  if(raw===undefined) return [];
  if(typeof raw!=='string'||raw.length>32_768) return undefined;
  let entries;
  try { entries=JSON.parse(raw); } catch { return undefined; }
  if(!Array.isArray(entries)||entries.length>localRoundLimit) return undefined;
  const seen=new Set(), records=[];
  for(const r of entries) {
    if(!r||!hasId(r.worker)||r.worker.length>256||seen.has(r.worker)||r.basis!==localRoundBasis||
      !canonicalRoundStamp(r.cutoff)||!canonicalRoundStamp(r.observed_at)||r.cutoff>r.observed_at||
      !Number.isSafeInteger(r.limit)||r.limit<1||r.limit>64||!count(r.count)||r.count>r.limit||
      typeof r.more!=='boolean'||(r.more&&r.count!==r.limit)||typeof r.digest!=='string'||!roundDigestPattern.test(r.digest)) {
      return undefined;
    }
    seen.add(r.worker);
    const round={worker:r.worker,cutoff:r.cutoff,limit:r.limit,basis:r.basis,
      observed_at:r.observed_at,count:r.count,more:r.more,digest:r.digest};
    if(r.departure_observation!==undefined) {
      round.departure_observation=readLocalDepartureObservation(r.departure_observation,round);
      if(round.departure_observation===undefined) return undefined;
    }
    if(r.empty_observation!==undefined) {
      round.empty_observation=readLocalEmptyObservation(r.empty_observation,round);
      if(round.empty_observation===undefined) return undefined;
    }
    records.push(round);
  }
  return records;
}
function readableRoundSnapshot(expected,context) {
  return expected?.status==='local_candidates'&&expected.qualification==='not_qualified'&&
    expected.basis===context.basis&&expected.worker===context.worker&&expected.cutoff===context.cutoff&&
    expected.limit===context.limit&&typeof expected.more==='boolean'&&Array.isArray(expected.items)&&
    expected.items.length<=context.limit&&(!expected.more||expected.items.length===context.limit)&&
    Array.from(expected.items).every(row=>readableRoundItem(row,context.cutoff));
}
function localDeparture(item,row,observedAt) {
  if(!row||item.request_id!==row.request_id||item.opened_at!==row.opened_at||item.lapsed_at!==row.lapsed_at) return 'unknown';
  const recorded=at=>canonicalRoundStamp(at)&&at>=item.lapsed_at&&at<=observedAt;
  const closed=row.closed_at;
  if(closed!==null&&!recorded(closed)) return 'unknown';
  if(item.kind==='pickup') {
    if(row.wake_id!==item.wake_id) return 'unknown';
    if(closed===null) return row.closed_reason===null?'pending':'unknown';
    return hasId(row.closed_reason)?'pickup_closed':'unknown';
  }
  if(row.claim_id!==item.claim_id||row.observable!==1) return 'unknown';
  if(row.started_at!==null) {
    return recorded(row.started_at)&&(closed===null||row.started_at<=closed)?'start_recorded':'unknown';
  }
  return closed===null?'pending':'start_closed_without_work';
}

function localRoundDigest(round) {
  return createHash('sha256').update(JSON.stringify([
    'dalan-local-legacy-dispatch-round/v1',round.worker,round.cutoff,round.limit,round.more,
    round.items.map(row=>roundItemFields.map(key=>row[key])),
  ])).digest('hex');
}

export class DispatchDeadlines {
  constructor(db,{observeSettlements=false}={}) {
    this.db=db;
    this.observeSettlements=observeSettlements===true;
    this.evidence=new PickupEvidence(db);
    if(this.observeSettlements) this.db.exec(roundIndexes);
  }
  selectLapsedRound(context) {
    if(!this.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    return this.#selectLapsedRound(context);
  }
  #selectLapsedRound({worker,limit,cutoff,observedAt}) {
    if(!hasId(worker)||worker.length>256) return {status:'unverified_scope'};
    if(!Number.isSafeInteger(limit)||limit<1||limit>64||
      !canonicalRoundStamp(cutoff)||!canonicalRoundStamp(observedAt)||cutoff>observedAt) return {status:'unverified_bounds'};
    let rows;
    try {
      // Both prefixes come from one SQLite statement snapshot; even the merge sorts only two bounded sets.
      rows=this.db.prepare(roundSelection).all({$worker:worker,$cutoff:cutoff,$lookahead:limit+1});
    } catch { return {status:'unverified_storage'}; }
    if(rows.some(row=>!readableRoundItem(row,cutoff))) return {status:'unverified_storage'};
    // Empty here means only no matching legacy index rows. Neither a timer nor this read can settle or release anything.
    return {status:'local_candidates',qualification:'not_qualified',basis:'recorded_legacy_lapse',
      worker,limit,cutoff,more:rows.length>limit,items:rows.slice(0,limit).map(row=>({...row}))};
  }
  compareLapsedRound(current,expected) {
    if(current.status!=='local_candidates') return current;
    if(!readableRoundSnapshot(expected,current)) return {status:'unverified_snapshot'};
    const samePrefix=current.more===expected.more&&current.items.length===expected.items.length&&
      current.items.every((row,i)=>roundItemFields.every(key=>row[key]===expected.items[i][key]));
    // The prefix and its lookahead bit match at this read only. No claim about the unseen tail, clock, or right to write.
    return {status:samePrefix?'local_same_prefix':'local_prefix_changed',qualification:'not_qualified'};
  }
  #localRoundObservations() {
    return readLocalRoundObservations(this.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(localRoundKey)?.value);
  }
  #writeLocalRoundObservations(records) {
    const serialized=JSON.stringify(records);
    if(serialized.length>32_768) return false;
    this.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(localRoundKey,serialized);
    return true;
  }
  localRoundObservation(worker) {
    if(!this.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    try {
      const records=this.#localRoundObservations();
      if(records===undefined) return {status:'unverified_storage'};
      const receipt=records.find(row=>row.worker===worker);
      return receipt?{status:'local_observation',qualification:'not_qualified',receipt:publicRoundReceipt(receipt)}:{status:'not_observed'};
    } catch { return {status:'unverified_storage'}; }
  }
  #matchLocalRound({worker,limit,cutoff,observedAt},snapshot) {
    if(!this.observeSettlements) return {status:'disabled'};
    if(!this.db.isTransaction) return {status:'unverified_transaction'};
    if(!hasId(worker)||worker.length>256) return {status:'unverified_scope'};
    if(!canonicalRoundStamp(observedAt)||!canonicalRoundStamp(cutoff)||!Number.isSafeInteger(limit)||
      limit<1||limit>64) return {status:'unverified_bounds'};
    const records=this.#localRoundObservations();
    if(records===undefined) return {status:'unverified_storage'};
    const receipt=records.find(row=>row.worker===worker);
    if(!receipt) return {status:'not_observed'};
    const context={worker,limit,cutoff,basis:localRoundBasis};
    if(receipt.cutoff!==cutoff||receipt.limit!==limit||!readableRoundSnapshot(snapshot,context)||
      receipt.count!==snapshot.items.length||receipt.more!==snapshot.more||receipt.digest!==localRoundDigest(snapshot)) {
      return {status:'unverified_snapshot'};
    }
    if(observedAt<receipt.observed_at) return {status:'unverified_clock'};
    return {status:'local_round_match',records,receipt};
  }
  #localDepartureCounts(worker,observedAt,snapshot) {
    // Only primary-key reads in this Store transaction. A closed marker is bookkeeping, never effect/expiry authority.
    const pickup=this.db.prepare(`SELECT request_id,wake_id,opened_at,lapsed_at,closed_at,closed_reason
      FROM pickup_deadlines WHERE worker=? AND id=?`);
    const start=this.db.prepare(`SELECT request_id,claim_id,opened_at,lapsed_at,closed_at,observable,started_at
      FROM start_deadlines WHERE worker=? AND claim_id=?`);
    const counts={pending:0,pickup_closed:0,start_recorded:0,start_closed_without_work:0,unknown:0};
    for(const item of snapshot.items) {
      const row=item.kind==='pickup'?pickup.get(worker,item.pickup_id):start.get(worker,item.claim_id);
      counts[localDeparture(item,row,observedAt)]++;
    }
    return counts;
  }
  assessLocalRoundDepartures(context,snapshot) {
    const match=this.#matchLocalRound(context,snapshot);
    if(match.status!=='local_round_match') return match;
    const {receipt}=match;
    const counts=this.#localDepartureCounts(context.worker,context.observedAt,snapshot);
    return {status:'local_departures',qualification:'not_qualified',receipt_digest:receipt.digest,more:receipt.more,counts};
  }
  #readLocalRoundEvidence(worker,digest,interpret) {
    if(!this.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    if(typeof digest!=='string'||!roundDigestPattern.test(digest)) return {status:'unverified_snapshot'};
    try {
      const records=this.#localRoundObservations();
      if(records===undefined) return {status:'unverified_storage'};
      const round=records.find(row=>row.worker===worker);
      if(!round) return {status:'not_observed'};
      if(round.digest!==digest) return {status:'unverified_snapshot'};
      return interpret(round);
    } catch { return {status:'unverified_storage'}; }
  }
  localRoundDepartureObservation(worker,digest) {
    return this.#readLocalRoundEvidence(worker,digest,round=>round.departure_observation
      ?{status:'local_departure_observation',qualification:'not_qualified',receipt:publicDepartureReceipt(round.departure_observation)}
      :{status:'not_observed'});
  }
  localEmptyRoundObservation(worker,digest) {
    return this.#readLocalRoundEvidence(worker,digest,round=>round.empty_observation
      ?{status:'local_empty_round_observation',qualification:'not_qualified',receipt:round.empty_observation}
      :{status:'not_observed'});
  }
  recordLocalEmptyRound(context,snapshot) {
    const match=this.#matchLocalRound(context,snapshot);
    if(match.status!=='local_round_match') return match;
    const {receipt:round,records}=match;
    if(round.count!==0||round.more) return {status:'local_round_not_empty'};
    if(round.empty_observation) {
      if(context.observedAt<round.empty_observation.observed_at) return {status:'unverified_clock'};
      return {status:'local_empty_round_replay',qualification:'not_qualified',receipt:round.empty_observation};
    }
    // An earlier empty read cannot certify a later one. Check both legacy indexes under the same writer
    // transaction and original cutoff. Neither a fresh empty read nor its replay is settlement or authority.
    const current=this.#selectLapsedRound({...context,limit:1});
    if(current.status!=='local_candidates') return current;
    if(current.items.length) return {status:'local_round_not_empty'};
    const receipt={worker:round.worker,round_digest:round.digest,cutoff:round.cutoff,
      observed_at:context.observedAt,basis:round.basis};
    round.empty_observation=receipt;
    if(!this.#writeLocalRoundObservations(records)) return {status:'unverified_storage'};
    return {status:'local_empty_round_recorded',qualification:'not_qualified',receipt};
  }
  recordLocalRoundDepartures(context,snapshot) {
    const match=this.#matchLocalRound(context,snapshot);
    if(match.status!=='local_round_match') return match;
    const {receipt:round,records}=match;
    if(round.departure_observation) {
      if(context.observedAt<round.departure_observation.observed_at) return {status:'unverified_clock'};
      return {status:'local_departure_observation_replay',qualification:'not_qualified',receipt:publicDepartureReceipt(round.departure_observation)};
    }
    if(round.count===0) return {status:'local_departures_empty'};
    const {pending,unknown,...counts}=this.#localDepartureCounts(context.worker,context.observedAt,snapshot);
    if(pending||unknown) return {status:'local_departures_incomplete'};
    // Recheck the exact original cutoff in this Store writer transaction. The old lookahead bit
    // describes the original read, not what is visible now; malformed residue cannot prove emptiness.
    const residue=this.#selectLapsedRound({...context,limit:1});
    if(residue.status!=='local_candidates') return residue;
    const receipt={worker:round.worker,round_digest:round.digest,observed_at:context.observedAt,more:round.more,
      residual_at_cutoff:residue.items.length?'remaining_recorded':'none_recorded',counts};
    round.departure_observation=receipt;
    if(!this.#writeLocalRoundObservations(records)) return {status:'unverified_storage'};
    return {status:'local_departure_observation_recorded',qualification:'not_qualified',receipt};
  }
  recordLocalRoundObservation(context,expected,configuredWorkers) {
    if(!this.observeSettlements) return {status:'disabled'};
    if(!this.db.isTransaction) return {status:'unverified_transaction'};
    if(!configuredWorkers.has(context.worker)) return {status:'unverified_scope'};
    if(configuredWorkers.size>localRoundLimit) return {status:'unverified_bounds'};
    // Same Store transaction as the write. The selection is never a lease, settlement, or independent observation.
    const current=this.#selectLapsedRound(context);
    const compare=this.compareLapsedRound(current,expected);
    if(compare.status!=='local_same_prefix') return compare;
    const previous=this.#localRoundObservations();
    if(previous===undefined) return {status:'unverified_storage'};
    const digest=localRoundDigest(current);
    const original=previous.find(row=>row.worker===current.worker);
    if(original&&original.cutoff>current.cutoff) return {status:'stale_local_observation'};
    // The latest saved witness is a floor for this local record only; it cannot authorize a deadline.
    const lastObserved=original?.departure_observation?.observed_at??original?.empty_observation?.observed_at??original?.observed_at;
    if(lastObserved&&context.observedAt<lastObserved) return {status:'unverified_clock'};
    if(original&&original.cutoff===current.cutoff) {
      return original.digest===digest
        ?{status:'local_observation_replay',qualification:'not_qualified',receipt:publicRoundReceipt(original)}
        :{status:'same_cutoff_local_round_changed'};
    }
    const receipt={worker:current.worker,cutoff:current.cutoff,limit:current.limit,basis:localRoundBasis,
      observed_at:context.observedAt,count:current.items.length,more:current.more,digest};
    const next=previous.filter(row=>configuredWorkers.has(row.worker)&&row.worker!==current.worker);
    next.push(receipt);
    if(!this.#writeLocalRoundObservations(next)) return {status:'unverified_storage'};
    return {status:'local_observation_recorded',qualification:'not_qualified',receipt};
  }
  #settlementRecord() {
    return settlementRecord(this.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(settlementKey)?.value);
  }
  settlementEvidence() {
    if(!this.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    const snapshot=this.#settlementRecord();
    if(snapshot===null) return {status:'not_observed'};
    if(snapshot===undefined) return {status:'unverified'};
    return {status:'local_observation',qualification:'not_qualified',...snapshot};
  }
  #requireObservationTransaction() {
    if(this.observeSettlements&&!this.db.isTransaction) throw new Error('deadline observation requires the existing writer transaction');
  }
  #recordSettlement(at,pickupClosed,startClosed,milestone=null) {
    const previous=this.#settlementRecord();
    if(previous===undefined||!stamp(at)) return;
    const pickupPending=!!this.db.prepare('SELECT 1 FROM pickup_deadlines WHERE closed_at IS NULL LIMIT 1').get();
    const startPending=!!this.db.prepare('SELECT 1 FROM start_deadlines WHERE closed_at IS NULL AND started_at IS NULL LIMIT 1').get();
    const closed=pickupClosed>0||startClosed>0;
    if(!closed&&!milestone&&previous&&previous.pickup_pending===pickupPending&&previous.start_pending===startPending) return;
    const next=(previous?.closure_sequence??0)+Number(closed);
    if(!count(next)) return;
    let milestones=previous?.milestones;
    if(milestone) {
      const {stage,source}=milestone;
      const sequence=(milestones?.[stage]?.sequence??0)+1;
      if(!count(sequence)) return;
      milestones={...milestones,[stage]:{sequence,at,source}};
    }
    this.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(settlementKey,JSON.stringify({observed_at:at,closure_sequence:next,pickup_pending:pickupPending,
        start_pending:startPending,last_closure:closed?{at,pickup_closed:pickupClosed,start_closed:startClosed}:previous?.last_closure??null,
        ...(milestones===undefined?{}:{milestones})}));
  }
  wake({worker,jobs,capacity,wakeId,at,bound}) {
    if(capacity.state!=='known'||!(capacity.free_lanes>0)) return;
    this.#requireObservationTransaction();
    const open=this.db.prepare(`INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms)
      VALUES(?,?,?,?,?,?) ON CONFLICT(request_id) WHERE closed_at IS NULL DO NOTHING`);
    let inserted=0;
    for(const job of jobs) {
      const opened=open.run(job.request_id,worker,wakeId,capacity.state,at,bound);
      inserted+=opened.changes;
      if(opened.changes) this.evidence.resume(job.request_id,worker,Number(opened.lastInsertRowid));
      // An accepted wake is a transport receipt for this job, never started work.
      this.evidence.stage({requestId:job.request_id},'receipt',at);
    }
    if(this.observeSettlements&&inserted) this.#recordSettlement(at,0,0,{stage:'pickup_registered',source:'accepted_wake'});
  }
  claim({requestId,claimId,worker,at,bound,observable,policy=null}) {
    this.#requireObservationTransaction();
    // A grant is the matching healthy closure of this job's pickup stall.
    this.evidence.stage({requestId},'granted',at);
    this.db.prepare(`UPDATE pickup_deadlines SET closed_at=?,closed_reason=CASE WHEN worker=? THEN 'claimed' ELSE 'claimed_elsewhere' END,claim_id=?
      WHERE request_id=? AND closed_at IS NULL`).run(at,worker,claimId,requestId);
    this.db.prepare('UPDATE start_deadlines SET closed_at=? WHERE request_id=? AND closed_at IS NULL').run(at,requestId);
    this.db.prepare(`INSERT INTO start_deadlines(claim_id,request_id,worker,opened_at,bound_ms,observable,policy)
      VALUES(?,?,?,?,?,?,?)`).run(claimId,requestId,worker,at,bound,Number(observable),policy);
    if(this.observeSettlements) this.#recordSettlement(at,0,0,{stage:'grant_recorded',source:'claim_grant'});
  }
  started(claimId,at,source) {
    this.#requireObservationTransaction();
    const {changes}=this.db.prepare(`UPDATE start_deadlines SET started_at=?
      WHERE claim_id=? AND observable=1 AND started_at IS NULL AND closed_at IS NULL`).run(at,claimId);
    if(changes) this.evidence.stage({claimId},'started',at);
    if(this.observeSettlements&&changes&&milestoneSources.work_started.includes(source)) {
      this.#recordSettlement(at,0,0,{stage:'work_started',source});
    }
  }
  closePickup(requestId,reason,at) {
    const result=this.db.prepare('UPDATE pickup_deadlines SET closed_at=?,closed_reason=? WHERE request_id=? AND closed_at IS NULL').run(at,reason,requestId);
    // 'not_eligible' only pauses the stall (PickupEvidence.resume); every other reason ends it.
    if(result.changes&&reason!=='not_eligible') this.evidence.closeTerminal(requestId,reason,at);
    return result;
  }
  clock(worker,at,allLanesStarted) {
    if(allLanesStarted) {
      const now=Date.parse(at);
      const rows=this.db.prepare('SELECT * FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL AND paused_since IS NULL').all(worker);
      const pause=this.db.prepare(`UPDATE pickup_deadlines SET paused_since=?,confirmed_capacity_ms=?,capacity_since=NULL,capacity_seen_at=NULL,
        ineligible_ms=?,ineligible_since=NULL WHERE id=?`);
      // Freeze both clocks at the observed transition, even when the independent legacy deadline already lapsed.
      for(const row of rows) {
        const ineligible=Date.parse(row.ineligible_since);
        pause.run(at,confirmedCapacityMs(row,now),(row.ineligible_ms??0)+(Number.isFinite(ineligible)?Math.max(0,now-ineligible):0),row.id);
      }
    } else {
      const paused=this.db.prepare(`SELECT id,paused_since FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL AND paused_since IS NOT NULL`).all(worker);
      const resume=this.db.prepare('UPDATE pickup_deadlines SET paused_ms=paused_ms+?,paused_since=NULL WHERE id=?');
      for(const row of paused) {
        // A damaged time cannot say how long the pause was. It then counts as none: the job may be reported early, never not at all.
        const ms=Date.parse(at)-Date.parse(row.paused_since);
        resume.run(Number.isFinite(ms)?Math.max(0,ms):0,row.id);
      }
    }
  }
  // The writes of one worker stand or fall together, and stop no other worker's. `part` answers how many rows it closed.
  #workerPart(worker,onFault,part) {
    this.db.exec('SAVEPOINT worker_deadlines');
    try {
      const closed=part();
      this.db.exec('RELEASE worker_deadlines');
      return closed;
    } catch(error) {
      this.db.exec('ROLLBACK TO worker_deadlines');
      this.db.exec('RELEASE worker_deadlines');
      if(!onFault) throw error;
      onFault(worker);
      return null;
    }
  }
  sweep(at,{pickupClosure,claimStillActive,allLanesStarted,onFault=null}) {
    if(this.observeSettlements&&!this.db.isTransaction) throw new Error('deadline observation must commit with the sweep');
    const now=Date.parse(at);
    let pickupClosed=0,startClosed=0;
    const byWorker=table=>Map.groupBy(this.db.prepare(`SELECT * FROM ${table} WHERE closed_at IS NULL`).all(),row=>row.worker);
    const open=this.db.prepare('SELECT * FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL AND lapsed_at IS NULL');
    const markPickup=this.db.prepare('UPDATE pickup_deadlines SET lapsed_at=? WHERE id=? AND lapsed_at IS NULL');
    for(const [worker,rows] of byWorker('pickup_deadlines')) {
      const closed=this.#workerPart(worker,onFault,()=>{
        let n=0;
        for(const row of rows) {
          const reason=pickupClosure(row);
          if(reason) n+=this.closePickup(row.request_id,reason,at).changes;
        }
        // Evaluate elapsed time with the last observed pause before starting a new one.
        // A lane observed full late does not hide a deadline that had already lapsed.
        for(const row of open.all(worker)) if(pickupAge(row,now)>=row.bound_ms) markPickup.run(at,row.id);
        this.clock(worker,at,allLanesStarted(worker));
        return n;
      });
      // Nobody knows now whether this worker could take a job, so its clock stands still until a pass succeeds.
      if(closed===null) this.#workerPart(worker,()=>{},()=>{this.clock(worker,at,true);return 0;});
      else pickupClosed+=closed;
    }
    const closeStart=this.db.prepare('UPDATE start_deadlines SET closed_at=? WHERE claim_id=? AND closed_at IS NULL');
    const markStart=this.db.prepare('UPDATE start_deadlines SET lapsed_at=? WHERE claim_id=? AND lapsed_at IS NULL');
    for(const [worker,rows] of byWorker('start_deadlines')) startClosed+=this.#workerPart(worker,onFault,()=>{
      let n=0;
      for(const row of rows) {
        if(!claimStillActive(row)) {
          const {changes}=closeStart.run(at,row.claim_id);
          if(!row.started_at) n+=changes;
        }
        else if(row.observable&&!row.started_at&&!row.lapsed_at&&now-Date.parse(row.opened_at)>=row.bound_ms)
          markStart.run(at,row.claim_id);
      }
      return n;
    })??0;
    // This is legacy local closure evidence only, not W4 service, expiry, stop, or release.
    if(this.observeSettlements) this.#recordSettlement(at,pickupClosed,startClosed);
  }
  view(worker,jobs,capacity,now,pickupClosure,claimStillActive) {
    const rows=this.db.prepare('SELECT * FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL ORDER BY opened_at,id').all(worker).filter(row=>!pickupClosure(row));
    const starts=this.db.prepare(`SELECT * FROM start_deadlines WHERE worker=? AND closed_at IS NULL AND started_at IS NULL
      ORDER BY opened_at,claim_id`).all(worker).filter(claimStillActive);
    const awaitingWake=new Set(jobs.map(row=>row.request_id));
    for(const row of rows) awaitingWake.delete(row.request_id);
    const pickupItems=rows.map(row=>({request_id:row.request_id,state:row.lapsed_at?'lapsed':'open',
      opened_at:row.opened_at,age_ms:pickupAge(row,now),bound_ms:row.bound_ms,capacity_state:row.capacity_state,
      wake_id:row.wake_id,lapsed_at:row.lapsed_at,paused_since:row.paused_since,...this.evidence.fields(row,now)}));
    const startItems=starts.map(row=>({request_id:row.request_id,claim_id:row.claim_id,state:!row.observable?'not_observable':row.lapsed_at?'lapsed':'open',
      opened_at:row.opened_at,age_ms:Math.max(0,now-Date.parse(row.opened_at)),bound_ms:row.observable?row.bound_ms:null,lapsed_at:row.lapsed_at}));
    const pickupLapsed=rows.filter(row=>row.lapsed_at).length;
    const startLapsed=starts.filter(row=>row.lapsed_at).length;
    const notObservable=starts.filter(row=>!row.observable).length;
    const openAges=pickupItems.filter(row=>row.state==='open').map(row=>row.age_ms);
    return {
      pickup:{open:rows.length-pickupLapsed,lapsed:pickupLapsed,eligible_not_woken:capacity.state==='unknown'||capacity.free_lanes>0?awaitingWake.size:0,
        oldest_open_age_ms:openAges.length?openAges.reduce((a,b)=>Math.max(a,b)):null,items:pickupItems.slice(0,20)},
      start:{open:starts.length-notObservable-startLapsed,lapsed:startLapsed,not_observable:notObservable,items:startItems.slice(0,20)},
      pickup_digest:pickupDigestView(this.db,worker,now),
      woken_not_claimed:rows.length,claimed_not_started:starts.length-notObservable,
    };
  }
  // Missed starts only: missed pickups have their own alert (adaptive-pickup-alert.mjs) and must not fill these 20 places.
  lapsedStarts(worker) {
    return this.db.prepare(`SELECT request_id,opened_at,lapsed_at FROM start_deadlines
      WHERE worker=? AND lapsed_at IS NOT NULL AND closed_at IS NULL AND started_at IS NULL
      ORDER BY lapsed_at,request_id LIMIT 20`).all(worker);
  }
}
