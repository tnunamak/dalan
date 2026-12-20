#!/usr/bin/env node
import { Store } from '../src/store.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { terminate } from './lib/status-server.mjs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listenFixtureLoopback, portFromListeningBanner, reservedPort } from '../src/test-support/port.mjs';
import { defaultPath } from '../src/paths.mjs';
import { acceptsMcpEventStream, beginMcpEventStream, mcpResponseText } from '../src/mcp-sse.mjs';
import { createBuiltinHttpServer } from '../src/builtin-http.mjs';
import { createTestingGozar, fakeRegistry } from '@tnunamak/gozar/testing';
import { approvalFor, buildQuery, pickCandidate } from '../src/gozar-routes.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(tempRoot, { recursive: true });
const root = fs.mkdtempSync(path.join(tempRoot, 'dalan-mcp-sse-'));
const check = (condition, message) => { if (!condition) throw new Error(message); };
let service = null, proxy = null;
const captured = [];

function launch(args, env, cwd = repo) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });
  return { child, output: () => output, errors: () => errors };
}

function waitForReady(instance, label) {
  return new Promise((resolve, reject) => {
    const {child, output, errors} = instance;
    const cleanup = () => {
      clearTimeout(deadline);
      child.stdout.off('data', listening);
      child.off('exit', exited);
      child.off('error', failed);
    };
    const listening = () => {
      if (portFromListeningBanner(output())) { cleanup(); resolve(); }
    };
    const failed = error => { cleanup(); reject(error); };
    const exited = () => failed(new Error(`${label} exited before listening: ${errors()}`));
    const deadline = setTimeout(() => failed(new Error(`${label} did not listen: ${errors()}`)), 30_000);
    child.stdout.on('data', listening);
    child.once('exit', exited);
    child.once('error', failed);
    if (child.exitCode !== null || child.signalCode !== null) exited();
    else listening();
  });
}

async function stop(instance) {
  if (instance) await terminate(instance.child);
}

