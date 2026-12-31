// A callback lives only as long as this stdio connection. A wait peeks, so only the
// session's later read can take a report out of the inbox.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { ownPathFolders } from './cli-name.mjs';
import { waitThroughRestart } from './admin-http-client.mjs';
import { requesterWaitExitCodes, requesterWaitMaxSec } from './requester-wait-budget.mjs';

const run = promisify(execFile);
const MAX_JOBS = 64;
const DAY = 24 * 60 * 60_000;
const GROUP_MS = 30_000;
const fallback = 'Call dalan_wait again without call_me_back.';
const unavailable = 'This Codex session cannot be called back. ' + fallback;

export function codexSession(meta) {
  const id = meta?.sessionId;
  const other = meta?.['x-codex-turn-metadata']?.session_id;
  if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) ||
      (other !== undefined && other !== id)) return null;
  return id.toLowerCase();
}

// Codex passes HOME and PATH. The generated plugin and setup also pass CODEX_HOME
// when set. Keep both launches on the same path, outside the project's npm bins.
function queueCommand(env) {
  const home = env.CODEX_HOME ?? (env.HOME && path.join(env.HOME, '.codex'));
  const folders = ownPathFolders(env).filter(dir => path.isAbsolute(dir));
  if (!home || !path.isAbsolute(home) || !folders.length) return null;
  const launch = { ...env, CODEX_HOME: home, PATH: folders.join(path.delimiter) };
  return (args, timeout, signal) => run('codex', ['queue', ...args], {
    env: launch, timeout, killSignal: 'SIGKILL', signal, maxBuffer: 64 * 1024,
  });
}

export function codexCallbacks(env, workLink) {
  const queue = queueCommand(env);
  const closed = new AbortController();
  const jobs = new Map(), timers = new Map();
  let probe;
  // Older releases can parse "queue" as a prompt and print ordinary help with exit code zero.
  function supported() {
    probe ??= queue(['--help'], 3000, closed.signal)
      .then(({ stdout }) => stdout.includes('--thread') && stdout.includes('--message'), () => false)
      .finally(() => { probe = undefined; });
    return probe;
  }
  const key = (root, id) => root + '/' + id;
  const log = reason => process.stderr.write(`dalan mcp: ${reason}. Check dalan_inbox for unread results.\n`);

  function forget(job) {
    jobs.delete(key(job.root, job.id));
    clearTimeout(job.expiry);
    job.stop.abort();
  }

  async function flush(root) {
    clearTimeout(timers.get(root));
    timers.delete(root);
    const lines = [], batch = [];
    for (const job of jobs.values()) {
      if (job.root !== root || !job.status || job.sent) continue;
      job.sent = true; // Reserve before starting the command, including while Codex is busy.
      batch.push(job);
      const next = job.status === 'question' ? 'dalan_questions' : 'dalan_result';
      lines.push(`Dalan job ${job.id} stopped (${job.status}). Call ${next}.`);
    }
    if (!lines.length || closed.signal.aborted) return;
    // No retry: even a command that timed out may already have queued the turn.
    try {
      await queue(['--thread', root, '--message', lines.join('\n')], 15_000, closed.signal);
    } catch {
      for (const job of batch) job.failed = true;
      if (!closed.signal.aborted) log('codex queue failed');
    }
  }

  async function watch(job, link, token) {
    const { id, root, stop: { signal } } = job;
    try {
      while (!signal.aborted) {
        const reply = await waitThroughRestart(seconds =>
          link.call(`/wait?id=${encodeURIComponent(id)}&timeout=${seconds}&peek=1`,
            { token, signal, timeoutMs: (seconds + 20) * 1000 }), requesterWaitMaxSec, { signal });
        if (signal.aborted) return;
        if (reply.request_id !== id || typeof reply.status !== 'string' ||
            !Object.hasOwn(requesterWaitExitCodes, reply.status)) throw Error();
        if (reply.status === 'timeout') continue;
        job.status = reply.status;
        if (job.status === 'question') void flush(root);
        else if (!timers.has(root)) timers.set(root, setTimeout(() => void flush(root), GROUP_MS));
        return;
      }
    } catch {
      if (!signal.aborted) {
        forget(job);
        log('The callback wait failed');
      }
    }
  }

  return {
    async arm(root, ids, signal) {
      if (!root || !queue || closed.signal.aborted || signal?.aborted) return unavailable;
      if (!await supported() || closed.signal.aborted || signal?.aborted) return unavailable;
      if (ids.some(id => jobs.get(key(root, id))?.failed)) return unavailable;
      const fresh = ids.filter(id => !jobs.has(key(root, id)));
      if (jobs.size + fresh.length > MAX_JOBS) return 'Too many jobs are waiting for callbacks. ' + fallback;
      const link = workLink();
      const tokens = fresh.map(id => link.savedOwnerCredential(id));
      if (tokens.some(token => !token)) return 'This Dalan home has no receipt for a job you named. ' + fallback;
      for (const [i, id] of fresh.entries()) {
        const job = { root, id, stop: new AbortController() };
        jobs.set(key(root, id), job);
        job.expiry = setTimeout(() => forget(job), DAY);
        void watch(job, link, tokens[i]);
      }
      return null;
    },
    read(root, id, status) {
      const job = jobs.get(key(root, id));
      if (!job) return;
      if (status === 'finished' || status === 'cancelled' || (job.status && job.status === status) ||
          (['worker_break', 'blocker'].includes(job.status) && ['queued', 'claimed'].includes(status))) forget(job);
    },
    close() {
      closed.abort();
      for (const timer of timers.values()) clearTimeout(timer);
      for (const job of jobs.values()) forget(job);
    },
  };
}
