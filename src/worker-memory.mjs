// Whether a job takes so much memory that the computer suffers. Heavy work is no reason to stop it: a big build may take most
// of a computer that has room. It is stopped when it holds more than half of the computer's memory while the system says that
// memory runs out, or when it alone holds more than the computer has. What the system has moved to disk, or squeezed, counts too.
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readFixtureEnv } from './env.mjs';

// Linux: a page that several processes share counts once in all. A file that is only read does not count: the system can drop it
// at any time. Before Linux 5.9 the two cannot be told apart. 0 for a process that has ended.
function linuxBytes(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const keys = /^Pss_Anon:/m.test(text) ? ['Pss_Anon', 'Pss_Shmem', 'SwapPss'] : ['Pss', 'SwapPss'];
    return keys.reduce((sum, key) => sum + Number(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(text)?.[1] ?? 0) * 1024, 0);
  } catch { return 0; }
}
// macOS: what Activity Monitor calls "Memory" (ri_phys_footprint of proc_pid_rusage), asked as in worker-command.mjs.
const MAC_FOOTPRINT = `my $sum = 0; for my $pid (split(' ', <STDIN> // '')) { my $b = "\\0" x 96;
  $sum += unpack('x72 Q', $b) if syscall(336, 9, $pid + 0, 0, 0, $b, 0) == 0; } print "$sum\\n";`;
const macBytes = pids => Number(spawnSync('/usr/bin/perl', ['-e', MAC_FOOTPRINT], { input: `${pids.join(' ')}\n`, encoding: 'utf8', timeout: 5000 }).stdout) || 0;
export const memoryOf = (pids, platform = process.platform) => platform === 'darwin' ? macBytes(pids) : pids.reduce((sum, pid) => sum + linuxBytes(pid), 0);

// How much room the computer has: 'roomy' (no job needs a look), 'tight' or 'short'. Linux: by what is available, less than a half or
// less than a tenth and less than 4 GB, because a tenth of a big computer is still much. macOS: the system's own level (1 normal, 2 warning, 4 critical).
export const linuxRoom = (available, total) => available < total / 10 && available < 4 * 1024 ** 3 ? 'short' : available < total / 2 ? 'tight' : 'roomy';
function roomNow(platform = process.platform) {
  if (platform === 'darwin') {
    const level = Number(spawnSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8', timeout: 5000 }).stdout);
    return level >= 4 ? 'short' : level >= 2 ? 'tight' : 'roomy';
  }
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8'), of = key => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text)[1]);
    return linuxRoom(of('MemAvailable') * 1024, of('MemTotal') * 1024);
  } catch { return 'roomy'; }
}

export const tooMuch = ({ used, total, short }) => used > total || short && used > total / 2;
const gb = bytes => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

// look() answers null, or in words why the job must stop. Two looks in a row must agree, so that one short peak stops nothing.
// `processes` names all that the job runs now.
export function memoryWatch(processes, { env = process.env, total = os.totalmem(), room = roomNow, used = memoryOf } = {}) {
  const pretended = /^(\d+)MB (short|tight|roomy)$/.exec(readFixtureEnv('DALAN_TEST_WORKER_RUN_MEMORY', env) ?? '');
  if (pretended) { total = Number(pretended[1]) * 1024 ** 2; room = () => pretended[2]; }
  let before = false;
  return () => {
    const has = room();
    if (has === 'roomy') { before = false; return null; }
    const now = { total, short: has === 'short', used: used(processes()) }, over = tooMuch(now), stop = over && before;
    before = over;
    return stop ? `it and the programs that it started held ${gb(now.used)} of memory, ${now.used > total ? 'more than this computer has' : `more than half of this computer's ${gb(total)}, and the computer was running out`}` : null;
  };
}
