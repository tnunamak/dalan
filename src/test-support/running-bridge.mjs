// Shared harness: a real `node src/server.mjs` of the repo in DALAN_REPO, driven by the owner CLI, the owner admin socket and worker MCP.
// Tests in src/ import it as ./test-support/running-bridge.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { scheduler } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
export const repo = path.resolve(process.env.DALAN_REPO ?? path.join(import.meta.dirname, '../..'));
export const load = file => import(pathToFileURL(path.join(repo, file)).href);
export const sleep = ms => scheduler.wait(ms);
const { childOutput, until } = await load('src/test-support/until.mjs');
const { fixtureEnv } = await load('src/test-support/fixture-env.mjs');
export const job = (id, extra = {}) => ({ schema_version: 1, request_id: id, brief: 'Read the text.', inputs: [], expected_output: 'One line', execution_scope: 'read-only', ...extra });

export async function bridge(t, { worker = {}, others = {}, limits = null, env: more = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j-'));
  const env = { ...fixtureEnv(home), HOME: home, DALAN_HOME: home, DALAN_PORT: '0', DALAN_ALLOW_INSECURE_PUBLIC: '1', DALAN_BIND_HOST: '127.0.0.1', ...more };
  fs.writeFileSync(path.join(home, 'workers' + '.json'), JSON.stringify({ default_execution: 'none', workers: { ...others, ['dot']: { connections: [{ issuer: 'https://issuer.example', subject: 'fixture', client_id: 'fixture' }], ...worker } } }), { mode: 0o600 });
  env.DALAN_WORKERS_FILE = path.join(home, 'workers' + '.json');
  if (limits) for (const d of ['dalan', 'dot-bridge']) { fs.mkdirSync(path.join(home, '.config', d), { recursive: true, mode: 0o700 }); fs.chmodSync(path.join(home, '.config'), 0o700); fs.writeFileSync(path.join(home, '.config', d, 'limits' + '.json'), JSON.stringify(limits), { mode: 0o600 }); }
  const b = { home, env, log: '' };
  let server, port, socket, call = 0;
  b.onOutput = listener => childOutput(server)(listener);
  // Waits until the bridge has written a line that fits.
  b.logged = (pattern, timeoutMs = 30_000) => until(() => pattern.test(b.log), b.onOutput, { timeoutMs, label: `${pattern} in the log` });
  b.start = async () => {
    let out = ''; port = socket = null;
    server = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', d => { out += d; b.log += d; port ??= /^MCP listening on [\d.]+:(\d+)/m.exec(out)?.[1]; socket ??= /^admin socket (.+)$/m.exec(out)?.[1]; });
    server.stderr.on('data', d => { b.log += d; });
    await until(() => port && socket || server.exitCode !== null, b.onOutput, { timeoutMs: 15_000, label: 'the bridge to start' }).catch(() => {});
    assert.ok(port && socket, b.log.slice(-3000));
  };
  b.stop = async () => { if (server.exitCode === null && server.signalCode === null) { server.kill('SIGTERM'); await new Promise(r => server.once('exit', r)); } };
  t.after(async () => { await b.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  b.cli = (args, input) => new Promise(resolve => {
    const c = spawn(process.execPath, ['bin/dalan.mjs', ...args, '--json'], { cwd: repo, env });
    let o = '', e = ''; c.stdout.on('data', d => { o += d; }); c.stderr.on('data', d => { e += d; });
    c.on('exit', status => { let body; try { body = JSON.parse(o); } catch { body = { raw: o + e }; } resolve({ status, body }); });
    c.stdin.end(input ?? '');
  });
  b.ok = async (args, input) => { const r = await b.cli(args, input); assert.equal(r.status, 0, JSON.stringify(r.body) + b.log.slice(-1500)); return r.body; };
  b.submit = (id, extra = {}, args = []) => b.ok(['submit', '--stdin', '--queue-anyway', ...args], JSON.stringify(job(id, extra)));
  b.admin = (route, { method = 'GET', body, token } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ socketPath: socket, path: route, method, headers: { 'content-type': 'application/json', ...(token ? { 'x-owner-capability': token } : {}) } }, res => {
      let s = ''; res.on('data', d => { s += d; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s) }));
    });
    r.on('error', reject); r.end(body ? JSON.stringify(body) : undefined);
  });
  b.rpc = async (name, args = {}) => {
    const cfg = ['dalan', 'dot-bridge'].map(d => path.join(home, '.config', d, 'env')).find(f => fs.existsSync(f));
    const secret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(cfg, 'utf8'))[1];
    const r = await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++call, method: 'tools/call', params: { name, arguments: args } }) });
    const e = await r['json']();
    if (e.error) return { error: e.error.message };
    if (e.result.isError) return { error: e.result.content[0].text };
    try { return JSON.parse(e.result.content[0].text); } catch { return { text: e.result.content[0].text }; }
  };
  await b.start();
  return b;
}
export const short = v => String(JSON.stringify(v)).slice(0, 260);
// A worker on the shipped `stable` catalog asks through list_tools + call_tool_write (WORKER_QUESTION_GUIDANCE).
export async function ask(b, request_id, claim_id, question_id = 'q1') {
  const listed = await b.rpc('list_tools', {});
  const tool = (listed.tools ?? []).find(t => t.name === 'ask_question');
  assert.ok(tool, 'list_tools: ' + short(listed));
  const r = await b.rpc('call_tool_write', { tool: 'ask_question', arguments: { request_id, claim_id, question_id, text: 'Which one?' }, schema_hash: tool.schema_hash, idempotency_key: request_id + '-' + question_id });
  console.log('# ask ->', String(JSON.stringify(r)).slice(0, 200));
  assert.ok(JSON.stringify(r).includes('parked'), 'question not parked: ' + short(r));
  return r;
}
