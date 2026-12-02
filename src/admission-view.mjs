// Caller-facing admission facts. Worker-host accounting is not part of this view.
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string';
const count = value => Number.isSafeInteger(value) && value >= 0;
const measurement = value => value === null || typeof value === 'number' && Number.isFinite(value) && value >= 0;
const pick = (value, keys, valid = () => true) => record(value)
  ? Object.fromEntries(keys.filter(key => Object.hasOwn(value, key) && valid(value[key])).map(key => [key, value[key]])) : {};
const duration = value => ({...pick(value, ['source'], string), ...pick(value, ['n', 'min_samples'], count), ...pick(value, ['p50_ms'], measurement)});
const trackRecord = value => ({
  ...pick(value, ['worker', 'kind'], string), ...pick(value, ['window_days', 'n', 'accepted', 'check_passed'], count),
  ...(record(value?.outcomes) ? {outcomes: pick(value.outcomes, ['landed', 'check_passed', 'checks_failed', 'refused_by_provider', 'unable_to_run', 'owner_cancelled', 'finished_unchecked'], count)} : {}),
  ...(record(value?.claim_to_report) ? {claim_to_report: duration(value.claim_to_report)} : {}),
  ...(record(value?.session_duration) ? {session_duration: {source:'unobserved',n:0,p50_ms:null}} : {}),
});
export function projectAdmission(value) {
  const answer = {...pick(value, ['start'], item => item === 'queued'),
    ...pick(value, ['status', 'execution', 'worker_state', 'until_source', 'at'], string),
    ...pick(value, ['until'], item => item === null || string(item)), ...pick(value, ['duration_ms'], measurement)};
  if (!record(value)) return answer;
  if (record(value.ahead)) answer.ahead = {...pick(value.ahead, ['count'], count), ...pick(value.ahead, ['oldest_age_ms'], measurement)};
  if (record(value.latency)) {
    const latency = value.latency;
    answer.latency = {...pick(latency, ['worker', 'kind'], string), ...pick(latency, ['window_days', 'min_samples'], count)};
    if (record(latency.censored)) answer.latency.censored = pick(latency.censored, ['expired_unclaimed', 'cancelled_unclaimed', 'claimed_not_started', 'finished_unobserved_start'], count);
    for (const key of ['claimed', 'started']) if (record(latency[key])) answer.latency[key] = {
      ...pick(latency[key], ['n'], count), ...pick(latency[key], ['p50_ms', 'p90_ms'], measurement),
      ...pick(latency[key], ['insufficient_history'], item => typeof item === 'boolean'),
    };
  }
  if (record(value.track_record)) answer.track_record = trackRecord(value.track_record);
  if (record(value.claim_to_report)) answer.claim_to_report = duration(value.claim_to_report);
  if (Array.isArray(value.submission_warnings)) answer.submission_warnings = value.submission_warnings.filter(string);
  return answer;
}
// Match the public destination declaration shape, not arbitrary extensions from a reply.
const declarationKeys = ['operator', 'provider', 'data_categories', 'retention', 'training', 'terms'];
const strings = value => Array.isArray(value) && value.every(string);
function disclosure(value) {
  if (!record(value)) return value === null ? null : {};
  const view = {...pick(value, ['schema_version'], count), ...pick(value, ['worker', 'execution', 'connections_digest', 'revision'], string)};
  if (record(value.declaration)) view.declaration = {...pick(value.declaration, declarationKeys.filter(key => key !== 'data_categories'), item => item === null || string(item)), ...pick(value.declaration, ['data_categories'], item => item === null || strings(item))};
  if (record(value.assurance)) view.assurance = pick(value.assurance, ['worker', 'execution', ...declarationKeys], string);
  if (record(value.policy)) view.policy = {...pick(value.policy, ['assurance'], string), ...pick(value.policy, ['allowed'], item => typeof item === 'boolean'), ...pick(value.policy, ['repositories'], strings)};
  return view;
}
// The submit/preview envelope is bounded separately from general job results and status replies.
const admissionKeys = ['request_id', 'child_request_id', 'work_order_id', 'status', 'duplicate', 'stored', 'dry_run',
  'verdict', 'reasons', 'execution', 'scope_excluded', 'scope_paths', 'check_readiness', 'submission_warnings',
  'destination_disclosure', 'destination_approval', 'destination_changed', 'withdraw_prior', 'revision',
  'normalized_scope', 'valid_until', 'warnings', 'supersedes', 'corrected_from', 'recovery', 'kind', 'error', 'code', 'fix', 'retry_after_seconds', 'bytes'];
const bridgeBudget = value => ({...pick(value, ['window'], string),
  ...pick(value, ['calls_used', 'calls_cap', 'bytes_used', 'bytes_cap'], count),
  ...pick(value, ['remaining_fraction'], item => measurement(item) && item !== null && item <= 1)});

// Status includes operator diagnostics and bridge call/byte throttles. Worker-host
// accounting fields have no place in that response, including worker extensions.
const accountingKey = key => /(?:^|_)(?:spend|budget|accounting|credits|balance)(?:_|$)/i
  .test(key.replace(/([a-z])([A-Z])/g, '$1_$2').replaceAll('-', '_'));
function withoutHostAccounting(value) {
  if (Array.isArray(value)) return value.map(withoutHostAccounting);
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !accountingKey(key))
    .map(([key, item]) => [key, withoutHostAccounting(item)]));
}

export function projectStatus(value) {
  if (!record(value)) return value;
  const projected = withoutHostAccounting(value);
  if (record(value.budget)) projected.budget = bridgeBudget(value.budget);
  return projected;
}

