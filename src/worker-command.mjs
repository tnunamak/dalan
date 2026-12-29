// The command that `dalan worker run` starts, and the proof that it has ended. The command leads its own process group,
// so one signal reaches everything it starts, and the proof is the kernel's: no process is left in that group. Each start
// also carries a marker in its environment, so a process that left the group is found too, also when its parent has ended
// (GitHub's runner does the same with RUNNER_TRACKING_ID). A read that fails proves nothing.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { processCommand } from './process-inspection.mjs';

export const RUN_MARKER = 'DALAN_WORKER_RUN';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let macBoot = null; // it cannot change while this program runs
export function bootId(platform = process.platform) {
  if (platform === 'darwin') return macBoot ??= spawnSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 5000 }).stdout?.trim() || null;
  if (platform !== 'linux') return null;
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { return null; }
}

// Linux: what one environment says: 'ours', 'other', or 'hidden' when the system does not show it or it is empty. Throws
// when the process is gone.
function markOf(file, marker) {
  try { const text = fs.readFileSync(file, 'utf8'); return !text ? 'hidden' : text.split('\0').includes(`${RUN_MARKER}=${marker}`) ? 'ours' : 'other'; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') throw error; return 'hidden'; }
}

// Every process as { pid, group, zombie, mark } and, where Linux hides the mark, its `cgroup`, or null when the list cannot be read.
function processTable(platform, marker, ps) {
  if (platform !== 'linux') {
    const out = ps();
    if (out.status !== 0) return null;
    // macOS prints the environment after the command, but only of this user's processes and never of Apple's own programs.
    // There are always many of those, so here they count as 'other', and `macLeftovers` looks at them.
    return macRows(out.stdout).map(row => ({ ...row, mark: ` ${row.text} `.includes(` ${RUN_MARKER}=${marker} `) ? 'ours' : 'other' }));
  }
  const rows = [], seen = new Set();
  // A process that ended between the list and the look at it can have started another one that is not in the list. So the
  // list is read again until everything new in it was still there.
  for (let turn = 0; turn < 100; turn++) {
    let names, missed = false;
    try { names = fs.readdirSync('/proc'); } catch { return null; }
    for (const name of names) {
      if (!/^\d+$/.test(name) || seen.has(name)) continue;
      seen.add(name);
      try {
        // The mark first: when the process is alive after that, the mark was read from a living one.
        let mark = markOf(`/proc/${name}/environ`, marker);
        const text = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
        const fields = text.slice(text.lastIndexOf(')') + 2).split(' '); // state 0, parent 1, process group 2
        // A main thread can end before its other threads; such a "zombie" still runs, and only they still show the mark.
        const thread = fields[0] === 'Z' ? fs.readdirSync(`/proc/${name}/task`).find(id => id !== name) : null;
        const zombie = fields[0] === 'X' || fields[0] === 'Z' && !thread;
        // One that is on its way out has given up its environment before it is a zombie. It starts nothing more.
        const leaving = !thread && (Number(fields[6]) & 4) !== 0; // PF_EXITING
        if (zombie || leaving) missed = true;
        if (leaving && mark === 'hidden') mark = 'other';
        if (thread) mark = markOf(`/proc/${name}/task/${thread}/environ`, marker);
        const row = { pid: Number(name), group: Number(fields[2]), session: Number(fields[3]), zombie, mark };
        // Read now, because it tells a stranger from the command's own also after that process has ended.
        if (mark === 'hidden') {
          row.cgroup = fs.readFileSync(`/proc/${name}/cgroup`, 'utf8');
          row.start = Number(fields[19]);
          row.uid = Number(/^Uid:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${name}/status`, 'utf8'))?.[1]);
          if (!Number.isSafeInteger(row.uid) || !Number.isSafeInteger(row.start)) return null;
        }
        rows.push(row);
      } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') return null; missed = true; }
    }
    if (!missed) return rows;
  }
  return null;
}

// The systemd service that a control group belongs to, or null: "/user.slice/…/app.slice/editor.service" gives all of it.
const serviceOf = cgroup => /^0::(.*\.service)(?:\/(?!.*\.(?:service|scope)).*)?$/m.exec(cgroup ?? '')?.[1] ?? null;
// Linux: a marked process in a systemd service other than the runner's was started by systemd, not by the command: a command
// that copies its whole environment into the login session hands the mark on to every service that starts later. A program that
// the command itself moves (systemd-run --scope, a container) is in a scope, and still counts.
const isAService = (record, pid) => {
  const service = record.cgroup ? serviceOf(cgroupOf(pid)) : null;
  return service !== null && service !== serviceOf(record.cgroup);
};
// The control group of version 2, the "0::" line, or null. The lines of version 1 prove nothing about a process that is ending:
// they then show "/", whatever group it was in.
const unifiedOf = cgroup => /^0::(.*?)(?: \(deleted\))?$/m.exec(cgroup ?? '')?.[1] ?? null;
// Only a delegated cgroup v2 subtree permits a new group. Do not ask for wider rights.
function groupPath(record) {
  const parent = unifiedOf(record.cgroup);
  if (!parent?.startsWith('/') || parent.split('/').includes('..') || !/^[a-f0-9-]{36}$/.test(record.privateGroup)) return null;
  return '/sys/fs/cgroup' + parent.replace(/\/$/, '') + '/dalan-worker-' + record.privateGroup;
}
function groupEvents(record) {
  const dir = groupPath(record);
  if (!dir) return null;
  try { return fs.readFileSync(dir + '/cgroup.events', 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') {
      try { fs.lstatSync(dir); } catch (missing) { if (missing.code === 'ENOENT') return 'populated 0'; }
    }
    return null;
  }
}
const cgroupOf = pid => { try { return fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8'); } catch { return null; } };
// Linux: the present moment as /proc counts the start of a process, in hundredths of a second since the computer started. What
// is started from now on is not older.
const ticksNow = () => { try { return Math.floor(parseFloat(fs.readFileSync('/proc/uptime', 'utf8')) * 100) || null; } catch { return null; } };
// Linux: whether a process that hid its mark in the list can be the start's: this user's, not older, and in the same control
// group, which a process keeps when it leaves its parent and its process group. Answers 'no', 'ours', 'hidden', 'gone' or
// 'stranger gone'. 'gone': it ended since the list was read, and can have started another process that is not in that list.
// 'stranger gone': the same, but the list showed it in another control group: on a busy computer such programs end during
// every look, so they are not waited for.
function canBeOf(record, { pid, cgroup: listed }) {
  if (!record.cgroup) return 'no';
  const cgroup = cgroupOf(pid);
  if (cgroup === null) {
    const was = unifiedOf(listed), ours = unifiedOf(record.cgroup);
    return was && ours && was !== ours ? 'stranger gone' : 'gone';
  }
  if (cgroup !== record.cgroup) return 'no';
  try {
    // A program that is just being started shows nothing for a moment, so it is read once more.
    const mark = markOf(`/proc/${pid}/environ`, record.marker);
    if (mark === 'other') return 'no';
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8'), stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // state 0, flags 6, start 19
    if (Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== process.getuid() || Number(fields[19]) < Number(record.start ?? record.after ?? 0)) return 'no';
    // One on its way out (PF_EXITING) has given up its environment before it is a zombie.
    return /^State:\s+[ZX]/m.test(status) || mark === 'hidden' && (Number(fields[6]) & 4) !== 0 ? 'gone' : mark;
  } catch { return 'gone'; }
}
// -E adds the environment, -ww keeps the whole line.
const macProcesses = () => spawnSync('ps', ['-A', '-E', '-ww', '-o', 'pid=,pgid=,stat=,command='], { encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024 * 1024 });
const macRows = text => text.trim().split('\n').map(line => {
  const [, pid, group, stat, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line) ?? [];
  return { pid: Number(pid), group: Number(group), zombie: String(stat).startsWith('Z'), text: command ?? '' };
});
// macOS: who a process is, for each number given and for the asking program itself (last). The kernel numbers all processes in
// the order of their start and never uses a number again (`serial`). A process keeps the serial of the one that started it
// (`parent`) after that one has ended, and it stays in the coalition of the terminal or service that it was started from, as a
// Linux process stays in its control group. libproc gives both (PROC_PIDUNIQIDENTIFIERINFO, PROC_PIDCOALITIONINFO), and Perl,
// which is part of macOS, can ask without a compiled helper. Null when it cannot be asked.
// One that lost its parent and then becomes another program (exec) names launchd, process 1, as its parent. Its first parent's
// version stays, so that `parent` is null then: it has ended, and nobody knows which one it was.
const MAC_IDENTITY = `for my $pid (split(' ', <STDIN> // ''), 1, $$) {
  my ($who, $where) = ("\\0" x 56, "\\0" x 40);
  my $ok = syscall(336, 2, $pid + 0, 17, 0, $who, 56) == 56 && syscall(336, 2, $pid + 0, 20, 0, $where, 40) == 40;
  print join(' ', $pid, $ok ? (unpack('x16 Q Q', $who), unpack('Q', $where), unpack('x32 l l', $who)) : $!{ESRCH} ? 'gone' : 'closed'), "\\n";
}`;
export function macIdentities(pids = []) {
  const out = spawnSync('/usr/bin/perl', ['-MErrno', '-e', MAC_IDENTITY], { input: `${pids.join(' ')}\n`, encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
  if (out.status !== 0) return null;
  const rows = out.stdout.trim().split('\n').map(line => {
    const [pid, serial, parent, coalition, version, parentVersion] = line.split(' ');
    return coalition ? { pid: Number(pid), serial: Number(serial), parent: Number(parent), coalition: Number(coalition), version, parentVersion } : { pid: Number(pid), [serial]: true };
  });
  const [launchd] = rows.splice(-2, 1);
  if (rows.length !== pids.length + 1 || !rows.at(-1).serial || !launchd.serial) return null;
  return rows.map(({ version, parentVersion, ...id }) => id.parent === launchd.serial && parentVersion !== '0' && parentVersion !== launchd.version ? { ...id, parent: null } : id);
}
// macOS: the living processes that hid their mark and can still be the command's: { hidden: pids }, or null when they cannot
// be read, or { again: true } when `table` was out of date. The second list, without environments, tells which processes show
// none, and it is newer than the first: what is only in it can be the command's and show its mark.
function macLeftovers(record, table, { plain = macPlain, identities = macIdentities }) {
  const out = plain();
  if (out.status !== 0) return null;
  const now = macRows(out.stdout).filter(row => !row.zombie && row.pid !== out.pid), before = new Map(table.map(row => [row.pid, row]));
  const ids = identities(now.map(row => row.pid));
  if (!ids) return null;
  if (ids.some(id => id.gone)) return { again: true };
  const shows = new Set();
  for (const { pid, text } of now) {
    const first = before.get(pid)?.text;
    if (first === undefined || first === text) continue;
    if (first.startsWith(`${text} `)) shows.add(pid); else before.delete(pid); // it became another program between the lists
  }
  const bySerial = new Map(ids.filter(id => id.serial).map(id => [id.serial, id]));
  const possible = id => {
    if (id.coalition !== record.coalition || id.pid === process.pid || id.parent !== null && id.parent <= record.serial) return false;
    // Up through the parents that still live. One that is older than the command, or that shows an environment without the
    // mark, is not the command's, and neither is what it started. Where a parent has ended, nothing speaks against it.
    for (let at = id; at; at = bySerial.get(at.parent)) if (at.serial <= record.serial || shows.has(at.pid)) return false;
    return true;
  };
  const left = ids.slice(0, -1).filter(possible).map(id => id.pid); // the last one is the program that asked
  return left.some(pid => !before.has(pid)) ? { again: true } : { hidden: left };
}
const macPlain = () => spawnSync('ps', ['-A', '-ww', '-o', 'pid=,pgid=,stat=,command='], { encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024 * 1024 });
const groupIsEmpty = group => { try { process.kill(-group, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };

// What is left of one start: { state: 'ended' } (proved), { state: 'running', pids } or { state: 'unknown', pids, why }.
// `record` is { pid, start, after, boot, marker, cgroup }, on a Mac with `serial` and `coalition`; `after` is a moment before the start, for when `start` was never
// saved. `own` is true while the process that started the command asks: a group keeps its number while it has a member, so
// what is in it is still that start's. A later process must prove it, and must also rule out what hides its mark.
export function whatIsLeft(record, look = {}) {
  // A process that hid its mark can end, and start the next one, after the list was read. Then the list is read again.
  // After the first look in which strangers ended, one more list shows what those started. Strangers that end in a later look are
  // passed over without another list, because on a busy computer some end during every look: what they started can be missed.
  let strangersSeen = false;
  for (let turn = 0; turn < 100; turn++) {
    if (turn) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // lets a busy computer finish what ends
    const left = lookOnce(record, look);
    if (left?.strangersGone && !strangersSeen) { strangersSeen = true; continue; }
    if (left) return left.strangersGone ?? left;
  }
  return { state: 'unknown', pids: [], why: 'its processes start and end faster than they can be listed' };
}

// One look, or null when the list was out of date before the look was over. { strangersGone: answer } when only programs of
// other control groups ended meanwhile.
function lookOnce(record, { own = false, platform = process.platform, inspect = processCommand, ps = macProcesses, list = processTable, groupEvents: events = groupEvents, ...mac }) {
  const boot = bootId(platform);
  if (record.boot && boot && record.boot !== boot) return { state: 'ended' }; // the computer restarted since
  // The group first, then the list: a process born in between is then in the list.
  const empty = !record.pid || groupIsEmpty(record.pid);
  const table = list(platform, record.marker, ps);
  if (!table) return { state: 'unknown', pids: [], why: 'the list of processes cannot be read' };
  const living = mark => table.filter(row => !row.zombie && row.pid !== process.pid && row.mark === mark).map(row => row.pid);
  const marked = living('ours').filter(pid => !(platform === 'linux' && isAService(record, pid)));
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
  if (group || marked.length) return { state: 'running', pids: [...new Set([...inGroup, ...marked])], group };
  if (record.pid == null && platform !== 'linux') return { state: 'unknown', pids: [], why: 'its process number was never saved' };
  if (platform !== 'linux') {
    // A record from before 0.9.132 has no coalition. The process that started the command does not ask, as on Linux.
    if (own || record.coalition === undefined) return { state: 'ended' };
    const left = record.coalition === null ? null : macLeftovers(record, table, mac);
    if (left?.again) return null;
    if (!left) return { state: 'unknown', pids: [], why: 'the system does not say which processes the command started' };
    return left.hidden.length ? { state: 'unknown', pids: left.hidden, why: 'the system does not show whether the command started it' } : { state: 'ended' };
  }
  // A scope can move a hidden process outside the command's control group. A matching session
  // is enough to hold the job, never enough to signal the process (a number may have been reused).
  const escaped = table.filter(row => {
    if (row.zombie || row.pid === process.pid || row.mark !== 'hidden' || !record.privateGroup && row.cgroup === record.cgroup) return false;
    if (record.pid && row.session === record.pid) return true;
    // A program can also start a new session. Age and owner can rule it out, but cannot identify it.
    return row.uid === process.getuid() && row.start >= Number(record.start ?? record.after ?? 0);
  });
  if (escaped.length) return { state: 'unknown', pids: escaped.map(row => row.pid), why: 'a program outside the original group hides its environment and may belong to the command' };
  if (record.privateGroup && !/^populated 0$/m.test(events(record) ?? ''))
    return { state: 'unknown', pids: [], why: 'the command’s control group is still occupied or cannot be read' };
  const answers = table.filter(row => !row.zombie && row.pid !== process.pid && row.mark === 'hidden').map(row => [row.pid, canBeOf(record, row)]), are = answer => answers.filter(([, a]) => a === answer).map(([pid]) => pid);
  if (are('ours').length) return { state: 'running', pids: are('ours'), group };
  if (are('gone').length) return null;
  const hidden = own ? [] : are('hidden');
  const answer = hidden.length ? { state: 'unknown', pids: hidden, why: 'the system does not show whether the command started it' } : { state: 'ended' };
  return are('stranger gone').length ? { strangersGone: answer } : answer;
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
  if (left.state === 'ended' && record.privateGroup && record.boot === bootId()) {
    // A concurrent join makes rmdir fail. Leave both the group and the job in place.
    try { fs.rmdirSync(groupPath(record)); }
    catch (error) { if (error.code !== 'ENOENT') return { ended: false, pids: [], why: 'the command’s control group could not be removed' }; }
  }
  return left.state === 'ended' ? { ended: true }
    : { ended: false, pids: left.pids, why: left.why ?? 'it did not stop when told to' };
}

// Starts `argv` as separate arguments, as the leader of a new process group, with no input. The record is what a later run
// needs to find it again. `note` gets it before the start and again as soon as each part is known, so a caller that is
// killed in between still finds what it started. `files` are open files that the command gets as its descriptors 3 and up.
export function startCommand(argv, { cwd, env, marker, files = [], note = () => {}, launch = spawn }) {
  const linux = process.platform === 'linux';
  const record = { pid: null, start: null, after: linux ? ticksNow() : null, boot: bootId(), marker, cgroup: linux ? cgroupOf('self') : null };
  if (process.platform === 'darwin') {
    // The program that asks starts just before the command, so all that the command starts has a higher serial.
    const asked = macIdentities()?.at(-1);
    Object.assign(record, { serial: asked?.serial ?? null, coalition: asked?.coalition ?? null });
  }
  // The group name is visible to other users. Keep it independent of the mark used to identify signal targets.
  const privateGroup = linux && randomUUID();
  const group = linux && groupPath({ ...record, privateGroup });
  if (group) {
    try { fs.mkdirSync(group); record.privateGroup = privateGroup; }
    catch { /* No delegation. Keep the original group and environment checks. */ }
  }
  // The child moves itself before exec. No parent-side PID write can race an exit or let the program fork first.
  if (record.privateGroup) argv = ['/bin/sh', '-c', 'printf "%s\\n" "$$" > "$1/cgroup.procs" || exit 125; shift; exec "$@"', 'worker', group, ...argv];
  let child;
  try {
    note(record);
    child = launch(argv[0], argv.slice(1), { cwd, env: { ...env, [RUN_MARKER]: marker }, detached: true, stdio: ['ignore', 'pipe', 'pipe', ...files] });
  } catch (error) {
    if (record.privateGroup) try { fs.rmdirSync(group); } catch {}
    throw error;
  }
  record.pid = child.pid ?? null;
  note(record);
  const identity = child.pid ? processCommand(child.pid) : null;
  record.start = identity?.state === 'present' ? identity.start : null;
  note(record);
  return { child, record };
}
