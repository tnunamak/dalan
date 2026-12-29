import { buildTestSummary } from './build-test-summary.mjs';
import { decideLine } from './inbox.mjs';
import { requesterVerification, verificationLines } from './forge-verification.mjs';
import { workerRunEvidenceLines } from './worker-runs.mjs';
import { checkEvidenceLines } from './get-summary.mjs';
import { isRequesterResultChecking } from './requester-result-view.mjs';
import { adviceFromVerdict } from './requester-advice.mjs';
import { isOwnerWorkReply } from './owner-report-return.mjs';
export { workerRunEvidenceLines };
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
import { bridgeSuffixContext, isLiteralScopePath, submissionLimits, withheldRepoPath } from './submission-policy.mjs';
import { readablePath } from './path-syntax.mjs';
import { readOrCreateSecret, ownerToken } from './owner-capability.mjs';
import { CONTINUE_PROMPT, promptText, unknownEnvelope, unwrapUserRequest, isT3RuntimeBlock, parseIdentity, delegatedRole } from '../integrations/t3/acp-kit/src/t3-envelope.mjs';
import { resolveRepositoryPin } from './requester-defaults.mjs';
import { buildRepositoryPolicy, configuredOwners } from './requester-repo-policy.mjs';
import { validPrBase } from './publication-binding.mjs';
import { resolveGithubCommit } from './requester-defaults.mjs';
import { adminSocketPath } from './admin-socket.mjs';
export { adminRequest, adminRequestThroughRestart, BridgeError, transient } from './admin-http-client.mjs';
import { acquireLock, LockBusyError } from '../integrations/t3/acp-kit/src/lock.mjs';
// Shared with external ACP adapters: integrations/t3/acp-kit.
export { readOrCreateSecret, ownerToken, CONTINUE_PROMPT, promptText, unwrapUserRequest, isT3RuntimeBlock };

export const sha256 = text => createHash('sha256').update(text).digest('hex');
const idPattern = /^[-\w]{8,128}$/;

export function paths(env = process.env) {
  const home = env.DALAN_HOME ? path.resolve(env.DALAN_HOME) : os.homedir();
  return {
    socket: env.DOT_ACP_SOCKET || adminSocketPath(defaultPath(home,'.local/share/dot-bridge')),
    secretFile: env.DOT_ACP_SECRET_FILE || defaultPath(home,'.config/dot-bridge/acp-secret'),
    stateDir: env.DOT_ACP_STATE_DIR || defaultPath(home,'.local/state/dot-bridge/acp'),
  };
}

// One notice for each outage of a turn, even when several separate calls need to retry: a new one only when no call had to
// retry for three minutes (one call tries for two and a half).
export function createRestartNotice(say, now = Date.now) {
  let last = -Infinity;
  return () => {
    const fresh = now() - last > 180_000;
    last = now();
    if (fresh) return say('agent_message_chunk', 'Dalan is not answering. This chat goes on trying.\n');
  };
}

const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
// Raw artifact bytes (the admin route answers octet-stream, not JSON) are best-effort
// evidence. A failed or oversized read resolves null.
export function adminArtifact(socket, artifactId, token, timeoutMs = 5000, wallClockMs = 30_000, { maxBytes = MAX_ARTIFACT_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return Promise.resolve(null);
  const limit = Math.min(maxBytes, MAX_ARTIFACT_BYTES);
  return new Promise(resolve => {
    let timer, settled = false;
    const finish = value => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      resolve(value);
      return true;
    };
    const abort = () => { if (finish(null)) req.destroy(); };
    const req = http.request({ socketPath: socket, path: `/artifact?id=${encodeURIComponent(artifactId)}`, headers: { 'x-owner-capability': token } }, res => {
      if (res.statusCode !== 200 || Number(res.headers['content-length']) > limit) {
        abort();
        return;
      }
      const chunks = [], digest = createHash('sha256');
      let received = 0;
      res.on('data', chunk => {
        if (settled) return;
        received += chunk.length;
        if (received > limit) { abort(); return; }
        digest.update(chunk);
        chunks.push(chunk);
      });
      res.on('error', () => finish(null));
      res.on('aborted', () => finish(null));
      res.on('end', () => {
        if (settled) return;
        finish(digest.digest('hex') === res.headers['x-artifact-sha256'] ? Buffer.concat(chunks, received) : null);
      });
    });
    req.on('error', () => finish(null));
    req.setTimeout(timeoutMs, abort);
    timer = setTimeout(abort, wallClockMs);
    req.end();
  });
}

