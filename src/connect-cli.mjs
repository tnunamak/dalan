import { defaultPath } from './paths.mjs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { assertPrivateDir, isLoopbackCallback, untrusted, writeAtomic } from './as-files.mjs';
import { normalizeCode, PAIRING_MINUTES, isCodeLength } from './as-files.mjs';
import { refusalText } from './requester-advice.mjs';
import { humanSeam, requireHuman } from './human-confirmation.mjs';
import { approveIfShown, pendingSummary, shownName } from './client-approval.mjs';
import { callerHome, readDefaultHome } from './default-home.mjs';
import { cliCommand, NPM_INSTALL_DALAN, NPX_DALAN, onlyThroughNpx, serviceInstallCommand } from './cli-name.mjs';
import { COMMANDS } from './cli-help.mjs';
import { isTrialHome, pickupAppFor, pickupLines } from './worker-prompt.mjs';
import { validWorkerName } from './workers.mjs';
const WAKE_POLL_SECONDS = 60;

// `dalan connect ...`: the owner's side of the built-in authorization server. Every call goes through the owner Unix
// socket with the operator key; none of it exists on the public listener.
const USAGE = 'usage: dalan connect --worker NAME [--replace] [--json] | agents [on|off] | add-client --redirect-uri URI [--name NAME] [--json] | clients [--json] | remove-client CLIENT_ID | start --worker NAME [--minutes N] [--mode push|poll|manual] | stop | reset | pending | approve CODE --worker NAME [--plan-digest DIGEST] [--confirm-redirect URI] [--replace] [--preview] [--json] | complete URL --worker NAME [--replace] [--json] | list | revoke NAME | allow-callback PATTERN | signal-token [--worker NAME] [--rotate] [--json] (pending, approve and complete take --verbose: all IDs)';

// Terminal-safe text: vendor-supplied strings never reach the terminal as raw bytes.
const q = value => JSON.stringify(String(value ?? '').replace(/[\p{C}\p{Z}]+/gu, ' ').trim());

// Two sign-ins wait at once when an app tried again, or when somebody else has the connector URL. Names, hosts and age cannot tell which.
const severalWaiting = command => `More than one sign-in is waiting. Approve only the code that your own browser page or "dalan worker run" terminal, or your teammate's, shows, even if it is not the newest. Your app may have started again by itself, or someone else has the connector URL: if you cannot tell which code is yours, approve none and run ${command} connect stop.`;

// The command to print. When a bare `dalan` would act on another bridge home (a trial home, say), it names this one, and runs
// this CLI the way a trial prints it: an undo or a next step pasted elsewhere must not reach the owner's own bridge.
// A person who has Dalan through npx only gets the npx form, because their shell finds no `dalan`.
export function dalanCommand(env = process.env, argv1 = process.argv[1]) {
  const plain = onlyThroughNpx(argv1, env) ? NPX_DALAN : 'dalan';
  if (!env.DALAN_HOME) return plain;
  const own = { ...env, HOME: callerHome(env) };
  const home = path.resolve(env.DALAN_HOME);
  return home === path.resolve(readDefaultHome(own) ?? own.HOME ?? os.homedir()) ? plain : `DALAN_HOME='${home.replaceAll("'", "'\\''")}' ${cliCommand(argv1, env)}`;
}

// Fixed advice names its commands as `dalan ...`. For a person who has Dalan through npx only, the same advice with commands that
// they can run. `dalan service` is about the installed service, and help is about no home, so these never name a trial's. An
// npx copy refuses to install a service, so that advice installs Dalan first, unless the text says so already. Only for text that Dalan wrote:
// what stands in single quotes, such as a folder or a word that the user typed, stays as it is.
const commandNames = new Set(COMMANDS.map(command => command.name)), homeless = new Set(['service', 'help', '--version', '<command>']);
export function ownCommands(text, env = process.env, argv1 = process.argv[1]) {
  if (typeof text !== 'string' || !onlyThroughNpx(argv1, env)) return text;
  const command = dalanCommand(env, argv1);
  const install = text.includes(NPM_INSTALL_DALAN) ? 'dalan service install' : serviceInstallCommand(NPX_DALAN);
  return text.replace(/(?<!\w)'(?:[^'\n]|'\\'')*'|(?<![\w@/.-])dalan service install(?![\w|-])|(?<![\w@/.-])dalan (?=([a-z][a-z-]*|--version|<command>)(?![\w-]))/g,
    (all, word) => all === 'dalan service install' ? install : homeless.has(word) ? `${NPX_DALAN} ` : commandNames.has(word) ? `${command} ` : all);
}

