// Who a job's result is for, named when the job is admitted. This is separate from the delivery route: the route says where
// a result is sent, the consumer says who is expected to take it in. A result read by anyone else is not consumed.
//
// A name is one of:
//   session:<harness>:<id>   an agent session (from CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID or OPENCODE_SESSION_ID)
//   subagent:<handle>        a continuing subagent, when no session variable is set
//   t3:<thread>              a T3 Code thread
//   steward                  the owner-side steward process
//   owner-digest             the owner, by explicit choice only
//   unnamed-legacy           jobs admitted before consumers existed, or by a client on an older contract version
import { currentThread } from './requester-thread.mjs';
export const UNNAMED_LEGACY = 'unnamed-legacy';
// A reader name is asserted by the caller that holds the owner capability; the bridge does not authenticate it. A receipt is
// therefore the owner's own evidence that its named reader took the result in, not proof against the owner.
// Contract version 2 is the first that must name a consumer. Version 1 kept its negotiated behavior (unnamed-legacy)
// until the cutover below; from the cutover every submit must name one, whatever its contract version.
export const CONSUMER_CONTRACT_VERSION = 2;
// Lead ruling D2 with audit ruling (g), 12-14: a contract-version-1 submit with no consumer is admitted as unnamed-legacy
// until the cutover release W1_LEGACY_ADMISSION_CUTOVER_RELEASE (src/w1-chooser.mjs, v3 lines 59 and 62) and refused from it.
// The server passes legacyOpen = !w1LegacyAdmissionClosed(); the default refuses. Jobs admitted before keep unnamed-legacy.
export const CONSUMER_REQUIRED = 'consumer_required';
const tail = '[A-Za-z0-9._%-]{1,256}';
const namePattern = new RegExp(`^(?:session:(?:claude|codex):${tail}|session:opencode:ses_[A-Za-z0-9_-]{4,124}|subagent:${tail}|t3:[A-Za-z0-9._:%-]{1,1024}|steward|owner-digest)$`);

// DD5: a read-only answer its named consumer took in is accepted by rule (a decisions row with actor kind policy). That is
// taking in, not use: every display of a job's decision shows it as this value, and no person-or-agent count includes it.
export const ACCEPTED_BY_POLICY = 'accepted_by_policy';
export const shownDecision = row => !row ? null : row.decision === 'accepted' && row.actor_kind === 'policy' ? ACCEPTED_BY_POLICY : row.decision;

export const isConsumerName = value => typeof value === 'string' && namePattern.test(value);

// A session-start notice must never speak as a generic owner, a lane or an
// explicit consumer override. The harness identity is necessary even on a shared home.
const claudeNoticeSession=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isSessionNoticeConsumer(name) {
  if (!isConsumerName(name) || consumerPlaceholder(name)) return false;
  if (name.startsWith('session:claude:')) return claudeNoticeSession.test(name.slice('session:claude:'.length));
  return name.startsWith('session:codex:') || name.startsWith('session:opencode:');
}
export function sessionNoticeConsumer(env=process.env) {
  const name=env.CLAUDE_CODE_SESSION_ID!==undefined? 'session:claude:'+env.CLAUDE_CODE_SESSION_ID
    : env.CODEX_THREAD_ID!==undefined? 'session:codex:'+env.CODEX_THREAD_ID
    : env.OPENCODE_SESSION_ID!==undefined? 'session:opencode:'+env.OPENCODE_SESSION_ID : null;
  return isSessionNoticeConsumer(name)?name:null;
}

// The names this process can speak as, strongest first: the explicit choice, a T3 thread, DALAN_CONSUMER, the agent session. Never invents one.
export function consumerCandidates({ explicit = null, thread = null, env = process.env } = {}) {
  const found = [];
  if (explicit) found.push(explicit);
  if (thread) found.push(`t3:${thread}`);
  if (env.DALAN_CONSUMER) found.push(env.DALAN_CONSUMER);
  if (env.CLAUDE_CODE_SESSION_ID) found.push(`session:claude:${env.CLAUDE_CODE_SESSION_ID}`);
  if (env.CODEX_THREAD_ID) found.push(`session:codex:${env.CODEX_THREAD_ID}`);
  if (env.OPENCODE_SESSION_ID) found.push(`session:opencode:${env.OPENCODE_SESSION_ID}`);
  return [...new Set(found.filter(isConsumerName))];
}

/** The agent that this program runs for, as it goes with each job that it sends. */
export const sentBy = (env = process.env) => ({ session: sessionNoticeConsumer(env), thread: currentThread(env) });

