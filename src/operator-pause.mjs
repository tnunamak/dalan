// The operator's pause: how long it may last and how its end is stored.
//
// operator_state.paused_at holds both times as one ISO 8601 interval, START/END. Every older version asks only whether that
// column is null, so it still sees a pause and ignores the end; a pause that it sets replaces the whole value, so no old end
// can be left beside it. Because of that the database version stays the same.
export const DEFAULT_PAUSE_MS = 60 * 60_000;
export const MAX_PAUSE_MS = 24 * 60 * 60_000;

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const HOW = 'Say how long with --for, such as --for 30m or --for 2h, or when it ends with --until, such as --until 2026-12-24T18:30:00Z.';

// How long the asked pause lasts, in ms from `now`. Neither value given: the default.
export function pauseLength({ for: length, until } = {}, now) {
  if (length !== undefined && until !== undefined) refuse('invalid_pause_end', `Give --for or --until, not both. ${HOW}`);
  let ms = DEFAULT_PAUSE_MS;
  if (length !== undefined) {
    const [, count, unit] = /^(\d{1,6})(m|h)$/.exec(length) ?? [];
    if (!unit) refuse('invalid_pause_end', `--for takes whole minutes or hours. ${HOW}`);
    ms = Number(count) * (unit === 'h' ? 60 : 1) * 60_000;
  } else if (until !== undefined) {
    const zoned = typeof until === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/i.test(until);
    ms = zoned ? Date.parse(until) - now : NaN;
    if (!Number.isFinite(ms)) refuse('invalid_pause_end', `--until takes a date and time with its time zone. ${HOW}`);
  }
  if (ms <= 0) refuse('invalid_pause_end', `A pause must end later than now. ${HOW}`);
  if (ms > MAX_PAUSE_MS) refuse('pause_too_long', 'A pause can last at most 24 hours. Ask for 24h or less; you can pause again before it ends.');
  return ms;
}

const iso = ms => new Date(ms).toISOString();
export const pauseInterval = (since, until) => `${iso(since)}/${iso(until)}`;

// The stored pause, or null. `until` is null for a pause without an end: one that an older version set.
export function storedPause({ paused_at: value, reason }) {
  if (value === null) return null;
  const [since, until] = value.split('/').map(Date.parse);
  return { value, reason, since, until: Number.isFinite(since) && Number.isFinite(until) ? until : null };
}