function request({ port, pathname, headers, body, onData }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: pathname, headers }, res => {
      const chunks = [];
      res.on('data', chunk => {
        chunks.push(chunk);
        try { onData?.(chunk); } catch (error) { res.destroy(error); }
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      res.on('aborted', () => reject(new Error('response was cut off')));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function main() {
  assert.equal(acceptsMcpEventStream('application/json, text/event-stream'), true);
  assert.equal(acceptsMcpEventStream('text/event-stream;q=0'), false);
  assert.equal(mcpResponseText(': keepalive\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":"1"}\r\n\r\n'), '{"jsonrpc":"2.0",\n"id":"1"}');
  class FakeResponse extends EventEmitter {
    constructor() { super(); this.destroyed = false; this.frames = []; this.endCount = 0; }
    writeHead(status, headers) { this.status = status; this.headers = headers; }
    write(frame) { this.frames.push(frame); return true; }
    end() { this.ended = true; this.endCount++; this.emit('finish'); }
  }
  const interval = { unref() {} };
  let registeredInterval = null, intervalClears = 0;
  const fakeResponse = new FakeResponse();
  beginMcpEventStream(fakeResponse, { setIntervalFn: (fn, ms) => { assert.equal(ms, 20_000); registeredInterval = { fn, ms, handle: interval }; return interval; }, clearIntervalFn: handle => { assert.equal(handle, interval); intervalClears++; } });
  assert.equal(fakeResponse.frames[0], ': keepalive\n\n');
  for (let i = 0; i < 7; i++) registeredInterval.fn();
  assert.deepEqual(fakeResponse.frames, Array(8).fill(': keepalive\n\n'), 'seven scheduled ticks write seven more comments');
  fakeResponse.emit('close');
  assert.equal(intervalClears, 1, 'disconnect clears the heartbeat timer');
  assert.equal(registeredInterval.ms, 20_000, 'production heartbeat period is 20 seconds');
  registeredInterval.fn();
  assert.equal(fakeResponse.frames.length, 8, 'a disconnected response receives no later heartbeat');
  const closeDuringStart = new FakeResponse(); let leakedIntervals = 0;
  closeDuringStart.write = function(frame) { this.frames.push(frame); this.destroyed = true; this.emit('close'); return false; };
  beginMcpEventStream(closeDuringStart, { setIntervalFn: () => { leakedIntervals++; return interval; }, clearIntervalFn: () => {} });
  assert.equal(leakedIntervals, 0, 'a synchronous close during the first heartbeat cannot install a timer');
  const alreadyDestroyed = new FakeResponse(); alreadyDestroyed.destroyed = true;
  beginMcpEventStream(alreadyDestroyed, { setIntervalFn: () => { leakedIntervals++; return interval; }, clearIntervalFn: () => {} });
  assert.equal(leakedIntervals, 0, 'an already-destroyed response cannot install a timer');
  const endedResponse = new FakeResponse();
  const endedStream = beginMcpEventStream(endedResponse, { setIntervalFn: () => interval, clearIntervalFn: () => { intervalClears++; } });
  endedStream.finish('{"jsonrpc":"2.0","id":1}');
  endedStream.finish('{"jsonrpc":"2.0","id":2}');
  assert.equal(endedResponse.frames.filter(frame => frame.includes('\ndata:')).length, 1);
  assert.equal(endedResponse.endCount, 1, 'a response can finish only once');
  assert.equal(endedResponse.frames.at(-1), 'event: message\ndata: {"jsonrpc":"2.0","id":1}\n\n');
  assert.equal(intervalClears, 2, 'normal end clears the heartbeat timer');
  const erroredResponse = new FakeResponse();
  beginMcpEventStream(erroredResponse, { setIntervalFn: () => interval, clearIntervalFn: () => { intervalClears++; } });
  erroredResponse.emit('error', new Error('synthetic disconnect'));
  assert.equal(intervalClears, 3, 'response error clears the heartbeat timer');

  const delayBin = path.join(root, 'bin'); fs.mkdirSync(delayBin, { recursive: true });
  const fakeT3 = path.join(delayBin, 't3code');
  const release = path.join(delayBin, 'heartbeats-observed');
  fs.writeFileSync(fakeT3, `#!/usr/bin/env node
import { existsSync, watch } from 'node:fs';
import { dirname } from 'node:path';
const release = ${JSON.stringify(release)};
await new Promise((resolve, reject) => {
  const watcher = watch(dirname(release), check);
  const deadline = setTimeout(() => { watcher.close(); reject(new Error('heartbeat barrier not reached')); }, 30_000);
  function check() {
    if (existsSync(release)) { clearTimeout(deadline); watcher.close(); resolve(); }
  }
  check();
});
process.stdout.write(JSON.stringify({ok:true,data:{runtime:{environmentId:'fake-environment'},thread:{id:'thread_delayed',status:'active',latestRun:{runId:'run_delayed'}},args:process.argv.slice(2)}}));
`, { mode: 0o755 });

  // Preserve the heartbeat/idle-policy ratio. The fake tool waits for observed frames, not elapsed host time.
  const scale = 0.1;
  const preload = path.join(root, 'scaled-timers.mjs');
  fs.writeFileSync(preload, `
const realInterval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => realInterval(fn, ms === 20000 ? ${20000 * scale} : ms, ...args);
`);
  const nodeOptions = [process.env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`].filter(Boolean).join(' ');

  // An authenticated trial endpoint must refuse a negotiated SSE request before it writes any stream bytes.
  const authHome = path.join(root, 'auth-home'); fs.mkdirSync(authHome, { recursive: true });
  const {port: authPort} = await reservedPort({attempts: 5, start: async candidate => {
    const authEnv = { ...process.env, HOME: authHome, PATH: process.env.PATH, NODE_ENV: 'test', DALAN_AUTH_MODE: 'builtin', DALAN_LOOPBACK: '1', DALAN_TEST_OAUTH: '1', DALAN_PORT: String(candidate) };
    const init = spawnSync(process.execPath, ['bin/dalan.mjs', 'as-init', '--public-url', `http://127.0.0.1:${candidate}`], { cwd: repo, env: authEnv, encoding: 'utf8', timeout: 30_000 });
    check(init.status === 0, `as-init failed (${init.status})`);
    service = launch(['src/server.mjs'], { ...authEnv, DALAN_LEGACY_PROFILE: '1', DALAN_TRIAL_SSE: '1' });
    try { await waitForReady(service, 'authenticated server'); }
    catch (error) {
      await stop(service);
      if (!/EADDRINUSE/.test(service.errors())) throw error;
      fs.rmSync(authHome, {recursive: true, force: true});
      fs.mkdirSync(authHome, {recursive: true});
      throw Object.assign(error, {code: 'EADDRINUSE'});
    }
  }});
  const authEnvFile = defaultPath(authHome, '.config/dot-bridge/env');
  check(fs.existsSync(authEnvFile), `auth path secret missing; server: ${service.output()}${service.errors()}`);
  const authSecret = fs.readFileSync(authEnvFile, 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)?.[1];
  const denied = await request({ port: authPort, pathname: `/${authSecret}/mcp`, headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 'auth-test', method: 'ping' }) });
  assert.equal(denied.status, 401);
  assert.notEqual(denied.headers['content-type'], 'text/event-stream');
  assert.equal(denied.text, '');
  await stop(service); service = null;

  // Scale only the server heartbeat. The proxy cuts a stream after 120 scaled seconds.
  const home = path.join(root, 'trial-home'); fs.mkdirSync(home, { recursive: true });
  // The bridge asks the local T3 for its environment id before any granted read, so the fixture answers that descriptor.
  const t3Descriptor = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ orchestrationProtocolVersion: 2, serverVersion: '0.0.0-fixture', environmentId: 'fake-environment' })); });
  await new Promise(resolve => t3Descriptor.listen(0, '127.0.0.1', resolve));
  t3Descriptor.unref();
  fs.mkdirSync(path.join(home, '.t3/userdata'), { recursive: true });
  fs.writeFileSync(path.join(home, '.t3/userdata/server-runtime.json'), JSON.stringify({ version: 1, origin: `http://127.0.0.1:${t3Descriptor.address().port}`, serverVersion: '0.0.0-fixture' }));
  const env = { ...process.env, HOME: home, PATH: `${delayBin}${path.delimiter}${process.env.PATH}`, NODE_ENV: 'test', NODE_OPTIONS: nodeOptions,
    DALAN_DEV_ALLOW_UNAUTHENTICATED: '1', DALAN_ENABLE_T3_TOOLS: '1', DALAN_LEGACY_PROFILE: '1', DALAN_T3CODE_BIN: fakeT3, T3CODE_HOME: path.join(home, '.t3'),
    DALAN_TRIAL_SSE: process.env.MCP_SSE_TEST_DISABLE === '1' ? '0' : '1' };
  const inline = "import {main} from './src/server.mjs'; await main({loopbackOnly:true});";
  const { port } = await reservedPort({ start: async candidate => {
    service = launch(['--input-type=module', '-e', inline], { ...env, DALAN_PORT: String(candidate) });
    try { await waitForReady(service, 'trial server'); }
    catch (error) {
      await stop(service);
      if (!/EADDRINUSE/.test(service.errors())) throw error;
      throw Object.assign(error, { code: 'EADDRINUSE' });
    }
  } });
  const secret = fs.readFileSync(defaultPath(home, '.config/dot-bridge/env'), 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)?.[1];
  check(secret, 'server path secret missing');

  // Reproduce the hosted chain: client -> public relay -> gate -> bridge. Connection is hop-by-hop;
  // the streamed response must not force a keep-alive policy across those separate sockets.
  const chainBackend = createBuiltinHttpServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    if (!Object.hasOwn(rpc, 'id')) { res.writeHead(202); res.end(); return; }
    const stream = beginMcpEventStream(res);
    setTimeout(() => stream.finish(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { resultType: 'complete', protocolVersion: '2025-11-25' } })), 5);
  });
  await listenFixtureLoopback(chainBackend);
  // This provider has no access outside the fixture. Gozar supplies the real middle hop.
  const sdkRoot = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'sg-'));
  const registry = await fakeRegistry({ id: 'edge-' + randomUUID().slice(0, 8), kinds: ['attached'],
    reach: 'internet', protocols: [], dir: sdkRoot });
  let publicRelay;
  const harness = await createTestingGozar({ manifest: registry.manifest, root: registry.root, effects: [
    { kind: 'process-runtime', operation: 'open', async handle({ origin, target }) {
      const gatePort = Number(target.split(':').at(-1));
      publicRelay = http.createServer((req, res) => {
        const forward = http.request({ host: '127.0.0.1', port: gatePort, method: req.method, path: req.url, headers: req.headers }, answer => {
          res.writeHead(answer.statusCode, answer.headers);
          answer.pipe(res);
        });
        forward.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        res.on('close', () => forward.destroy());
        req.pipe(forward);
      });
      await listenFixtureLoopback(publicRelay);
      return { handle: 'relay', origin };
    } },
    { kind: 'process-runtime', operation: 'read', async handle() { return { present: publicRelay?.listening === true }; } },
    { kind: 'process-runtime', operation: 'close', async handle({ handle }) {
      assert.equal(handle, 'relay');
      await new Promise(resolve => { publicRelay.close(resolve); publicRelay.closeAllConnections(); });
      return { closed: true };
    } },
    { kind: 'network', operation: 'fetch', async handle({ url }) {
      const address = `http://127.0.0.1:${publicRelay.address().port}${new URL(url).pathname}`;
      const response = await fetch(address);
      return { status: response.status, headers: Object.fromEntries(response.headers),
        chunks: [{ data: Buffer.from(await response.arrayBuffer()).toString('base64'), delayMs: 0 }] };
    } },
  ] });
  try {
    const query = buildQuery({ home: path.join(sdkRoot, 'g'), target: `127.0.0.1:${chainBackend.address().port}`, usage: { kind: 'attached' } });
    query.requirements.protocols = [];
    const candidate = pickCandidate(await harness.gozar.catalogRoutes(query));
    const view = await harness.gozar.expose({ ...query, approval: approvalFor(candidate), wait: 'verified' });
    assert.equal(view.verification.status, 'verified');
    assert.ok(view.verification.checks.includes('nonce'));
    const publicUrl = `http://127.0.0.1:${publicRelay.address().port}/${secret}/mcp`;
    for (let i = 0; i < 5; i++) {
      const init = await fetch(publicUrl, { method: 'POST', headers: { connection: 'close', accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: `gate-init-${i}`, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) });
      assert.equal(init.status, 200, `gated initialize ${i}`);
      assert.match(init.headers.get('content-type') ?? '', /^text\/event-stream/);
      assert.equal(init.headers.get('connection'), 'close');
      const initialized = JSON.parse(mcpResponseText(await init.text()));
      assert.equal(initialized.id, `gate-init-${i}`);
      const notification = await fetch(publicUrl, { method: 'POST', headers: { connection: 'close', accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': initialized.result.protocolVersion },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
      assert.equal(notification.status, 202, `gated initialized notification ${i}`);
      assert.equal(await notification.text(), '');
    }
  } finally {
    try { await harness.close(); }
    finally {
      if (publicRelay?.listening) {
        await new Promise(resolve => { publicRelay.close(resolve); publicRelay.closeAllConnections(); });
      }
      chainBackend.closeAllConnections();
      await new Promise(resolve => chainBackend.close(resolve));
      fs.rmSync(sdkRoot, { recursive: true, force: true });
    }
  }

  const scopedStore=new Store(defaultPath(home, '.local/share/dot-bridge/bridge.db'));
  const scopedJob={schema_version:1,request_id:'req_sse_scope',brief:'fixture',inputs:[],expected_output:'result',execution_scope:'read-only'};
  scopedStore.submit(scopedJob,'thread_delayed','fake-environment','owner');
  scopedStore.claim(scopedJob.request_id,'fixture','local-principal',6,null,'dot');scopedStore.db.close();
  const catalog = await request({ port, pathname: `/${secret}/mcp`, headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'catalog-1', method: 'tools/list' }) });
  const waitSchema = JSON.parse(catalog.text).result.tools.find(tool => tool.name === 't3_thread_wait').inputSchema.properties.timeoutMs;
  assert.equal(waitSchema.maximum, 90_000, 't3_thread_wait schema advertises the 90-second cap');

  // The proxy cuts after 120 scaled seconds without upstream bytes.
  const proxyState = { idleCuts: 0 };
  proxy = http.createServer((req, res) => {
    let lastByte = performance.now(), closed = false;
    const idleTimer = setInterval(() => {
      if (!closed && performance.now() - lastByte > 120000 * scale) { closed = true; proxyState.idleCuts++; clearInterval(idleTimer); res.destroy(); upstream.destroy(); }
    }, 200 * scale);
    const clear = () => { closed = true; clearInterval(idleTimer); };
    const upstream = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${port}` } }, upstreamRes => {
      lastByte = performance.now();
      res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      res.once('close', clear); upstreamRes.once('end', clear); upstreamRes.once('error', clear);
      upstreamRes.on('data', chunk => { lastByte = performance.now(); res.write(chunk); });
      upstreamRes.once('end', () => res.end());
    });
    upstream.on('error', error => { if (!res.destroyed) res.destroy(error); });
    req.pipe(upstream);
    res.once('close', () => { clear(); upstream.destroy(); });
  });
  await listenFixtureLoopback(proxy);
  const proxyPort = proxy.address().port;
  const rpcId = 'slow-read-1';
  const REQUIRED_COMMENTS = 8; // initial comment and seven periodic beats
  let pending = '', comments = 0;
  const onData = chunk => {
    pending += chunk.toString();
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      if (line === ': keepalive' && ++comments === REQUIRED_COMMENTS) fs.writeFileSync(release, '');
    }
  };
  const delayedResult = await request({ onData, port: proxyPort, pathname: `/${secret}/mcp`, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name: 't3_thread_wait', arguments: { threadId: 'thread_delayed' } } }) }).then(response => ({ response }), error => ({ error }));
  assert.ok(delayedResult.response, `idle proxy cut before the delayed result (${proxyState.idleCuts} idle cuts): ${delayedResult.error?.code ?? 'no response'}`);
  assert.equal(proxyState.idleCuts, 0, 'heartbeats keep the simulated relay alive');
  const delayed = delayedResult.response;
  assert.equal(delayed.status, 200);
  assert.match(delayed.headers['content-type'] ?? '', /^text\/event-stream/);
  const lines = delayed.text.replace(/\r\n/g, '\n').split('\n');
  const frames = []; let data = [];
  for (const line of lines) {
    if (line === '') { if (data.length) frames.push(data.join('\n')); data = []; }
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  assert.equal(frames.length, 1, `expected one data event, got ${frames.length}`);
  const reply = JSON.parse(frames[0]);
  assert.equal(reply.id, rpcId);
  assert.equal(reply.result.resultType, 'complete');
  const toolError = reply.result.isError ? reply.result.content?.find(entry => entry.type === 'text')?.text ?? '' : '';
  // A prompt refusal is not a heartbeat failure. Report the failure class without echoing arbitrary tool output.
  const failureClass = [
    [/thread not in this worker.s grant/i, 'fixture thread grant refused'],
    [/tool unavailable|route.*unqualified/i, 'fixture tool or route unavailable'],
    [/EACCES|EPERM|ENOENT|ENOEXEC|T3 CLI must be/i, 'fixture executable unavailable'],
    [/heartbeat barrier not reached|timeout/i, 'fixture timeout'],
    [/cleanup could not be confirmed/i, 'fixture process stop unconfirmed'],
  ].find(([pattern]) => pattern.test(toolError))?.[1] ?? 'unclassified fixture error';
  assert.equal(reply.result.isError, false, `delayed tool returned an MCP success (${failureClass})`);
  const toolReply = JSON.parse(reply.result.content[0].text);
  assert.equal(toolReply.thread.id, 'thread_delayed');
  const waitAt = toolReply.args.indexOf('--timeout');
  assert.ok(waitAt >= 0 && toolReply.args[waitAt + 1] === '65', 'omitted t3_thread_wait timeout defaults to a 90-second budget with a 65-second inner wait (25 s reserved for setup and the partial read, M-264)');
  assert.ok(comments >= REQUIRED_COMMENTS, `expected ${REQUIRED_COMMENTS} complete heartbeat comments; received ${comments}`);

  // Unnegotiated requests still receive ordinary application/json.
  const plain = await request({ port, pathname: `/${secret}/mcp`, headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'json-1', method: 'ping' }) });
  assert.equal(plain.headers['content-type'], 'application/json');
  assert.equal(JSON.parse(plain.text).id, 'json-1');
  console.log('PASS authenticated SSE requests wait until bearer verification');
  console.log('PASS five Connection: close SSE initialize / notification rounds through fake relay and real gate');
  console.log('PASS a read-only call stays open across seven heartbeat ticks and the scaled 120-second idle proxy with one final event');
  console.log('PASS SSE parser ignores comments, joins multiline data, and disconnect clears heartbeat timer');
  console.log('PASS unnegotiated client still receives JSON');
}

try { await main(); }
finally {
  if (proxy) { const closed = new Promise(resolve => proxy.close(resolve)); proxy.closeAllConnections?.(); await closed; }
  await stop(service);
  fs.rmSync(root, { recursive: true, force: true });
}