// Each waiting sign-in starts with what approval means (from the bridge's `approval` facts). The IDs follow with --verbose,
// and always for a bridge that sends no facts.
export function formatPending(result, { verbose = false, command = dalanCommand() } = {}) {
  if (!result.window) return `No pairing window is open. Run: ${command} connect start --worker NAME`;
  const open = `Pairing window open for worker ${result.window.worker} until ${result.window.expires_at}`;
  const noRoom = result.window.full ? `\nThe window is full, so a new sign-in is refused. To drop the waiting ones and make room: ${command} connect reset` : '';
  if (result.window.address && !result.pending.length) return `${open}\nAddress ${result.window.address}\n${result.waiting ? `${result.waiting} waiting. Anybody can find this address, so they are not listed.` : 'No sign-in is waiting.'} To see yours, use the code on your page: ${command} connect approve CODE --worker ${result.window.worker}${noRoom}`;
  if (!result.pending.length) return `${open}\nNo pending connections.${noRoom}`;
  const lines = [];
  for (const p of result.pending) {
    const full = verbose || !p.approval;
    if (lines.length) lines.push('');
    lines.push(...pendingSummary(p, { command }), approveIfShown(p.code));
    // The typed confirmation asks for the start of this digest, so it stays on the short screen.
    if (!full && p.plan_digest_short) lines.push(`Plan digest ${p.plan_digest_short}. Approval is refused if the facts behind it change.`);
    if (full) lines.push(`code        ${p.code}`, `worker      ${p.worker}`, `client_id   ${q(p.client_id)}`, `client_name [untrusted, set by the app] ${q(shownName(p.client_name))}`,
      `redirect    ${q(p.redirect_uri)}`, ...(p.redirect_host ? [`host        ${q(p.redirect_host)} (the redirect host; the app name above proves nothing)`] : []), ...(p.known_client ? [`known       ${q(p.known_client)} (label from the redirect origin only; it proves nothing)`] : []), ...(p.redirect_punycode ? ['WARNING     the host contains punycode (xn--); it may look like another name when decoded'] : []), `resource    ${q(p.resource)}`, `scopes      ${p.scopes.map(q).join(' ')}`, `age         ${p.age_seconds}s (expires in ${p.expires_in_seconds}s)`,
      ...(p.plan_digest_short ? [`plan        ${p.plan_digest_short} (digest of the facts below; approval is refused if any of them change)`, `plan facts  worker ${q(p.plan_facts.worker)}, client_id ${q(p.plan_facts.client_id)}, redirect origin ${q(p.plan_facts.redirect_origin)}, scopes ${q(p.plan_facts.scopes)}`, `            window ${q(p.plan_facts.window_id)} until ${p.plan_facts.window_expires_at}, worker generation ${p.plan_facts.worker_generation}, repositories ${p.plan_facts.repos.length ? p.plan_facts.repos.map(q).join(' ') : '(none)'}`, ...(p.plan_facts.replaces_connection ? [`REPLACES    connection ${q(p.plan_facts.replaces_connection)} of worker ${p.worker}: approving (with --replace) ends it and moves its queued and future jobs to this client`] : [])] : []));
    if (p.native) lines.push('WARNING     native client, identity not verified: host and name prove nothing. The person who asks reads this code from their own page or terminal and you compare it over a trusted channel', '            redirect confirmation is a typo check only; it is not identity proof', `APPROVE     ${command} connect approve ${p.code} --worker ${p.worker} --confirm-redirect ${/^[A-Za-z0-9:/._~%?&=+[\]-]+$/.test(p.redirect_uri) ? `'${p.redirect_uri}'` : 'URI'}`, '            approves this code only; other pending codes are unaffected');
    else if (p.approval) lines.push(`APPROVE     ${command} connect approve ${p.code} --worker ${p.worker}`);
    // Ending a sign-in is a second decision, so the command to paste does not already make it.
    if ((p.native || p.approval) && p.plan_facts?.replaces_connection) lines.push('            add --replace to end the current sign-in');
  }
  if (result.pending.length > 1) lines.push('', severalWaiting(command));
  lines.push('', `${verbose ? open : `${open} (--verbose: all IDs)`}${noRoom}`);
  return lines.join('\n');
}

export function formatClients(result) {
  if (!result.clients.length) return 'No OAuth clients are registered.';
  return result.clients.map(client => [
    `client_id   ${q(client.client_id)}`, `type        ${client.type}`, `client_name [untrusted] ${q(client.client_name)}`,
    `redirect_uris ${client.redirect_uris.map(q).join(' ')}`, `created_at  ${client.created_at}`,
  ].join('\n')).join('\n\n');
}

const fingerprint = value => createHash('sha256').update(value).digest('base64url');
const redirectStatus = status => [301, 302, 303, 307, 308].includes(status);
const authorityEndpoint = url => url.origin + url.pathname;

