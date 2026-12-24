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
    ['Client name (set by the app, not verified)', shownName(view.client_name) || '(none)'],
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

// Whether any of that reaches further than the files Dalan hands out for a job.
export const reachesBeyondJobs = access => access.push || access.t3Read || access.t3Send ||
  [access.commandTools, access.fileTools, access.postTools, access.otherTools].some(list => list.length > 0);

// An app picks its own name. Shown, it may not pass for a line or a word of Dalan's: no invisible or blank characters, nothing
// that looks like the closing quote, and short. Only what is shown changes.
export function shownName(name) {
  // Unicode has no property for "shows nothing": default-ignorables, and the blank signs that are not among them (braille,
  // Egyptian hieroglyph blanks, the musical null notehead, the Khitan filler).
  const text = String(name ?? '').replace(/[\p{Default_Ignorable_Code_Point}\u2800\u{13441}\u{13442}\u{16FE4}\u{1D159}]+/gu, '')
    .replace(/["'`´«»‹›ʹʺˮ˝˶״׳‘’‚‛“”„‟′″‴‵‶‷⁗❛❜❝❞❮❯⹂〃〝〞〟＂＇🙶🙷🙸]+/gu, "'")
    .replace(/[\p{C}\p{Z}]+/gu, ' ').trim();
  const characters = [...text];
  return characters.length > 40 ? `${characters.slice(0, 39).join('').trimEnd()}…` : text;
}

// A host with its port, when that is not the usual one. A very long one is cut in the middle: its end says whose it is.
function shownAddress(view) {
  let host = view.redirect_host;
  try { host = new URL(view.redirect_uri).host; } catch { /* an address that did not pass the policy */ }
  return host?.length > 60 ? `${host.slice(0, 19)}…${host.slice(-40)}` : host;
}

// Who asks. Also all that the browser page says about the sign-in: anyone with the connector URL can open that page.
export function approvalWho(view, worker) {
  const native = view.redirect_kind === 'loopback';
  return [
    view.known_client
      ? `${view.known_client} (${shownAddress(view)}, checked by its address, not whose account it is) wants to be your worker "${worker}".`
      : `${native ? 'A program on a computer' : 'The person at that browser'} wants to be your worker "${worker}". Not checked: the app calls itself ${JSON.stringify(shownName(view.client_name))}${native ? '' : ` at ${shownAddress(view)}`}.`,
    ...(view.redirect_punycode ? ['WARNING: the address contains punycode (xn--). It may look like another name when decoded.'] : []),
  ];
}

// The one check that tells the owner's own sign-in from a stranger's.
export const approveIfShown = code => `Code ${code}. Approve only if you see this code on the page you opened or in the terminal where you started "dalan worker run", or your teammate read it to you.`;

// The first lines of an approval: who asks, what it can read from now on, what it cannot do, how long that lasts and how to
// undo it. `access` is what this worker holds now beyond its jobs; null means it could not be read. `command` is how to run
// this CLI on this bridge home.
export function approvalSummary({ view, worker, scopes, repos, access, signInSeconds, replaces = false, command: dalan = 'dalan', ending = null }) {
  const held = canonicalScopes(scopes), work = held.has('dalan.work'), read = work || held.has('dalan.read');
  const list = items => items.join(', ');
  const reach = !Array.isArray(repos) ? 'could not be read' : !repos.length ? 'none yet' : `now: ${list(repos)}`;
  const push = work && access?.push;
  const command = work ? access?.commandTools ?? [] : [], post = work ? access?.postTools ?? [] : [], other = work ? access?.otherTools ?? [] : [];
  const files = read ? access?.fileTools ?? [] : [], send = work && access?.t3Send;
  const noTool = !!access && !push && !send && !command.length && !post.length && !other.length;
  const limits = [...(read ? ['That content goes to its provider.'] : []), ...(noTool ? ['Through Dalan it has no tool to send, approve or publish a job.'] : [])];
  return [
    ...approvalWho(view, worker),
    // Repositories come with a claimed job, so only a sign-in that can do work reaches them.
    !read ? 'It did not ask to read your jobs.' : `Now it can read: every job sent to ${worker}${work ? `, and the repositories you allow for it (${reach})` : ''}.`,
    ...(limits.length ? [limits.join(' ')] : []),
    ...(push ? ['It may also push its own branch and open a draft pull request under its own access, for a job that asks for this, in a repository you allow.'] : []),
    ...(command.length ? [`It can also run commands with tools you granted it: ${list(command)}.`] : []),
    ...(files.length ? [`It can also read files with tools you granted it: ${list(files)}.`] : []),
    ...(post.length ? [`It can also post messages into a T3 thread of yours with tools you granted it: ${list(post)}.`] : []),
    ...(other.length ? [`It can also use other tools you granted it: ${list(other)}.`] : []),
    ...(read && access?.t3Read ? ['It can also read the T3 thread that a job of its reports to, while it holds that job.'] : []),
    ...(send ? ['It also has your approval to send one exact message to one of your T3 threads.'] : []),
    ...(access ? [] : [`Dalan could not read what else this worker was granted. Check ${dalan} tool list before you approve.`]),
    ...(replaces ? [`It replaces the current connection of ${worker}${read ? ', and gets its queued and future jobs' : ''}.`] : []),
    ...(ending ?? signInEnding(worker, signInSeconds, dalan)),
  ];
}

const days = seconds => `${Math.round(seconds / 86400)} days`;
// How long a sign-in lasts, and how to undo it.
export function signInEnding(worker, signInSeconds, dalan) {
  return [`Its sign-in lasts at most ${days(signInSeconds.grant)}, and at most ${days(signInSeconds.refresh)} without use.`, `Undo: ${dalan} connect revoke ${worker}`];
}

// The same lines for one waiting sign-in as the bridge reports it: `approval` holds the live facts. A trial passes its own
// `ending` (how long it lasts and how to undo it). A bridge from before these facts gets the one general line.
export function pendingSummary(pairing, { command = 'dalan', ending = null } = {}) {
  if (!pairing.approval) return [`After you approve, this client can read every job sent to ${pairing.worker}.`];
  const view = describeClient({ name: pairing.client_name, clientId: pairing.client_id, redirectUri: pairing.redirect_uri, worker: pairing.worker, issuer: '', resource: '', scopes: [] });
  const { repos, access, replaces, sign_in_seconds: signInSeconds } = pairing.approval;
  return approvalSummary({ view, worker: pairing.worker, scopes: pairing.scopes, repos, access, replaces, signInSeconds, command, ending });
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

// The plain line after `dalan worker allow NAME OWNER/REPO`. The host is shown only for a sign-in
// of this worker that still holds a usable token, whose client address (its redirect) passes the checked-address policy
// as HTTPS; a loopback, revoked, other worker's, or unchecked address names no provider.
export function workerAllowNotice(name, repo, connections) {
  let host = null;
  for (const connection of Array.isArray(connections) ? connections : []) {
    if (connection?.worker !== name || connection.revoked_at || connection.signed_in !== true) continue;
    const policy = validateRedirectUri(connection.redirect_uri);
    if (policy.ok && policy.kind === 'https') { host = policy.host; break; }
  }
  return `From now on, ${name} can read ${repo}. Its content goes to ${host ? `its provider (${host})` : 'whoever runs that worker'}. Undo: dalan worker deny ${name} ${repo}`;
}
