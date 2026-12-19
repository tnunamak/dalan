// W1 finish exchange (v3 W1.1): one 120 s exchange per accepted finish, persisted on the bridge DB.
// The ledger only records the exchange and its typed disposition. Every grant still goes through Store.claim().
import { w1Domain, w1PullDomain } from './w1-chooser.mjs';

export const W1_EXCHANGE_MS=120_000;
export const W1_RETRY_DELAY_MIN_MS=30_000;
export const W1_DISPOSITIONS=Object.freeze(['granted','no_matching_work','expired','held','stopped','departed']);

// Pending-start is a verified per-route policy, not a universal 30 s / 90 s (v3 W1.1). Those two stay as the proposed default
// and ceiling on a qualified fast route. Audit ruling 12-15 R3: a route is qualified when its route-width record carries a
// pending_start_ms (src/w1-route-width.mjs); with none, today's start_deadlines bound applies and the route reports
// pending-start unqualified.
export const W1_PENDING_START_POLICY=Object.freeze({default_ms:30_000,ceiling_ms:90_000});
export const W1_LEGACY_START_POLICY='legacy_start_bound';

// Clamp to the earlier of the policy bound, the job deadline, the grant lease and the run cap (absolute ms or null).
// routePendingStartMs is the route record's pending_start_ms, or null for an unqualified route.
export function pendingStartBound({worker,legacyBoundMs,atMs,routePendingStartMs=null,jobDeadlineMs=null,leaseDeadlineMs=null,runCapMs=null,policy=W1_PENDING_START_POLICY}) {
  const qualified=Number.isSafeInteger(routePendingStartMs)&&routePendingStartMs>=1;
  const base=qualified?Math.min(routePendingStartMs,policy.ceiling_ms):legacyBoundMs;
  const bound=Math.max(0,Math.min(base,...[jobDeadlineMs,leaseDeadlineMs,runCapMs].filter(Number.isFinite).map(t=>t-atMs)));
  return {bound_ms:bound,policy:qualified?`qualified:${worker}`:W1_LEGACY_START_POLICY};
}

