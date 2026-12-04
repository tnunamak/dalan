import { materialize, publicationFailureText } from './patch-apply.mjs';
import { defaultPath } from './paths.mjs';
// Bridge-facing pieces of the ACP adapter (bin/dot-acp-agent.mjs): the admin-socket client, the owner token, brief and
// request-id rules, submit eligibility and the payload builder. Nothing here speaks ACP.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { packRepoDiff, stripPacked } from './acp-context.mjs';
import { hostCheckRefusal } from './host-execution-policy.mjs';
import { redactLogEntry } from './redaction.mjs';
import { isLiteralScopePath, submissionLimits } from './submission-policy.mjs';
import { readablePath } from './path-syntax.mjs';
import { readOrCreateSecret, ownerToken } from '../integrations/t3/acp-kit/src/capability.mjs';
import { CONTINUE_PROMPT, promptText, unwrapUserRequest, isT3RuntimeBlock, parseIdentity } from '../integrations/t3/acp-kit/src/t3-envelope.mjs';
import { adminSocketPathError, adminSocketPath } from './admin-socket.mjs';

// Shared with external ACP adapters: integrations/t3/acp-kit.
export { readOrCreateSecret, ownerToken, CONTINUE_PROMPT, promptText, unwrapUserRequest, isT3RuntimeBlock };

export const sha256 = text => createHash('sha256').update(text).digest('hex');
const idPattern = /^[-\w]{8,128}$/;

export function paths(env = process.env) {
  const home = os.homedir();
  return {
    socket: env.DOT_ACP_SOCKET || adminSocketPath(defaultPath(home,'.local/share/dot-bridge')),
    secretFile: env.DOT_ACP_SECRET_FILE || defaultPath(home,'.config/dot-bridge/acp-secret'),
    stateDir: env.DOT_ACP_STATE_DIR || defaultPath(home,'.local/state/dot-bridge/acp'),
  };
}

// ---------------------------------------------------------------- admin socket
export class BridgeError extends Error {
  constructor(message, kind, httpStatus) { super(message); this.kind = kind; this.http_status = httpStatus ?? null; }
}
export const transient = e => e.retryable !== false && (e.kind === 'transport' || e.http_status >= 500);

const isReplyRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function validAdminVerdict(value) {
  return ['admissible', 'clarify', 'reject', 'defer'].includes(value.verdict) &&
    Array.isArray(value.reasons) && value.reasons.every(reason =>
      isReplyRecord(reason) && typeof reason.message === 'string' && typeof reason.fix === 'string' &&
      (reason.candidates === undefined || (Array.isArray(reason.candidates) &&
        reason.candidates.every(candidate => typeof candidate === 'string'))));
}

export function adminRequest(socket, route, { method = 'GET', payload, token, signal, timeoutMs, maxResponseBytes } = {}) {
  const positive = (value, fallback) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
  const baseMs = positive(process.env.DOT_ACP_HTTP_TIMEOUT_MS, 20000);
  const graceMs = positive(process.env.DOT_ACP_HTTP_GRACE_MS, 1000);
  const url = new URL(route, 'http://localhost');
  const pollMs = url.pathname === '/wait' ? positive(url.searchParams.get('timeout'), 30) * 1000 : 0;
  const deadlineMs = timeoutMs ?? (pollMs ? pollMs + graceMs : baseMs);
  return new Promise((resolve, reject) => {
    const socketPathError = adminSocketPathError(socket);
    if (socketPathError) return reject(Object.assign(new BridgeError(socketPathError.message, 'local'), { code: socketPathError.code, fix: socketPathError.fix }));
    const bytes = payload ? JSON.stringify(payload) : '';
    let timer;
    const fail = error => { clearTimeout(timer); reject(error instanceof BridgeError ? error : Object.assign(new BridgeError(error.message, 'transport'), { name: error.name })); };
    const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bytes), ...(token ? { 'x-owner-capability': token } : {}) };
    // A response intrinsically over the cap will be over it on every retry, so it is a
    // deterministic, nonretryable diagnostic (kind 'local'), never a transport error the
    // restart wrapper repeats. Output stays bounded: chunks past the cap are not retained.
    // An interrupted response (error/aborted/deadline) remains transport and retryable.
    const capBytes = positive(maxResponseBytes ?? process.env.DOT_ACP_ADMIN_RESPONSE_CAP_BYTES, 16 * 1024 * 1024);
    const tooLarge = status => Object.assign(
      new BridgeError(`admin response too large: ${method} ${url.pathname} exceeds the ${capBytes}-byte response cap (HTTP ${status}); not retrying`, 'local', status),
      { code: 'admin_response_too_large', retryable: false, cap_bytes: capBytes });
    const req = http.request({ socketPath: socket, path: route, method, headers, signal }, res => {
      const chunks = [];
      let received = 0, capped = false;
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > capBytes) {
        capped = true;
        res.destroy();
        req.destroy();
        return fail(tooLarge(res.statusCode));
      }
      res.on('data', b => {
        if (capped) return;
        received += b.length;
        if (received > capBytes) {
          capped = true;
          chunks.length = 0;
          res.destroy();
          req.destroy();
          fail(tooLarge(res.statusCode));
          return;
        }
        chunks.push(b);
      });
      res.on('error', error => { if (!capped) fail(error); });
      res.on('aborted', () => { if (!capped) fail(new Error('admin response aborted')); });
      res.on('end', () => {
        if (capped) return;
        clearTimeout(timer);
        const out = Buffer.concat(chunks).toString('utf8');
        let value;
        try { value = JSON.parse(out); } catch { return fail(new Error('invalid admin response')); }
        const admission = url.pathname === '/submit' || url.pathname === '/submit-preview';
        const previewSuccess = url.pathname === '/submit-preview' && res.statusCode >= 200 && res.statusCode < 300;
        if (!isReplyRecord(value) || ((previewSuccess || (admission && Object.hasOwn(value, 'verdict'))) && !validAdminVerdict(value))) {
          return fail(new Error('invalid admin response'));
        }
        if (res.statusCode < 200 || res.statusCode >= 300) reject(Object.assign(new BridgeError(value?.error || `HTTP ${res.statusCode}`, 'http', res.statusCode), value?.verdict ? { verdict: value.verdict, reasons: value.reasons, bytes: value.bytes, retry_after_seconds: value.retry_after_seconds } : {}));
        else resolve(value);
      });
    });
    req.on('error', fail);
    timer = setTimeout(() => req.destroy(new BridgeError(`admin request deadline exceeded (${deadlineMs} ms)`, 'transport')), deadlineMs);
    req.end(bytes);
  });
}

