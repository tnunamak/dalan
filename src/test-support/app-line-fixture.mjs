// A real Dalan process with the line of an app (docs/app-approval.md), for the app approval tests: the test is the app on one
// end of the socket pair, and each lender is a key that signs its own statements.
import { until, childOutput } from './until.mjs';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureEnv } from './fixture-env.mjs';
import { reservedPort } from './port.mjs';
import { scratchDir } from './scratch.mjs';
import { openSession } from '../demo-worker.mjs';

export const REPO = fileURLToPath(new URL('../..', import.meta.url));
export const newClick = () => `click-${randomBytes(12).toString('hex')}`;

export async function appWorld(t, { worker = 'local', init = true, env: extra = {} } = {}) {
  const home = scratchDir('appline-');
  const port = await reservedPort();
  const env = fixtureEnv(home, { DALAN_HOME: home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(port), ...extra });
  delete env.DALAN_LEGACY_PROFILE;
  const cli = (...args) => spawnSync(process.execPath, [path.join(REPO, 'bin/dalan.mjs'), ...args], { env, cwd: home, encoding: 'utf8', timeout: 60_000 });
  const must = (...args) => { const done = cli(...args); assert.equal(done.status, 0, `dalan ${args.join(' ')}: ${done.stderr}${done.stdout}`); return done.stdout; };
  if (init) must('init', '--worker', worker, '--public-url', `http://127.0.0.1:${port}`);
  const world = { home, port, env, cli, must, origin: `http://127.0.0.1:${port}`, children: [] };
  world.workersFile = () => path.join(home, '.config/dalan/workers.json');
  world.secret = () => /BRIDGE_PATH_SECRET=([a-f0-9]+)/.exec(fs.readFileSync(path.join(home, '.config/dalan/env'), 'utf8'))[1];
  world.log = () => fs.readFileSync(path.join(home, '.local/state/dalan/requests.jsonl'), 'utf8');
  world.start = options => startDalan(world, options);
  t.after(async () => { for (const child of world.children) await stopChild(child, 'SIGKILL'); });
  return world;
}

async function stopChild(child, signal = 'SIGTERM') {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise(resolve => child.once('exit', resolve));
  child.kill(signal);
  await done;
}

// `line`: false starts a Dalan as before, with nothing on descriptor 3.
async function startDalan(world, { line = true, lineKind = 'pipe', env: extra = {}, expectExit = false } = {}) {
  const env = { ...world.env, ...(line ? { DALAN_APP_LINE_FD: '3' } : {}), ...extra };
  const child = spawn(process.execPath, [path.join(REPO, 'src/server.mjs')], { env, cwd: world.home, stdio: ['ignore', 'pipe', 'pipe', ...(line ? [lineKind] : [])] });
  world.children.push(child);
  const run = { child, output: '', received: [], waiting: [] };
  run.exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { run.output += data; });
  const deliver = message => {
    run.received.push(message);
    const at = run.waiting.findIndex(waiter => waiter.matches(message));
    if (at >= 0) run.waiting.splice(at, 1)[0].resolve(message);
  };
  let held = '';
  run.line = line ? child.stdio[3] : null;
  run.line?.on('error', () => {});
  run.line?.on('data', data => {
    held += data;
    for (let at; (at = held.indexOf('\n')) >= 0; held = held.slice(at + 1)) deliver(JSON.parse(held.slice(0, at)));
  });
  run.next = (matches, ms = 30_000) => new Promise((resolve, reject) => {
    const have = run.received.find(matches);
    if (have) return resolve(have);
    const timer = setTimeout(() => reject(new Error(`no answer on the line: ${run.output.slice(-2000)}`)), ms);
    run.waiting.push({ matches, resolve: value => { clearTimeout(timer); resolve(value); } });
  });
  // Writes one line and returns the next answer for its id (or, for a line without one, the next without one).
  run.send = message => {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    const id = typeof message === 'string' ? null : message.id ?? null;
    const seen = run.received.length;
    const answer = run.next(value => value.ok !== undefined && value.id === id && run.received.indexOf(value) >= seen);
    run.line.write(`${text}\n`);
    return answer;
  };
  let n = 0;
  run.ask = (type, fields) => run.send({ id: `t${++n}-${randomBytes(3).toString('hex')}`, type, ...fields });
  run.standing = (clicks = []) => run.ask('standing', { clicks });
  run.approve = (lender, fields = {}) => run.ask('approve', { click: lender.click, key: lender.key, worker: lender.worker, circle: lender.circle, ...fields });
  run.stop = () => stopChild(child);
  if (expectExit) return run;
  // Without the line there is no `ready`: the two lines that say both listeners are up.
  const up = () => run.output.includes('MCP listening') && run.output.includes('admin socket') && (!line || run.received.some(m => m.type === 'ready'));
  await until(() => {
    if (up()) return true;
    if (child.exitCode !== null) throw new Error('it exited');
    return false;
  }, listener => {
    const unsubscribe = childOutput(child)(listener), answers = run.line?.on('data', listener);
    return () => { unsubscribe(); answers?.off('data', listener); };
  }, { timeoutMs: 30_000, label: 'Dalan to start' }).catch(error => { throw new Error(`Dalan did not start (${error.message}): ${run.output.slice(-3000)}`); });
  return run;
}

