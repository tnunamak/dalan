// Worker reports are evidence of a suspected denial, not platform pause telemetry.
const denial = /auto-?review|guardian|denied|not approved|paused out of precaution/i;
const waiting = /auto.?stop|paused out of precaution|(?:resume|confirmation|approval).*(?:required|requested|needed)|(?:waiting|wait).*(?:guardian|confirmation|approval)/i;

// Limit observations to the newest actual rows in each source, not a row-ID range.
// Read an extra metadata row to distinguish a full window from omitted history.
// Match unchanged immutable observations by exact metadata and keep only categories.
export const EVIDENCE_LOOKBACK = 5000;
const seen = new WeakMap();
const SOURCES = [
  ['progress', 'progress', 'id', 'note'],
  ['report', 'reports', 'rowid', 'summary'],
  ['late_evidence', 'late_evidence', 'rowid', 'summary'],
].map(([source, table, id, text]) => ({
  source,
  metadata: `SELECT ${id} row_id,request_id,created_at at FROM ${table} ORDER BY ${id} DESC LIMIT ?`,
  classify: `SELECT ${id} row_id,request_id,created_at at,${text} text FROM ${table}
    WHERE ${id} IN (SELECT value FROM json_each(?))`,
}));
const sameMetadata = (a, b) => b !== undefined && a.row_id === b.row_id && a.request_id === b.request_id && a.at === b.at;

export function statusEvidence(store, { maxRowsPerSource = EVIDENCE_LOOKBACK } = {}) {
  const limit = Number.isSafeInteger(maxRowsPerSource) && maxRowsPerSource > 0
    ? Math.min(maxRowsPerSource, EVIDENCE_LOOKBACK) : EVIDENCE_LOOKBACK;
  const previous = seen.get(store);
  const next = new Map();
  const observations = [];
  const truncated = [];
  const unread = [];
  for (const { source, metadata, classify } of SOURCES) {
    const newest = store.db.prepare(metadata).all(limit + 1);
    if (newest.length > limit) truncated.push(source);
    const kept = newest.slice(0, limit).reverse();
    const prior = previous?.get(source);
    const window = new Map();
    next.set(source, window);
    const pending = kept.filter(row => !sameMetadata(row, prior?.get(row.row_id)));
    const classified = new Map();
    if (pending.length) {
      for (const { text, ...row } of store.db.prepare(classify).all(JSON.stringify(pending.map(value => value.row_id)))) {
        const suspected = denial.test(text);
        classified.set(row.row_id, { ...row, source, suspected, waits: suspected && waiting.test(text) });
      }
    }
    let sourceUnread = false;
    for (const row of kept) {
      const fresh = classified.get(row.row_id);
      const cached = prior?.get(row.row_id);
      const observation = sameMetadata(row, fresh) ? fresh : sameMetadata(row, cached) ? cached : undefined;
      if (observation === undefined) { sourceUnread = true; continue; }
      window.set(row.row_id, observation);
      if (observation.suspected) observations.push(observation);
    }
    if (sourceUnread) unread.push(source);
  }
  seen.set(store, next);
  const summarize = predicate => {
    const matches = observations.filter(predicate).sort((a, b) => b.at.localeCompare(a.at));
    return {
      count: new Set(matches.map(row => row.request_id)).size,
      last_at: matches[0]?.at ?? null,
      evidence: matches.slice(0, 20).map(({ request_id, row_id, at, source }) => ({ request_id, row_id, at, source })),
    };
  };
  return {
    observed_at: store.stamp(),
    denial_suspected: summarize(row => row.suspected),
    worker_reported_guardian_wait: summarize(row => row.waits),
    worker_pause: 'unknown',
    ...(truncated.length || unread.length ? { evidence_coverage: {
      state: 'recent_rows', max_rows_per_source: limit, truncated_sources: truncated,
      ...(unread.length ? { unread_sources: unread } : {}),
    } } : {}),
  };
}

// Explain bounded counts without changing the evidence entries, old clients, or pause semantics.
function explainEvidenceCoverage(coverage) {
  const limit = coverage?.max_rows_per_source;
  if (coverage?.state !== 'recent_rows' || !Number.isSafeInteger(limit) || limit < 1 || limit > EVIDENCE_LOOKBACK) return '';
  const known = values => Array.isArray(values) ? SOURCES.map(row => row.source).filter(source => values.includes(source)) : [];
  const omitted = known(coverage.truncated_sources);
  const unread = known(coverage.unread_sources);
  if (!omitted.length && !unread.length) return '';
  return ` evidence_coverage=recent_rows(limit:${limit}${omitted.length ? `,older_omitted:${omitted.join('+')}` : ''}${unread.length ? `,unread:${unread.join('+')}` : ''})`;
}

// Calls and bytes against both windows always. The limits are estimates, not gates: name the ones reached (over_estimate).
const throttleToken = t => !t ? '' : (t.tool_calls_last_24h === undefined ? '' : ` calls=1h:${t.tool_calls_last_hour}/${t.max_tool_calls_per_hour},24h:${t.tool_calls_last_24h}/${t.max_tool_calls_per_24h}`) + (t.response_bytes_last_hour === undefined ? '' : ` bytes=1h:${t.response_bytes_last_hour}/${t.max_response_bytes_per_hour}${t.response_bytes_last_24h === undefined ? '' : `,24h:${t.response_bytes_last_24h}/${t.max_response_bytes_per_24h}`}`) +
  (t.over_estimate?.length ? ` over_estimate=${t.over_estimate.join('+')}` : '') +
  // Older bridges gated on these limits; keep explaining their responses.
  (t.rewake_throttled || t.submit_throttled ? ` throttle=claims:${t.claims_last_hour}+queued:${t.queued}/${t.max_claims_per_hour},tool_calls:${t.tool_calls_last_hour}/${t.max_tool_calls_per_hour}${t.holding ? `,holding:submit[${t.holding.submit.join('+')}]rewake[${t.holding.rewake.join('+')}]${t.rewake_throttled && t.normal_rewake_throttled === false ? ' agent_work=passes' : ''}` : ''}` : '');
// One worker's break carries its name. The owner's break of the default worker is said once, in the word for the bridge.
const workerBreakTokens = status => Object.entries(status.by_worker ?? {})
  .filter(([name, view]) => view?.worker_break?.active && !(status.worker_break?.active && status.worker_break.worker === name))
  .map(([name, { worker_break: b }]) => ` worker_break/${name}=since:${b.since}(${b.source}${b.holds_jobs === false ? ',holds no jobs' : ''})`).join('');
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
  return `observed=${status.observed_at ?? 'unknown'}${dispatch} outer=${status.claimed_outer_count ?? 'unknown'}/${status.max_claimed_outer_assignments ?? 'unknown'} last_claim_at=${lastClaim} queued=${queued}${status.queued_expired?.count>0?` queued_expired=${status.queued_expired.count}`:''}${status.unclaimed_after_reannounce?.count>0?` unclaimed=${status.unclaimed_after_reannounce.count}`:''} normal=queued/claimed(${normal}) background=queued/claimed(${background}) denial_suspected=${denialCount} denial_last_at=${denialLastAt} guardian_wait=worker_reported(${waitCount})${explainEvidenceCoverage(status.evidence_coverage)} bridge_paused=${status.paused ?? 'unknown'} worker_pause=${status.worker_pause ?? 'unknown'}${status.worker_break?.active?` worker_break=since:${status.worker_break.since}(${status.worker_break.source})`:''}${workerBreakTokens(status)}${throttleToken(status.throttle)}`;
}