// A bridge restart closes the admin socket for about two minutes and, just before it, answers writes with bridge_quiescing.
// Neither sent anything the bridge acted on, so the call is safe to repeat: a refused connect (the socket is gone or not yet
// listening) and a bridge_quiescing answer are retried until the budget (DOT_ACP_RESTART_RETRY_MS, default 150 s) is spent.
// A read (GET) is also retried after a deadline, since repeating a read changes nothing. A write that timed out after it was
// sent is not repeated here: whether it landed is the caller's own idempotency question (request_id conflict handling).
export async function adminRequestThroughRestart(socket, route, options = {}) {
  const budgetMs = Number.isFinite(Number(process.env.DOT_ACP_RESTART_RETRY_MS)) ? Number(process.env.DOT_ACP_RESTART_RETRY_MS) : 150000;
  const stepMs = Number.isFinite(Number(process.env.DOT_ACP_RESTART_RETRY_STEP_MS)) ? Number(process.env.DOT_ACP_RESTART_RETRY_STEP_MS) : 2000;
  const until = Date.now() + budgetMs;
  const read = (options.method ?? 'GET') === 'GET';
  for (;;) {
    try { return await adminRequest(socket, route, options); }
    catch (e) {
      const unsent = ['ECONNREFUSED', 'ENOENT'].includes(e.code) || /ECONNREFUSED|ENOENT/.test(e.message ?? '');
      const quiescing = /bridge_quiescing/.test(e.message ?? '');
      const retry = e.retryable !== false && e.code !== 'admin_response_too_large' && (unsent || quiescing || (read && e.kind === 'transport'));
      if (!retry || options.signal?.aborted || Date.now() + stepMs > until) throw e;
      await new Promise(resolve => setTimeout(resolve, stepMs));
    }
  }
}

// Raw artifact bytes (the admin route answers octet-stream, not JSON). Resolves null on any failure: evidence is best effort.
export function adminArtifact(socket, artifactId, token, timeoutMs = 5000, wallClockMs = 30_000) {
  return new Promise(resolve => {
    let timer, settled = false;
    const finish = value => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      resolve(value);
      return true;
    };
    const req = http.request({ socketPath: socket, path: `/artifact?id=${encodeURIComponent(artifactId)}`, headers: { 'x-owner-capability': token } }, res => {
      const chunks = [];
      res.on('data', b => { if (!settled) chunks.push(b); });
      res.on('error', () => finish(null));
      res.on('aborted', () => finish(null));
      res.on('end', () => {
        if (settled) return;
        const data = Buffer.concat(chunks);
        finish(res.statusCode === 200 && sha256(data) === res.headers['x-artifact-sha256'] ? data : null);
      });
    });
    req.on('error', () => finish(null));
    const expire = () => { if (finish(null)) req.destroy(); };
    req.setTimeout(timeoutMs, expire);
    timer = setTimeout(expire, wallClockMs);
    req.end();
  });
}

// ---------------------------------------------------------------- brief and ids
// The brief the worker sees is the prompt without the router's token line. The root decision id keys the bridge request.
// T3's delegate_task puts `Act as the <role> sub-agent for this task.\n\n` before the task for every role except general
// (and none); parseIdentity strips it, because otherwise the token line and a [dot-build] line are no longer first.
export function parsePrompt(prompt, { worker = null } = {}) {
  const legacy = parseIdentity(prompt, { prefix: 'dot-decision', idPattern });
  const { id: root, text, brief } = worker === 'muse' && legacy.text.startsWith('[muse-decision:')
    ? parseIdentity(prompt, { prefix: 'muse-decision', idPattern })
    : legacy;
  // Without a token the identity is the text after the T3 preamble, so a resend with or without a role maps to one request.
  const lines = brief.split('\n');
  let priority = 'normal', requirements = [];
  while (/^(?:priority|requires):/.test(lines[0] ?? '')) {
    const line = lines.shift();
    if (line.startsWith('priority:')) {
      priority = line.slice(9).trim();
      if (!['normal', 'background'].includes(priority)) throw new Refusal('priority must be normal or background');
    } else requirements = line.slice(9).trim().split(/[,\s]+/).filter(Boolean);
  }
  // Anonymous retries share an identity only within the selected worker.
  const identity = worker === null ? text : JSON.stringify([worker, text]);
  return { brief: lines.join('\n').trim(), priority, requirements, root, requestRoot: root ?? `acp-${sha256(identity).slice(0, 24)}` };
}
// Attempt 1 is the root itself. After a cancelled or expired row the next attempt is `<root>_r<n>` (the bridge accepts only
// [-\w] in a request id, so the doc's `#` separator cannot be used).
export const attemptId = (root, n) => {
  const id = n === 1 ? root : `${root}_r${n}`;
  return idPattern.test(id) ? id : `acp-${sha256(id).slice(0, 24)}`;
};

// ---------------------------------------------------------------- eligibility
// failure_type is the closed vocabulary of src/failure-type.mjs; verdict/reasons come from the bridge's work-order compiler.
export class Refusal extends Error {
  constructor(message, failure_type = 'admission_refused', extra = {}) { super(message); this.failure_type = failure_type; Object.assign(this, extra); }
}
// The words a requester reads for a typed refusal: each reason with its fix, plus the byte accounting when a limit is the cause.
export function verdictRefusal(order) {
  const lines = (order.reasons ?? []).map(r => `${r.message}${r.candidates?.length ? ` (did you mean ${r.candidates.join(' or ')}?)` : ''}. Fix: ${r.fix}`);
  const retry = order.verdict === 'defer' && order.retry_after_seconds ? ` Retry in about ${Math.round(order.retry_after_seconds / 60) || 1} min.` : '';
  const failure_type=order.verdict==='defer'?'deferred':order.verdict==='clarify'?'clarification_required':'admission_refused';
  return new Refusal(`${lines.join(' | ')}${retry}`, failure_type, { verdict: order.verdict, reasons: order.reasons, bytes: order.bytes, failure_type_source:'bridge_work_order_verdict' });
}

export function unnamedWorkerRefusal(status, worker) {
  const workers = Object.entries(status.by_worker ?? {});
  if (worker || workers.length <= 1) return null;
  const available = workers.filter(([, state]) =>
    !state?.paused && !(state?.worker_break?.active && state.worker_break.source === 'owner')
  ).map(([name]) => name).sort();
  return `${available.length ? 'Choose one of these available workers: '+available.join(', ')+'.' : 'No worker is currently available.'} Re-file with --worker NAME.`;
}

export function expectedWait(status, worker) {
  const live = status?.by_worker?.[worker], dispatch = status?.dispatch?.by_worker?.[worker];
  const count = (...values) => values.find(value => Number.isSafeInteger(value) && value >= 0) ?? null;
  const queued = count(dispatch?.queued_ahead, live?.queued_normal, dispatch?.queued_normal);
  const free_lanes = count(dispatch?.free_lanes, live?.free_lanes);
  const state = live?.paused || dispatch?.paused || status?.paused ? 'paused' : dispatch?.state ?? live?.state ?? 'unknown';
  const median = status?.median_job_minutes;
  let minutes_estimate = null;
  if (state !== 'paused' && free_lanes > 0 && queued !== null) {
    if (queued === 0) minutes_estimate = 0;
    else if (Number.isFinite(median) && median > 0) {
      const estimate = Math.floor(queued / free_lanes) * median;
      if (Number.isFinite(estimate)) minutes_estimate = estimate;
    }
  }
  return {queued, free_lanes, state, minutes_estimate};
}