export function migrateW1Exchanges(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS w1_exchanges(
    finish_key TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    worker TEXT NOT NULL,
    subject TEXT NOT NULL,
    connection_id TEXT,
    profile TEXT NOT NULL DEFAULT '',
    opened_at TEXT NOT NULL,
    ready_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    taken_request_id TEXT,
    disposition TEXT CHECK(disposition IN ('granted','no_matching_work','expired','held','stopped','departed')),
    hold_reason TEXT,
    disposed_at TEXT);
    CREATE INDEX IF NOT EXISTS w1_exchanges_request ON w1_exchanges(request_id);
    CREATE INDEX IF NOT EXISTS w1_exchanges_open ON w1_exchanges(worker,subject) WHERE disposition IS NULL;`);
  if(!db.prepare("SELECT 1 FROM pragma_table_info('w1_exchanges') WHERE name='transport_session_id'").get())
    db.exec('ALTER TABLE w1_exchanges ADD COLUMN transport_session_id TEXT');
  // M-497: a 'held' disposition records why the allocator refused the exchange.
  if(!db.prepare("SELECT 1 FROM pragma_table_info('w1_exchanges') WHERE name='hold_reason'").get())
    db.exec('ALTER TABLE w1_exchanges ADD COLUMN hold_reason TEXT');
  if(!db.prepare("SELECT 1 FROM pragma_table_info('start_deadlines') WHERE name='policy'").get()&&
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='start_deadlines'").get())
    db.exec('ALTER TABLE start_deadlines ADD COLUMN policy TEXT');
}

export const finishKey=(requestId,claimId,epoch)=>`${requestId}\0${claimId}\0${epoch}`;
const iso=ms=>new Date(ms).toISOString();

export class W1Exchanges {
  constructor(db,nowMs) { this.db=db; this.nowMs=nowMs; }
  // One row per finish: a replayed finish reads the original and never opens or grants again.
  open({requestId,claimId,epoch,worker,subject,connectionId=null,sessionId=null,profile='',jobLocalFailure=false}) {
    const key=finishKey(requestId,claimId,epoch),at=this.nowMs();
    this.db.prepare(`INSERT OR IGNORE INTO w1_exchanges(finish_key,request_id,worker,subject,connection_id,transport_session_id,profile,opened_at,ready_at,ends_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(key,requestId,worker,subject,connectionId,sessionId,profile,iso(at),
      iso(at+(jobLocalFailure?W1_RETRY_DELAY_MIN_MS:0)),iso(at+W1_EXCHANGE_MS));
    return this.get(key);
  }
  get(key) { return this.db.prepare('SELECT * FROM w1_exchanges WHERE finish_key=?').get(key); }
  // True only while the exchange may still grant: undisposed, past ready_at, before ends_at.
  mayGrant(row,at=this.nowMs()) { return !!row&&row.disposition===null&&at>=Date.parse(row.ready_at)&&at<Date.parse(row.ends_at); }
  // True while a job-local-failure exchange is still before its 30 s lower edge: the pull gets no grant yet, and the exchange stays open.
  // Reads the Store clock, the same one that stamped ready_at, never the host clock.
  beforeReady(row,at=this.nowMs()) { return !!row&&row.disposition===null&&at<Date.parse(row.ready_at); }
  dispose(key,disposition,takenRequestId=null,holdReason=null) {
    if(!W1_DISPOSITIONS.includes(disposition)) throw new Error(`unknown exchange disposition ${disposition}`);
    if(disposition==='granted') {
      const row=this.get(key);
      // R-044: a grant that names no taken job, or an exchange with no recorded profile, cannot be verified as this
      // exchange's grant, so it is recorded as the typed zero no_matching_work, never as granted.
      if(!takenRequestId||!row?.profile) { disposition='no_matching_work'; takenRequestId=null; }
      // M-168, R-043 (v3:214,216): a grant in another domain than the released seat's profile is an ordinary poll, not
      // this exchange. The exchange is left open (no disposition) for a grant in its own domain until it ends.
      else if(this.domainOf(takenRequestId)!==row.profile) return false;
    }
    const at=this.nowMs();
    return this.db.prepare('UPDATE w1_exchanges SET disposition=?,taken_request_id=?,hold_reason=?,disposed_at=? WHERE finish_key=? AND disposition IS NULL')
      .run(disposition,takenRequestId,disposition==='held'?holdReason:null,iso(at),key).changes===1;
  }
  // Reconstruct the scheduler's domain from persisted provenance for either side of the exchange.
  // A missing job or missing classifier inputs cannot prove a match.
  domainOf(requestId) {
    const sources=this.db.prepare(`SELECT count(*) n FROM sqlite_master
      WHERE type='table' AND name IN ('protocol_jobs','policy_work_orders')`).get().n;
    if(sources!==2) return null;
    const a=this.db.prepare(`SELECT target_worker,execution,required_capabilities,
      EXISTS(SELECT 1 FROM protocol_jobs p WHERE p.request_id=assignments.request_id) protocol_job,
      EXISTS(SELECT 1 FROM policy_work_orders o WHERE o.child_request_id=assignments.request_id) work_order
      FROM assignments WHERE request_id=?`).get(requestId);
    if(!a) return null;
    return a.work_order?w1PullDomain(a.target_worker,a.execution):w1Domain(a).key;
  }
  // The undisposed exchange of this exact worker/subject/connection (a same-run pull).
  openFor(worker,subject,connectionId=null,sessionId=null) {
    return this.db.prepare(`SELECT * FROM w1_exchanges WHERE worker=? AND subject=? AND connection_id IS ? AND transport_session_id IS ? AND disposition IS NULL
      ORDER BY opened_at,rowid LIMIT 1`).get(worker,subject,connectionId,sessionId);
  }
  // No timer acquires for a departed worker: a sweep only writes typed zeros.
  sweep(connectionLive=()=>true) {
    const at=this.nowMs();
    for(const row of this.db.prepare('SELECT * FROM w1_exchanges WHERE disposition IS NULL').all()) {
      if(at>=Date.parse(row.ends_at)) this.dispose(row.finish_key,'expired');
      else if((row.transport_session_id&&this.db.prepare('SELECT ended_at FROM transport_sessions WHERE session_id=?').get(row.transport_session_id)?.ended_at)||
        (row.connection_id&&!connectionLive(row.connection_id))) this.dispose(row.finish_key,'departed');
    }
  }
  view(row) {
    return row?{exchange:'w1',opened_at:row.opened_at,ready_at:row.ready_at,ends_at:row.ends_at,
      disposition:row.disposition??'open',...(row.taken_request_id?{taken_request_id:row.taken_request_id}:{}),...(row.hold_reason?{hold_reason:row.hold_reason}:{}),
      ...(row.disposed_at?{disposed_at:row.disposed_at}:{})}:null;
  }
  viewFor(requestId) {
    return this.view(this.db.prepare('SELECT * FROM w1_exchanges WHERE request_id=? ORDER BY opened_at DESC,rowid DESC LIMIT 1').get(requestId));
  }
}
