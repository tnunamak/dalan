// Worker reports are evidence of a suspected denial, not platform pause telemetry.
const denial = /auto-?review|guardian|denied|not approved|paused out of precaution/i;
const waiting = /auto.?stop|paused out of precaution|(?:resume|confirmation|approval).*(?:required|requested|needed)|(?:waiting|wait).*(?:guardian|confirmation|approval)/i;

// progress, reports and late_evidence only ever gain rows, so each status call reads only the rows added since the last one and keeps
// the ones that look like a denial. The first call on a store starts at the newest EVIDENCE_LOOKBACK rows of each source: reading
// every row once took 6-8 s of disk reads after each restart of a 1.4 GB bridge (8 December 2026).
export const EVIDENCE_LOOKBACK = 5000;
const seen = new WeakMap();
const SOURCES = [
  ['progress', 'SELECT request_id,id row_id,created_at at,note text FROM progress WHERE id>? ORDER BY id', 'SELECT max(id) m FROM progress'],
  ['report', 'SELECT request_id,rowid row_id,created_at at,summary text FROM reports WHERE rowid>? ORDER BY rowid', 'SELECT max(rowid) m FROM reports'],
  ['late_evidence', 'SELECT request_id,rowid row_id,created_at at,summary text FROM late_evidence WHERE rowid>? ORDER BY rowid', 'SELECT max(rowid) m FROM late_evidence'],
];

export function statusEvidence(store) {
  let state = seen.get(store);
  if (!state) seen.set(store, state = SOURCES.map(([source, sql, newest]) =>
    ({ source, sql, last: Math.max(0, (store.db.prepare(newest).get().m ?? 0) - EVIDENCE_LOOKBACK), matches: [] })));
  for (const part of state) {
    for (const row of store.db.prepare(part.sql).all(part.last)) {
      part.last = row.row_id;
      if (denial.test(row.text)) part.matches.push({ request_id: row.request_id, row_id: row.row_id, at: row.at, source: part.source, text: row.text });
    }
  }
  const observations = state.flatMap(part => part.matches);
  const summarize = predicate => {
    const matches = observations.filter(row => predicate(row.text)).sort((a, b) => b.at.localeCompare(a.at));
    return {
      count: new Set(matches.map(row => row.request_id)).size,
      last_at: matches[0]?.at ?? null,
      evidence: matches.slice(0, 20).map(({ request_id, row_id, at, source }) => ({ request_id, row_id, at, source })),
    };
  };
  return {
    observed_at: store.stamp(),
    denial_suspected: summarize(text => denial.test(text)),
    worker_reported_guardian_wait: summarize(text => denial.test(text) && waiting.test(text)),
    worker_pause: 'unknown',
  };
}

// Calls and bytes against both windows always. The limits are estimates, not gates: name the ones reached (over_estimate).
const throttleToken = t => !t ? '' : (t.tool_calls_last_24h === undefined ? '' : ` calls=1h:${t.tool_calls_last_hour}/${t.max_tool_calls_per_hour},24h:${t.tool_calls_last_24h}/${t.max_tool_calls_per_24h}`) + (t.response_bytes_last_hour === undefined ? '' : ` bytes=1h:${t.response_bytes_last_hour}/${t.max_response_bytes_per_hour}${t.response_bytes_last_24h === undefined ? '' : `,24h:${t.response_bytes_last_24h}/${t.max_response_bytes_per_24h}`}`) +
  (t.over_estimate?.length ? ` over_estimate=${t.over_estimate.join('+')}` : '') +
  // Older bridges gated on these limits; keep explaining their responses.
  (t.rewake_throttled || t.submit_throttled ? ` throttle=claims:${t.claims_last_hour}+queued:${t.queued}/${t.max_claims_per_hour},tool_calls:${t.tool_calls_last_hour}/${t.max_tool_calls_per_hour}${t.holding ? `,holding:submit[${t.holding.submit.join('+')}]rewake[${t.holding.rewake.join('+')}]${t.rewake_throttled && t.normal_rewake_throttled === false ? ' agent_work=passes' : ''}` : ''}` : '');
export function explainStatus(status) {
  const queued = Array.isArray(status.counts) ? status.counts.find(row => row.status === 'queued')?.count ?? 0 : 'unknown';
  const denialEvidence = status.denial_suspected;
  const waitEvidence = status.worker_reported_guardian_wait;
  const denialCount = Number.isInteger(denialEvidence?.count) ? denialEvidence.count : 'unavailable';
  const denialLastAt = denialEvidence && Object.hasOwn(denialEvidence, 'last_at')
    ? denialEvidence.last_at ?? 'none'
    : 'unknown';
  const waitCount = Number.isInteger(waitEvidence?.count) ? waitEvidence.count : 'unavailable';
  const lastClaim = status.last_claim_at ?? status.last_claim ?? status.subscription?.last_claim_at ?? 'none';
  const priority=status.priority_counts??{};
  const normal=`${priority.normal?.queued??'unknown'}/${priority.normal?.claimed??'unknown'}`;
  const background=`${priority.background?.queued??'unknown'}/${priority.background?.claimed??'unknown'}`;
  const d=status.dispatch, dispatch=d?` dispatch=${d.state}(free:${d.free_lanes},queued:${d.queued_live},oldest:${d.oldest_unclaimed_age_ms==null?'none':`${Math.round(d.oldest_unclaimed_age_ms/60000)}m`})`:'';
  return `observed=${status.observed_at ?? 'unknown'}${dispatch} outer=${status.claimed_outer_count ?? 'unknown'}/${status.max_claimed_outer_assignments ?? 'unknown'} last_claim_at=${lastClaim} queued=${queued}${status.queued_expired?.count>0?` queued_expired=${status.queued_expired.count}`:''}${status.unclaimed_after_reannounce?.count>0?` unclaimed=${status.unclaimed_after_reannounce.count}`:''} normal=queued/claimed(${normal}) background=queued/claimed(${background}) denial_suspected=${denialCount} denial_last_at=${denialLastAt} guardian_wait=worker_reported(${waitCount}) bridge_paused=${status.paused ?? 'unknown'} worker_pause=${status.worker_pause ?? 'unknown'}${status.worker_break?.active?` worker_break=since:${status.worker_break.since}(${status.worker_break.source})`:''}${throttleToken(status.throttle)}`;
}