// A short-lived, one-issuer in-memory cookie jar. No cookie or operator header is
// sent with the final local callback. No redirect is followed by the HTTP client.
function interactionBrowser(issuer, signal) {
  const jar = new Map();
  return async function get(url, phaseSignal = signal) {
    if (url.origin !== issuer.origin || url.username || url.password || url.hash) throw new Error('Bridge sent an unexpected authorization redirect.');
    const now = Date.now();
    const headers = {};
    const cookies = [...jar.values()].filter(c => c.expires > now && (!c.secure || url.protocol === 'https:')
      && (url.pathname === c.path || url.pathname.startsWith(c.path.endsWith('/') ? c.path : c.path + '/')));
    if (cookies.length) headers.cookie = cookies.sort((a, b) => b.path.length - a.path.length).map(c => c.part).join('; ');
    let response;
    try { response = await fetch(url, { headers, signal: phaseSignal, redirect: 'manual' }); }
    catch { throw new Error('Could not load the bridge authorization page.'); }
    const cookieHeaders = response.headers.getSetCookie();
    for (const line of cookieHeaders) {
      const [part, ...attrs] = line.split(';').map(s => s.trim());
      const name = part.slice(0, part.indexOf('='));
      if (!name || !/^[A-Za-z0-9_.-]+$/.test(name) || /[\r\n]/.test(part)) continue;
      const options = new Map(attrs.map(attr => {
        const i = attr.indexOf('=');
        return i < 0 ? [attr.toLowerCase(), true] : [attr.slice(0, i).toLowerCase(), attr.slice(i + 1)];
      }));
      // The authorization server's interaction cookies are host-only.
      if (options.has('domain')) continue;
      const candidate = options.get('path');
      const cookiePath = typeof candidate === 'string' && candidate.startsWith('/') ? candidate : (url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/');
      const maxAge = options.has('max-age') ? Number(options.get('max-age')) : NaN;
      const expiresAt = options.has('expires') ? Date.parse(options.get('expires')) : NaN;
      const expires = Number.isFinite(maxAge) ? now + maxAge * 1000 : Number.isFinite(expiresAt) ? expiresAt : Infinity;
      const key = name + '\0' + cookiePath;
      if (expires <= now) jar.delete(key);
      else jar.set(key, { part, path: cookiePath, secure: options.has('secure'), expires });
    }
    const location = response.headers.get('location');
    if (response.body) await response.body.cancel().catch(() => {});
    return { status: response.status, location };
  };
}

function nextUrl(response, base) {
  if (!redirectStatus(response.status) || !response.location) return null;
  try {
    const url = new URL(response.location, base);
    return !url.username && !url.password && !url.hash ? url : null;
  } catch { return null; }
}

function isLocalRedirect(raw) {
  if (typeof raw !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|\?|$)/i.test(raw)) return false;
  try { return isLoopbackCallback(new URL(raw)); } catch { return false; }
}

function sameLocalCallback(given, expected, original, issuer) {
  // The callback carries code/state/iss, so check the loopback form without its query; the rest must match the approved redirect.
  if (!given || given.username || given.password || given.hash || !isLocalRedirect(given.origin + given.pathname)
      || given.origin !== expected.origin || given.pathname !== expected.pathname) return false;
  if (given.searchParams.getAll('code').length !== 1 || !given.searchParams.get('code')
      || given.searchParams.has('error') || given.searchParams.getAll('state').length > 1
      || given.searchParams.get('state') !== original.searchParams.get('state')
      || (given.searchParams.has('iss') && (given.searchParams.getAll('iss').length !== 1 || given.searchParams.get('iss') !== issuer.href))) return false;
  const params = new URLSearchParams(given.searchParams);
  for (const key of ['code', 'state', 'iss', 'session_state']) params.delete(key);
  return params.toString() === expected.searchParams.toString();
}

function sendLocalCallback(url, signal) {
  // No proxy, cookie, referrer or redirect handling. localhost is resolved only
  // against literal loopback addresses, regardless of machine DNS configuration.
  const loopbacks = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { agent: false, signal, autoSelectFamily: true,
      lookup(_host, options, done) { if (options.all) done(null, loopbacks); else done(null, loopbacks[0].address, 4); },
    }, response => {
      const ok = response.statusCode >= 200 && response.statusCode < 400;
      response.destroy();
      if (ok) resolve();
      else reject(new Error('The local client did not accept the callback after approval.'));
    });
    req.on('error', () => reject(new Error('Could not deliver the callback to the local client after approval.')));
    req.end();
  });
}

// The typed characters are bound to the plan digest, which covers no grant. So after the answer the stated facts are read
// again; when they differ, the new screen is shown and asked. A changed plan is left to the bridge, which refuses it.
async function confirmAsShown(view, pairing, read, ask) {
  for (let changed = false; ; changed = true) {
    await ask(view, pairing, changed ? ['What this worker may do changed while you were reading. Nothing is approved yet: read it again.'] : []);
    const again = await read();
    const now = again.pending.find(item => item.code === pairing.code);
    if (!now || now.plan_digest !== pairing.plan_digest || JSON.stringify(now.approval) === JSON.stringify(pairing.approval)) return { view, pairing };
    view = again; pairing = now;
  }
}