export function projectAdmissionReply(value) {
  if (!record(value)) return value;
  const bounded = Object.hasOwn(value, 'admission') || Object.hasOwn(value, 'track_record');
  const answer = bounded ? withoutHostAccounting(pick(value, admissionKeys)) : {...value};
  if (bounded) {
    for (const key of ['request_id', 'child_request_id', 'work_order_id', 'status', 'verdict', 'execution', 'kind', 'error', 'code'])
      if (Object.hasOwn(answer, key) && answer[key] !== null && !string(answer[key])) delete answer[key];
    for (const key of ['duplicate', 'stored', 'dry_run', 'withdraw_prior'])
      if (Object.hasOwn(answer, key) && typeof answer[key] !== 'boolean') delete answer[key];
    for (const key of ['revision', 'retry_after_seconds'])
      if (Object.hasOwn(answer, key) && !count(answer[key])) delete answer[key];
    for (const key of ['submission_warnings', 'warnings']) {
      if (Array.isArray(answer[key])) answer[key] = answer[key].filter(string);
      else delete answer[key];
    }
    if (Object.hasOwn(value, 'destination_disclosure')) answer.destination_disclosure = disclosure(value.destination_disclosure);
  }

  if (Object.hasOwn(value, 'admission')) answer.admission = projectAdmission(value.admission);
  if (Object.hasOwn(value, 'track_record')) answer.track_record = trackRecord(value.track_record);
  // Bridge call/byte throttles are distinct from a worker host's subscription spend.
  if (bounded && record(value.budget)) answer.budget = bridgeBudget(value.budget);
  return answer;
}

export function formatAdmission(admission, {attached = false} = {}) {
  const {start, status, execution, ahead, latency, worker_state, until, until_source, duration_ms, track_record, submission_warnings} = admission ?? {};
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const duration = ms => ms < 1000 ? `${ms} ms` : ms < 60000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`;
  const counts = (record, keys) => keys.filter(key => count(record?.[key])).map(key => `${key.replaceAll('_', ' ')} ${record[key]}`);
  const window = days => count(days) ? `, ${days} days` : '';
  const line = [['queued', 'claimed', 'finished', 'cancelled'].includes(status) ? status :
    start === 'queued' ? 'queued' : attached ? 'attached' : 'queued'];
  if (typeof admission?.at === 'string' && Number.isFinite(Date.parse(admission.at))) line.push(`snapshot as of ${admission.at}`);
  if (['host', 'worker', 'none'].includes(execution)) line.push(`execution ${execution}`);
  if (count(ahead?.count)) {
    const age = count(ahead.oldest_age_ms) ? ` (oldest ${duration(ahead.oldest_age_ms)})` : '';
    line.push(`${ahead.count} ${ahead.count === 1 ? 'job' : 'jobs'} ahead${age}`);
  }
  for (const [label, sample] of [['claimed', latency?.claimed], ['observed start', latency?.started]]) {
    if (!count(sample?.n)) continue;
    const basis = `n ${sample.n}${window(latency.window_days)}`;
    if (sample.insufficient_history) line.push(`${label}: not enough history (${basis})`);
    else if (count(sample.p50_ms) && count(sample.p90_ms)) line.push(`${label} p50 ${duration(sample.p50_ms)}, p90 ${duration(sample.p90_ms)} (${basis})`);
  }
  const censored = counts(latency?.censored, ['expired_unclaimed', 'cancelled_unclaimed', 'claimed_not_started', 'finished_unobserved_start']);
  if (censored.length) line.push(`censored: ${censored.join(', ')}`);
  if (worker_state === 'break') {
    const end = until_source === 'owner_reported' && typeof until === 'string' && Number.isFinite(Date.parse(until)) ? `estimated end ${until} (owner-reported)` : 'end unknown';
    line.push(`worker break ${end}${count(duration_ms) ? ` (${duration(duration_ms)} elapsed)` : ''}`);
  } else if (['live', 'paused', 'no_live_subscription'].includes(worker_state)) {
    line.push(`worker ${worker_state.replaceAll('_', ' ')}`);
  } else line.push('worker state unknown');
  if (count(track_record?.n)) {
    const kind = typeof track_record.kind === 'string' ? ` for ${track_record.kind}` : '';
    const basis = `n ${track_record.n}${window(track_record.window_days)}`;
    const totals = counts(track_record, ['accepted', 'check_passed']);
    const outcomes = counts(track_record.outcomes, ['landed', 'check_passed', 'checks_failed', 'refused_by_provider', 'unable_to_run', 'owner_cancelled', 'finished_unchecked']);
    line.push(`track record${kind} (${basis})${totals.length ? `: ${totals.join(', ')}` : ''}${outcomes.length ? `; outcomes: ${outcomes.join(', ')}` : ''}`);
  } else line.push('track record unavailable');
  const timing = admission?.claim_to_report ?? track_record?.claim_to_report;
  if (count(timing?.n)) {
    const basis = timing.source === 'final_claim_to_report' ? `claim to report, n ${timing.n}` : `n ${timing.n}`;
    if (count(timing.p50_ms)) line.push(`claim-to-report duration ~${duration(timing.p50_ms)} (${basis})`);
    else if (timing.p50_ms === null) line.push(`claim-to-report duration: not enough history (${basis})`);
  }
  if (track_record?.session_duration?.source === 'unobserved') line.push('hosted session duration unknown (not observed)');
  const warnings = Array.isArray(submission_warnings) ? submission_warnings.filter(value => typeof value === 'string') : [];
  return [`${line.join('; ')}.`, ...warnings.map(warning => `Submission warning: ${warning}`)].join('\n');
}
