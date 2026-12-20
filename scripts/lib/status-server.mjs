// Start a test bridge on a prepared home with the status spy loaded, and time owner requests on its admin socket.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const spy = fileURLToPath(new URL('./status-spy.mjs', import.meta.url));

const TMPFS_MAGIC = 0x01021994;
/**
 * A temporary home on disk, removed when the test process exits, passes or fails, or is stopped by SIGTERM or SIGINT (the
 * segment runner's `timeout`). A store of live size is about 1.2 GB, so a RAM-backed temp directory (tmpfs) is refused:
 * set TMPDIR to a disk-backed directory. GitHub-hosted runners' temp directory is on disk.
 */
export function diskHome(prefix, { requireDisk = false } = {}) {
  const base = os.tmpdir();
  if (requireDisk && fs.statfsSync(base).type === TMPFS_MAGIC)
    throw new Error(`${base} is RAM-backed (tmpfs); set TMPDIR to a disk-backed directory for the ${prefix} fixture`);
  // Canonicalize: where the temp dir is a symlink (the bridge check sandbox mounts it under another prefix), the bridge
  // records the resolved database path in the spy log, so the test must name the same file the spy saw.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
  process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => process.exit(1));
  return home;
}

/** The data directory the bridge reads for HOME=home; build the fixture database at dataDir(home)/bridge.db. */
export const dataDir = home => path.join(home, '.local/share/dot-bridge');

/** Write a two-worker config so the status route takes its per-worker branches. */
export function prepareHome(home) {
  const config = path.join(home, '.config/dot-bridge');
  fs.mkdirSync(dataDir(home), { recursive: true, mode: 0o700 });
  fs.mkdirSync(config, { recursive: true });
  const connection = subject => ({ connections: [{ issuer: 'https://fixture.invalid', subject, client_id: 'fixture' }], repos: ['test/fixture'] });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ default_execution: 'host',
    workers: { dot: connection('fixture-dot'), muse: connection('fixture-muse') } }), { mode: 0o600 });
}

/** Spawn the bridge with the spy. Resolves {socket, stop}; stop() returns the spy log and ends the bridge. */
export async function startStatusBridge(home, { extraEnv = {} } = {}) {
  const env = { ...process.env, HOME: home, DOT_BRIDGE_PORT: '0', CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '',
    DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', ...extraEnv };
  delete env.DALAN_HOME;
  delete env.DOT_BRIDGE_HOME;
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ['--import', spy, 'src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '', socket = null, listening = false;
  child.stdout.on('data', b => {
    out += b;
    socket ??= /admin socket (\S+)/.exec(out)?.[1] ?? null;
    listening ||= out.includes('MCP listening');
  });
  child.stderr.on('data', b => { err += b; });
  // A test that fails or is stopped must not leave a bridge holding the fixture open.
  process.on('exit', () => { if (child.exitCode === null) child.kill('SIGKILL'); });
  for (let i = 0; i < 2400 && !(socket && listening) && child.exitCode === null; i++) await delay(25);
  if (!socket || !listening) { child.kill('SIGKILL'); throw new Error(`bridge did not start: ${err.slice(-2000)}`); }
  // The spy log, then stop: the log is read over the socket because the bridge's shutdown does not run exit hooks.
  const stop = async () => {
    const log = JSON.parse((await timedGet(socket, '/__status_spy')).body);
    await end();
    return log;
  };
  const end = () => terminate(child);
  // The off-request statements the spy aggregated since the last reset (needs STATUS_SPY_IDLE=1 in extraEnv).
  const idle = async ({ reset = false, maintenance = 0, heldWakes = 0 } = {}) => {
    const query = new URLSearchParams({ reset: Number(reset), maintenance, heldWakes });
    const response = await timedGet(socket, `/__idle_spy?${query}`);
    if (response.status !== 200) throw new Error(`idle spy refused the observation: ${response.body}`);
    return JSON.parse(response.body);
  };
  return { socket, pid: child.pid, stop, end, idle, stderr: () => err };
}

/** End a child with SIGTERM, then SIGKILL after graceMs: a bridge that ignores SIGTERM must not hang the test or hold the fixture open. */
export async function terminate(child, graceMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
  await exited;
  clearTimeout(timer);
}

/** GET an owner route on the admin socket. Returns {status, ms, body}; ms is the client-side wall time. */
export function timedGet(socket, route, { cold = false } = {}) {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const req = http.request({ socketPath: socket, path: route, method: 'GET', headers: cold ? { 'x-status-spy-cold': '1' } : {} }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, ms: Number(process.hrtime.bigint() - started) / 1e6, body }));
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error(`${route} timed out`)));
    req.end();
  });
}