async function completeLocalConnection(input, worker, replace, request, headers, outerSignal, human = humanSeam, verbose = false) {
  let auth;
  try { auth = new URL(input); } catch { throw new Error('Use this bridge’s exact authorization endpoint URL.'); }
  if (!['http:', 'https:'].includes(auth.protocol) || auth.username || auth.password || auth.hash) throw new Error('Use this bridge’s exact authorization endpoint URL.');
  const owner = async (route, method, body) => {
    try { return await request(route, method, body, headers()); }
    catch { throw new Error('The bridge owner operation was refused. Check the local operator key and pairing window; use --replace only to replace a connection you own.'); }
  };
  const pending = () => owner('/connect/pending', 'GET', null);
  const view = await pending();
  if (view.authorization_endpoint_fingerprint !== fingerprint(authorityEndpoint(auth))) throw new Error('Use this bridge’s exact authorization endpoint URL.');
  if (view.window?.worker !== worker) throw new Error('No pairing window is open for that worker.');
  const redirects = auth.searchParams.getAll('redirect_uri');
  if (redirects.length !== 1 || !isLocalRedirect(redirects[0])) throw new Error('A canonical loopback callback is required.');
  const issuer = new URL(auth.pathname.slice(0, -'/auth'.length), auth.origin);
  const phaseSignal = () => {
    const budget = AbortSignal.timeout(10000);
    return outerSignal ? AbortSignal.any([outerSignal, budget]) : budget;
  };
  const signal = phaseSignal();
  const get = interactionBrowser(issuer, signal);
  const interaction = nextUrl(await get(auth), auth);
  const interactionPrefix = issuer.pathname + '/interaction/';
  if (!interaction || interaction.origin !== issuer.origin || interaction.search || !interaction.pathname.startsWith(interactionPrefix)
      || !/^[A-Za-z0-9_-]{10,64}$/.test(interaction.pathname.slice(interactionPrefix.length))) {
    throw new Error('The bridge did not start an authorization interaction.');
  }
  if ((await get(interaction)).status !== 200) throw new Error('The bridge did not open a pending pairing.');
  const current = await pending();
  if (current.window?.worker !== worker) throw new Error('No pairing window is open for that worker.');
  const uid = interaction.pathname.slice(interactionPrefix.length);
  const matches = current.pending.filter(p => p.interaction_fingerprint === fingerprint(uid));
  let pairing = matches[0];
  if (matches.length !== 1 || pairing.worker !== worker || !pairing.native || pairing.redirect_uri !== redirects[0]) {
    throw new Error('Could not verify the exact loopback pairing for this authorization request.');
  }
  if (!pairing.plan_digest) throw new Error(`The bridge could not compute the plan digest for this pairing, so nothing was approved. Check the worker repository policy, then run ${dalanCommand()} connect pending.`);
  ({ pairing } = await confirmAsShown(current, pairing, pending, (view, item, notes) => requireHuman({ digest: item.plan_digest, what: `approve the local sign-in for worker ${worker}`,
    preview: [...notes, formatPending({ window: view.window, pending: [item] }, { verbose })].join('\n\n'), human })));
  const result = await owner('/connect/approve', 'POST', { worker, replace, code: pairing.code, confirm_redirect: pairing.redirect_uri, plan_digest: pairing.plan_digest });
  // Approval committed. Reuse the same interaction and cookies, with a new bounded
  // callback phase. Do not retry the approval if local notification fails.
  const followUp = phaseSignal();
  const expected = new URL(pairing.redirect_uri);
  return notifyCommittedApproval(result, async () => {
    let step = interaction;
    for (let hop = 0; hop < 5; hop++) {
      const target = nextUrl(await get(step, followUp), step);
      if (sameLocalCallback(target, expected, auth, issuer)) {
        await sendLocalCallback(target, followUp);
        return;
      }
      if (!target || target.origin !== issuer.origin || !target.pathname.startsWith(issuer.pathname + '/auth/')) break;
      step = target;
    }
    throw new Error('No verified local callback was returned.');
  });
}

export class PostApprovalCallbackError extends Error {
  constructor(connectionId) {
    super(`Approval is already committed for connection ${q(connectionId)}. Callback delivery failed. Run ${dalanCommand()} connect list to check the connection; do not approve again.`);
    this.name = 'PostApprovalCallbackError';
    this.code = 'post_approval_callback_failed';
    this.connection_id = connectionId;
  }
}

export async function notifyCommittedApproval(approval, notify) {
  try { await notify(); }
  catch { throw new PostApprovalCallbackError(approval.connection_id); }
  return { connection_id: approval.connection_id };
}

// Preview sees the owner's current snapshots, not a client identity or an approval reservation.
const pairingPreviewMessages = {
  first_link: 'First link: no connection history was listed for this worker. A new client can receive work already queued for this worker.',
  replacement: 'Replacement: this worker has an active connection. Approving with --replace would end that link and let the new client see already queued briefs and receive future jobs for this worker.',
  relink: 'Link again: this worker has previous connections, but none is active. A new client can receive work already queued for this worker.',
  no_match_or_expired: 'No current matching pairing was found for this worker, or the pairing is expiring. Compare the code or start sign-in again.',
  unknown: 'Dalan could not verify the pairing or connection state from the current reads. Do not assume this is a first link.',
};

// At the ordinary address the bridge lists no sign-in; it shows the one whose code it is given.
async function readPending(request, headers, code) {
  const view = await request('/connect/pending', 'GET', null, headers());
  return view?.window?.address ? request('/connect/pending', 'POST', { code: normalizeCode(code) }, headers()) : view;
}

const pickupText = pairing => {
  const app = pickupAppFor(pairing.known_client);
  return app ? `\n\n${pickupLines(app, { trial: isTrialHome(process.env.DALAN_HOME) })}\nTo see this again: ${dalanCommand()} worker prompt ${pairing.worker} --for ${app}` : '';
};

