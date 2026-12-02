// Caller-facing admission facts. Worker-host accounting is not part of this view.
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const pick = (value, keys) => record(value)
  ? Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])) : {};
const duration = value => pick(value, ['source', 'n', 'min_samples', 'p50_ms']);
const trackRecord = value => ({
  ...pick(value, ['worker', 'kind', 'window_days', 'n', 'accepted', 'check_passed']),
  ...(record(value?.outcomes) ? {outcomes: pick(value.outcomes, ['landed', 'check_passed', 'checks_failed', 'refused_by_provider', 'unable_to_run', 'owner_cancelled', 'finished_unchecked'])} : {}),
  ...(record(value?.claim_to_report) ? {claim_to_report: duration(value.claim_to_report)} : {}),
  ...(record(value?.session_duration) ? {session_duration: duration(value.session_duration)} : {}),
});
export function projectAdmission(value) {
  const answer = pick(value, ['start', 'status', 'execution', 'worker_state', 'until', 'until_source', 'duration_ms', 'at']);
  if (!record(value)) return answer;
  if (record(value.ahead)) answer.ahead = pick(value.ahead, ['count', 'oldest_age_ms']);
  if (record(value.latency)) {
    const latency = value.latency;
    answer.latency = pick(latency, ['worker', 'kind', 'window_days', 'min_samples']);
    if (record(latency.censored)) answer.latency.censored = pick(latency.censored, ['expired_unclaimed', 'cancelled_unclaimed', 'claimed_not_started', 'finished_unobserved_start']);
    for (const key of ['claimed', 'started']) if (record(latency[key])) answer.latency[key] = pick(latency[key], ['n', 'p50_ms', 'p90_ms', 'insufficient_history']);
  }
  if (record(value.track_record)) answer.track_record = trackRecord(value.track_record);
  if (record(value.claim_to_report)) answer.claim_to_report = duration(value.claim_to_report);
  if (Array.isArray(value.submission_warnings)) answer.submission_warnings = value.submission_warnings.filter(item => typeof item === 'string');
  return answer;
}
export function projectAdmissionReply(value) {
  if (!record(value)) return value;
  return {...value,
    ...(Object.hasOwn(value, 'admission') ? {admission: projectAdmission(value.admission)} : {}),
    ...(Object.hasOwn(value, 'track_record') ? {track_record: trackRecord(value.track_record)} : {}),
  };
}
