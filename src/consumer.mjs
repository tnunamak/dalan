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
const namePattern = new RegExp(`^(?:session:(?:claude|codex):${tail}|subagent:${tail}|t3:[A-Za-z0-9._:%-]{1,1024}|steward|owner-digest)$`);

// DD5: a read-only answer its named consumer took in is accepted by rule (a decisions row with actor kind policy). That is
// taking in, not use: every display of a job's decision shows it as this value, and no person-or-agent count includes it.
export const ACCEPTED_BY_POLICY = 'accepted_by_policy';
export const shownDecision = row => !row ? null : row.decision === 'accepted' && row.actor_kind === 'policy' ? ACCEPTED_BY_POLICY : row.decision;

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

export const CONSUMER_UPDATE_FIX = 'update the Dalan plugin and the dalan command: an older client does not name who takes the result';
export const CONSUMER_FIX = 'name who takes the result: run it from an agent session (Claude Code or Codex), or pass --consumer owner-digest (you read it yourself), --consumer steward (the steward process reads it), or --thread T3_THREAD_ID';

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
    if (!isConsumerName(sent)) throw Object.assign(new Error(`invalid consumer ${JSON.stringify(String(sent).slice(0, 80))}; expected session:claude:ID, session:codex:ID, subagent:HANDLE, t3:THREAD, steward or owner-digest`), { code: 'invalid_consumer' });
    return sent;
  }
  if (legacyOpen && !(version >= CONSUMER_CONTRACT_VERSION)) return UNNAMED_LEGACY;
  throw consumerRequiredError();
}


// What the named consumer will do with the result, in plain text (v3 line 264: admit a concrete requested task with a consumer
// and action). The length is a default chosen where v3 is silent: one or two sentences, never a brief.
export const ACTION_MAX_CHARS = 280;
export const ACTION_REQUIRED = 'action_required';
export const ACTION_FIX = 'say what the consumer will do with the result: pass --action TEXT, or `action` in the tool call';
export const actionRequiredError = () => Object.assign(
  new Error(`${ACTION_REQUIRED}: this job says nothing about what will be done with its result`),
  { code: ACTION_REQUIRED, fix: [ACTION_FIX] });

// The action a request on the wire stores (trimmed text, or null for contract version 1 when none is sent), or a refusal.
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