// `dalan connect --worker NAME`: one address to paste into any agent, and the code from the page that its sign-in opens.
async function connectAgent({ worker, replace: asked, minutes, json, request, headers, human }) {
  const command = dalanCommand(), again = `${command} connect --worker ${worker}`;
  const opened = await request('/connect/open', 'POST', { worker, replace: asked, ...(minutes ? { minutes } : {}) }, headers());
  const replace = opened.replaces;
  const until = new Date(opened.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const approve = `${command} connect approve CODE --worker ${worker}${replace ? ' --replace' : ''}`;
  const steps = [
    `1. Give this address to the agent you want to connect. It holds no secret, so you can paste it into a chat:`, '', `   ${opened.address}`, '',
    `   For example: Add a remote MCP server with OAuth. Name it Dalan. Address: ${opened.address}`,
    `2. Open the sign-in link that the agent gives you. The page shows a code. This works until ${until}.`];
  if (json || !human.interactive()) {
    const byAgent = opened.agents_may_connect && !replace;
    const next = byAgent ? `3. Ask the person for the code on that page. Then run: ${approve}` : `3. The person types the code on this computer, in a terminal: ${approve}`;
    return json ? { result: { ...opened, next: approve, ...(byAgent ? {} : { needs_terminal: true }) } } : { result: [...steps, next].join('\n'), plain: true };
  }
  human.show(steps.join('\n'));
  const over = () => new Error(`The ten minutes are over. Nothing was connected. Run ${again} again, then start the sign-in again in your agent.`);
  for (;;) {
    const typed = await human.ask('3. Type the code from the page: ');
    if (typed === null) return { result: `Stopped. Nothing was connected. To start again: ${again}`, plain: true };
    if (!normalizeCode(typed)) continue;
    const view = await readPending(request, headers, typed);
    if (view.window && (!view.window.address || view.window.worker !== worker)) throw new Error(`Another command now waits for a sign-in of worker ${view.window.worker}. Nothing was connected here. When that one is done, run ${again} again.`);
    if (!view.window) throw over();
    const [found] = view.pending;
    if (!found) { human.show('No sign-in has this code. Look at the page again: it must be open and show the code now.'); continue; }
    const { pairing } = await confirmAsShown(view, found, () => readPending(request, headers, typed), async (seen, item, notes) => {
      const answer = await human.typed(`\n${[...notes, ...pendingSummary(item, { command })].join('\n')}\n\nConnect it? Type yes: `, 'yes');
      if (String(answer ?? '').trim().toLowerCase() !== 'yes') throw new Error(`Nothing was connected. To start again: ${again}`);
    });
    const approval = await request('/connect/approve', 'POST', { code: pairing.code, worker, replace, plan_digest: pairing.plan_digest, ...(pairing.native ? { confirm_redirect: pairing.redirect_uri } : {}) }, headers());
    return { result: `\nConnected as worker ${worker}. The page in your browser goes on by itself.${approval.replaced ? ' The earlier sign-in of this worker has ended.' : ''}${pickupText(pairing)}`, plain: true };
  }
}

async function pairingPreview(code, worker, request, headers, found = {}) {
  const normalized = normalizeCode(code);
  if (!isCodeLength(normalized)) return 'no_match_or_expired';
  try {
    const readStarted = Date.now();
    const view = await readPending(request, headers, code);
    if (!Array.isArray(view?.pending)) return 'unknown';
    if (view.window === null) return 'no_match_or_expired';
    const window = view.window;
    const windowExpiry = Date.parse(window?.expires_at);
    if (typeof window?.worker !== 'string' || typeof window.expires_at !== 'string' || !Number.isFinite(windowExpiry)) return 'unknown';
    if (window.worker !== worker || windowExpiry <= Date.now()) return 'no_match_or_expired';
    if (view.pending.some(item => typeof item?.code !== 'string' || typeof item.worker !== 'string')) return 'unknown';
    const matches = view.pending.filter(item => normalizeCode(item.code) === normalized);
    if (matches.length > 1) return 'unknown';
    const pairing = matches[0];
    if (!pairing || pairing.worker !== worker) return 'no_match_or_expired';
    found.pairing = pairing;
    found.several = view.pending.length > 1;
    const seconds = pairing.expires_in_seconds;
    if (!Number.isSafeInteger(seconds) || seconds < 0) return 'unknown';
    // The server rounds this field to seconds. Leave half a second for rounding and include the read time.
    const latestPreview = Math.min(windowExpiry, readStarted + (seconds - 0.5) * 1000);
    if (latestPreview <= Date.now()) return 'no_match_or_expired';

    const list = await request('/connect/list', 'GET', null, headers());
    if (!Array.isArray(list?.connections) || list.window?.worker !== worker ||
        list.window?.expires_at !== window.expires_at) return 'unknown';
    if (latestPreview <= Date.now()) return 'no_match_or_expired';
    if (list.connections.some(row => typeof row?.worker !== 'string')) return 'unknown';
    const history = list.connections.filter(row => row.worker === worker);
    if (history.some(row => typeof row.connection_id !== 'string' || !row.connection_id ||
        (row.revoked_at !== null && (typeof row.revoked_at !== 'string' || !Number.isFinite(Date.parse(row.revoked_at))))) ||
        new Set(history.map(row => row.connection_id)).size !== history.length) return 'unknown';
    const active = history.filter(row => row.revoked_at === null);
    if (active.length > 1) return 'unknown';
    return active.length === 1 ? 'replacement' : history.length ? 'relink' : 'first_link';
  } catch {
    // A transport error can include private socket, pairing, or operator details; never print it here.
    return 'unknown';
  }
}

// Reads what an earlier approval of this code made. Returns that approval's answer, or null when no approval of this code exists.
// The code travels in the request body, never in a URL. A replay commits nothing new, but it is still an approve command, so it needs
// the same person at a terminal: a piped or agent-run approve is refused whether or not the pairing was already approved.
async function replayApproval({ code, worker, wanted, request, headers, human }) {
  const { approved } = await request('/connect/approved', 'POST', { code }, headers());
  if (!approved || approved.worker !== worker) return null;
  const wantedHex = wanted?.replaceAll('-', '').toLowerCase() ?? null;
  if (wantedHex !== null && !(/^[0-9a-f]{12,64}$/.test(wantedHex) && approved.plan_digest.startsWith(wantedHex))) {
    throw new Error(`${refusalText('pairing_plan_changed', `This code was already approved with a different plan (${approved.plan_digest_short}).`)} Nothing new was approved.`);
  }
  await requireHuman({ digest: approved.plan_digest, what: `see the connection this code already made for worker ${q(worker)} (nothing new is approved)`,
    preview: `This code was already approved for worker ${q(worker)} with plan ${approved.plan_digest_short}.`, human });
  return request('/connect/approve', 'POST', { code, worker, replace: false, plan_digest: approved.plan_digest }, headers());
}

export async function connectCommand(args, { request, operator, option, json, signal, human = humanSeam }) {
  const sub = args.length && !args[0].startsWith('--') ? args.shift() : undefined;
  const headers = () => ({ 'x-operator-key': operator() });
  const preview = args.includes('--preview');
  if (preview && sub !== 'approve') throw new Error('--preview is only valid for connect approve');
  const flags = new Set(['--json', '--replace', '--rotate', '--preview', '--verbose']);
  const valued = new Set(['--worker', '--minutes', '--redirect-uri', '--name', '--confirm-redirect', '--mode', '--plan-digest']);
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (valued.has(args[i])) {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`${args[i]} requires a value`);
      i++; continue;
    }
    if (flags.has(args[i])) continue;
    if (args[i].startsWith('--')) throw new Error(preview ? USAGE : `unknown option ${args[i]}; ${USAGE}`);
    positional.push(args[i]);
  }
  if (sub !== 'add-client' && (args.includes('--redirect-uri') || args.includes('--name'))) throw new Error(`${sub} does not accept --redirect-uri or --name; ${USAGE}`);
  if (sub !== 'start' && args.includes('--mode')) throw new Error(`${sub} does not accept --mode; ${USAGE}`);
  if (sub !== 'approve' && args.includes('--confirm-redirect')) throw new Error(`${sub} does not accept --confirm-redirect; ${USAGE}`);
  if (sub !== 'approve' && args.includes('--plan-digest')) throw new Error(`${sub} does not accept --plan-digest; ${USAGE}`);
  const verbose = args.includes('--verbose'), shown = view => formatPending(view, { verbose });
  if (verbose && !['pending', 'approve', 'complete'].includes(sub)) throw new Error(`${sub} does not accept --verbose; ${USAGE}`);
  const worker = option('--worker');
  if (args.includes('--worker') && (!worker || worker.startsWith('--'))) throw new Error('--worker requires a name');
  switch (sub) {
    case undefined: {
      if (!worker || positional.length || args.some(arg => arg.startsWith('--') && !['--worker', '--replace', '--json', '--minutes'].includes(arg))) throw new Error(USAGE);
      if (!validWorkerName(worker)) throw new Error(`${q(worker)} cannot be a worker name. Use lowercase letters, digits, - and _, and start with a letter`);
      const minutes = option('--minutes');
      if (args.includes('--minutes') && !/^\d+$/.test(minutes ?? '')) throw new Error('--minutes requires an integer');
      return connectAgent({ worker, replace: args.includes('--replace'), minutes: Number(minutes) || null, json, request, headers, human });
    }
    case 'agents': {
      const [word] = positional;
      if (positional.length > 1 || (word && !['on', 'off'].includes(word)) || args.some(arg => arg.startsWith('--') && arg !== '--json')) throw new Error(USAGE);
      // Turning it on is a wider yes, so a person gives it; turning it off needs nobody.
      if (word === 'on') {
        if (!human.interactive()) throw Object.assign(new Error(`${refusalText('human_confirmation_required')} Nothing was changed.`), { code: 'human_confirmation_required' });
        const answer = await human.typed('An agent on this computer may then connect a new worker for you, with the code that you read on the sign-in page and give it. Dalan refuses this for a worker that was connected before or has a repository. That guards against mistakes, not against a program on this computer that means harm.\nType yes to allow it: ', 'yes');
        if (String(answer ?? '').trim().toLowerCase() !== 'yes') throw new Error('Nothing was changed.');
      }
      const result = word ? await request('/connect/agents', 'POST', { on: word === 'on' }, headers()) : await request('/connect/agents', 'GET', null, headers());
      return json ? { result } : { result: `Your agents may pass on the code of a new sign-in: ${result.agents_may_connect ? 'yes' : 'no'}.`, plain: true };
    }
    case 'add-client': {
      const redirectUri = option('--redirect-uri'), name = option('--name');
      if (!redirectUri || positional.length || args.includes('--worker') || args.includes('--minutes') || args.includes('--replace')
        || args.filter(arg => arg === '--redirect-uri').length !== 1 || args.filter(arg => arg === '--name').length > 1) throw new Error(USAGE);
      const result = await request('/connect/add-client', 'POST', { redirect_uri: redirectUri, ...(name !== null ? { name } : {}) }, headers());
      return json ? { result } : { result: `Created public client.\nclient_id ${q(result.client_id)}`, plain: true };
    }
    case 'clients': {
      if (positional.length || args.some(arg => arg !== '--json')) throw new Error(USAGE);
      const result = await request('/connect/clients', 'GET', null, headers());
      return json ? { result } : { result: formatClients(result), plain: true };
    }
    case 'remove-client': {
      if (positional.length !== 1 || args.some(arg => arg.startsWith('--') && arg !== '--json')) throw new Error(USAGE);
      const result = await request('/connect/remove-client', 'POST', { client_id: positional[0] }, headers());
      return json ? { result } : { result: `Removed static client ${q(result.client_id)}.`, plain: true };
    }
    case 'start': {
      if (!worker || positional.length) throw new Error(USAGE);
      const minutes = option('--minutes');
      if (args.includes('--minutes') && (!/^\d+$/.test(minutes ?? ''))) throw new Error('--minutes requires an integer');
      const mode = option('--mode');
      if (args.includes('--mode') && !['push', 'poll', 'manual'].includes(mode)) throw new Error('--mode must be push, poll or manual');
      return { result: await request('/connect/start', 'POST', { worker, ...(args.includes('--minutes') ? { minutes: Number(minutes) } : {}), ...(mode ? { mode } : {}) }, headers()) };
    }
    case 'reset': if (positional.length) throw new Error(USAGE); return { result: await request('/connect/reset', 'POST', {}, headers()) };
    case 'stop': if (positional.length) throw new Error(USAGE); return { result: await request('/connect/stop', 'POST', {}, headers()) };
    case 'pending': {
      if (positional.length) throw new Error(USAGE);
      const result = await request('/connect/pending', 'GET', null, headers());
      const publicView = { window: result.window, pending: result.pending.map(({ interaction_fingerprint, approval, ...item }) => verbose ? { ...item, ...(approval ? { approval } : {}) } : item) };
      return json ? { result: publicView } : { result: shown(result), plain: true };
    }
    case 'complete': {
      if (positional.length !== 1 || !worker || args.filter(arg => arg === '--worker').length !== 1
          || args.some((arg, i) => arg.startsWith('--') && !['--worker', '--replace', '--json', '--verbose'].includes(arg))) throw new Error(USAGE);
      const result = await completeLocalConnection(positional[0], worker, args.includes('--replace'), request, headers, signal, human, verbose);
      return json ? { result } : { result: 'Connected: ' + q(result.connection_id), plain: true };
    }
    case 'approve': {
      if (positional.length !== 1 || !worker || args.filter(arg => arg === '--worker').length !== 1 ||
          args.includes('--rotate') || args.includes('--minutes')) throw new Error(USAGE);
      if (preview) {
        // The worker, --rotate and --minutes terms are already refused above for every approve call.
        if (args.filter(arg => arg === '--preview').length !== 1) throw new Error(USAGE);
        const found = {};
        const status = await pairingPreview(positional[0], worker, request, headers, found);
        const message = pairingPreviewMessages[status] + (found.several ? ' ' + severalWaiting(dalanCommand()) : '') + ' Nothing was approved. This preview does not verify client identity.';
        const plan = found.pairing?.plan_digest ? shown({ window: { worker, expires_at: found.pairing.plan_facts.window_expires_at }, pending: [found.pairing] }) : null;
        const hint = plan ? `\n\n${plan}\n\nTo approve exactly this plan: ${dalanCommand()} connect approve CODE --worker ${worker} --plan-digest ${found.pairing.plan_digest_short}` : '';
        return json ? { result: { status, read_only: true, message, ...(plan ? { plan_digest: found.pairing.plan_digest, plan_digest_short: found.pairing.plan_digest_short, plan_facts: found.pairing.plan_facts } : {}) } } : { result: message + hint, plain: true };
      }
      const read = () => readPending(request, headers, positional[0]);
      let view = await read();
      const matches = view.pending.filter(item => normalizeCode(item.code) === normalizeCode(positional[0]));
      if (matches.length === 0) {
        // A lost reply: the first approval committed, so the same approval repeated returns that connection and commits nothing new.
        const replay = await replayApproval({ code: positional[0], worker, wanted: option('--plan-digest'), request, headers, human });
        if (replay) return json ? { result: replay } : { result: `Already approved ${q(replay.connection_id)} for worker ${q(worker)}. This is the original connection${replay.revoked ? ', which has since been revoked' : ''}; nothing new was approved.`, plain: true };
      }
      if (matches.length !== 1) {
        if (!matches.length && !view.window) {
          const command = dalanCommand();
          throw new Error(`No pairing window is open. Run ${command} connect --worker ${validWorkerName(worker) ? worker : 'NAME'} (or connect start, when the agent uses the private link). Then sign in again in the app.`);
        }
        const reason = matches.length ? `More than one pending pairing matches this code. Run ${dalanCommand()} connect pending and compare codes before approval.`
          : `No pending pairing matches this code. The attempt may have expired (attempts last ${PAIRING_MINUTES} minutes) or the code may be mistyped. Start the sign-in again in the client, then compare codes with ${dalanCommand()} connect pending before approval.`;
        // Error text can end up in a transcript or log, so it names no other pending code; dalan connect pending shows them to the owner.
        if (view.window?.address) throw new Error('No sign-in has this code. Look at the page again: it must be open and show the code now. If the page says the time is over, run ' + `${dalanCommand()} connect --worker ${view.window.worker} again.`);
        throw new Error(matches.length ? `${reason}\n\n${shown({ ...view, pending: matches })}`
          : `${reason}${view.window ? ` ${view.pending.length} other attempt${view.pending.length === 1 ? ' is' : 's are'} pending for worker ${q(view.window.worker)}.` : ''}`);
      }
      let pairing = matches[0];
      const confirmRedirect = option('--confirm-redirect');
      if (pairing.native) {
        const review = shown({ ...view, pending: [pairing] });
        if (confirmRedirect === null) throw new Error(`Native callback needs explicit redirect typo confirmation. Compare the full URI with the sign-in you started, and the code with the one that the person who asks reads from their own page or terminal over a trusted channel; this flag does not prove identity. Rerun with --confirm-redirect ${q(pairing.redirect_uri)}.\n\n${review}`);
        if (confirmRedirect !== pairing.redirect_uri) throw new Error(`confirmed redirect does not match the pending callback ${q(pairing.redirect_uri)}; this flag is only a typo check, not identity proof.\n\n${review}`);
      } else if (confirmRedirect !== null) throw new Error('--confirm-redirect is only valid for a native callback');
      // The approval is bound to the plan digest of the preview above. With --plan-digest it is bound to the plan the owner read earlier.
      const wanted = option('--plan-digest'), digest = pairing.plan_digest;
      if (!digest) throw new Error(`The bridge could not compute the plan digest for this pairing, so nothing was approved. Check the worker repository policy, then run ${dalanCommand()} connect pending.`);
      const wantedHex = wanted?.replaceAll('-', '').toLowerCase();
      if (wanted !== null && !(/^[0-9a-f]{12,64}$/.test(wantedHex) && digest.startsWith(wantedHex))) throw new Error(`${refusalText('pairing_plan_changed', `The plan digest ${q(wanted)} does not match this pairing (now ${pairing.plan_digest_short}).`)} Nothing was approved.\n\n${shown({ ...view, pending: [pairing] })}`);
      // The owner allowed it, and the code came from the person: the bridge checks the setting and refuses a replacement.
      const through = view.agents_may_connect && !human.interactive() && !args.includes('--replace') ? 'agent' : null;
      if (!through) ({ view, pairing } = await confirmAsShown(view, pairing, read, (seen, item, notes) =>
        requireHuman({ digest, what: `approve worker ${q(item.worker)}`, human,
          preview: [...notes, shown({ ...seen, pending: [item] }), ...(seen.pending.length > 1 ? [severalWaiting(dalanCommand())] : [])].join('\n\n') })));
      let approval;
      try { approval = await request('/connect/approve', 'POST', { code: positional[0], worker, replace: args.includes('--replace'), plan_digest: digest, ...(through ? { through } : {}), ...(confirmRedirect !== null ? { confirm_redirect: confirmRedirect } : {}) }, headers()); }
      catch (error) {
        if (!/^pairing_plan_changed\b/.test(String(error?.message))) throw error;
        // The facts moved between the preview and the approval. Show the new preview; nothing was approved.
        let again = view;
        try { again = await read(); } catch { /* the first preview is shown */ }
        const now = again.pending.find(item => normalizeCode(item.code) === normalizeCode(positional[0]));
        throw new Error(`${error.message}\n\n${now ? shown({ ...again, pending: [now] }) : `No current pending pairing matches this code. Start the sign-in again, then run ${dalanCommand()} connect pending.`}`);
      }
      const review = shown({ ...view, pending: [pairing] });
      // How this app gets its jobs from now on. The label comes from the redirect origin and only chooses the words.
      const pickup = pickupText(pairing);
      return json ? { result: approval, review } : { result: `${review}\n\nApproved ${q(pairing.code)} for worker ${q(pairing.worker)}.${approval.replaced ? ` Replaced connection ${q(approval.replaced)}: this client now gets every queued and future job for worker ${q(pairing.worker)}, including briefs approved before the switch.` : ''}${pickup}`, plain: true };
    }
    case 'list': if (positional.length) throw new Error(USAGE); return { result: await request('/connect/list', 'GET', null, headers()) };
    case 'revoke': if (positional.length !== 1 || worker) throw new Error(USAGE); return { result: await request('/connect/revoke', 'POST', { worker: positional[0] }, headers()) };
    case 'signal-token': {
      if (positional.length || args.some((arg, i) => arg !== '--json' && arg !== '--rotate' && arg !== '--worker' && args[i - 1] !== '--worker')) throw new Error(USAGE);
      const result = await request('/connect/signal-token', 'POST', { rotate: args.includes('--rotate'), ...(worker ? { worker } : {}) }, headers());
      // The poll interval is advice for the hook owner; it is set in the hook, not on the bridge.
      const seconds = WAKE_POLL_SECONDS;
      const dir = defaultPath(os.homedir(),'.config/dot-bridge');
      assertPrivateDir(dir);
      const file = path.join(dir, `signal-url.${result.worker}`);
      writeAtomic(file, `${result.url}\n`);
      // stdout contains only the private file path; the hook owner can read it without exposing the URL in logs.
      if (json) return { result: { path: file, worker: result.worker, rotated: result.rotated, poll_interval_seconds: seconds } };
      process.stderr.write(`Hook poll interval: ${seconds} s or more. Do not poll faster than every 60 s.\n`);
      return { result: file, plain: true };
    }
    case 'allow-callback': if (positional.length !== 1) throw new Error(USAGE); return { result: await request('/connect/allow-callback', 'POST', { pattern: positional[0] }, headers()) };
    default: throw new Error(USAGE);
  }
}
