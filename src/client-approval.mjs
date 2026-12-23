// What the owner sees, and what is recorded, when a client asks to connect. Everything the client supplied (name, client ID,
// redirect) is shown as untrusted text: no control, format or separator characters, bounded length, and always labelled.
// Nothing here makes a trust decision. The name never selects a grant; only the owner's approval of one code does.
import { untrusted } from './as-files.mjs';
import { validateRedirectUri } from './redirect-policy.mjs';
import { displayFor } from './client-convenience.mjs';
import { canonicalScopes } from './scopes.mjs';

const OWNER_ID = 'owner';

// A display model from one pairing. `resource` must already be the shortened form that hides the secret path.
export function describeClient({ name, clientId, redirectUri, worker, issuer, resource, scopes, code }) {
  const policy = validateRedirectUri(redirectUri);
  // Display only: a curated label for an exact, already validated HTTPS origin. It never feeds an approval decision.
  const known = policy.ok ? displayFor(policy.uri) : null;
  return {
    code,
    worker: untrusted(worker, 64),
    client_name: untrusted(name, 80),
    client_name_untrusted: true,
    client_id: untrusted(clientId, 128),
    redirect_uri: policy.ok ? policy.uri : untrusted(redirectUri, 512),
    redirect_host: policy.ok ? policy.host : null,
    redirect_origin: policy.ok ? policy.origin : null,
    redirect_kind: policy.ok ? policy.kind : null,
    redirect_punycode: policy.ok ? policy.punycode : false,
    known_client: known ? untrusted(known.name, 80) : null,
    issuer: untrusted(issuer, 256),
    resource: untrusted(resource, 256),
    scopes: [...scopes].map(scope => untrusted(scope, 64)),
  };
}

// Plain-text lines for the browser page (the caller escapes them for HTML).
export function approvalFacts(view) {
  return [
    ['Client name (set by the app, not verified)', view.client_name || '(none)'],
    ...(view.known_client ? [['Known client (matched by redirect origin; a label only, not proof)', view.known_client]] : []),
    ['Redirect host', view.redirect_host ?? '(invalid)'],
    ['Full redirect', view.redirect_uri],
    ['Client ID', view.client_id],
    ['Worker', view.worker],
    ['Issuer', view.issuer],
    ['Resource', view.resource],
    ['Scopes', view.scopes.join(' ')],
    ...(view.redirect_punycode ? [['Note', 'The host contains punycode (xn--). It may look like another name when decoded.']] : []),
  ];
}

// Built-in handler kinds that serve the worker's own job and widen nothing. A kind named nowhere here is another tool.
const OWN_JOB_KINDS = new Set(['worker_question', 'worker_refusal', 'bounded_archive_read', 'scoped_input_artifact', 'lent_follow', 'lent_files', 'lent_cancel']);
const TOOL_LISTS = { command: 'commandTools', owner_read_only_declaration: 'commandTools', snapshot_read: 'fileTools', t3_post: 'postTools' };

// What a worker holds now beyond its jobs and allowed repositories, from the grants that have not expired.
export function approvalAccess({ worker, grants, kindOf, push, t3, t3ReadTools, t3ReadToolsOff, nowMs }) {
  const access = { push, commandTools: [], fileTools: [], postTools: [], otherTools: [], t3Read: false, t3Send: false };
  for (const grant of grants) {
    if (grant.worker !== worker || (grant.expires_at && !(Date.parse(grant.expires_at) > nowMs))) continue;
    const kind = kindOf(grant.tool);
    if (OWN_JOB_KINDS.has(kind)) continue;
    if (kind !== 't3_control') {
      const list = access[TOOL_LISTS[kind] ?? 'otherTools'];
      if (!list.includes(grant.tool)) list.push(grant.tool);
    } else if (!t3) continue;
    else if (!t3ReadTools.has(grant.tool)) access.t3Send = true;
    // A thread scope that names no thread reads nothing. The owner can turn list and read off; wait stays.
    else if (grant.scope?.threads?.length !== 0 && (grant.tool === 't3_thread_wait' || !t3ReadToolsOff)) access.t3Read = true;
  }
  return access;
}

