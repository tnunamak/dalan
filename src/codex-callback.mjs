// One observer per Codex stdio connection. Only the main session can arm it.
// /owner-states neither claims a question notice nor takes a result out of the inbox.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { transient } from './admin-http-client.mjs';
import { ownPathFolders } from './cli-name.mjs';

const run = promisify(execFile);
const MAX_JOBS = 64;
const DAY = 24 * 60 * 60_000;
const POLL_MS = 20_000;
const GROUP_MS = 30_000;
const ENDED = new Set(['finished', 'cancelled']);
const fallback = 'Call dalan_wait again without call_me_back.';
const unavailable = 'This Codex session cannot be called back. ' + fallback;
const refused = 'Dalan could not check a job you named. ' + fallback;

// Sub-agents share the session ID and have a server process each. Only a call that names the session's
// own thread is from the main session; without a thread ID nobody can tell, so there is no callback.
export function codexSession(meta) {
  const id = meta?.sessionId, thread = meta?.threadId;
  const turn = meta?.['x-codex-turn-metadata'];
  if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) || typeof thread !== 'string' ||
      (turn?.session_id !== undefined && turn.session_id !== id)) return null;
  return { root: id.toLowerCase(), child: thread !== id || (turn?.thread_id !== undefined && turn.thread_id !== id) };
}

// Resolve once so a PATH change or a repointed symlink cannot switch the program after the probe.
function queueCommand(env) {
  const home = env.CODEX_HOME || (env.HOME && path.join(env.HOME, '.codex'));
  if (!home || !path.isAbsolute(home)) return null;
  const folders = ownPathFolders(env).filter(dir => path.isAbsolute(dir));
  const launch = { ...env, CODEX_HOME: home, PATH: folders.join(path.delimiter) };
  for (const dir of folders) {
    try {
      const file = fs.realpathSync(path.join(dir, 'codex'));
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return (args, timeout, signal) => run(file, ['queue', ...args], {
        env: launch, timeout, killSignal: 'SIGKILL', signal, maxBuffer: 64 * 1024,
      });
    } catch { /* Try the next folder. */ }
  }
  return null;
}

// Only these fixed states can reach Codex. Question IDs and note times are local deduplication keys.
function observe(row, id) {
  const state = stopOf(row, id);
  return state.retry || state.refused ? state : { ...state, broken: row.worker_break === true };
}

function stopOf(row, id) {
  if (row?.request_id !== id) return { refused: true };
  if (row.error === 'temporarily_unavailable') return { retry: true };
  if (row.error || typeof row.status !== 'string') return { refused: true };
  const { status, inbox } = row;
  if (ENDED.has(status))
    return { status, keys: [status] };
  if (status === 'checking' || status === 'held') return {};
  const questions = inbox?.waiting_on_answers ?? (inbox?.waiting_on_answer ? [inbox.waiting_on_answer] : []);
  if (questions.length) return { status: 'question', keys: questions.map(q => 'question/' + q.question_id) };
  const note = inbox?.command_failed ?? inbox?.unanswered_blocker;
  // A question written as a note is not in the question list. The job itself shows it.
  if (note) return { status: /^\s*QUESTION:/im.test(note.text) ? 'question' : 'blocker', keys: ['note/' + note.at], note: true };
  return row.worker_break === true ? { status: 'worker_break', keys: ['worker_break'] } : {};
}

function message(job, { status, note }, plugin) {
  const question = status === 'question' && !note;
  const tool = plugin ? (question ? 'dalan_work_questions' : 'dalan_work_recover') :
    (question ? 'dalan_questions' : 'dalan_result');
  const args = plugin ? `request_id ${job.id} and subagent_id ${job.handle ?? 'from the offer'}` :
    `${question ? 'id' : 'request_id'} ${job.id}`;
  return `Dalan job stopped (${status}). Call ${tool} with ${args}.`;
}