export function withExpectedWait(acknowledgement, status, worker) {
  const workers = Object.keys(status?.by_worker ?? {});
  const target = worker ?? status?.default_worker ?? (workers.length === 1 ? workers[0] : undefined);
  const wait = expectedWait(status, target);
  const label = wait.state === 'paused' ? 'paused' : wait.minutes_estimate === null ? 'unknown' :
    wait.minutes_estimate === 0 ? '0 minutes' : `about ${Math.ceil(wait.minutes_estimate)} min`;
  return `${acknowledgement}\nExpected wait: ${label}.`;
}

// The router's checks repeated as a backstop: the worker must be able to take work now.
export function bridgeRefusal(status, inFlightCap, worker, priority, callerWaiting=false) {
  const unnamed = unnamedWorkerRefusal(status, worker);
  if (unnamed) throw new Refusal(unnamed, 'worker_unavailable');
  if (status.paused) return `worker paused${status.pause_reason ? `: ${status.pause_reason}` : ''}`;
  // Only evidence holds work: an owner-confirmed break. An inferred break is silence; estimated limits are metrics.
  if (status.worker_break?.active && status.worker_break.source === 'owner') return `worker_break active since ${status.worker_break.since}`;
  const workers = status.by_worker;
  const names = Object.keys(workers ?? {});
  if (worker != null && names.length && !Object.hasOwn(workers, worker)) {
    return `worker_unavailable: no worker ${worker} is registered; registered: ${names.sort().join(', ')}`;
  }
  // Omitted targets resolve to the single configured worker or the legacy default worker.
  // In a named multi-worker profile, submit still owns target validation.
  const targetWorker = worker ?? status.default_worker ?? (names.length === 1 ? names[0] : 'dot');
  const target = workers?.[targetWorker];
  const queued = callerWaiting ? (priority === 'background' ? target?.queued_waiting_background : target?.queued_waiting) : priority === 'background' ? target?.queued_background : !workers
    ? status.counts?.find(c => c.status === 'queued')?.count
    : target?.queued_normal ?? (priority === undefined && worker ? target?.queued_live : undefined);
  if (queued >= inFlightCap) return `worker ${targetWorker} queue is full (${queued} queued, in-flight cap ${inFlightCap})`;
  return null;
}

