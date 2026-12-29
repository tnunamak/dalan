// The existing deadline sweep samples the Dot queue. No timer, claim, route change, or worker wake is added.
const sampleGapMs=90_000; // The existing alert pass samples every minute; a larger gap is unobserved.
export function dotLivenessPolicy(value) {
  if(value===undefined||value===false)return null;
  const keys=['alternate_ms','requester_ms','owner_ms'];
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==3||
      keys.some((k,i)=>!Object.hasOwn(value,k)||!Number.isInteger(value[k])||value[k]<(i?value[keys[i-1]]+60_000:60_000)||value[k]>86_400_000))
    throw new Error('invalid dot_liveness_ladder: use false or increasing alternate_ms, requester_ms, owner_ms thresholds at least one minute apart');
  return keys.map(k=>value[k]);
}

export function migrateDotLiveness(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS worker_liveness (
    id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, opened_ms INTEGER NOT NULL,
    sampled_ms INTEGER NOT NULL, alternate TEXT, alternate_checked_ms INTEGER, requester_ms INTEGER,
    alert_state TEXT, closed_ms INTEGER, closure TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS worker_liveness_active ON worker_liveness((1)) WHERE closed_ms IS NULL;
  CREATE INDEX IF NOT EXISTS worker_liveness_inbox ON worker_liveness(request_id,id);`);
}

// Inputs are fresh, bounded Store observations, not queue timestamps. All rows and intent writes share one writer transaction.
// Consecutive compatible samples support a suspected stall; continuity between samples is explicitly unknown.
export function observeDotLiveness(store,{policy,ready,capacity,recheck}) {
  if(!store.db.isTransaction)throw new Error('Dot liveness requires a fresh queue transaction');
  const db=store.db, now=store.nowMs();
  let row=db.prepare('SELECT * FROM worker_liveness WHERE closed_ms IS NULL').get();
  if(!policy&&!row)return null;
  const close=reason=>{
    db.prepare(`UPDATE worker_liveness SET closed_ms=?,closure=?,
      alert_state=CASE WHEN alert_state='reserved' THEN 'not_attempted' ELSE alert_state END
      WHERE id=? AND closed_ms IS NULL`).run(now,reason,row.id);
    row=null;
  };
  if(!policy){close('disabled');return null;}
  if(row&&(!ready.has(row.request_id)||capacity.state!=='known'||!(capacity.free_lanes>0))) {
    close(!ready.has(row.request_id)?'not_ready_on_observation':capacity.state!=='known'?'capacity_unknown':'no_free_lane');
    return null;
  }
  if(row&&(now<row.sampled_ms||now-row.sampled_ms>sampleGapMs))close('observation_gap');
  // A worker can take the job and return it between two samples. Its new wait starts at this observation.
  if(row&&db.prepare(`SELECT 1 FROM pickup_deadlines WHERE request_id=? AND closed_reason IN ('claimed','claimed_elsewhere')
    AND closed_at>? LIMIT 1`).get(row.request_id,new Date(row.sampled_ms).toISOString()))close('claimed_between_samples');
  if(capacity.state!=='known'||!(capacity.free_lanes>0)||!ready.size)return null;
  const rid=row?.request_id??ready.values().next().value;
  // Current queue status and sealed admissions must still match before recording a rung or offering an alternate.
  const current=recheck(rid);
  if(!current?.ready) {
    if(row)close('queue_changed_before_rung');
    return null;
  }
  if(!row) {
    db.prepare('DELETE FROM worker_liveness WHERE closed_ms<?').run(now-7*86_400_000);
    db.prepare('INSERT INTO worker_liveness(request_id,opened_ms,sampled_ms) VALUES(?,?,?)').run(rid,now,now);
    return null;
  }
  const age=now-row.opened_ms;
  const [first,second,third]=policy;
  // Advance at most one rung per independent periodic sample. A delayed pass
  // does not collapse the alternate, requester and owner observations into one.
  if(age>=first&&row.alternate_checked_ms===null) {
    db.prepare('UPDATE worker_liveness SET sampled_ms=?,alternate=?,alternate_checked_ms=? WHERE id=? AND closed_ms IS NULL')
      .run(now,current.alternate??null,now,row.id);
    return null;
  }
  if(age>=second&&row.requester_ms===null) {
    db.prepare('UPDATE worker_liveness SET sampled_ms=?,requester_ms=? WHERE id=? AND closed_ms IS NULL').run(now,now,row.id);
    return null;
  }
  db.prepare('UPDATE worker_liveness SET sampled_ms=? WHERE id=? AND closed_ms IS NULL').run(now,row.id);
  if(age>=third&&row.requester_ms!==null) {
    if(row.alert_state===null) {
      db.prepare("UPDATE worker_liveness SET alert_state='reserved' WHERE id=? AND closed_ms IS NULL").run(row.id);
    }
    // A compatible sample can recover a reservation left before any attempt.
    // The send path must still win the exact episode's reserved-to-unconfirmed transition.
    // Unconfirmed means the sink may already have been called, so never replay it.
    if(row.alert_state===null||row.alert_state==='reserved')return {id:row.id,request_id:rid,observed_ms:age};
  }
  return null;
}

export function dotLivenessInbox(db,id) {
  const row=db.prepare('SELECT requester_ms,alternate FROM worker_liveness WHERE request_id=? AND requester_ms IS NOT NULL AND closed_ms IS NULL ORDER BY id DESC LIMIT 1').get(id);
  if(!row)return null;
  return {kind:'dot_pickup_stall',at:new Date(row.requester_ms).toISOString(),continuity:'unknown_between_samples',
    alternate_offer:row.alternate??null};
}

export function skipDotLivenessAlert(store,{id,request_id},reason) {
  store.db.prepare(`UPDATE worker_liveness SET alert_state='not_attempted',closed_ms=?,closure=?
    WHERE id=? AND request_id=? AND closed_ms IS NULL AND alert_state='reserved'`).run(store.nowMs(),reason,id,request_id);
}

/** The owner reads about this wait in another alert: this episode goes on for the requester's inbox, and sends none of its own. */
export function leaveDotLivenessAlert(db,{id,request_id}) {
  db.prepare(`UPDATE worker_liveness SET alert_state='not_attempted'
    WHERE id=? AND request_id=? AND closed_ms IS NULL AND alert_state='reserved'`).run(id,request_id);
}
/** Did an alert of this kind reach the owner about the wait of this job that was open at `sinceMs`? The alert's episode may have begun
 *  earlier than the wait's own record. When the job was taken in between, the episode was about an earlier wait. */
export const dotLivenessTold=(db,requestId,sinceMs)=>
  !!db.prepare(`SELECT 1 FROM worker_liveness told WHERE request_id=? AND (closed_ms IS NULL OR closed_ms>=?) AND alert_state='accepted'
    AND NOT EXISTS(SELECT 1 FROM pickup_deadlines taken WHERE taken.request_id=told.request_id AND taken.closed_reason IN ('claimed','claimed_elsewhere')
      AND taken.closed_at>=strftime('%Y-%m-%dT%H:%M:%fZ',told.opened_ms/1000.0,'unixepoch') AND taken.closed_at<=?) LIMIT 1`)
    .get(requestId,sinceMs,new Date(sinceMs).toISOString());

export function beginDotLivenessAlert(db,{id,request_id}) {
  // Once permitted to call the sink, never retry an ambiguous outcome or process loss.
  return db.prepare(`UPDATE worker_liveness SET alert_state='unconfirmed'
    WHERE id=? AND request_id=? AND closed_ms IS NULL AND alert_state='reserved'`).run(id,request_id).changes===1;
}

/** `refused` means that the send certainly did not start, so the reservation stands again. */
export function settleDotLiveness(db,id,ok,refused=false) {
  if(refused)db.prepare("UPDATE worker_liveness SET alert_state='reserved' WHERE id=? AND closed_ms IS NULL AND alert_state='unconfirmed'").run(id);
  if(ok)db.prepare("UPDATE worker_liveness SET alert_state='accepted' WHERE id=? AND alert_state='unconfirmed'").run(id);
}

// Operator readback; an observed recovery closes the current episode without an
// invented pickup, host-stop proof or a second owner page.
export function dotLivenessStatus(db) {
  const row=db.prepare('SELECT * FROM worker_liveness ORDER BY id DESC LIMIT 1').get();
  if(!row)return null;
  return {episode_id:row.id,request_id:row.request_id,state:row.closed_ms===null?'open':'closed',
    opened_ms:row.opened_ms,last_sample_ms:row.sampled_ms,continuity:'unknown_between_samples',
    alternate_state:row.alternate_checked_ms===null?'not_due':row.alternate?'eligible_when_checked':'no_eligible_alternate',
    requester_state:row.requester_ms===null?'not_due':'recorded',owner_alert:row.alert_state??'not_due',
    closed_ms:row.closed_ms,closure:row.closure};
}
