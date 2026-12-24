// The command that `dalan worker run` starts, and the proof that it has ended. The command leads its own process group,
// so one signal reaches everything it starts, and the proof is the kernel's: no process is left in that group. Each start
// also carries a marker in its environment, so on Linux a process that left the group is found too (GitHub's runner does
// the same with RUNNER_TRACKING_ID). A read that fails proves nothing.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { processCommand } from './process-inspection.mjs';

export const RUN_MARKER = 'DALAN_WORKER_RUN';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function bootId(platform = process.platform) {
  if (platform !== 'linux') return null;
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { return null; }
}

// Every process as { pid, group, zombie }, or null when the list cannot be read.
function processTable(platform) {
  if (platform !== 'linux') {
    const out = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    if (out.status !== 0) return null;
    return out.stdout.trim().split('\n').map(line => {
      const [pid, group, stat] = line.trim().split(/\s+/);
      return { pid: Number(pid), group: Number(group), zombie: String(stat).startsWith('Z') };
    });
  }
  let names;
  try { names = fs.readdirSync('/proc'); } catch { return null; }
  const rows = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const text = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const fields = text.slice(text.lastIndexOf(')') + 2).split(' '); // state 0, parent 1, process group 2
      // A main thread can end before its other threads; such a "zombie" still runs.
      const zombie = fields[0] === 'X' || fields[0] === 'Z' && fs.readdirSync(`/proc/${name}/task`).length <= 1;
      rows.push({ pid: Number(name), group: Number(fields[2]), zombie });
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') return null; }
  }
  return rows;
}

const carries = (pid, marker) => {
  try { return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`${RUN_MARKER}=${marker}`); }
  catch { return false; } // another user's process, or one that just ended
};
const groupIsEmpty = group => { try { process.kill(-group, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };

// What is left of one start: { state: 'ended' } (proved), { state: 'running', pids } or { state: 'unknown', pids, why }.
// `record` is { pid, start, boot, marker }. `own` is true while the process that started the command asks: a group keeps
// its number while it has a member, so what is in it is still that start's. A later process must prove it.
export function whatIsLeft(record, { own = false, platform = process.platform, inspect = processCommand } = {}) {
  const boot = bootId(platform);
  if (record.boot && boot && record.boot !== boot) return { state: 'ended' }; // the computer restarted since
  // The group first, then the list: a process born in between is then in the list.
  const empty = !record.pid || groupIsEmpty(record.pid);
  const table = processTable(platform);
  if (!table) return { state: 'unknown', pids: [], why: 'the list of processes cannot be read' };
  const marked = platform === 'linux'
    ? table.filter(row => !row.zombie && row.pid !== process.pid && carries(row.pid, record.marker)).map(row => row.pid) : [];
  let inGroup = [], group = false;
  if (!empty) {
    const rows = table.filter(row => row.group === record.pid);
    inGroup = rows.filter(row => !row.zombie).map(row => row.pid);
    // Only zombies left: nothing runs. No row at all: the last process ended between the two looks, or was born after the
    // list was read, so the group is asked once more.
    group = rows.length ? inGroup.length > 0 : !groupIsEmpty(record.pid);
    if (group) {
      const leader = inspect(record.pid);
      if (leader.state === 'present' && leader.start && record.start) {
        // Another process has the number now, which the system allows only after the old group emptied. Whoever asks,
        // it is not the command's and is never signalled.
        if (leader.start !== record.start) { group = false; inGroup = []; }
      } else if (!own && !inGroup.some(pid => marked.includes(pid))) {
        return { state: 'unknown', pids: inGroup, why: 'its first process has ended and the rest cannot be matched to it' };
      }
    }
  }
  if (record.pid == null && platform !== 'linux') return { state: 'unknown', pids: [], why: 'its process number was never saved' };
  return group || marked.length ? { state: 'running', pids: [...new Set([...inGroup, ...marked])], group } : { state: 'ended' };
}

// Stops what a start left: first the signal a program can act on, then the one it cannot ignore. Resolves { ended: true }
// only with the proof above; otherwise { ended: false, pids, why }.
// `hurry` (an AbortSignal) ends the polite wait at once.
export async function endCommand(record, { graceMs = 10_000, killMs = 10_000, everyMs = 100, hurry, ...look } = {}) {
  let left = whatIsLeft(record, look);
  for (const [signal, waitMs] of [['SIGTERM', graceMs], ['SIGKILL', killMs]]) {
    if (left.state !== 'running') break;
    const deadline = Date.now() + waitMs;
    let told = new Set();
    do {
      if (left.group && !told.has('group')) { try { process.kill(-record.pid, signal); } catch { /* the next look decides */ } told.add('group'); }
      for (const pid of left.pids) if (!told.has(pid)) { try { process.kill(pid, signal); } catch { /* same */ } told.add(pid); }
      await sleep(everyMs);
      left = whatIsLeft(record, look);
      if (signal === 'SIGKILL') told = new Set(); // repeat: a process can be born between two looks
    } while (left.state === 'running' && Date.now() < deadline && !(signal === 'SIGTERM' && hurry?.aborted));
  }
  return left.state === 'ended' ? { ended: true }
    : { ended: false, pids: left.pids, why: left.why ?? 'it did not stop when told to' };
}

// Starts `argv` without a shell, as the leader of a new process group, with no input. The record is what a later run
// needs to find it again. `note` gets it before the start and again as soon as each part is known, so a caller that is
// killed in between still finds what it started.
export function startCommand(argv, { cwd, env, marker, note = () => {} }) {
  const record = { pid: null, start: null, boot: bootId(), marker };
  note(record);
  const child = spawn(argv[0], argv.slice(1), { cwd, env: { ...env, [RUN_MARKER]: marker }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  record.pid = child.pid ?? null;
  note(record);
  const identity = child.pid ? processCommand(child.pid) : null;
  record.start = identity?.state === 'present' ? identity.start : null;
  note(record);
  return { child, record };
}