export const SENT_BY_HEADER = 'x-dalan-sent-by';
export const sentByHeader = (env = process.env) => ({ [SENT_BY_HEADER]: JSON.stringify(sentBy(env)) });
export function readSentBy(value) {
  try { const { session, thread } = JSON.parse(value); return { session, thread }; } catch { return {}; }
}

/** The names a read speaks as: the above and the T3 thread this program runs in, which can hold several agent sessions over time. */
export const readerNames = options => {
  const thread = currentThread(options?.env ?? process.env);
  return [...new Set([...consumerCandidates(options), ...(thread ? consumerCandidates({ thread, env: {} }) : [])])];
};

// A terminal can be a person reading. An anonymous pipe is only inspection.
export function resultReaderQuery(names,{terminal=false,peek=false}={}) {
  const inspection=!names.length&&!terminal;
  return (peek||inspection?'&peek=1':'')+(inspection?'':'&reader='+encodeURIComponent((names.length?names:['owner-digest']).join(',')));
}

// A model copying the tool description can send its placeholder as if it were a name. Such a name is well-formed to the
// pattern above but names nobody, so a job naming it would be woken and read by no one (W2a-11: the reader can take the result in).
export const INVALID_CONSUMER = 'invalid_consumer';
const PLACEHOLDER_IDS = new Set(['current', 'id', 'self', 'this', 'me', 'session', 'sessionid', 'session_id', 'your-session', 'yours', 'none', 'null', 'undefined', 'thread', 'handle', 'thread_id', 'handle_id']);
export function consumerPlaceholder(value) {
  if (typeof value !== 'string') return false;
  const id = value.slice(value.lastIndexOf(':') + 1).trim();
  return /[<>{}[\]]/.test(value) || id === '' || PLACEHOLDER_IDS.has(id.toLowerCase());
}
// The agent session this process runs in: the one name it may speak for. Only a placeholder of that same kind
// (session:<kind>:...) may stand in for it; a t3:/subagent: placeholder, or one of another harness, names a
// different kind of reader and must be refused rather than silently becoming this session (M-471).
const detectedSession = (kind, env) => {
  if (!kind) return undefined;
  return consumerCandidates({ env }).find(name => name.startsWith(`session:${kind}:`));
};
// A phrase for "whoever is sending" and no name at all, such as "current session": it says nothing, so it counts as left out.
// A value with a kind before a colon (session:..., t3:...) claims a particular reader and is judged as a name.
const plainPlaceholder = value => typeof value === 'string' && !value.includes(':') &&
  (consumerPlaceholder(value) || /^(?:(?:the|my|this|current|own)[ _-]+)+(?:agent[ _-]+)?(?:session|thread|agent|caller)(?:[ _-]?id)?$/i.test(value.trim()));
export const invalidConsumerError = () => Object.assign(
  new Error(`${INVALID_CONSUMER}: that consumer is a placeholder or is not a valid name, and no agent session was detected to use instead`),
  { code: INVALID_CONSUMER, fix: ['omit consumer to use the current agent session, or pass a real one: t3:THREAD_ID, subagent:HANDLE, steward or owner-digest; an agent session is written as three words joined by colons: session, then claude, codex or opencode, then its ID'] });
/** The consumer an MCP or CLI caller's explicit choice stands for: undefined when none was given, the explicit name when real,
 *  the detected session when the choice is a placeholder or names another session of the same kind, else a typed refusal. */
// otherSession: false keeps an explicit session name that differs from this process's own. Recovery uses it: the reader
// name there only picks which of the job's stored readers the read counts for, and the bridge records nothing for any
// other name, so a session woken under a different id can still count the read for the session that asked.
export function resolveExplicitConsumer(explicit, env = process.env, { otherSession = 'replace' } = {}) {
  if (explicit === undefined || explicit === null || explicit === '' || plainPlaceholder(explicit)) return undefined;
  const session = typeof explicit === 'string' ? /^session:(claude|codex|opencode):/.exec(explicit) : null;
  if (!isConsumerName(explicit) || consumerPlaceholder(explicit)) {
    const detected = detectedSession(session?.[1], env);
    if (detected) return detected;
    throw invalidConsumerError();
  }
  if (session && otherSession === 'replace') {
    const own = consumerCandidates({ env }).find(name => name.startsWith(`session:${session[1]}:`));
    if (own) return own;
  }
  return explicit;
}

export const CONSUMER_UPDATE_FIX = 'update the Dalan plugin and the dalan command: an older client does not name who takes the result';
export const CONSUMER_FIX = 'name who takes the result: run it from an agent session (Claude Code, Codex or OpenCode), or pass --consumer owner-digest (you read it yourself), --consumer steward (the steward process reads it), or --thread T3_THREAD_ID';

