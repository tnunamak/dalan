// Who a job's result is for, named when the job is admitted. This is separate from the delivery route: the route says where
// a result is sent, the consumer says who is expected to take it in. A result read by anyone else is not consumed.
//
// A name is one of:
//   session:<harness>:<id>   an agent session (harness claude or codex, from CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID)
//   subagent:<handle>        a continuing subagent, when no session variable is set
//   t3:<thread>              a T3 Code thread
//   steward                  the owner-side steward process
//   owner-digest             the owner, by explicit choice only
//   unnamed-legacy           jobs admitted before consumers existed, or by a client on an older contract version
export const UNNAMED_LEGACY = 'unnamed-legacy';
// Contract version 2 is the first that must name a consumer. Version 1 keeps its negotiated behavior.
export const CONSUMER_CONTRACT_VERSION = 2;
export const CONSUMER_REQUIRED = 'consumer_required';
const tail = '[A-Za-z0-9._%-]{1,256}';
const namePattern = new RegExp(`^(?:session:(?:claude|codex):${tail}|subagent:${tail}|t3:[A-Za-z0-9._:%-]{1,1024}|steward|owner-digest)$`);

export const isConsumerName = value => typeof value === 'string' && namePattern.test(value);

// The names this process can speak as, strongest first: the explicit choice, a T3 thread, DALAN_CONSUMER, the agent session. Never invents one.
export function consumerCandidates({ explicit = null, thread = null, env = process.env } = {}) {
  const found = [];
  if (explicit) found.push(explicit);
  if (thread) found.push(`t3:${thread}`);
  if (env.DALAN_CONSUMER) found.push(env.DALAN_CONSUMER);
  if (env.CLAUDE_CODE_SESSION_ID) found.push(`session:claude:${env.CLAUDE_CODE_SESSION_ID}`);
  if (env.CODEX_THREAD_ID) found.push(`session:codex:${env.CODEX_THREAD_ID}`);
  return [...new Set(found.filter(isConsumerName))];
}

export const CONSUMER_FIX = 'name who takes the result: run it from an agent session (Claude Code or Codex), or pass --consumer owner-digest (you read it yourself), --consumer steward (the steward process reads it), or --thread T3_THREAD_ID';

export const consumerRequiredError = () => Object.assign(
  new Error(`${CONSUMER_REQUIRED}: this job names no consumer, so nobody is expected to take its result`),
  { code: CONSUMER_REQUIRED, fix: [CONSUMER_FIX] });

// The consumer a request on the wire stores, or a refusal. `version` is the assignment contract version the request uses.
export function admissionConsumer(sent, version) {
  if (sent !== undefined && sent !== null) {
    if (!isConsumerName(sent)) throw Object.assign(new Error(`invalid consumer ${JSON.stringify(String(sent).slice(0, 80))}; expected session:claude:ID, session:codex:ID, subagent:HANDLE, t3:THREAD, steward or owner-digest`), { code: 'invalid_consumer' });
    return sent;
  }
  if (!(version >= CONSUMER_CONTRACT_VERSION)) return UNNAMED_LEGACY;
  throw consumerRequiredError();
}

// The readers a request names (a comma-separated list), checked against the stored consumer.
export function readerMatches(consumer, readers) {
  if (!isConsumerName(consumer)) return false;
  const list = Array.isArray(readers) ? readers : typeof readers === 'string' ? readers.split(',') : [];
  return list.includes(consumer);
}