const execFileAsync = promisify(execFile);
// Async so a slow git never blocks the event loop (ACP notifications, the cancel window); each call is killed after the timeout.
async function git(cwd, args, { raw = false } = {}) {
  try {
    const r = await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, out: raw ? r.stdout : r.stdout.trim(), err: r.stderr.trim() };
  } catch (e) { return { ok: false, out: (e.stdout || '').trim(), err: (e.stderr || e.message).trim() }; }
}
export function githubRepoOf(url) {
  const m = /^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url || '');
  return m ? `${m[1]}/${m[2]}` : null;
}
// A clean, pushed GitHub checkout gives the worker that commit. Local work can be packed against an origin branch's
// pushed ancestor; without one, the worker gets text only, so it never reviews a revision the requester has moved past.
// Refusing instead would cost the parent a wake and a re-route for work that may need no code at all.
// repoOf is injectable for local bare-repo tests; production accepts only GitHub origins.
export const NO_REPO_NOTE = "No repository access: the requester's checkout has unpushed or uncommitted work. Answer from this brief alone; if you need code that is not quoted here, finish with BLOCKED: and name what is missing.";
// Added when the checkout differs from its pushed HEAD only by untracked files: the worker reads HEAD, not those files.
export const UNTRACKED_NOTE = 'Untracked local files in the requester\'s checkout are not included: the repository is the pushed commit, without them. If you need one, finish with BLOCKED: and name it.';
const NOTES = [NO_REPO_NOTE, UNTRACKED_NOTE];
export const withoutNote = brief => {
  const note = NOTES.find(n => brief.startsWith(`${n}\n\n`));
  return stripPacked(note ? brief.slice(note.length + 2) : brief);
};
// Parse an explicit repository mention without granting access or performing network I/O.
export function namedRepoInputs(text, allowedRepos = []) {
  if (typeof text !== 'string') return null;
  const match = /(?<![A-Za-z0-9_.\/:@\\-])(?:https:\/\/github\.com\/([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)\/pull\/([1-9]\d*)|([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)@([0-9a-f]{40}|[0-9a-f]{7,39}))(?![A-Za-z0-9_\/@\\-]|\.[A-Za-z0-9])/i.exec(text);
  if (!match) return null;
  const [, pullRepo, pullNumber, shaRepo, revision] = match;
  const repo = pullRepo ?? shaRepo;
  // allowedRepos is a list of names or a function that returns the canonical name of an allowed repository, or null.
  let githubRepo;
  if (typeof allowedRepos === 'function') githubRepo = allowedRepos(repo);
  else githubRepo = new Map(Array.from(allowedRepos, name => [String(name).toLowerCase(), name])).get(repo.toLowerCase());
  if (!githubRepo) return { refused: 'repo_not_allowed', repo };
  if (pullRepo) {
    const pr = Number(pullNumber);
    return Number.isSafeInteger(pr) ? { needs_head: true, repo: githubRepo, pr } : null;
  }
  if (revision.length !== 40) return { refused: 'short_sha' };
  const sha = revision.toLowerCase();
  return { inputs: [{ github_repo: githubRepo, base_sha: sha, head_sha: sha }] };
}

export async function repoInputs(cwd, { repoOf = githubRepoOf } = {}) {
  if (!cwd || !fs.existsSync(cwd)) return { inputs: [] };
  if (!(await git(cwd, ['rev-parse', '--is-inside-work-tree'])).ok) return { inputs: [] };
  // Untracked, non-ignored files do not change the pushed commit, so only tracked changes make the checkout dirty.
  // An unreadable or commit-less checkout never refuses the job: a text-only job needs no repository, and a build
  // is refused later for having no pinned input.
  const status = await git(cwd, ['status', '--porcelain']);
  if (!status.ok) return { inputs: [], note: NO_REPO_NOTE };
  const lines = status.out.split('\n').filter(Boolean);
  const dirty = { out: lines.filter(line => !line.startsWith('?? ')).join('\n') };
  const untracked = lines.some(line => line.startsWith('?? '));
  const head = await git(cwd, ['rev-parse', 'HEAD']);
  if (!head.ok) return { inputs: [], note: NO_REPO_NOTE };
  // Containment is checked on origin only: a commit that exists only under another remote must not be sent as origin evidence.
  const remote = await git(cwd, ['for-each-ref', '--contains', head.out, '--format=%(refname) %(symref)', 'refs/remotes/origin/']);
  const onOrigin = remote.ok && remote.out.split('\n').some(line => /^refs\/remotes\/origin\/(?!HEAD(?:\s|$))\S+\s*$/.test(line));
  const repo = repoOf((await git(cwd, ['remote', 'get-url', 'origin'])).out);
  if (!dirty.out && onOrigin) return { inputs: repo ? [{ github_repo: repo, base_sha: head.out, head_sha: head.out }] : [], ...(repo && untracked ? { untracked: true } : {}) };
  if (!repo) return { inputs: [], note: NO_REPO_NOTE };
  // Newest ancestors reachable from an origin branch (boundary commits). Only refs of the origin remote count.
  // No fetch and no change to the requester's index.
  const history = await git(cwd, ['rev-list', '--topo-order', '--boundary', 'HEAD', '--not', '--remotes=origin']);
  const base = onOrigin ? head.out : history.ok && history.out.split('\n').find(line => /^-[a-f0-9]{40}$/.test(line))?.slice(1);
  return base ? { inputs: [{ github_repo: repo, base_sha: base, head_sha: base }], packBase: base } : { inputs: [], note: NO_REPO_NOTE };
}

// This is requester-side evidence only. Report counts without putting local paths into the assignment.
async function omittedLocalChanges(cwd, base, packedPaths = new Set()) {
  const revisionRange = ['HEAD', '--not', base, '--remotes=origin', '--'];
  const [status, commits] = await Promise.all([
    git(cwd, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], { raw: true }),
    git(cwd, ['rev-list', '--count', ...revisionRange]),
  ]);
  const tracked = [], untracked = [], lines = [];
  const paths = files => {
    const list = files.slice(0, 10).map(file => JSON.stringify(file.length > 180 ? `${file.slice(0, 179)}…` : file));
    if (files.length > list.length) list.push(`+${files.length - list.length} more`);
    return list.length ? `: ${list.join(', ')}` : '';
  };
  if (status.ok) {
    for (const entry of status.out.split('\0').filter(Boolean)) {
      const file = entry.slice(3);
      if (!packedPaths.has(file)) (entry.startsWith('?? ') ? untracked : tracked).push(file);
    }
    for (const [label, files] of [['uncommitted', tracked], ['untracked', untracked]]) {
      if (files.length) lines.push(`${files.length} ${label} file${files.length === 1 ? '' : 's'}${paths(files)}`);
    }
  } else {
    lines.push('Uncommitted and untracked files could not be listed.');
  }
  if (commits.ok) {
    const count = Number(commits.out);
    if (count) {
      const touched = await git(cwd, ['log', '--format=', '--name-only', '-z', '--no-renames', '--diff-merges=first-parent', ...revisionRange], { raw: true });
      const files = touched.ok ? [...new Set(touched.out.split('\0').filter(Boolean))].sort() : null;
      const detail = files ? ` touching ${files.length} path${files.length === 1 ? '' : 's'}${paths(files)}` : ' (changed paths unavailable)';
      lines.push(`${count} unpushed commit${count === 1 ? '' : 's'}${detail}`);
    }
  } else {
    lines.push('Unpushed commits relative to the pin could not be listed.');
  }
  return lines.length ? `\nLocal changes excluded from the worker's checkout and brief (commit history is excluded even when a text diff is included):\n- ${lines.join('\n- ')}` : '';
}

async function checkoutMatchesInput(cwd, input, repoOf = githubRepoOf) {
  if (!cwd || !input) return false;
  const origin = await git(cwd, ['remote', 'get-url', 'origin']);
  return origin.ok && repoOf(origin.out)?.toLowerCase() === input.github_repo.toLowerCase();
}

// A correction uses the stored pin but sends a new brief without the previous packed diff.
export async function correctionRepositoryContext(cwd, assignment) {
  const input = assignment.inputs?.[0];
  if (!input) return 'No repository input was submitted. The worker sees only the material in the brief.';
  const base = input.head_sha ?? input.base_sha;
  const omitted = await checkoutMatchesInput(cwd, input) ? await omittedLocalChanges(cwd, base) : '';
  return `Repository input: ${input.github_repo} at pinned commit ${base}. The worker reads this commit and the brief.${omitted}`;
}

// Async end to end (git runs as child processes with timeouts), so packing never blocks ACP notifications or the cancel window.
// A text-only worker (DOT_ACP_TEXT_ONLY=1) never gets repository inputs; builds are then refused by the no-inputs rule below.
export const TEXT_ONLY_NOTE = 'Text-only job: there is no repository or file access. Answer from this brief alone.';
// A size error from the packer or the bridge (`brief: N UTF-8 bytes exceeds L`) rewritten to say which part is over and by how
// much. `requestBytes` is the requester's own text; the rest of the total is what the adapter and bridge added. Null when the
// message is not a size error.
const fmt = n => Number(n).toLocaleString('en-US');
export function sizeRefusal(message, requestBytes) {
  const m = /^(brief|task instructions): (\d+) UTF-8 bytes exceeds (\d+)/.exec(message ?? '');
  if (!m) return null;
  const what = m[1], total = Number(m[2]), limit = Number(m[3]), extra = total - requestBytes, cut = total - limit;
  const split = extra > 0 ? `your request ${fmt(requestBytes)} + context added by the adapter and bridge ${fmt(extra)}` : `your request alone`;
  const head = what === 'brief' ? `brief is ${fmt(total)} bytes` : `task instructions (brief, expected output and scope) are ${fmt(total)} bytes`;
  return `${head}: ${split}; the limit is ${fmt(limit)}; cut at least ${fmt(cut)} bytes from your request${extra > 0 ? ' (pushing your local work drops the added context)' : ''}`;
}
export async function prepareAssignment(request, options, env = process.env) {
  return (await prepareAssignmentWithContext(request, options, env)).assignment;
}
export async function prepareAssignmentWithContext(request, options, env = process.env) {
  try {
    const prepared = await prepareUnexplained(request, options, env);
    // The bridge repeats this check; making it here too refuses before the round trip, with the same numbers.
    const total = Buffer.byteLength(prepared.assignment.brief);
    if (total > submissionLimits.brief) throw new Error(`brief: ${total} UTF-8 bytes exceeds ${submissionLimits.brief}`);
    return prepared;
  } catch (error) {
    const text = sizeRefusal(error.message, Buffer.byteLength(request.brief));
    if (text) throw new Refusal(text);
    throw error;
  }
}
// Older hosts carry explicit repository intent in a marked first line. The
// existing submission compiler still authorizes the pinned tree and paths.
export function explicitReadIntent(brief) {
  const lines=brief.split(/\r?\n/);
  const markers=[];
  let fence=null,buildMarker=false;
  for(const [index,line] of lines.entries()) {
    const delimiter=/^[ \t]*(\x60{3,}|~{3,})/.exec(line)?.[1];
    if(delimiter) {
      if(!fence) fence=delimiter;
      else if(delimiter[0]===fence[0]&&delimiter.length>=fence.length) fence=null;
    } else if(!fence) {
      if(/^[ \t]*\[dalan-read\b/i.test(line)) markers.push(index);
      if(/^[ \t]*\[dot-build\b/i.test(line)) buildMarker=true;
    }
  }
  if(!markers.length) return null;
  const header=/^\[dalan-read\][ \t]+([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)@([a-f0-9]{40})[ \t]+(\S+(?:[ \t]+\S+)*)[ \t]*$/i.exec(lines[0]);
  if(!header||markers.length!==1||markers[0]!==0||buildMarker) {
    throw new Refusal('Use one first-line [dalan-read] owner/repo@FULL_SHA followed by the allowed paths.');
  }
  const [,repo,sha,list]=header;
  const scope=list.split(/[ \t]+/).map(file=>file.replace(/^\.\//,''));
  if(scope.length>200||new Set(scope).size!==scope.length||!scope.every(file=>readablePath(file)&&isLiteralScopePath(file))) {
    throw new Refusal('The [dalan-read] line must name distinct repository-relative paths.');
  }
  return {repo,sha:sha.toLowerCase(),scope};
}

async function prepareUnexplained({ cwd, ...request }, options, env) {
  // A text-only worker cannot open host files, so a brief that names one would end BLOCKED after a wake-up cycle. Refuse
  // at submit, while the sender can still paste the content. URLs and repository-relative names are allowed.
  if (env.DOT_ACP_TEXT_ONLY === '1') {
    const hostPath = request.brief.match(/(?<![\w:/.-])(?:~\/|\/(?:home|Users|tmp|root|var|etc|mnt|opt)\/)[^\s'"`)<>]+/);
    if (hostPath) throw new Refusal(`text-only worker: the brief names a local path (${hostPath[0].slice(0, 80)}) that the worker cannot read; paste the needed content into the brief instead`);
  }
  const textOnly = env.DOT_ACP_TEXT_ONLY === '1';
  const build = isBuild(request.brief);
  const explicitRead = explicitReadIntent(request.brief);
  // Without an explicit list, a named repository is allowed when a build of it would be: its owner is in the configured owner
  // list and no exclusion rule covers it (the same rules as buildIneligible, so a review reads what a build may read).
  const named = namedRepoInputs(explicitRead ? `${explicitRead.repo}@${explicitRead.sha}` : request.brief, options?.allowedRepos ?? (repo => buildIneligible(repo, [], env) === null ? repo : null));
  const hint = 'File it as a backlog row instead, or name owner/repo@FULL_SHA';
  const refuseNamed = (code, reason) => new Refusal(`${reason}. ${hint}`, 'admission_refused', {code, refused: code});
  if (named?.refused) {
    const reason = named.refused === 'short_sha' ? 'The named revision is abbreviated' : 'The named repository is outside the configured allowlist';
    throw refuseNamed(named.refused, reason);
  }
  if (named?.needs_head) throw refuseNamed('unresolved_repo', 'The pull request head is not pinned');
  if (named?.inputs && textOnly) throw refuseNamed('unresolved_repo', 'This worker has no repository access');
  let context;
  if (named?.inputs && !build) {
    context = named;
  } else {
    context = textOnly ? { inputs: [], note: TEXT_ONLY_NOTE } : await repoInputs(cwd, options);
    if (named?.inputs && build) {
      const actual = context.inputs[0], requested = named.inputs[0];
      // A build's path checks below inspect the local HEAD. Do not classify paths against a different tree.
      if (!actual || context.packBase || context.note || actual.github_repo.toLowerCase() !== requested.github_repo.toLowerCase() ||
          actual.head_sha !== requested.head_sha)
        throw refuseNamed('unresolved_repo', 'The named build revision is not the eligible local checkout');
      context = named;
    }
  }
  if (!build && !cwd && !context.inputs.length && !context.note) context = { ...context, note: TEXT_ONLY_NOTE };
  const newFiles = [];
  // A build patch must apply to the requester's own commit: no packed local diff and no text-only fallback.
  if (build && !buildScope(request.brief).length) throw new Refusal(BUILD_NEEDS_SCOPE);
  if (build && (!context.inputs.length || context.packBase || context.note))
    throw new Refusal(env.DOT_ACP_TEXT_ONLY === '1' ? BUILD_NEEDS_PUSHED : await buildCheckoutRefusal(cwd, options));
  if (build) {
    const why = buildIneligible(context.inputs[0].github_repo, buildScope(request.brief));
    if (why) throw new Refusal(why);
    // Each listed path is a file at HEAD or a new file; a directory would widen the scope past the file bound and path terms.
    // A path absent at HEAD is a new file the worker creates, as a local subagent would: it goes to output_paths.
    for (const p of buildScope(request.brief)) {
      const kind = await git(cwd, ['cat-file', '-t', `HEAD:${p}`]);
      if (kind.out === 'tree') throw new Refusal(`[dot-build] lists a directory (${p}); list files`);
      // Only a path git reports as absent from HEAD is a new file; any other git failure (timeout, bad object store) refuses.
      if (!kind.ok && !/does not exist in|exists on disk, but not in|Not a valid object name|invalid object name/i.test(kind.err)) throw new Refusal(`[dot-build] could not read ${p} at HEAD: ${kind.err.slice(0, 160)}`);
      if (!kind.ok) newFiles.push(p);
    }
  }
  // Identity is the requester's brief only; packed context and notes are presentation and never enter this hash.
  let assignment = { ...buildAssignment({ ...request, inputs: context.inputs, build, newFiles, repoScope: build && buildExecution(env) === 'host' }), acp_brief_hash: sha256(request.brief), ...(explicitRead ? { scope_paths: explicitRead.scope, read_paths: explicitRead.scope } : {}) };
  let packedPaths = new Set();
  if (context.packBase) ({ assignment, packedPaths } = await packRepoDiff(cwd, assignment, context.packBase, NO_REPO_NOTE));
  else if (context.untracked && !build) assignment.brief = `${UNTRACKED_NOTE}\n\n${assignment.brief}`;
  else if (context.note) assignment.brief = `${context.note}\n\n${assignment.brief}`;
  const input = assignment.inputs[0];
  const base = input?.head_sha ?? context.packBase;
  const reportLocalChanges = context.packBase || context.untracked ||
    (named?.inputs && await checkoutMatchesInput(cwd, input, options?.repoOf));
  const localChanges = reportLocalChanges ? await omittedLocalChanges(cwd, base, packedPaths) : '';
  if (!input) {
    const candidate = base ? ` The candidate pushed commit was ${base}.` : '';
    return { assignment, repositoryContext: `No repository input was submitted.${candidate} The worker sees only the local material included in the brief.${localChanges}` };
  }
  const revision = named?.inputs && !build ? 'pinned' : 'pushed';
  const visibility = context.packBase
    ? 'The brief includes a packed text diff. Local binary, sensitive, symlink, and ignored changes are unseen.'
    : 'The worker reads this commit and the brief. No local diff was included.';
  return { assignment, repositoryContext: `Repository input: ${input.github_repo} at ${revision} commit ${base}. ${visibility}${localChanges}` };
}

// ---------------------------------------------------------------- build tasks
// A brief whose first line is exactly BUILD_MARKER asks the worker for a patch: implementation scope (apply_patch, run_check)
// on the requester's pushed HEAD, task_kind "build" (the delegation gate measures acceptance of these), and a result that
// carries the patch evidence and the verdict commands. Any other brief keeps read-only scope.
// The marker line names the repository paths the worker may read and change: `[dot-build] src/a.py tests/test_a.py`. Implementation
// scope admits no sensitive file in scope (--exclude-sensitive is for read-only work), so a whole-repo scope fails on any
// repository with a .env.example; an explicit list also keeps the worker's reads, and so its usage, small.
export const BUILD_MARKER = '[dot-build]';
const buildLine = /^\[dot-build\]((?:[ \t]+\S+)*)[ \t]*$/;
export const isBuild = brief => typeof brief === 'string' && buildLine.test(brief.split('\n', 1)[0].trim());
export const buildScope = brief => (buildLine.exec(brief.split('\n', 1)[0].trim())?.[1] ?? '').trim().split(/[ \t]+/).filter(Boolean);
export const BUILD_NEEDS_PUSHED = 'a [dot-build] task needs a clean checkout whose HEAD is pushed to a GitHub origin; push first, or use dalan submit with an explicit base_sha';
async function buildCheckoutRefusal(cwd, options) {
  if (!cwd || !(await git(cwd, ['rev-parse', '--is-inside-work-tree'])).ok) return BUILD_NEEDS_PUSHED;
  const status = await git(cwd, ['status', '--porcelain', '--untracked-files=no']);
  if (!status.ok) return BUILD_NEEDS_PUSHED;
  if (status.out) return 'a [dot-build] task needs a clean checkout; commit your changes first, then delegate again';
  const origin = await git(cwd, ['remote', 'get-url', 'origin']);
  if (!origin.ok || !(options?.repoOf ?? githubRepoOf)(origin.out)) return BUILD_NEEDS_PUSHED;
  const head = await git(cwd, ['rev-parse', '--short=12', 'HEAD']);
  if (!head.ok || !/^[a-f0-9]{12,64}$/.test(head.out)) return BUILD_NEEDS_PUSHED;
  const branch = await git(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
  const detached = !(branch.ok && branch.out.startsWith('refs/heads/'));
  const ref = detached ? `refs/heads/dalan/${head.out}` : branch.out;
  const refspec = 'HEAD:' + ref;
  const commandArg = /^[\w./:-]+$/.test(refspec) ? refspec : "'" + refspec.replaceAll("'", "'\\''") + "'";
  const how = detached ? 'HEAD is detached, so if approved to publish, push it as a new branch first' : 'if approved to publish, push this branch first';
  return `a [dot-build] task needs the committed revision on origin; ${how}: git push origin ${commandArg}, then delegate again`;
}
export const BUILD_NEEDS_SCOPE = 'a [dot-build] line must name the files the worker may read and change, e.g. "[dot-build] src/a.py tests/test_a.py"';
// Who may receive a build comes from the operator's owner allowlist because a parent can send a [dot-build] task without
// the delegation gate's offer. The repo exclusion config and credential path terms add further restrictions.
// The current and legacy environment variable names are supported; a missing owner list refuses every build.
export const BUILD_MAX_FILES = 5;
const glob = pattern => new RegExp(`^${pattern.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
function configuredOwners(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const owners = value.split(',').map(owner => owner.trim().toLowerCase());
  if (owners.some(owner => !/^[a-z0-9_.-]+$/.test(owner))) return null;
  return owners;
}
export function buildIneligible(repo, files, env = process.env) {
  const owners = configuredOwners(env.DALAN_ACP_BUILD_OWNERS || env.DOT_ACP_BUILD_OWNERS);
  if (!owners) return '[dot-build] refused: DALAN_ACP_BUILD_OWNERS or DOT_ACP_BUILD_OWNERS must list authorized repository owners';
  const name = String(repo || '').toLowerCase();
  if (!owners.includes(name.split('/')[0])) return `[dot-build] refused: ${repo} is outside the configured owner allowlist`;
  if (files.length > BUILD_MAX_FILES) return `[dot-build] names ${files.length} paths; at most ${BUILD_MAX_FILES}`;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(env.DALAN_ACP_REPO_CONFIG || env.DOT_ACP_REPO_CONFIG || defaultPath(os.homedir(),'.config/dot-bridge/producer.json'), 'utf8')); }
  catch { return '[dot-build] refused: the repo exclusion config is unreadable'; }
  const exclude = cfg?.repo_selection?.exclude, terms = cfg?.deny_path_terms;
  if (!Array.isArray(exclude) || !Array.isArray(terms) || ![...exclude, ...terms].every(x => typeof x === 'string' && x)) return '[dot-build] refused: the repo exclusion config is malformed';
  if (exclude.some(g => glob(g).test(name))) return `[dot-build] refused: ${repo} is excluded by the repo exclusion config`;
  const hit = files.find(f => terms.some(t => f.toLowerCase().includes(t.toLowerCase())));
  if (hit) return `[dot-build] refused: ${hit} matches a credential path term`;
  return null;
}
const BUILD_OUTPUT = 'A patch: make the change with apply_patch, run the named check with run_check, then finish with a short summary, the check result and anything you could not do.';

// Where a build runs its checks. The bridge applies the patch and runs the repo's named checks only on host execution
// (run_check, and the default check it runs itself before finish); the profile default is often none, which leaves a
// delegated build unchecked. Host checks need the operator's opt-in on the bridge, so the adapter asks for host only
// when DALAN_ACP_BUILD_EXECUTION (legacy DOT_ACP_BUILD_EXECUTION) says so. Unset keeps the profile default.
export function buildExecution(env = process.env) {
  const value = env.DALAN_ACP_BUILD_EXECUTION || env.DOT_ACP_BUILD_EXECUTION || '';
  if (!value) return null;
  if (!['none', 'worker', 'host'].includes(value)) throw new Refusal(`DALAN_ACP_BUILD_EXECUTION must be none, worker or host, not ${value.slice(0, 40)}`);
  return value;
}

// repoScope: on host execution the bridge's checks run only on a whole-repository scope (src/host-execution-policy.mjs#hostCheckRefusal
// refuses a narrow one), so a host build reads and changes the repository with sensitive paths excluded at submit, as the
// fleet's own host builds do. The [dot-build] list still names the files the change is about and stays in the brief.
export function buildAssignment({ requestId, brief, inputs, validUntil, build = false, newFiles = [], repoScope = false }) {
  const created = build ? newFiles : [];
  return {
    schema_version: 1, request_id: requestId, brief, inputs,
    ...(inputs.length ? { scope_paths: build && !repoScope ? buildScope(brief).filter(p => !created.includes(p)) : ['.'] } : {}),
    ...(inputs.length && created.length ? { output_paths: created } : {}),
    expected_output: build ? BUILD_OUTPUT : 'A complete answer as plain text. Put the result in the finish call.' +
      (inputs.length ? ' When asked to run checks, use your own permitted tools on the authorized files at the pinned commit. '+
        'Use a disposable checkout only if your repository grant permits it, or use the granted scoped file set. '+
        'Leave the source unchanged and do not push. Record each command and exit code in finish.runs. '+
        'If the workspace, shell, or other required access is unavailable, report that limit and which checks did not run.' : ''),
    execution_scope: build ? 'implementation' : 'read-only', valid_until: validUntil,
  };
}

const PREVIEW_BYTES = 3072;
const CODE_COMMENT = /^(?:\/\/|\/\*|\*|#(?!\s*(?:include\b|!\/))|--|<!--)/;
function addedProse(patch) {
  const prose = [];
  let file = null;
  for (const line of patch.split('\n')) {
    const header = /^\+\+\+ b\/(.+)$/.exec(line);
    if (header) { file = header[1]; continue; }
    if (!line.startsWith('+') || line.startsWith('+++') || !file) continue;
    const content = line.slice(1);
    if (/\.md$/i.test(file) || CODE_COMMENT.test(content.trim())) prose.push(`${file}: ${content}`);
  }
  return prose.join('\n');
}
// Redact first, then clip, so a token cut by the clip cannot leave a prefix behind.
const clip = (value, max) => redactLogEntry(String(value)).slice(0, max);
const SEVERITIES = new Set(['info', 'low', 'minor', 'medium', 'warning', 'high', 'major', 'error', 'critical']);
const FINDING_TEXT_KEYS = ['text', 'message', 'description', 'suggestion'];
const FINDING_LABEL_KEYS = ['rule', 'type'];
// Keep only known string fields of a finding. Arrays, objects and unknown severities are dropped, so nothing reaches
// the result text without passing through the redactor as one string.
function sanitizeFinding(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return {};
  const out = {};
  if (typeof f.severity === 'string' && SEVERITIES.has(f.severity.toLowerCase())) out.severity = f.severity.toLowerCase();
  for (const k of FINDING_LABEL_KEYS) if (typeof f[k] === 'string') out[k] = clip(f[k], 80);
  for (const k of FINDING_TEXT_KEYS) if (typeof f[k] === 'string') out[k] = clip(f[k], 4000);
  return out;
}
// The checker gets only what it needs to start: no inherited credentials, a throwaway HOME, and a fixed PATH
// (the running node's directory plus the system directories) so the host PATH text and entries are not inherited.
const checkerPath = () => [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);
const checkerEnv = home => ({ PATH: checkerPath(), HOME: home, TMPDIR: home, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC' });
// Containment guarantee (not a sandbox): on timeout or completion the checker's process group is killed, and so is
// every descendant still linked to it by parent pid at that moment, even one that started its own session. A
// descendant that was already orphaned (its parent exited first), or that forks during the kill, can escape. There is
// no sound containment without a sandbox or cgroup, so the checker also runs only when the host-check policy allows
// unsandboxed host execution, and it must be a trusted local data-only command, not a security boundary.
function descendantPids(rootPid) {
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 }).trim().split('\n').map(l => l.trim().split(/\s+/).map(Number));
  const kids = new Map();
  for (const [pid, ppid] of rows) { if (!kids.has(ppid)) kids.set(ppid, []); kids.get(ppid).push(pid); }
  const found = [], queue = [rootPid];
  while (queue.length) for (const pid of kids.get(queue.pop()) ?? []) { found.push(pid); queue.push(pid); }
  return found;
}
// Optional prose check of a build patch: pipes the added prose lines to an owner-configured linter command.
export function runBuildProseCheck(repo, patch, env = process.env, { refusal = hostCheckRefusal, timeoutMs = 30000, descendants = descendantPids } = {}) {
  const ownersName = 'DALAN_ACP_PROSE_CHECK_OWNERS';
  const command = env.DALAN_ACP_PROSE_CHECK;
  const owners = configuredOwners(env[ownersName]);
  if (env[ownersName] && !owners) return Promise.resolve({ status: 'ERROR', detail: `invalid ${ownersName}` });
  if (!owners || !owners.includes(String(repo || '').toLowerCase().split('/')[0])) return Promise.resolve(null);
  if (patch === null || patch === undefined) return Promise.resolve({ status: 'ERROR', detail: 'patch unavailable' });
  if (!command) return Promise.resolve({ status: 'ERROR', detail: 'prose check command not configured' });
  const refused = refusal();
  if (refused) return Promise.resolve({ status: 'ERROR', detail: `skipped: host checks refused (${clip(refused, 160)})` });
  const prose = addedProse(Buffer.from(patch).toString('utf8'));
  return new Promise(resolve => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'prose-check-'));
    const child = spawn(command, ['check', '--stdin', '--kind', 'doc', '--json'], { env: checkerEnv(home), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const killTree = () => {
      let tracked;
      try { tracked = descendants(child.pid); } catch { tracked = null; }
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      for (const pid of tracked ?? []) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      return tracked !== null;
    };
    let stdout = '', stderr = '', settled = false;
    const finish = result => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (killTree()) fs.rmSync(home, { recursive: true, force: true });
      else result = { ...result, status: 'ERROR', detail: `process inspection failed; temporary files retained at ${home}`, cleanupHome: home };
      resolve(result);
    };
    const timer = setTimeout(() => finish({ status: 'ERROR', detail: 'timed out' }), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { if (stdout.length < 256000) stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { if (stderr.length < 4000) stderr += chunk; });
    child.on('error', error => finish({ status: 'ERROR', detail: error.code === 'ENOENT' ? 'command not found' : clip(error.message, 300) }));
    child.on('close', code => {
      let result;
      try { result = JSON.parse(stdout); }
      catch { finish({ status: 'ERROR', detail: `invalid JSON output${stderr.trim() ? ' (checker stderr withheld: the shared redactor does not recognize every opaque credential shape)' : ''}` }); return; }
      const findings = Array.isArray(result.findings) ? result.findings : [];
      finish({ status: code === 0 ? 'PASS' : 'FAIL', findings: findings.slice(0, 3).map(sanitizeFinding), detail: code === 0 ? null : `exit ${code}` });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prose);
  });
}
function proseCheckText(verdict) {
  if (!verdict) return null;
  if (verdict.status === 'ERROR') return `prose check: ERROR (${verdict.detail})`;
  const findings = verdict.findings?.length
    ? `; top findings: ${verdict.findings.map(sanitizeFinding).map(f => {
      const detail = f.text ?? f.message ?? f.description ?? f.suggestion;
      return `${f.severity ?? 'medium'} ${f.rule ?? f.type ?? 'finding'}${detail ? `: ${clip(detail, 240)}` : ''}`;
    }).join(' | ')}`
    : '; no findings';
  return `prose check: ${verdict.status}${verdict.detail ? ` (${verdict.detail})` : ''}${findings}`;
}
function diffstat(patch) {
  const files = new Map();
  let file = null;
  for (const line of patch.split('\n')) {
    const head = /^diff --git a\/(\S+) b\/(\S+)/.exec(line);
    if (head) { file = head[2]; files.set(file, { add: 0, del: 0 }); continue; }
    if (!file || line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) files.get(file).add++;
    else if (line.startsWith('-')) files.get(file).del++;
  }
  return [...files].map(([f, n]) => `  ${f} +${n.add} -${n.del}`);
}
// One line that asks the requester for the one word that records what the result was worth.
export const decideHint = rid => `decide: dalan decide ${rid} accepted|applied|useful_no_change|useful_negative|not_useful`;
// A build answer includes the worker's result, patch evidence and owner-decision instructions.
// patch is the artifact's bytes (Buffer or string) or null when it could not be read.
// Publication is best effort: keep all build evidence and the patch on every failure.
export async function materializeBuildResult(row, text, patch, proseCheck, {cwd, getCurrent, timeoutMs}) {
  let publication;
  try {
    const result=await materialize({id:row.request_id, got:row, dir:cwd, recheck:getCurrent,
      grantFile:path.join(os.homedir(),'.config/dot-bridge/materialize.json'),
      download:async()=>patch, standingOnly:true, fetchBase:true, timeoutMs});
    publication=result;
  } catch(error) {
    publication={published:false,reason:publicationFailureText(error),
      remote_effect:error?.remote_effect,cleanup_pending:error?.cleanup_pending===true};
  }
  return buildResultText(row,text,patch,proseCheck,publication);
}

export function workerRunEvidenceLines(row) {
  const lines = [];
  const runs = (row.worker_runs ?? []).map(run => `${run.command} exit ${run.exit_code}`);
  if (runs.length) lines.push(`worker runs (worker_reported, not checked by the bridge): ${runs.join('; ')}`);
  if (row.worker_run_limit) lines.push(`worker run limit (worker_reported): ${row.worker_run_limit}`);
  return lines;
}

export function buildResultText(row, text, patch, proseCheck = null, publication = null) {
  const rid = row.request_id, ev = row.report?.workspace_evidence ?? {}, input = row.assignment?.inputs?.[0] ?? {};
  const art = ev.patch_artifact;
  const published=publication?.published === true && /^[a-f0-9]{40}$/.test(publication.verified_head_sha ?? '');
  const lines = [];
  if (published) {
    lines.push('Published and verified by Dalan.',
      `Branch: ${publication.branch}`, `Draft PR: ${publication.pr_url}`,
      `Verified head SHA: ${publication.verified_head_sha} (remote head matches the sealed patch and pinned base)`,
      '', 'Worker report (before publication verification):');
  }
  lines.push(text, '', `--- worker build evidence (request ${rid}) ---`, `base: ${input.github_repo ?? '?'}@${ev.base_sha ?? input.base_sha ?? '?'}`);
  const checks = (ev.checks ?? []).map(c => `${c.check_id} ${c.status}${c.exit_code === null || c.exit_code === undefined ? '' : ` exit ${c.exit_code}`} on diff ${String(c.diff_sha256 ?? '').slice(0, 12)}${c.check_summary?`; ${c.check_summary}`:''}`);
  const skippedReason=ev.checks_skipped?.at(-1)?.reason;
  // A check from an older diff does not cover this one: then the skip reason still explains the current diff.
  const currentChecked = (ev.checks ?? []).some(c => c.applies_to_current_diff === true);
  lines.push(`worker checks: ${checks.length ? checks.join('; ') : 'none run'}${skippedReason && !currentChecked ? ` (check not run${checks.length ? ' on the current diff' : ''}: ${skippedReason})` : ''}`);
  lines.push(...workerRunEvidenceLines(row));
  if (proseCheck) lines.push(proseCheckText(proseCheck));
  const remote = published ? null : publication?.remote_effect;
  if (remote) {
    lines.push(`Publication unverified: ${publication.reason}`);
    const branchStatus = remote.branch_state === 'push_succeeded' ? 'Branch push succeeded'
      : remote.branch_state === 'observed' ? 'Observed remote branch' : 'Branch push unconfirmed';
    lines.push(`${branchStatus}: ${remote.branch}.`);
    if (remote.draft_attempted) lines.push('A draft pull request may already exist.');
  } else if (!published && publication) {
    lines.push(typeof publication === 'string' ? publication : `Not published: ${publication.reason ?? 'head not verified'}`);
  }
  if (publication?.cleanup_pending) lines.push('Temporary checkout cleanup is pending on the publication host.');
  if (!art?.artifact_id || !art.size) lines.push('patch: none (empty diff). Nothing to apply.');
  else {
    const body = patch === null || patch === undefined ? null : Buffer.from(patch).toString('utf8');
    lines.push(`patch: ${art.size} bytes, sha256 ${art.sha256}, artifact ${art.artifact_id}`);
    if (body !== null) lines.push(...diffstat(body), body.length <= PREVIEW_BYTES ? `\`\`\`diff\n${body}\`\`\`` : `(preview omitted: over ${PREVIEW_BYTES} bytes)`);
    lines.push(`Fetch: dalan get ${rid} --json >/dev/null && dalan artifact ${art.artifact_id} --output <file>`);
  }
  if (published) {
    lines.push(`Next: review the published draft and its checks. ${decideHint(rid)}`);
    return lines.join('\n');
  }
  if (remote) {
    lines.push(`Next: Check the existing branch and any draft before retrying. ${decideHint(rid)}`);
    return lines.join('\n');
  }
  lines.push(`Next: on a clean checkout of that base, git apply the patch, re-run the tests yourself, push only if they pass. Then record the verdict: dalan accept ${rid}, or dalan reject ${rid} --note '<why>'. The delegation gate offers the worker builds only while these verdicts stay good.`);
  lines.push(`Or apply it for you: dalan apply ${rid} [--dir <checkout>] (checks the digest and base, then records applied). ${decideHint(rid)}`);
  return lines.join('\n');
}
