// Durable pickup evidence on pickup_deadlines (v3 W1.3) and the 180 s / 360 s owner stall notices.
//   A  eligible wait: the existing pickup age (paused while every lane is held) minus time spent ineligible.
//   B  confirmed capacity wait: A time that a fresh worker poll also reported free slots.
//   stage  the last poll/receipt/grant/start fact. A push or ACK is a receipt, never started work.
// The due scan advances notice events only. It never wakes, claims, cancels or frees anything.
import { pickupAge } from './dispatch-deadlines.mjs';
import { migratePickupDigest } from './pickup-digest.mjs';

// W1 v3-silent: v3 proposes 180 s / 360 s eligible-stage thresholds; these are the defaults, in one place.
export const PICKUP_NOTICE_THRESHOLDS_MS = Object.freeze({'180s':180_000,'360s':360_000});
// W1 v3-silent: a poll's positive capacity counts as fresh for as long as the existing rewake capacity window (5 min).
export const FRESH_CAPACITY_MS = 300_000;
// Bound one due scan, and how long a closed episode stays readable.
const SCAN_LIMIT = 200, CLOSED_EPISODE_RETENTION_MS = 7*86_400_000;
const STAGE_RANK = {none:0,polled:1,receipt:1,granted:2,started:3};
export const PICKUP_STAGES = Object.keys(STAGE_RANK);
export const PICKUP_STAGE_STATES = ['eligible','stale','unknown','full','held','blocked'];
const AUDIENCE='owner', FAMILY='pickup';