export const consumerRequiredError = () => Object.assign(
  new Error(`${CONSUMER_REQUIRED}: this job names no consumer, so nobody is expected to take its result`),
  { code: CONSUMER_REQUIRED, fix: [CONSUMER_UPDATE_FIX, CONSUMER_FIX] });

export const CONSUMER_CHANGED = 'consumer_changed';
// A retry under an admitted request ID that names a different consumer is changed intent (as a changed action is).
// A retry that omits the consumer keeps the admitted one. A job admitted before consumers were stored reads as unnamed-legacy (the column default, never NULL) and accepts any.
export function assertSameConsumer(admitted, sent) {
  if (admitted != null && admitted !== UNNAMED_LEGACY && sent != null && admitted !== sent)
    throw Object.assign(new Error(`${CONSUMER_CHANGED}: this request ID was admitted with a different consumer; send a new request ID for changed intent`), { code: CONSUMER_CHANGED });
}

// The consumer a request on the wire stores, or a refusal. `version` is the assignment contract version the request uses;
// `legacyOpen` says the running release is before the cutover.
export function admissionConsumer(sent, version, legacyOpen = false) {
  if (sent !== undefined && sent !== null) {
    if (!isConsumerName(sent)) throw Object.assign(new Error(`invalid consumer ${JSON.stringify(String(sent).slice(0, 80))}; expected t3:THREAD_ID, subagent:HANDLE, steward or owner-digest; an agent session is written as three words joined by colons: session, then claude, codex or opencode, then its ID`), { code: 'invalid_consumer' });
    // M-147: a well-formed placeholder (session:claude:current, t3:<thread>) names nobody. The bridge cannot stand in a session for it, so it refuses.
    if (consumerPlaceholder(sent)) throw Object.assign(new Error(`${INVALID_CONSUMER}: consumer ${JSON.stringify(String(sent).slice(0, 80))} is a placeholder, not a real name; nothing was admitted`), { code: INVALID_CONSUMER, fix: invalidConsumerError().fix });
    return sent;
  }
  if (legacyOpen && !(version >= CONSUMER_CONTRACT_VERSION)) return UNNAMED_LEGACY;
  throw consumerRequiredError();
}

// Reachability (release 0.9.83): a job is admitted only when its named consumer can actually take the result in.
// One entry per consumer kind, so a later ruling is a one-line change here plus the matching branch below.
export const READER_REACHABILITY = Object.freeze({
  'owner-digest': 'always', // reads through get/wait, which records a consumption receipt
  steward: 'steward-schedule-on',
  t3: 't3-route-qualified',
  session: 'resume-route-to-same-session-or-caller-waiting',
  subagent: 'continuing-subagent-offer-with-matching-id',
  [UNNAMED_LEGACY]: 'always', // admitted before consumers existed; unchanged
});
export const CONSUMER_UNREACHABLE = 'consumer_unreachable';
// Release R-114 enables T3 admission alongside steward, session and subagent. The bridge supplies live qualification.
// `enforced: true` turns every kind on and `false` every kind off for the test-only bridge override.
export const REACHABILITY_ENFORCED = Object.freeze({ steward: true, session: true, subagent: true, t3: true });
const consumerKind = consumer => consumer.includes(':') ? consumer.slice(0, consumer.indexOf(':')) : consumer;
export const reachabilityEnforcedFor = (consumer, enforced = REACHABILITY_ENFORCED) =>
  enforced === true || (typeof consumer === 'string' && enforced !== null && typeof enforced === 'object' && enforced[consumerKind(consumer)] === true);
const WAIT_FIX = 'wait for the result yourself: submit with --wait so this caller takes it in (a later dalan wait does not make an unreturned job reachable)';
const OWNER_DIGEST_FIX = 'or name --consumer owner-digest and read the result yourself with dalan get / dalan wait';
export const consumerUnreachableError = (consumer, why, specificFix) => Object.assign(
  new Error(`${CONSUMER_UNREACHABLE}: consumer ${consumer} cannot receive this job's result: ${why}\nTo go on: wait for the result (--wait), or name --consumer owner-digest and read it with dalan get.`),
  { code: CONSUMER_UNREACHABLE, fix: [...(specificFix ? [specificFix] : []), WAIT_FIX, OWNER_DIGEST_FIX] });

