// Shared fixture for the W6a outbound-recipient and transport tests: the real bridge server over a temp home
// with the conformance clock and manual scheduler, plus a side Store on the same database for setup.
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';

export const repo = resolve(new URL('..', import.meta.url).pathname);
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const secretKey = () => `whsec_${randomBytes(32).toString('base64')}`;
export const payload = (id, brief = `w6a ${id}`) => ({ schema_version: 1, request_id: id, brief, inputs: [], expected_output: 'one result', execution_scope: 'read-only' });
export async function waitFor(fn, label, timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await fn()) return; await sleep(10); }
  throw new Error(`timeout: ${label}`);
}
const scratchRoot = process.env.DOT_BRIDGE_TEST_TMP ?? join(homedir(), '.tmp');

// A local receiver that records every request it gets (method, url, headers, body) and answers with `reply`.
export async function receiver({ tls, reply = (req, body) => ({ status: 204 }) } = {}) {
  const hits = [];
  const handler = async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    hits.push({ method: req.method, url: req.url, headers: req.headers, body, sni: req.socket.servername });
    const out = reply(req, body, hits.length);
    if (out.destroy) { req.socket.destroy(); return; }
    res.writeHead(out.status, out.headers ?? {}).end(out.body ?? '');
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { hits, port: server.address().port, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}

export function makeCert(dir, name) {
  const key = join(dir, name + '.key'), crt = join(dir, name + '.crt');
  execFileSync('openssl', ['req', '-config', '/dev/null', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2',
    '-subj', '/CN=' + name, '-addext', 'subjectAltName=DNS:' + name, '-keyout', key, '-out', crt], { stdio: 'pipe' });
  return { key: readFileSync(key), cert: readFileSync(crt), certPath: crt };
}

// Starts the bridge with a frozen clock and a manual scheduler; `tick()` runs one maintain+drain round.
export async function startBridge({ env = {}, imports = [], limits = {} } = {}) {
  mkdirSync(scratchRoot, { recursive: true });
  const home = await mkdtemp(join(scratchRoot, 'w6a-bridge-'));
  const clockFile = join(home, 'clock'), ackFile = join(home, 'tick-ack'), baseMs = Date.now();
  await mkdir(join(home, '.config/dot-bridge'), { recursive: true });
  await writeFile(join(home, '.config/dot-bridge/limits.json'), JSON.stringify(limits), { mode: 0o600 });
  await writeFile(clockFile, '0'); await writeFile(ackFile, '0');
  const args = ['--import', './scripts/conformance/clock-preload.mjs', ...imports.flatMap(p => ['--import', p]), 'src/server.mjs'];
  const service = spawn(process.execPath, args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, HOME: home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1',
    DOT_BRIDGE_ALLOW_PRIVATE_WEBHOOKS: '1', DOT_BRIDGE_T3_DRY_RUN: '1', DOT_BRIDGE_ENABLE_WORKSPACE: '0',
    CONFORMANCE_CLOCK_FILE: clockFile, CONFORMANCE_TICK_ACK_FILE: ackFile, CONFORMANCE_BASE_MS: String(baseMs), ...env } });
  let out = ''; service.stdout.on('data', b => out += b); service.stderr.on('data', b => { if (process.env.W6A_DEBUG) process.stderr.write(b); });
  await waitFor(() => Boolean(portFromListeningBanner(out)), 'server ready', 15000);
  const port = portFromListeningBanner(out);
  const secret = (await readFile(join(home, '.config/dot-bridge/env'), 'utf8')).match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const rpc = async (method, params = {}) => (await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }) })).json();
  const tool = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); if (r.result.isError) throw new Error(r.result.content[0].text); return JSON.parse(r.result.content[0].text); };
  const now = { value: 0 };
  const side = new Store(join(home, '.local/share/dot-bridge/bridge.db'), { now: () => baseMs + now.value });
  const advance = async to => { now.value = to; await writeFile(clockFile, String(to)); };
  const tick = async () => {
    const before = Number(await readFile(ackFile, 'utf8'));
    if (!service.kill('SIGUSR2')) throw new Error('could not signal scheduler');
    await waitFor(async () => Number(await readFile(ackFile, 'utf8')) === before + 1, 'scheduler tick acknowledged', 8000);
  };
  const states = id => side.db.prepare("SELECT id,state,last_error FROM notifications WHERE kind='event' AND subscription_id=? ORDER BY created_at").all(id).map(r => ({ ...r }));
  const stop = async () => {
    try { side.db.close(); } catch {}
    if (service.exitCode === null) {
      const exited = new Promise(r => service.once('exit', r));
      service.kill('SIGTERM');
      // A server that is mid-delivery drains before it exits; do not let a failed test wait on it.
      if (await Promise.race([exited.then(() => true), sleep(3000).then(() => false)]) === false) { service.kill('SIGKILL'); await exited; }
    }
    await rm(home, { recursive: true, force: true });
  };
  return { home, port, secret, rpc, tool, side, tick, advance, states, stop, baseMs, service, scratchRoot };
}