const COLUMNS = [
  'confirmed_capacity_ms INTEGER NOT NULL DEFAULT 0',
  'capacity_since TEXT',
  'capacity_seen_at TEXT',
  "last_stage TEXT NOT NULL DEFAULT 'none' CHECK(last_stage IN ('none','polled','receipt','granted','started'))",
  'last_stage_at TEXT',
  "stage_state TEXT NOT NULL DEFAULT 'eligible' CHECK(stage_state IN ('eligible','stale','unknown','full','held','blocked'))",
  'ineligible_ms INTEGER NOT NULL DEFAULT 0',
  'ineligible_since TEXT',
  'episode_no INTEGER NOT NULL DEFAULT 1',
  'episode_base_ms INTEGER NOT NULL DEFAULT 0',
  // W1-38/39: eligible wait carried from an earlier row of the same job that closed only because the job became ineligible.
  'carried_wait_ms INTEGER NOT NULL DEFAULT 0',
];
// Additive and idempotent: safe on a fresh database, on schema 82/83 databases, and on every reopen.
export function migratePickupEvidence(db) {
  const have=new Set(db.prepare("SELECT name FROM pragma_table_info('pickup_deadlines')").all().map(row=>row.name));
  for(const column of COLUMNS) if(!have.has(column.split(' ')[0])) db.exec(`ALTER TABLE pickup_deadlines ADD COLUMN ${column}`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS pickup_notice_episodes (
      pickup_id INTEGER NOT NULL,
      request_id TEXT NOT NULL,
      audience TEXT NOT NULL,
      family TEXT NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('180s','360s')),
      episode INTEGER NOT NULL,
      reason TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      closed_at TEXT,
      closed_reason TEXT,
      alerted_at TEXT,
      PRIMARY KEY(pickup_id,audience,family,stage,episode)
    );
    CREATE INDEX IF NOT EXISTS pickup_notice_open ON pickup_notice_episodes(request_id) WHERE closed_at IS NULL;`);
  migratePickupDigest(db);
}

const ms=text=>{const n=Date.parse(text);return Number.isFinite(n)?n:null;};

// Eligible wait A at `now`.
export function eligibleWaitMs(row,now) {
  const open=ms(row.ineligible_since);
  return (row.carried_wait_ms??0)+Math.max(0,pickupAge(row,now)-(row.ineligible_ms??0)-(open===null||row.paused_since?0:Math.max(0,now-open)));
}
// Confirmed capacity wait B at `now`: banked time plus the still-fresh part of the last positive poll.
export function confirmedCapacityMs(row,now) {
  const seen=ms(row.capacity_seen_at);
  const live=seen===null||row.paused_since||row.stage_state!=='eligible'?0:Math.min(FRESH_CAPACITY_MS,Math.max(0,now-seen));
  return (row.confirmed_capacity_ms??0)+live;
}

// Whether the scan below has read this row since it opened. It reads the first open rows by id, so a row starts beyond it when too
// many older ones were open then; time in which the worker could not have had that job is then missing from the row for good.
export const scannedSinceOpened=(db,row)=>db.prepare('SELECT COUNT(*) AS n FROM pickup_deadlines WHERE id<? AND (closed_at IS NULL OR closed_at>=?)')
  .get(row.id,row.opened_at).n<SCAN_LIMIT;

export class PickupEvidence {
  constructor(db) { this.db=db; }
  // Monotone for grant and start; poll and receipt overwrite each other but never a grant or start.
  stage(match,stage,at) {
    if(!Object.hasOwn(STAGE_RANK,stage)||stage==='none') throw new Error('unknown pickup stage');
    const where=match.claimId!==undefined?'claim_id=?':'request_id=? AND closed_at IS NULL';
    const key=match.claimId??match.requestId;
    const row=this.db.prepare(`SELECT id,last_stage,request_id FROM pickup_deadlines WHERE ${where} ORDER BY id DESC LIMIT 1`).get(key);
    if(!row||STAGE_RANK[row.last_stage]>STAGE_RANK[stage]) return;
    this.db.prepare('UPDATE pickup_deadlines SET last_stage=?,last_stage_at=? WHERE id=?').run(stage,at,row.id);
    // Only a matching grant or start is a healthy closure of this stall (v3: never a poll, ACK or reconnect).
    if(stage==='granted'||stage==='started') this.healthyClose(row,at);
  }
  healthyClose(row,at) {
    const {changes}=this.db.prepare(`UPDATE pickup_notice_episodes SET closed_at=?,closed_reason=?
      WHERE pickup_id=? AND closed_at IS NULL`).run(at,'healthy',row.id);
    if(!changes) return;
    // A later stall on this still-open attempt must wait a full threshold again, as a new episode.
    const open=this.db.prepare('SELECT * FROM pickup_deadlines WHERE id=? AND closed_at IS NULL').get(row.id);
    if(open) this.db.prepare('UPDATE pickup_deadlines SET episode_no=episode_no+1,episode_base_ms=? WHERE id=?')
      .run(eligibleWaitMs(open,ms(at)),row.id);
  }
  // v3 W1.3: ineligibility pauses A and B, it does not reset them. A job whose pickup row closed as 'not_eligible' (and was never
  // granted) and is woken again continues the same stall: the new row inherits A, B, the episode number and the open episodes,
  // with their sent marks, so one stall makes one notice per stage however often the job flaps in and out of eligibility.
  resume(requestId,worker,newId) {
    const prev=this.db.prepare(`SELECT * FROM pickup_deadlines WHERE request_id=? AND worker=? AND id<? AND closed_reason='not_eligible'
      AND claim_id IS NULL ORDER BY id DESC LIMIT 1`).get(requestId,worker,newId);
    if(!prev) return false;
    // A grant (a start_deadlines row) opened since the closure ends that stall: a direct poll grant leaves no pickup row, so the
    // closed row still says 'never granted'. The job then comes back as a new attempt with no carried wait and no open notice.
    if(this.db.prepare('SELECT 1 FROM start_deadlines WHERE request_id=? AND opened_at>=?').get(requestId,prev.closed_at)) return false;
    const closedAt=ms(prev.closed_at);
    this.db.prepare('UPDATE pickup_deadlines SET carried_wait_ms=?,confirmed_capacity_ms=?,episode_no=?,episode_base_ms=? WHERE id=?')
      .run(eligibleWaitMs(prev,closedAt),confirmedCapacityMs(prev,closedAt),prev.episode_no,prev.episode_base_ms,newId);
    // The new row takes the earlier row's open episodes (the earlier row is closed for good: its claim never came).
    this.db.prepare('UPDATE pickup_notice_episodes SET pickup_id=? WHERE pickup_id=? AND closed_at IS NULL').run(newId,prev.id);
    return true;
  }
  // Terminal, non-health closure of every open episode of this job.
  closeTerminal(requestId,reason,at) {
    this.db.prepare('UPDATE pickup_notice_episodes SET closed_at=?,closed_reason=? WHERE request_id=? AND closed_at IS NULL')
      .run(at,reason,requestId);
  }
  // An authenticated worker poll. free_slots>0 is fresh positive capacity; zero pauses B and resets nothing.
  poll(worker,freeSlots,at) {
    const now=ms(at);
    const rows=this.db.prepare('SELECT * FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL LIMIT ?').all(worker,SCAN_LIMIT);
    const update=this.db.prepare(`UPDATE pickup_deadlines SET last_stage=?,last_stage_at=?,confirmed_capacity_ms=?,
      capacity_since=?,capacity_seen_at=? WHERE id=?`);
    for(const row of rows) {
      let banked=row.confirmed_capacity_ms,since=row.capacity_since,seen=row.capacity_seen_at;
      const counts=row.stage_state==='eligible'&&!row.paused_since;
      if(row.paused_since) {
        // A poll during a verified full interval cannot renew positive capacity evidence.
        since=null; seen=null;
      } else if(Number.isInteger(freeSlots)&&freeSlots>0) {
        const last=ms(seen);
        if(counts&&last!==null&&now>=last) banked+=Math.min(FRESH_CAPACITY_MS,now-last);
        since=since??at;
        seen=at;
      } else if(Number.isInteger(freeSlots)) {
        const last=ms(seen);
        if(counts&&last!==null&&now>=last) banked+=Math.min(FRESH_CAPACITY_MS,now-last);
        since=null;
        seen=null;
      }
      const stage=STAGE_RANK[row.last_stage]>STAGE_RANK.polled?row.last_stage:'polled';
      update.run(stage,stage===row.last_stage?row.last_stage_at:at,banked,since,seen,row.id);
    }
    return rows.length;
  }
  // Bounded due scan. `stateFor(row)` returns one of PICKUP_STAGE_STATES from live capacity facts.
  scan(at,stateFor) {
    const now=ms(at);
    const rows=this.db.prepare('SELECT * FROM pickup_deadlines WHERE closed_at IS NULL ORDER BY id LIMIT ?').all(SCAN_LIMIT);
    for(const row of rows) {
      let state=stateFor(row);
      if(!PICKUP_STAGE_STATES.includes(state)) state='unknown';
      // Capacity once confirmed by a poll that is no longer fresh, with no newer poll: stale, never silently eligible.
      if(state==='eligible'&&row.capacity_since) {
        const seenAt=ms(row.capacity_seen_at);
        if(seenAt===null||now-seenAt>FRESH_CAPACITY_MS) state='stale';
      }
      let {confirmed_capacity_ms:banked,capacity_seen_at:seen,capacity_since:since,ineligible_ms:out,ineligible_since:outSince}=row;
      // Fresh capacity lapses to stale; what was confirmed stays banked.
      const last=ms(seen);
      if(last!==null&&(state!=='eligible'||row.paused_since||now-last>FRESH_CAPACITY_MS)) {
        banked+=Math.min(FRESH_CAPACITY_MS,Math.max(0,now-last));
        seen=null;
      }
      // Only a lapse of freshness while otherwise eligible leaves the 'was confirmed' mark that reads as stale.
      if(state!=='eligible'&&state!=='stale') since=null;
      // Time out of eligibility pauses A without resetting it. Held time is already paused by the deadline clock.
      const open=ms(outSince),ineligible=!['eligible','held'].includes(state);
      if(open!==null&&!ineligible) {out+=Math.max(0,now-open);outSince=null;}
      else if(open===null&&ineligible) outSince=at;
      this.db.prepare(`UPDATE pickup_deadlines SET stage_state=?,confirmed_capacity_ms=?,capacity_seen_at=?,
        capacity_since=?,ineligible_ms=?,ineligible_since=? WHERE id=?`).run(state,banked,seen,since,out,outSince,row.id);
      const fresh={...row,stage_state:state,confirmed_capacity_ms:banked,capacity_seen_at:seen,capacity_since:since,ineligible_ms:out,ineligible_since:outSince};
      this.#notices(fresh,now,at);
    }
    this.db.prepare('DELETE FROM pickup_notice_episodes WHERE closed_at IS NOT NULL AND closed_at<?')
      .run(new Date(now-CLOSED_EPISODE_RETENTION_MS).toISOString());
    // An episode left open on a row that closed as not_eligible and never came back is not a stall any more.
    this.db.prepare(`DELETE FROM pickup_notice_episodes WHERE closed_at IS NULL AND pickup_id IN
      (SELECT id FROM pickup_deadlines WHERE closed_at IS NOT NULL AND closed_at<?)`).run(new Date(now-CLOSED_EPISODE_RETENTION_MS).toISOString());
    // A full batch means older-id rows may not have been visited this pass (scan order is by id); the digest says "at least".
    return {capped:rows.length>=SCAN_LIMIT,scanned:rows.length,at};
  }
  #notices(row,now,at) {
    // Only a currently eligible, unstarted job can miss pickup. Stale/unknown/full/held/blocked are shown, never claimed as a miss.
    if(row.stage_state!=='eligible'||row.paused_since) return;
    const wait=eligibleWaitMs(row,now)-row.episode_base_ms;
    for(const [stage,threshold] of Object.entries(PICKUP_NOTICE_THRESHOLDS_MS)) {
      if(wait<threshold) continue;
      const reason=`eligible ${Math.round(wait/1000)} s without a grant (last stage ${row.last_stage}; confirmed capacity ${Math.round(confirmedCapacityMs(row,now)/1000)} s)`;
      // Same (pickup, audience, family, stage, episode) key: a changed reason enriches the open row and never adds one.
      this.db.prepare(`INSERT INTO pickup_notice_episodes(pickup_id,request_id,audience,family,stage,episode,reason,opened_at,last_seen_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(pickup_id,audience,family,stage,episode)
        DO UPDATE SET reason=excluded.reason,last_seen_at=excluded.last_seen_at WHERE closed_at IS NULL`)
        .run(row.id,row.request_id,AUDIENCE,FAMILY,stage,row.episode_no,reason,at,at);
    }
  }
  // Owner-facing fields for one open pickup row.
  fields(row,now) {
    const episodes=this.db.prepare(`SELECT stage,episode,reason,opened_at,closed_at,closed_reason,alerted_at FROM pickup_notice_episodes
      WHERE pickup_id=? ORDER BY episode,stage LIMIT 20`).all(row.id);
    // The bare deadline tables can exist without the queue (unit fixtures), so the enqueue age is read only when it can be.
    this.queue??=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignments'").get();
    const created=this.queue?this.db.prepare('SELECT created_at FROM assignments WHERE request_id=?').get(row.request_id)?.created_at:null;
    return {enqueue_age_ms:created?Math.max(0,now-Date.parse(created)):null,eligible_wait_ms:eligibleWaitMs(row,now),
      confirmed_capacity_ms:confirmedCapacityMs(row,now),last_stage:row.last_stage,last_stage_at:row.last_stage_at,
      stage_state:row.stage_state,notice_episodes:episodes};
  }
}