export function lenderKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { key: publicKey.export({ format: 'jwk' }).x, privateKey };
}

// One lender's computer as the app sees it: its key, the worker name and circle, and the click that lets it in.
export const lender = (worker = 'lender-a1', circle = 'circle-1', keys = lenderKey()) => ({ ...keys, worker, circle, click: newClick() });

const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
export function statement(privateKey, claims, header = { alg: 'EdDSA' }) {
  const text = `${part(header)}.${part(claims)}`;
  return `${text}.${sign(null, Buffer.from(text), privateKey).toString('base64url')}`;
}

// The claims of one statement, as the page says. `offset` is how far the lender's clock is ahead, in seconds.
export const claimsOf = (approval, { offset = 0, ...changes } = {}) => ({
  iss: approval.client_id, sub: approval.client_id, aud: approval.audience, jti: randomUUID(), exp: Math.floor(Date.now() / 1000) + offset + 300, ...changes,
});

export async function tokenRequest(world, path_, fields) {
  const response = await fetch(`${world.origin}${path_}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', connection: 'close' }, body: new URLSearchParams(fields) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

export const assertionFields = assertion => ({
  grant_type: 'client_credentials', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion,
});

// Asks for a pass. `claims` and `fields` change what is sent; `signer` signs with another key.
export const passRequest = (world, approval, who, { claims = {}, fields = {}, signer = who.privateKey, header } = {}) =>
  tokenRequest(world, approval.token_path, { ...assertionFields(statement(signer, claimsOf(approval, claims), header)), ...fields });

export async function pass(world, approval, who, options) {
  const answer = await passRequest(world, approval, who, options);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.access_token;
}

export const workUrl = (world, approval) => `${world.origin}${approval.work_path}`;
export const session = (world, approval, token) => openSession(workUrl(world, approval), token);

// One request on the work path, as raw JSON-RPC: the status and the reply.
export async function rpc(world, workPath, token, method, params = {}, headers = {}) {
  const response = await fetch(`${world.origin}${workPath}`, {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, connection: 'close', ...headers },
  });
  return { status: response.status, text: await response.text() };
}

// A read-only text job for a named worker, as the owner sends it.
export function submitJob(world, worker, brief = 'Say a colour.', id = `app-job-${randomBytes(5).toString('hex')}`) {
  const file = path.join(world.home, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, request_id: id, brief, inputs: [], execution_scope: 'read-only', expected_output: 'A plain-text answer.' }));
  world.must('submit', '--file', file, ...(worker ? ['--worker', worker] : []), '--consumer', 'owner-digest');
  return id;
}

export const job = (world, id) => JSON.parse(world.must('get', id, '--json'));

// An ordinary hosted worker, paired as the owner does it (window, sign-up, code, `connect approve`): its access token.
export async function pairHostedWorker(world, worker) {
  world.must('connect', 'start', '--worker', worker, '--json');
  const oauth = `${world.origin}/${world.secret()}/oauth`, redirect = 'http://127.0.0.1:9/callback', resource = `${world.origin}/${world.secret()}/mcp`;
  const jar = new Map();
  const hit = async (url, options = {}) => {
    const response = await fetch(url, { redirect: 'manual', ...options, headers: { connection: 'close', ...options.headers, ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}) } });
    for (const line of response.headers.getSetCookie()) { const [one] = line.split(';'), at = one.indexOf('='); if (one.length > at + 1) jar.set(one.slice(0, at), one.slice(at + 1)); else jar.delete(one.slice(0, at)); }
    return response;
  };
  const registered = await hit(`${oauth}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], application_type: 'native', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  assert.equal(registered.status, 201);
  const { client_id } = await registered.json();
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({ client_id, response_type: 'code', redirect_uri: redirect, scope: 'dalan.read dalan.work', state: 'x', resource, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  const interaction = (await hit(`${oauth}/auth?${query}`)).headers.get('location');
  const page = await (await hit(world.origin + interaction)).text();
  const code = page.match(/class="code">([A-Z0-9-]+)</)?.[1];
  assert.ok(code, page.slice(0, 500));
  world.must('connect', 'approve', code, '--worker', worker, '--confirm-redirect', redirect, '--json');
  const done = (await hit(world.origin + interaction)).headers.get('location');
  const back = (await hit(new URL(done, world.origin).href)).headers.get('location');
  const answer = await tokenRequest(world, `/${world.secret()}/oauth/token`, { grant_type: 'authorization_code', client_id, code: new URL(back).searchParams.get('code'), redirect_uri: redirect, code_verifier: verifier, resource });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.access_token;
}

// The result of one request on the work path, as the text of its JSON.
export async function workResult(world, token, method, params) {
  const { status, text } = await rpc(world, `/${world.secret()}/mcp`, token, method, params);
  assert.equal(status, 200, text);
  const body = JSON.parse(text.startsWith('{') ? text : /^data: (.*)$/m.exec(text)[1]);
  return JSON.stringify(body.result);
}

// A POST whose headers and first body byte are sent now, and the rest when `finish` is called. Resolves once Dalan has said
// "100 Continue": it then has the headers, and it checks the pass before it handles anything else that arrives.
export async function heldRequest(world, path_, { token, body, type = 'application/json' }) {
  const socket = net.connect(world.port, '127.0.0.1');
  const bytes = Buffer.from(body);
  let reply = ''; // one character for each byte: the lengths below count bytes
  const closed = new Promise(resolve => socket.once('close', resolve));
  const continued = new Promise((resolve, reject) => {
    socket.on('data', data => { reply += data.toString('latin1'); if (reply.includes('\r\n\r\n')) resolve(); });
    socket.once('error', reject);
    socket.once('close', resolve);
  });
  socket.write([`POST ${path_} HTTP/1.1`, `Host: 127.0.0.1:${world.port}`, `Content-Type: ${type}`, 'Accept: application/json, text/event-stream',
    ...(token ? [`Authorization: Bearer ${token}`] : []), `Content-Length: ${bytes.length}`, 'Expect: 100-continue', 'Connection: close', '', ''].join('\r\n'));
  await continued;
  assert.match(reply, /^HTTP\/1\.1 100 /, reply);
  socket.write(bytes.subarray(0, 1));
  return {
    async finish() {
      socket.write(bytes.subarray(1));
      await closed;
      const last = reply.slice(reply.lastIndexOf('HTTP/1.1 ')), at = last.indexOf('\r\n\r\n');
      const sent = last.slice(at + 4), body = /^transfer-encoding: *chunked *$/im.test(last.slice(0, at)) ? unchunked(sent) : sent;
      return { status: Number(last.slice(9, 12)), text: Buffer.from(body, 'latin1').toString('utf8') };
    },
  };
}
function unchunked(sent) {
  let body = '';
  for (let at = 0, end; (end = sent.indexOf('\r\n', at)) >= 0;) {
    const size = parseInt(sent.slice(at, end), 16);
    if (!size) return body;
    body += sent.slice(end + 2, end + 2 + size);
    at = end + 2 + size + 2;
  }
  throw new Error(`the reply was cut: ${sent.slice(0, 300)}`);
}
export const toolBody = (name, args = {}) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
