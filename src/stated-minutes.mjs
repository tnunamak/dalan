// A sender may state how many minutes of work a job is. A worker with a longest stated time never gets a job that is stated as longer.
// The number is used once, when the job is sent: it is not stored, it is no part of the job's identity, and no worker sees it.
// Dalan does not guess a time: a job without one goes anywhere, as before.
export const STATED_MINUTES_TOO_LONG = 'stated_minutes_too_long';
export const MAX_STATED_MINUTES = 1440;
export const validStatedMinutes = value => Number.isSafeInteger(value) && value >= 1 && value <= MAX_STATED_MINUTES;
export const STATED_MINUTES_SHAPE = `must be a whole number of minutes from 1 to ${MAX_STATED_MINUTES}`;

/** longest: worker_longest_stated_minutes of limits.json. A worker without an entry has no longest time. */
export const tooLongFor = (longest, worker, minutes) =>
  minutes !== undefined && Object.hasOwn(longest ?? {}, worker) && minutes > longest[worker];

/** others: workers that could take the job as stated. They are named, so that the sender can choose at once. Undefined: nobody has looked. */
export function statedMinutesRefusal(longest, worker, minutes, others) {
  const unit = n => `${n} minute${n === 1 ? '' : 's'}`;
  const message = `${worker} takes jobs of up to ${unit(longest[worker])} here, and this job is stated as ${unit(minutes)}. Nothing was queued.`;
  const fix = `${others?.length ? `Name another worker (${others.join(', ')}), or cut` : others ? 'No other worker that may take this job accepts that length. Cut' : 'Cut'} the job into parts of up to ${unit(longest[worker])} and state the time of each part.`;
  return Object.assign(new Error(`${message} ${fix}`), { code: STATED_MINUTES_TOO_LONG, verdict: 'reject',
    reasons: [{ code: STATED_MINUTES_TOO_LONG, field: 'minutes', message, fix, worker_limit_minutes: longest[worker], workers: others }] });
}

// Muse has no known time limit for a run, but it hands long jobs back unfinished more often: on one bridge in December 2026 a job
// that needed one run took 5 minutes, one that needed more took 16 (medians). Until it comes back, nothing tells the sender.
/** app: the name of the agent that gets the job, or null. others: active workers that could take it instead. */
export function shortStretchNote({ app, minutes, others = [] }) {
  if (app !== 'Muse' || minutes !== undefined) return null;
  return 'Muse hands a long job back unfinished more often than a short one. If this one takes more than about ten minutes, ' +
    `${others.length ? `give it to another worker (${others.join(', ')}) or split it` : 'split it'}.`;
}

/** For a client that shows no free text of the bridge: the worker names of the refusal, each one checked. */
export function otherWorkers(error) {
  const names = error?.reasons?.[0]?.code === STATED_MINUTES_TOO_LONG ? error.reasons[0].workers : null;
  return Array.isArray(names) ? names.filter(name => typeof name === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(name)).slice(0, 16) : [];
}
