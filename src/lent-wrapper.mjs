// Runs inside the transient systemd unit of a lent run. It spawns the command with output going straight to out.log (stdout and
// stderr interleaved, raw), and writes exit.json atomically when the command ends. If the manager stops the unit (timeout or
// cancel), SIGTERM reaches this process: it forwards the signal, waits for the command, and records wrapper_terminated so the
// bridge can tell a stop from a failure by the manager's own result.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const launch = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const dir = path.dirname(process.argv[2]);
const log = fs.openSync(path.join(dir, 'out.log'), 'a', 0o600);
let terminated = false;
const writeExit = record => {
  const file = path.join(dir, 'exit.json');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...record, ended_at: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
};
let child;
try {
  child = spawn(launch.argv[0], launch.argv.slice(1), { cwd: launch.cwd, stdio: ['ignore', log, log], env: process.env });
} catch (error) {
  fs.writeSync(log, `dalan: cannot start the command: ${error.message}\n`);
  writeExit({ code: 127, signal: null }); process.exit(0);
}
child.on('error', error => {
  fs.writeSync(log, `dalan: cannot start the command: ${error.code ?? error.message}\n`);
  writeExit({ code: 127, signal: null }); process.exit(0);
});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { terminated = true; try { child.kill(signal); } catch { /* already gone */ } });
child.on('exit', (code, signal) => {
  writeExit({ code, signal, ...(terminated ? { wrapper_terminated: true } : {}) });
  process.exit(terminated ? 143 : 0);
});