// ---------------------------------------------------------------- brief and ids
// The brief the worker sees is the prompt without the router's token line. The root decision id keys the bridge request.
// T3's delegate_task puts `Act as the <role> sub-agent for this task.\n\n` before the task for every role except general
// (and none); parseIdentity strips it, because otherwise the token line and a [dot-build] line are no longer first.
export function parsePrompt(prompt, { worker = null } = {}) {
  if (unknownEnvelope(prompt)) {
    throw new Refusal("Dalan cannot tell the task from T3 Code's own rules. Nothing was sent. If your task quotes those rules, put the quote in a code block and try again. If it does not, T3 Code has changed its form: update Dalan, or send the job with dalan submit.");
  }
  const legacy = parseIdentity(prompt, { prefix: 'dot-decision', idPattern });
  const { id: root, text, brief } = worker === 'muse' && legacy.text.startsWith('[muse-decision:')
    ? parseIdentity(prompt, { prefix: 'muse-decision', idPattern })
    : legacy;
  // Without a token the identity is the text after the T3 preamble, so a resend with or without a role maps to one request.
  const lines = brief.split('\n');
  let priority = 'normal', requirements = [];
  while (/^(?:priority|requires):/.test(lines[0] ?? '') || /^publication:/i.test(lines[0] ?? '')) {
    const line = lines.shift();
    if (/^publication:/i.test(line)) {
      validateAcpPublication(line.slice('publication:'.length).trim().toLowerCase());
    } else if (line.startsWith('priority:')) {
      priority = line.slice(9).trim();
      if (!['normal', 'background'].includes(priority)) throw new Refusal('priority must be normal or background');
    } else requirements = line.slice(9).trim().split(/[,\s]+/).filter(Boolean);
  }
  let body = lines.join('\n').trim();
  // delegate_task role "implementation" is the host's typed request for a change, so it asks for a build exactly as a
  // [dot-build] first line does. An explicit marker, read intent, follow-up, correction or the refused [muse-build] line
  // keeps its own meaning.
  const asBuild = delegatedRole(prompt) === 'implementation' && !isBuild(body) &&
    !/^\s*(?:\[(?:dalan-read|muse-build)\b|Follow-up(?:\s|$)|Correct [-\w]{8,128}\r?\n)/i.test(body);
  if (asBuild) body = `${BUILD_MARKER}\n${body}`;
  // Anonymous retries share an identity only within the selected worker. A build and a read of the same text are different work.
  const keyed = asBuild ? `${BUILD_MARKER}\n${text}` : text;
  const identity = worker === null ? keyed : JSON.stringify([worker, keyed]);
  return { brief: body, priority, requirements, root, requestRoot: root ?? `acp-${sha256(identity).slice(0, 24)}` };
}
export const nativeContinuingHandle=id=>'sg_'+sha256('native-acp-continuation-v1:'+id);
export function parseNativeFollow(brief) {
  if(!/^Follow-up(?:\s|$)/i.test(brief))return null;
  const match=/^Follow-up ([-\w]{8,128})\r?\n([\s\S]+)$/i.exec(brief);
  if(!match||!match[2].trim())throw new Refusal('Use Follow-up WORK_ID on the first line and the new task below it. No work was submitted.');
  return {prior:match[1],brief:match[2].trim()};
}

// Attempt 1 is the root itself. After a cancelled or expired row the next attempt is `<root>_r<n>` (the bridge accepts only
// [-\w] in a request id, so the doc's `#` separator cannot be used).
export const attemptId = (root, n) => {
  const id = n === 1 ? root : `${root}_r${n}`;
  return idPattern.test(id) ? id : `acp-${sha256(id).slice(0, 24)}`;
};

// The caller supplies its existing owner-authenticated transport. An ACP
// reconnect or callback cannot substitute a different request or result.
export async function readAcpOwnerResult(call,requestId,{signal,admission=false,readers=null}={}) {
  const receive=readers?`&receive=recover&reader=${encodeURIComponent(readers.join(','))}`:'';
  const row=await call(`/get?id=${encodeURIComponent(requestId)}&peek=1${admission?'&admission=1':''}${receive}`,requestId,{signal});
  return requireAcpOwnerResult(row,requestId);
}

export function requireAcpOwnerResult(row,requestId,receiptId=null) {
  if(!isOwnerWorkReply(row,requestId,receiptId))
    throw new Refusal('The bridge could not confirm the original work receipt. No replacement was submitted.','adapter_error',
      {code:'work_receipt_unconfirmed',failure_type_source:'dot_acp_bridge_response'});
  return row;
}

// ---------------------------------------------------------------- eligibility
// failure_type is the closed vocabulary of src/failure-type.mjs; verdict/reasons come from the bridge's work-order compiler.
export class Refusal extends Error {
  constructor(message, failure_type = 'admission_refused', extra = {}) { super(message); this.failure_type = failure_type; Object.assign(this, extra); }
}
// The words a requester reads for a typed refusal: each reason with its fix, plus the byte accounting when a limit is the cause.
export function verdictRefusal(order) {
  const advice=adviceFromVerdict(order);
  const lines = (order.reasons ?? []).map(r => `${r.message}${r.candidates?.length ? ` (did you mean ${r.candidates.join(' or ')}?)` : ''}. Fix: ${r.fix}`);
  const retry = order.verdict === 'defer' && order.retry_after_seconds ? ` Retry in about ${Math.round(order.retry_after_seconds / 60) || 1} min.` : '';
  const failure_type=order.verdict==='defer'?'deferred':order.verdict==='clarify'?'clarification_required':'admission_refused';
  return new Refusal(`${lines.join(' | ')}${retry}`, failure_type, { verdict: order.verdict, reasons: order.reasons, bytes: order.bytes, ...(advice.length?{requester_advice:advice}:{}), failure_type_source:'bridge_work_order_verdict' });
}

// Resolve from the bridge's roster, never by assuming a particular worker name.
export function resolveAcpDefaultWorker(status) {
  const names = Object.keys(status.dispatch?.by_worker ?? status.by_worker ?? {}).sort();
  const selected = status.default_worker;
  if (typeof selected === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(selected)
      && (!names.length || names.includes(selected))) return selected;
  if (names.length === 1) return names[0];
  const code = names.length ? 'default_worker_ambiguous' : 'default_worker_missing';
  const message = names.length ? 'Choose a worker: ' + names.join(', ') + '.' : 'No default worker is configured.';
  const fix = 'Set DOT_ACP_WORKER in your ACP adapter configuration.';
  throw new Refusal(message + ' No work was submitted. ' + fix, 'clarification_required', {
    code, action: 'submit', verdict: 'clarify', request_certainty: 'declined',
    reasons: [{ code, message, fix, ...(names.length ? { candidates: names } : {}) }],
  });
}

export function unnamedWorkerRefusal(status, worker) {
  const workers = Object.entries(status.by_worker ?? {});
  if (worker || workers.length <= 1) return null;
  const available = workers.filter(([, state]) =>
    !state?.paused && !(state?.worker_break?.active && state.worker_break.source === 'owner')
  ).map(([name]) => name).sort();
  return `${available.length ? 'Choose one of these available workers: '+available.join(', ')+'.' : 'No worker is currently available.'} Re-file with --worker NAME.`;
}

// `queued` is the number of jobs ahead of a new one: the same count the minutes estimate uses.
export function expectedWait(status, worker) {
  const live = status?.by_worker?.[worker], dispatch = status?.dispatch?.by_worker?.[worker];
  const count = (...values) => values.find(value => Number.isSafeInteger(value) && value >= 0) ?? null;
  const queued = count(dispatch?.queued_ahead, live?.queued_normal, dispatch?.queued_normal);
  const free_lanes = count(dispatch?.free_lanes, live?.free_lanes);
  const state = live?.paused || dispatch?.paused || status?.paused ? 'paused' : dispatch?.state ?? live?.state ?? 'unknown';
  const median = status?.median_job_minutes;
  let minutes_estimate = null;
  // The wait is for the jobs ahead of this one; counting the job itself would
  // estimate a full median job even on an empty queue with a free lane.
  const ahead = queued;
  if (state !== 'paused' && free_lanes > 0 && ahead !== null) {
    if (ahead === 0) minutes_estimate = 0;
    else if (Number.isFinite(median) && median > 0) {
      const estimate = Math.floor(ahead / free_lanes) * median;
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
  if (status.paused) return `worker paused${status.paused_until ? ` until ${status.paused_until}` : ''}${status.pause_reason ? `: ${status.pause_reason}` : ''}`;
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
export const withoutNote = (brief,assignment) => {
  const note = NOTES.find(n => brief.startsWith(`${n}\n\n`));
  return stripPacked(note ? brief.slice(note.length + 2) : brief,bridgeSuffixContext(assignment));
};
// allowedRepos is a list of names or a function that returns the canonical name of an allowed repository, or null.
function allowedName(allowedRepos, repo) {
  if (typeof allowedRepos === 'function') return allowedRepos(repo) ?? null;
  return new Map(Array.from(allowedRepos, name => [String(name).toLowerCase(), name])).get(repo.toLowerCase()) ?? null;
}
// Whole-repository links (github.com/owner/repo) a brief names, distinct and in order. A link into the repository (/blob/,
// /pull/, /tree/ and so on) names a file or a change, not the repository to work in, so it is not counted.
export function mentionedRepos(text) {
  const found = new Map();
  for (const m of String(text ?? '').matchAll(/(?<![\w.\/@-])(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9][\w-]*)\/([A-Za-z0-9][\w.-]*)(?![\w\/-])/gi)) {
    const name = m[2].replace(/\.+$/, '').replace(/\.git$/i, '');
    const key = `${m[1]}/${name}`.toLowerCase();
    if (name && !found.has(key)) found.set(key, `${m[1]}/${name}`);
  }
  return [...found.values()];
}
const repoRevisionMentions = text => [...text.matchAll(/(?<![A-Za-z0-9_.\/:@\\-])(?:https:\/\/github\.com\/([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)\/pull\/([1-9]\d*)|([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)@([0-9a-f]{40}|[0-9a-f]{7,39}))(?![A-Za-z0-9_\/@\\-]|\.[A-Za-z0-9])/ig)];
// Parse an explicit repository mention without granting access or performing network I/O.
export function namedRepoInputs(text, allowedRepos = []) {
  if (typeof text !== 'string') return null;
  const match = repoRevisionMentions(text)[0];
  if (!match) return null;
  const [, pullRepo, pullNumber, shaRepo, revision] = match;
  const repo = pullRepo ?? shaRepo;
  const githubRepo = allowedName(allowedRepos, repo);
  if (!githubRepo) return { refused: 'repo_not_allowed', repo };
  if (pullRepo) {
    const pr = Number(pullNumber);
    return Number.isSafeInteger(pr) ? { needs_head: true, repo: githubRepo, pr } : { refused:'unresolved_repo', repo };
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
  if (Object.hasOwn(request, 'publication')) validateAcpPublication(request.publication);
  // A text-only worker cannot open host files, so a brief that names one would end BLOCKED after a wake-up cycle. Refuse
  // at submit, while the sender can still paste the content. URLs and repository-relative names are allowed.
  if (env.DOT_ACP_TEXT_ONLY === '1') {
    const hostPath = request.brief.match(/(?<![\w:/.-])(?:~\/|\/(?:home|Users|tmp|root|var|etc|mnt|opt)\/)[^\s'"`)<>]+/);
    if (hostPath) throw new Refusal(`text-only worker: the brief names a local path (${hostPath[0].slice(0, 80)}) that the worker cannot read; paste the needed content into the brief instead`);
  }
  const textOnly = env.DOT_ACP_TEXT_ONLY === '1';
  // Keep the shared build directive explicit instead of silently sending this as a review.
  if (/^\s*\[muse-build\](?:[ \t]|$)/i.test(request.brief.split(/\r?\n/, 1)[0])) {
    throw new Refusal('Unsupported [muse-build] directive. Use [dot-build] for builds on any worker.');
  }
  const build = isBuild(request.brief);
  const explicitRead = explicitReadIntent(request.brief);
  // Without an explicit list, a named repository is allowed when a build of it would be: its owner is in the configured owner
  // list and no exclusion rule covers it (the same rules as buildIneligible, so a review reads what a build may read).
  const hint = 'File it as a backlog row instead, or name owner/repo@FULL_SHA';
  const refuseNamed = (code, reason) => new Refusal(`${reason}. ${hint}`, 'admission_refused', {code, refused: code});
  const candidates = build ? repoRevisionMentions(request.brief) : [];
  const exactChoices = new Set(candidates.map(([,pr,n,repo,sha]) => pr ? `${pr.toLowerCase()}#${n}` : `${repo.toLowerCase()}@${sha.toLowerCase()}`));
  if (exactChoices.size > 1) throw refuseNamed('ambiguous_repo', 'The brief names more than one exact repository revision');
  const allowedBuildRepo = repo => buildIneligible(repo, [], env) === null &&
    (options?.allowedRepos === undefined || String(allowedName(options.allowedRepos, repo)).toLowerCase() === repo.toLowerCase());
  const allowedNamed = build ? repo => allowedBuildRepo(repo) ? repo : null :
    options?.allowedRepos ?? (repo => buildIneligible(repo, [], env) === null ? repo : null);
  const named = namedRepoInputs(explicitRead ? `${explicitRead.repo}@${explicitRead.sha}` : request.brief, allowedNamed);
  if (named?.refused) {
    const reason = named.refused === 'short_sha' ? 'The named revision is abbreviated' : 'The named repository is outside the configured allowlist';
    throw refuseNamed(named.refused, reason);
  }
  if (named?.needs_head && (!build || textOnly)) throw refuseNamed('unresolved_repo', 'The pull request head is not pinned');
  if (named?.inputs && textOnly) throw refuseNamed('unresolved_repo', 'This worker has no repository access');
  let context, selected = null;
  if (named?.inputs && !build) {
    context = named;
  } else if (build && !textOnly) {
    ({ context, selected } = await buildRepository(cwd, request.brief, named, options, allowedBuildRepo, refuseNamed));
  } else {
    context = textOnly ? { inputs: [], note: TEXT_ONLY_NOTE } : await repoInputs(cwd, options);
    // Outside a repository, the one allowed repository the brief links is what a read works on. A link never replaces the
    // current checkout: the brief may only refer to it. The requester is told instead (see `linkedOnly`).
    const [linked, second] = textOnly || context.inputs.length || context.note ? [] : mentionedRepos(request.brief);
    const repo = linked && !second && allowedName(allowedNamed, linked);
    if (repo) try {
      const sha = await resolveRepositoryPin(repo, undefined, {resolve: options?.resolveCommit, allowRepository: name => !!allowedName(allowedNamed, name)});
      context = { inputs: [{ github_repo: repo, base_sha: sha, head_sha: sha }] };
      selected = 'default branch';
    } catch { /* The job goes out without a repository, as before, and the requester is told. */ }
  }
  if (!build && !cwd && !context.inputs.length && !context.note) context = { ...context, note: TEXT_ONLY_NOTE };
  // A build patch applies to one published commit: no packed local diff, no text-only fallback and no read-only downgrade.
  if (build && (!context.inputs.length || context.packBase || context.note || context.untracked)) {
    if (textOnly) throw new Refusal(BUILD_NEEDS_PUSHED, 'admission_refused', { code: 'build_needs_repository', refused: 'build_needs_repository' });
    const { message, code } = await buildCheckoutRefusal(cwd, options);
    throw new Refusal(message, 'admission_refused', { code, refused: code });
  }
  let denyPathTerms;
  let brief=request.brief;
  if (build) {
    const policy = buildRepositoryPolicy(context.inputs[0].github_repo, env);
    if (policy.reason) throw refuseNamed('repo_not_allowed', policy.reason);
    denyPathTerms = policy.terms;
    const [marker,...body]=brief.split('\n');
    // A name term never withholds a tracked file; admission applies the terms to paths that are not tracked at the pinned base.
    const hints=marker.trim().split(/[ 	]+/).slice(1)
      .filter(file=>!withheldRepoPath(file));
    brief=[[BUILD_MARKER,...hints].join(' '),...body].join('\n');
  }
  // Identity is the requester's brief only; packed context and notes are presentation and never enter this hash.
  let assignment = { ...buildAssignment({ ...request, brief, inputs: context.inputs, build, denyPathTerms }), acp_brief_hash: sha256(request.brief), ...(explicitRead ? { scope_paths: explicitRead.scope, read_paths: explicitRead.scope } : {}) };
  let packedPaths = new Set();
  if (context.packBase) ({ assignment, packedPaths } = await packRepoDiff(cwd, assignment, context.packBase, NO_REPO_NOTE));
  else if (context.untracked && !build) assignment.brief = `${UNTRACKED_NOTE}\n\n${assignment.brief}`;
  else if (context.note) assignment.brief = `${context.note}\n\n${assignment.brief}`;
  const input = assignment.inputs[0];
  const base = input?.head_sha ?? context.packBase;
  const matchesCheckout = (named?.inputs || selected) && await checkoutMatchesInput(cwd, input, options?.repoOf);
  const reportLocalChanges = context.packBase || context.untracked || matchesCheckout;
  const localChanges = reportLocalChanges ? await omittedLocalChanges(cwd, base, packedPaths) : '';
  // Say once that a read returns no patch, so a requester that wanted a change can resend it before the worker starts.
  const readOnly = build ? '' : ` Read-only: the worker answers in text and changes no files. For a patch, delegate with role implementation or put ${BUILD_MARKER} on the first line.`;
  const linkedOnly = build ? [] : mentionedRepos(request.brief).filter(repo => !assignment.inputs.some(item => item.github_repo?.toLowerCase() === repo.toLowerCase()));
  const notIncluded = linkedOnly.length ? ` Not included: ${linkedOnly.slice(0, 4).join(', ')}, which the brief only links. To have the worker read one, name it as owner/repo@FULL_SHA.` : '';
  if (!input) {
    const candidate = base ? ` The candidate pushed commit was ${base}.` : '';
    return { assignment, repositoryContext: `No repository input was submitted.${candidate} The worker sees only the local material included in the brief.${notIncluded}${readOnly}${localChanges}` };
  }
  const revision = selected ?? (named?.inputs && !build ? 'pinned' : 'pushed');
  const visibility = context.packBase
    ? 'The brief includes a packed text diff. Local binary, sensitive, symlink, and ignored changes are unseen.'
    : 'The worker reads this commit and the brief. No local diff was included.';
  // A build of another repository cannot be applied to this checkout; say where it applies.
  const elsewhere = build && selected && !matchesCheckout
    ? ` The current directory is not a checkout of ${input.github_repo}; apply the result with dalan apply <id> --dir <a checkout of ${input.github_repo}>.` : '';
  const resultLine = build ? ' Patch only; no branch or draft will be created.' : '';
  return { assignment, repositoryContext: `Repository input: ${input.github_repo} at ${revision} commit ${base}. ${visibility}${notIncluded}${readOnly}${elsewhere}${resultLine}${localChanges}` };
}

// The repository a build works in (v3, native-route build input). The brief names repositories with a full-SHA pin, a pull
// request link or a whole-repository link.
// 1. If it names the current checkout's repository, or names none, the build uses the current checkout, which must be
//    clean with HEAD on origin (the caller refuses unpublished work). A pin of that repository must be that HEAD.
// 2. Otherwise it must name exactly one repository: the pin, the pull request head or the default branch, resolved now.
// Resolution reads only the public commit name; the bridge still checks the pin, scope and worker grant.
async function buildRepository(cwd, brief, named, options, allowedBuildRepo, refuseNamed) {
  const pinned = async (repo, ref, label) => {
    let sha;
    try { sha = await resolveRepositoryPin(repo, ref, {resolve:options?.resolveCommit, allowRepository:allowedBuildRepo}); }
    catch (error) { throw refuseNamed(error.code === 'repo_not_allowed' ? error.code : 'base_unresolved', `Could not resolve ${label} of ${repo} to an allowed pushed commit`); }
    return { context: { inputs: [{ github_repo: repo, base_sha: sha, head_sha: sha }] }, selected: label };
  };
  const namedRepo = named?.inputs?.[0]?.github_repo ?? named?.repo;
  const repos = new Map([...(namedRepo ? [namedRepo] : []), ...mentionedRepos(brief)].map(repo => [repo.toLowerCase(), repo]));
  const origin = cwd && fs.existsSync(cwd) ? await git(cwd, ['remote', 'get-url', 'origin']) : null;
  const own = origin?.ok ? (options?.repoOf ?? githubRepoOf)(origin.out)?.toLowerCase() : null;
  if (!repos.size || (own && repos.has(own))) {
    if (own && !allowedBuildRepo(own)) throw refuseNamed('repo_not_allowed', `The repository ${own} is outside the configured allowlist`);
    const local = await repoInputs(cwd, options);
    if (named?.needs_head && named.repo.toLowerCase() === own) throw refuseNamed('unresolved_repo', 'The pull request head is not pinned');
    if (local.untracked) throw new Refusal('This checkout has untracked work.'+UNPUBLISHED_NOTE,'admission_refused',
      {code:'build_input_unpublished',refused:'build_input_unpublished'});
    if (named?.inputs && namedRepo.toLowerCase() === own) {
      const actual = local.inputs[0];
      if (!actual || local.packBase || local.note || actual.head_sha !== named.inputs[0].head_sha)
        throw refuseNamed('unresolved_repo', 'The named build revision is not the eligible local checkout.'+
          (local.packBase||local.note?UNPUBLISHED_NOTE:''));
    }
    if (local.inputs.length && !local.packBase && !local.note) {
      const branch = await git(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
      if (!branch.ok || !branch.out.startsWith('refs/heads/'))
        throw new Refusal('The local checkout has a detached HEAD. Select a pushed branch before delegating.', 'admission_refused',
          {code: 'build_needs_repository', refused: 'build_needs_repository'});
    }
    if (named?.inputs && namedRepo.toLowerCase() === own) return { context: named, selected: 'pinned' };
    return { context: local, selected: null };
  }
  if (repos.size > 1)
    throw refuseNamed('ambiguous_repo', `The brief names ${repos.size} repositories (${[...repos.values()].slice(0, 4).join(', ')}) and none is the current checkout`);
  if (named?.inputs) return { context: named, selected: 'pinned' };
  if (named?.needs_head) return pinned(named.repo, `#${named.pr}`, `the head of pull request #${named.pr}`);
  const [mentioned] = repos.values();
  const repo = allowedBuildRepo(mentioned) ? mentioned : null;
  if (!repo) throw refuseNamed('repo_not_allowed', `The named repository ${mentioned} is outside the configured allowlist`);
  return pinned(repo, undefined, 'the default branch');
}

// ---------------------------------------------------------------- build tasks
// A brief whose first line is exactly BUILD_MARKER asks the worker for a patch: implementation scope (apply_patch, run_check)
// on the requester's pushed HEAD, task_kind "build" (the delegation gate measures acceptance of these), and a result that
// carries the patch evidence and the verdict commands. Any other brief keeps read-only scope.
// Older build markers may include path hints. All builds share the pinned repository with credential paths withheld.
export const BUILD_MARKER = '[dot-build]';
const buildLine = /^\[dot-build\]((?:[ \t]+\S+)*)[ \t]*$/;
export const isBuild = brief => typeof brief === 'string' && buildLine.test(brief.split('\n', 1)[0].trim());
export const BUILD_NEEDS_PUSHED = 'a [dot-build] task needs a clean checkout whose HEAD is pushed to a GitHub origin; push first, or use dalan submit with an explicit base_sha';
// v2 §15.4: no route here can yet prove it may send unpublished changes, so a build that needs them is refused, never
// downgraded to a read. Codes: build_needs_repository (no usable GitHub checkout), build_input_unpublished (local work).
const UNPUBLISHED_NOTE = ' Unpublished local changes cannot be sent to a worker on this route. To build only the published version, use dalan submit with an explicit repository and full commit SHA.';
async function buildCheckoutRefusal(cwd, options) {
  const missing = { message: BUILD_NEEDS_PUSHED, code: 'build_needs_repository' };
  const unpublished = message => ({ message: message + UNPUBLISHED_NOTE, code: 'build_input_unpublished' });
  if (!cwd || !fs.existsSync(cwd) || !(await git(cwd, ['rev-parse', '--is-inside-work-tree'])).ok) return missing;
  const status = await git(cwd, ['status', '--porcelain']);
  if (!status.ok) return missing;
  if (status.out) return unpublished('a [dot-build] task needs a clean checkout; commit your changes first, then delegate again.');
  const origin = await git(cwd, ['remote', 'get-url', 'origin']);
  if (!origin.ok || !(options?.repoOf ?? githubRepoOf)(origin.out)) return missing;
  const head = await git(cwd, ['rev-parse', '--short=12', 'HEAD']);
  if (!head.ok || !/^[a-f0-9]{12,64}$/.test(head.out)) return missing;
  const branch = await git(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
  const detached = !(branch.ok && branch.out.startsWith('refs/heads/'));
  const ref = detached ? `refs/heads/dalan/${head.out}` : branch.out;
  const refspec = 'HEAD:' + ref;
  const commandArg = /^[\w./:-]+$/.test(refspec) ? refspec : "'" + refspec.replaceAll("'", "'\\''") + "'";
  const how = detached ? 'HEAD is detached, so if approved to publish, push it as a new branch first' : 'if approved to publish, push this branch first';
  return unpublished(`a [dot-build] task needs the committed revision on origin; ${how}: git push origin ${commandArg}, then delegate again.`);
}
// Who may receive a build comes from the operator's owner allowlist because a parent can send a [dot-build] task without
// the delegation gate's offer. The repo exclusion config and credential path terms add further restrictions.
// The current and legacy environment variable names are supported; a missing owner list refuses every build.
// Whether a repository may be built. Credential path terms never refuse a build: they cannot tell a tracked file from a new one
// here, and admission applies them only to paths that are not tracked at the pinned base. `files` is kept for callers.
export function buildIneligible(repo, files, env = process.env) {
  return buildRepositoryPolicy(repo, env).reason ?? null;
}
const BUILD_OUTPUT = 'A patch: make the change with apply_patch, run the named check with run_check, then finish with a short summary, the check result and anything you could not do. ' +
  "If the owner's computer cannot run the check, run the tests on your own computer if you have one and the brief allows it, hand in the patch anyway, and say what was not tested.";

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

// The ACP prompt's leading publication header and structured preparation input
// share this gate. Never interpret a required remote deliverable as a patch-only job.
function validateAcpPublication(publication) {
  if (publication === 'patch_only') return;
  const code = ['branch', 'draft'].includes(publication) ? 'publication_route_unqualified' : 'invalid_publication';
  const message = code === 'publication_route_unqualified'
    ? `Publication (${publication}) is unavailable. No work was submitted. To receive a patch instead, resubmit with publication: patch_only.`
    : 'Invalid publication intent. Use publication: patch_only to receive a patch.';
  throw new Refusal(message, 'admission_refused', { code, refused: code });
}

export function buildAssignment({ requestId, brief, inputs, validUntil, build = false, denyPathTerms = [] }) {
  return {
    schema_version: 1, request_id: requestId, brief, inputs,
    ...(inputs.length ? { scope_paths: ['.'] } : {}),
    ...(build ? { deny_path_terms: denyPathTerms, publication: 'patch_only' } : {}),
    expected_output: build ? BUILD_OUTPUT : 'A complete answer as plain text. Put the result in the finish call.' +
      (inputs.length ? ' When asked to run checks, use your own permitted tools on the authorized files at the pinned commit. '+
        'Use a disposable checkout only if your repository grant permits it, or use the granted scoped file set. '+
        'Leave the source unchanged and do not push. Record each command and exit code in finish.runs. '+
        'If the workspace, shell, or other required access is unavailable, report that limit and which checks did not run.' : ''),
    execution_scope: build ? 'implementation' : 'read-only', valid_until: validUntil,
  };
}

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
export const decideHint = rid => `decide: ${decideLine(rid)}`;
// A build answer includes the worker's result, patch evidence and owner-decision instructions.
// patch is the artifact's bytes (Buffer or string) or null when it could not be read.
// Publication is best effort: keep all build evidence and the patch on every failure.
export async function materializeBuildResult(row, text, patch, proseCheck, options, {materializeResult=materialize}={}) {
  if (isRequesterResultChecking(row)) return 'Result is still checking.';
  const {cwd, getCurrent, timeoutMs, ledger}=options;
  if (row.assignment?.publication === 'patch_only' || row.report?.delegated_result?.requirements?.publication === 'patch_only') {
    return buildResultText(row,text,patch,proseCheck);
  }
  let publication;
  try {
    const result=await materializeResult({id:row.request_id, got:row, dir:cwd, recheck:getCurrent,
      grantFile:defaultPath(os.homedir(),'.config/dot-bridge/materialize.json'),
      download:async()=>patch, standingOnly:true, timeoutMs, ledger});
    publication=result;
  } catch(error) {
    publication={published:false,reason:publicationFailureText(error),
      remote_effect:error?.remote_effect,cleanup_pending:error?.cleanup_pending===true};
  }
  return buildResultText(row,text,patch,proseCheck,publication);
}

export function buildResultText(row, text, patch, proseCheck = null, publication = null) {
  if (isRequesterResultChecking(row)) return 'Result is still checking.';
  const rid = row.request_id, ev = row.report?.workspace_evidence ?? {}, input = row.assignment?.inputs?.[0] ?? {};
  const art = ev.patch_artifact;
  const verification=row.verification_evidence??requesterVerification({...row,status:row.status??'finished'});
  if(row.status==='checking'||['bridge_pending','verification_pending'].includes(verification?.label))
    return [`Job ${rid}: checking`,...verificationLines(verification)].join('\n');
  const published=publication?.published === true && /^[a-f0-9]{40}$/.test(publication.verified_head_sha ?? '');
  const lines = [];
  if (published) {
    // A draft link is a reading taken at publication, never a verified or mergeable pull request (v3:480).
    lines.push('Published by Dalan: the branch head matched the sealed patch and pinned base when it was read back.',
      `Branch: ${publication.branch}`, `Draft PR: ${publication.pr_url}`,
      `Published head SHA: ${publication.verified_head_sha} (read back at publication; the branch may have moved since, so check dalan get ${rid})`,
      '', 'Worker report (before publication readback):');
  }
  lines.push(text, '', `--- worker build evidence (request ${rid}) ---`, `base: ${input.github_repo ?? '?'}@${ev.base_sha ?? input.base_sha ?? '?'}`);
  const checks = (ev.checks ?? []).map(c => `${c.check_id} ${c.status}${c.exit_code === null || c.exit_code === undefined ? '' : ` exit ${c.exit_code}`} on diff ${String(c.diff_sha256 ?? '').slice(0, 12)}${c.check_summary?`; ${c.check_summary}`:''}`);
  const skippedReason=ev.checks_skipped?.at(-1)?.reason;
  // A check from an older diff does not cover this one: then the skip reason still explains the current diff.
  const currentChecked = (ev.checks ?? []).some(c => c.applies_to_current_diff === true);
  const testSummary=buildTestSummary(row);
  if(testSummary) lines.push(testSummary);
  else lines.push(`Workspace checks (observations, not candidate verification): ${checks.length ? checks.join('; ') : 'none run'}${skippedReason && !currentChecked ? ` (check not run${checks.length ? ' on the current diff' : ''}: ${skippedReason})` : ''}`);
  lines.push(...workerRunEvidenceLines(row));
  lines.push(...verificationLines(verification));
  const delegated=row.report?.delegated_result;
  if (row.status==='finished') lines.push(...checkEvidenceLines(delegated?.verification,delegated?.receipts?.e5_check_runs));
  if (!testSummary && row.host_check_availability?.cause === 'job_execution_mode')
    lines.push(`owner-host checks: not requested (execution=${row.host_check_availability.execution}). ${row.host_check_availability.owner_action}`);
  if (proseCheck) lines.push(proseCheckText(proseCheck));
  const remote = published ? null : publication?.remote_effect;
  if (remote) {
    lines.push(`Publication unverified: ${publication.reason}`);
    const readback = remote.branch_readback;
    const branchStatus = readback?.final === 'different_head' ? 'Final branch readback did not match the prepared commit'
      : readback?.final === 'exact_prepared_head' ? 'Final readback found the prepared commit'
      : readback?.final === 'unconfirmed' && readback.initial === 'exact_prepared_head'
        ? 'Earlier readback matched the prepared commit; final readback did not confirm it'
      : readback?.final === 'unconfirmed' ? 'Final branch readback did not confirm the prepared commit'
      : readback?.initial === 'different_head' ? 'Remote branch did not match the prepared commit'
      : readback?.initial === 'exact_prepared_head' ? 'Readback found the prepared commit'
      : remote.branch_state === 'push_succeeded' ? 'Push command succeeded; remote head not independently verified'
      : remote.branch_state === 'observed' ? 'Observed remote branch' : 'Branch push unconfirmed';
    lines.push(`${branchStatus}: ${remote.branch}.`);
    if (remote.draft_readback === 'exact_open_draft') {
      lines.push('Readback found the expected open draft at the time checked.');
    } else {
      if (remote.draft_readback === 'different_identity_or_state') {
        lines.push('Draft readback did not match the expected open draft.');
      } else if (remote.draft_readback === 'unconfirmed') {
        lines.push('Draft readback did not confirm the expected open draft.');
      }
      if (remote.draft_attempted === true) {
        lines.push('A draft pull request may already exist.');
      } else if (remote.draft_attempted === false) {
        lines.push('No draft creation was attempted in this run; an earlier draft is not ruled out.');
      } else {
        lines.push('Draft creation history for this run is unverified.');
      }
    }
  } else if (!published && publication) {
    lines.push(typeof publication === 'string' ? publication : `Not published: ${publication.reason ?? 'head not verified'}`);
  }
  if (publication?.cleanup_pending) lines.push('Temporary checkout cleanup is pending on the publication host.');
  if (!art?.artifact_id || !art.size) lines.push('patch: none (empty diff). Nothing to apply.');
  else {
    const bytes = patch == null ? null : Buffer.from(patch);
    lines.push(`patch: ${art.size} bytes, sha256 ${art.sha256}, artifact ${art.artifact_id}`);
    // Keep the transcript to evidence. Only count changes in bytes that match this sealed receipt.
    if (bytes?.length === art.size && sha256(bytes) === art.sha256) lines.push(...diffstat(bytes.toString('utf8')));
    lines.push(`Fetch: dalan get ${rid} --json >/dev/null && dalan artifact ${art.artifact_id} --output <file>`);
  }
  if (published) {
    lines.push(`Next: review the published draft and its checks. ${decideHint(rid)}`);
    return lines.join('\n');
  }
  if (publication?.reason === 'report_not_completed') {
    lines.push(`Next: inspect the worker's outcome and evidence with dalan get ${rid} --json.`);
    return lines.join('\n');
  }
  if (remote) {
    lines.push(`Next: Check the existing branch and any draft before retrying. A missing readback is not permission to retry. ${decideHint(rid)}`);
    return lines.join('\n');
  }
  if (['attachment_standing_publication_forbidden','attachment_lineage_unverified'].includes(row.publication_authority?.publish_restriction)) {
    lines.push('Next: use the owner attachment verification path. No automatic publish, plain-base apply, or ordinary acceptance is available.');
    return lines.join('\n');
  }
  lines.push(`Next: on a clean checkout of that base, git apply the patch, re-run the tests yourself, push only if they pass. Then record the verdict: dalan accept ${rid}, or dalan reject ${rid} --note '<why>'. The delegation gate offers the worker builds only while these verdicts stay good.`);
  lines.push(`Or apply it for you: dalan apply ${rid} [--dir <checkout>] (checks the digest and base, then records applied). ${decideHint(rid)}`);
  return lines.join('\n');
}

// Two adapters can read the same history before either tells the thread.
// A claim lasts only through delivery. Only a successful send leaves a marker.
export async function sendUnreadNotice(dir,ids,deliver) {
  const claims=[], unread=[];
  try {
    for(const id of new Set(ids)) {
      if(!idPattern.test(id)) continue;
      const file=path.join(dir,id);
      let lock;
      try { lock=await acquireLock(file+'.claim'); }
      catch(error) { if(error instanceof LockBusyError) continue; throw error; }
      claims.push(lock);
      if(!fs.existsSync(file)) unread.push(id);
    }
    if(unread.length&&await deliver(unread)) {
      for(const id of unread) fs.writeFileSync(path.join(dir,id),'',{flag:'wx',mode:0o600});
    }
  } finally { for(const lock of claims) lock.release(); }
}