// The first lines of an approval: who asks, what it can read from now on, what it cannot do, how long that lasts and how to
// undo it. `access` is what this worker holds now beyond its jobs; null means it could not be read. `names: false` gives
// counts in place of repository and tool names, for the browser page, which anyone with the connector URL can open.
export function approvalSummary({ view, worker, scopes, repos, access, signInSeconds, replaces = false, names = true, ending = null }) {
  const held = canonicalScopes(scopes), work = held.has('dalan.work'), read = work || held.has('dalan.read');
  const said = JSON.stringify(view.client_name), native = view.redirect_kind === 'loopback';
  const who = view.known_client
    ? `${view.known_client} (${view.redirect_host}, checked by its address) wants to be your worker "${worker}".`
    : `The person at that browser wants to be your worker "${worker}". Not checked: the app calls itself ${said}${native ? ' (a program on their computer)' : ` at ${view.redirect_host}`}.`;
  const list = items => names ? items.join(', ') : String(items.length);
  const reach = !Array.isArray(repos) ? 'could not be read' : !repos.length ? 'none yet' : `now: ${list(repos)}`;
  const push = work && access?.push;
  const command = work ? access?.commandTools ?? [] : [], post = work ? access?.postTools ?? [] : [], other = work ? access?.otherTools ?? [] : [];
  const files = read ? access?.fileTools ?? [] : [], send = work && access?.t3Send;
  const noTool = !!access && !push && !send && !command.length && !post.length && !other.length;
  const days = seconds => `${Math.round(seconds / 86400)} days`;
  return [
    who,
    ...(view.redirect_punycode ? ['WARNING: the address contains punycode (xn--). It may look like another name when decoded.'] : []),
    read ? `Now it can read: every job sent to ${worker}, and the repositories you allow for it (${reach}).` : 'It did not ask to read your jobs.',
    `That content goes to its provider.${noTool ? ' Through Dalan it has no tool to send, approve or publish a job.' : ''}`,
    ...(push ? ['It may also push its own branch and open a draft pull request under its own access, for a job that asks for this, in a repository you allow.'] : []),
    ...(command.length ? [`It can also run commands with tools you granted it: ${list(command)}.`] : []),
    ...(files.length ? [`It can also read files with tools you granted it: ${list(files)}.`] : []),
    ...(post.length ? [`It can also post messages into a T3 thread of yours with tools you granted it: ${list(post)}.`] : []),
    ...(other.length ? [`It can also use other tools you granted it: ${list(other)}.`] : []),
    ...(read && access?.t3Read ? ['It can also read the T3 thread that a job of its reports to, while it holds that job.'] : []),
    ...(send ? ['It also has your approval to send one exact message to one of your T3 threads.'] : []),
    ...(access ? [] : ['Dalan could not read what else this worker was granted. Check dalan tool list before you approve.']),
    ...(replaces ? [`It replaces the current connection of ${worker}, and gets its queued and future jobs.`] : []),
    ...(ending ?? [`It must sign in again after ${days(signInSeconds.grant)}, or after ${days(signInSeconds.refresh)} without use.`, `Undo: dalan connect revoke ${worker}`]),
  ];
}

// The same lines for one waiting sign-in as the bridge reports it: `approval` holds the live facts. A trial passes its own
// `ending` (how long it lasts and how to undo it).
export function pendingSummary(pairing, { ending = null } = {}) {
  const view = describeClient({ name: pairing.client_name, clientId: pairing.client_id, redirectUri: pairing.redirect_uri, worker: pairing.worker, issuer: '', resource: '', scopes: [] });
  const { repos, access, replaces, sign_in_seconds: signInSeconds } = pairing.approval;
  return approvalSummary({ view, worker: pairing.worker, scopes: pairing.scopes, repos, access, replaces, signInSeconds, ending });
}

// The record of one approval. The origin groups review and revocation only; it grants nothing to another client, path or port.
export function approvalRecord({ worker, issuer, resource, clientId, redirectUri, scopes, approvedAt, connectionId }) {
  const policy = validateRedirectUri(redirectUri);
  return {
    ownerId: OWNER_ID, worker, issuer, resource, clientId,
    redirectOrigin: policy.ok ? policy.origin : null, redirectUri, scopes: [...scopes],
    approvedAt: new Date(approvedAt).toISOString(), connectionId,
  };
}