export function codexCallbacks(env, workLink, plugin = false) {
  const closed = new AbortController();
  const jobs = new Map(), sent = new Map();
  let queue, probe, timer, polling = false;
  const log = reason => process.stderr.write(`dalan mcp: ${reason}. Check Dalan for unread results.\n`);

  async function supported() {
    queue ??= queueCommand(env);
    if (!queue) return false;
    // Older releases can print ordinary help with exit code zero.
    probe ??= queue(['--help'], 3000, closed.signal)
      .then(({ stdout }) => stdout.includes('--thread') && stdout.includes('--message'), () => false)
      .finally(() => { probe = undefined; });
    return probe;
  }

  async function look(batch) {
    const items = batch.map(({ id, token }) => ({ id, capability: token }));
    try {
      const { states } = await workLink().call('/owner-states', {
        method: 'POST', payload: { items }, signal: closed.signal, timeoutMs: 3000,
      });
      return batch.map(({ id }, i) => observe(states?.[i], id));
    } catch (error) {
      return batch.map(() => transient(error) ? { retry: true } : { refused: true });
    }
  }

  function schedule() {
    if (polling || closed.signal.aborted) return;
    clearTimeout(timer);
    let next = Infinity;
    for (const job of jobs.values()) next = Math.min(next, job.poll, job.due, job.expires);
    if (next < Infinity) timer = setTimeout(poll, Math.max(0, next - Date.now()));
  }

  function update(job, state) {
    job.poll = Date.now() + POLL_MS;
    if (state.retry) {
      if (job.due <= Date.now()) job.due = job.poll;
      return;
    }
    if (state.status === 'question') job.due = Date.now();
    else if (state.status) job.due = Math.min(job.due, Date.now() + GROUP_MS);
    else job.due = Infinity;
  }

  function alreadySent(job, state) {
    const previous = sent.get(job.key);
    return state.keys?.length && previous && state.keys.every(key => previous.has(key));
  }

  async function send(root, batch) {
    const lines = batch.map(({ job, state }) => message(job, state, plugin));
    // Reserve before starting the command. Even a timeout may already have queued a turn.
    for (const { job, state } of batch) {
      jobs.delete(job.key);
      const previous = sent.get(job.key) ?? new Set();
      for (const key of state.keys) previous.add(key);
      sent.set(job.key, previous);
    }
    try {
      await queue(['--thread', root, '--message', lines.join('\n')], 15_000, closed.signal);
    } catch {
      if (!closed.signal.aborted) log('codex queue failed');
    }
  }

  async function poll() {
    polling = true;
    const now = Date.now();
    for (const job of jobs.values()) if (job.expires <= now) jobs.delete(job.key);
    const batch = [...jobs.values()];
    // A due group gets a fresh owner read just before sending. Include jobs from other
    // calls that have stopped since the last poll. Questions skip the grouping delay.
    const due = new Set(batch.filter(job => job.due <= now).map(job => job.root));
    const groups = new Map();
    const states = batch.length ? await look(batch) : [];
    if (closed.signal.aborted) return;
    for (const [i, job] of batch.entries()) {
      if (jobs.get(job.key) !== job) continue; // An arming call may have returned this stop already.
      const state = states[i];
      // A break has no identity of its own. Once it is over, the next one is news.
      if (state.broken === false) sent.get(job.key)?.delete('worker_break');
      const old = alreadySent(job, state), ended = ENDED.has(state.status);
      if (state.refused || job.expires <= Date.now() || (old && ended)) {
        jobs.delete(job.key);
        if (state.refused) log('Dalan could not check a job');
      } else if (old) {
        // Codex knows this stop. The job can still go on and end, so keep watching.
        job.poll = Date.now() + POLL_MS;
        job.due = Infinity;
      } else if (state.status && due.has(job.root)) {
        if (!groups.has(job.root)) groups.set(job.root, []);
        groups.get(job.root).push({ job, state });
      } else update(job, state);
    }
    for (const [root, group] of groups) void send(root, group);
    polling = false;
    schedule();
  }

  return {
    async arm(root, ids, signal) {
      if (!root || closed.signal.aborted || signal?.aborted || !await supported()) return { error: unavailable };
      const link = workLink();
      const batch = ids.map(id => ({ root, id, key: root + '/' + id, ...link.savedReceipt(id) }));
      if (batch.some(job => !job.token)) return { error: 'This Dalan home has no receipt for a job you named. ' + fallback };
      const states = await look(batch);
      if (closed.signal.aborted || signal?.aborted) return { error: unavailable };
      if (states.some(state => state.refused)) return { error: refused };

      // Return stops directly while the caller is here. Also retire an earlier watch
      // for the same job, even if its 30-second grouping window is still open.
      const lines = [], retire = [], waiting = [];
      for (const [i, job] of batch.entries()) {
        if (states[i].status) {
          lines.push(message(job, states[i], plugin));
          if (jobs.has(job.key)) retire.push(job.key);
        } else waiting.push(job);
      }
      const fresh = waiting.filter(job => !jobs.has(job.key));
      if (jobs.size - retire.length + fresh.length > MAX_JOBS) return { error: 'Too many jobs are waiting for callbacks. ' + fallback };
      for (const key of retire) jobs.delete(key);
      const now = Date.now();
      for (const job of fresh) jobs.set(job.key, { ...job, expires: now + DAY, poll: now + POLL_MS, due: Infinity });
      for (const [i, job] of batch.entries()) if (states[i].broken === false) sent.get(job.key)?.delete('worker_break');
      schedule();
      if (waiting.length) {
        const notice = lines.length ? 'This session gets a message for pending jobs ' + waiting.map(job => job.id).join(', ') + '.' :
          'This session gets a message when the job stops. You may end your turn.';
        lines.push(notice + ' Keep this session open. Each message uses one turn of your own Codex plan.');
      }
      return { message: lines.join('\n') };
    },
    // The main session has just read this job through this process, so it needs no message. Dalan's own read mark does not
    // say who read: a person's look in a terminal must not cancel the message that Codex was promised.
    read(root, id, status) {
      if (ENDED.has(status)) jobs.delete(root + '/' + id);
    },
    close() {
      closed.abort();
      clearTimeout(timer);
      jobs.clear();
      sent.clear();
    },
  };
}