// The delivery a submit records, as one route string ('none', 't3:THREAD', 'resume:HARNESS:ID'), from either the
// wire string or the parsed delivery the server stores.
const recordedDelivery = delivery => typeof delivery === 'string' ? delivery
  : delivery?.mode === 'resume' ? `resume:${delivery.address ?? `${delivery.harness}:${delivery.sessionId}`}`
  : delivery?.mode === 't3' ? `t3:${delivery.threadId}`
  : delivery?.mode ?? 'none';

// Refuse a newly admitted consumer with no way to receive or read the result. The caller supplies what only it
// knows: the recorded delivery, whether the caller waits, the continuing-subagent id on the offer, whether the
// steward schedule is on for this bridge, and whether the T3 route is qualified on this bridge. A null consumer
// (a retry that omits it and keeps the admitted one) is not re-checked. `nativeFollowed` is a submit sealed native_followed:
// the caller's own Claude host follows the job in that session (the clients set it only for the session they run in), so the
// session takes the result in as a waiting caller does.
export function assertConsumerReachable(consumer, { delivery = 'none', callerWaiting = false, nativeFollowed = false, subagentId = undefined, stewardEnabled = false, t3RouteQualified = false, enforced = REACHABILITY_ENFORCED } = {}) {
  if (consumer == null || consumer === UNNAMED_LEGACY || consumer === 'owner-digest' || !reachabilityEnforcedFor(consumer, enforced)) return consumer;
  if (consumer === 'steward') {
    if (READER_REACHABILITY.steward === 'steward-schedule-on' && !stewardEnabled)
      throw consumerUnreachableError(consumer, 'the steward schedule is off for this bridge, so no steward pass will read it',
        'turn the steward schedule on for this bridge (dalan steward on), then submit again');
    return consumer;
  }
  if (consumer.startsWith('t3:')) {
    if (READER_REACHABILITY.t3 === 't3-route-qualified' && !t3RouteQualified)
      throw consumerUnreachableError(consumer, 'the T3 route is not qualified on this bridge, so the result cannot be delivered to that thread',
        'requalify the T3 route for this release: run its live route wave (scripts/live-trial/route-wave.mjs), ship the route-wave qualification receipts in the release records, then submit again');
    return consumer;
  }
  if (consumer.startsWith('session:')) {
    const [, harness, ...rest] = consumer.split(':');
    const route = `resume:${harness}:${rest.join(':')}`;
    if (callerWaiting !== true && nativeFollowed !== true && recordedDelivery(delivery) !== route)
      throw consumerUnreachableError(consumer, `this submit records no return route to that session (delivery is ${recordedDelivery(delivery)}, not ${route}) and the caller is not waiting`,
        `record a return route to that same session (delivery ${route}), if that session can be resumed`);
    return consumer;
  }
  if (consumer.startsWith('subagent:')) {
    const handle = consumer.slice('subagent:'.length);
    if (subagentId !== handle)
      throw consumerUnreachableError(consumer, 'it is not the continuing subagent on this offer, so nothing will recover or wait for the result under that handle',
        'submit it as that subagent\'s continuing work offer, with its matching subagent_id');
    return consumer;
  }
  return consumer;
}


// What the named consumer will do with the result, in plain text (v3 line 264: admit a concrete requested task with a consumer
// and action). The length is a default chosen where v3 is silent: one or two sentences, never a brief.
export const ACTION_MAX_CHARS = 280;
export const OFFER_ACTION = 'The agent that asked takes the result in.';
export const ACTION_REQUIRED = 'action_required';
export const ACTION_FIX = 'say what the consumer will do with the result: pass --action TEXT, or `action` in the tool call';
export const actionRequiredError = () => Object.assign(
  new Error(`${ACTION_REQUIRED}: this job says nothing about what will be done with its result`),
  { code: ACTION_REQUIRED, fix: [ACTION_FIX] });

// The action a request on the wire stores (trimmed text, or null for contract version 1 when none is sent), or a refusal.
// v3 Amendment 5: action is required on contract v2; contract v1 stores null.
export function admissionAction(sent, version) {
  if (sent !== undefined && sent !== null) {
    const text = typeof sent === 'string' ? sent.trim() : '';
    // eslint-disable-next-line no-control-regex
    if (!text || [...text].length > ACTION_MAX_CHARS || /[\u0000-\u001f\u007f-\u009f]/.test(text)) {
      throw Object.assign(new Error(`invalid action: send 1 to ${ACTION_MAX_CHARS} characters of plain text with no control characters`), { code: 'invalid_action', fix: [ACTION_FIX] });
    }
    return text;
  }
  if (!(version >= CONSUMER_CONTRACT_VERSION)) return null;
  throw actionRequiredError();
}
