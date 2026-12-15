// Start a test bridge on a prepared home with the status spy loaded, and time owner requests on its admin socket.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const spy = fileURLToPath(new URL('./status-spy.mjs', import.meta.url));

/** The data directory the bridge reads for HOME=home; build the fixture database at dataDir(home)/bridge.db. */
export const dataDir = home => path.join(home, '.local/share/dot-bridge');

/** Write a two-worker config so the status route takes its per-worker branches. */
export function prepareHome(home) {
  const config = path.join(home, '.config/dot-bridge');
  fs.mkdirSync(dataDir(home), { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  const connection = subject => ({ connections: [{ issuer: 'https://fixture.invalid', subject, client_id: 'fixture' }], repos: ['test/fixture'] });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ default_execution: 'host',
    workers: { dot: connection('fixture-dot'), muse: connection('fixture-muse') } }), { mode: 0o600 });
}

/** Spawn the bridge with the spy. Resolves {socket, stop}; stop() returns the spy log and ends the bridge. */
export async function startStatusBridge(home) {
  const env = { ...process.env, HOME: home, DOT_BRIDGE_PORT: '0', CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '',
    DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1' };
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
  for (let i = 0; i < 2400 && !(socket && listening) && child.exitCode === null; i++) await delay(25);
  if (!socket || !listening) { child.kill('SIGKILL'); throw new Error(`bridge did not start: ${err.slice(-2000)}`); }
  // The spy log, then stop: the log is read over the socket because the bridge's shutdown does not run exit hooks.
  const stop = async () => {
    const log = JSON.parse((await timedGet(socket, '/__status_spy')).body);
    if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); }
    return log;
  };
  return { socket, stop, stderr: () => err };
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
