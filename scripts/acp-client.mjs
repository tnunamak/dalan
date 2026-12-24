// Raw ndjson ACP client for tests: spawns bin/dot-acp-agent.mjs and sends T3's hybrid initialize payload.
// A stdout line that is not a JSON-RPC frame fails the test: the adapter must keep stdout for protocol frames only.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { resolve } from 'node:path';

const agentPath = resolve(new URL('../bin/dot-acp-agent.mjs', import.meta.url).pathname);

const STDERR_LIMIT_BYTES = 4096;
export function appendAdapterStderr(previous, chunk) {
  const tail = chunk.subarray(Math.max(0, chunk.length - STDERR_LIMIT_BYTES));
  const keep = Math.min(previous.length, STDERR_LIMIT_BYTES - tail.length);
  return Buffer.concat([previous.subarray(previous.length - keep), tail], keep + tail.length);
}

export function startAdapter(env, cwd = process.cwd()) {
  const child = spawn(process.execPath, [agentPath], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, cwd });
  const pending = new Map(), updates = [], requests = [], errors = [];
  let id = 0, stderr = Buffer.alloc(0), closed;
  child.stderr.on('data', chunk => { stderr = appendAdapterStderr(stderr, chunk); });
  const failed = i => ({jsonrpc:'2.0',id:i,error:{code:'adapter_exited',message:`adapter exited (${closed}): ${stderr.subarray(-400).toString('utf8')}`}});
  const close = reason => {
    if (closed !== undefined) return;
    closed = reason;
    for (const [i, res] of pending) res(failed(i));
    pending.clear();
  };
  child.stdin.on('error', () => close('stdin closed'));
  const exited = new Promise(resolveExit => {
    child.once('exit', (code, signal) => { close(code ?? signal ?? 'unknown'); resolveExit({code,signal}); });
    child.once('error', () => { close('spawn failed'); resolveExit({code:null,signal:null}); });
  });
  readline.createInterface({ input: child.stdout }).on('line', line => {
    let m;
    try { m = JSON.parse(line); } catch { errors.push(`non-JSON stdout line: ${line.slice(0, 120)}`); return; }
    if (m.jsonrpc !== '2.0') errors.push(`non-protocol frame: ${line.slice(0, 120)}`);
    if (m.id !== undefined && (m.result !== undefined || m.error)) { pending.get(m.id)?.(m); pending.delete(m.id); }
    else if (m.id !== undefined && m.method) requests.push(m);
    else if (m.method === 'session/update') updates.push(m.params.update);
  });
  const write = frame => {
    if (closed !== undefined) return false;
    if (child.stdin.destroyed || !child.stdin.writable) { close('stdin closed'); return false; }
    try {
      return child.stdin.write(JSON.stringify(frame) + '\n', error => { if (error) close('stdin write failed'); });
    } catch { close('stdin write failed'); return false; }
  };
  const send = (method, params) => new Promise(res => {
    const i = ++id;
    if (closed !== undefined) { res(failed(i)); return; }
    pending.set(i, res);
    write({jsonrpc:'2.0',id:i,method,params});
  });
  const notify = (method, params) => write({jsonrpc:'2.0',method,params});
  const api = {
    child, updates, requests, errors, exited, send, notify,
    respond: (id, result) => write({jsonrpc:'2.0',id,result}), stderr: () => stderr.toString('utf8'),
    async init() {
      const r = await send('initialize', { protocolVersion: 2, info: { name: 't3-code', version: '0' }, capabilities: { elicitation: { form: {} } }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 't3-code', version: '0' } });
      return r.result;
    },
    async newSession(cwd) { return (await send('session/new', { cwd, mcpServers: [] })).result; },
    loadSession: (sessionId, cwd) => send('session/load', { sessionId, cwd, mcpServers: [] }),
    prompt: (sessionId, text) => send('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
    promptBlocks: (sessionId, prompt) => send('session/prompt', { sessionId, prompt }),
    cancel: (sessionId, meta = undefined) => notify('session/cancel', { sessionId, ...(meta ? { _meta: meta } : {}) }),
    rawText: type => updates.filter(u => u.sessionUpdate === type).map(u => u.content.text).join(''),
    // Legacy result assertions omit admission/cancel notices and the closing decision hint; rawText retains all chunks.
    text: type => updates.filter(u => u.sessionUpdate === type && !/^(?:Work |requester_interrupted:)/.test(u.content.text)).map(u => u.content.text).join('').replace(/\n\ndecide: (?:dalan|dot-worker) decide \S+ WORD  # WORD: accepted, applied, useful_no_change, useful_negative or not_useful/g, ''),
    kill: signal => child.kill(signal),
    pid: child.pid,
  };
  return api;
}
