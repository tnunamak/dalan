#!/usr/bin/env node
// An agent is connected through the ordinary address https://HOST/mcp: a real bridge, its real public listener and the owner's
// command. Nothing that a stranger can read there names the private path.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { fixtureListening, reservedPort } from '../src/test-support/port.mjs';
import { markTestHuman } from '../src/human-confirmation.mjs';
import { TYPED_CODE_LENGTH } from '../src/as-files.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
fs.mkdirSync(path.join(os.homedir(), '.tmp'), { recursive: true });
const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'ordinary-address-'));
const config = path.join(root, '.config/dot-bridge');
let port = 1, pub = `http://127.0.0.1:${port}`, child;
const env = { ...process.env, HOME: root, DOT_BRIDGE_AUTH_MODE: 'builtin', DOT_BRIDGE_PORT: String(port), DOT_BRIDGE_TEST_OAUTH: '1', NODE_ENV: 'test' };
fs.mkdirSync(config, { recursive: true });
fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { lark: {} } }), { mode: 0o600 });
// Without markTestHuman the command is run as an agent runs it: no terminal, nobody at it.
const run = (...args) => spawnSync(process.execPath, ['bin/dot-worker.mjs', 'connect', ...args], { cwd: repo, env, encoding: 'utf8' });
const agent = (...args) => { const r = run(...args, '--json'); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const boot = candidate => {
  port = candidate; pub = `http://127.0.0.1:${port}`; env.DOT_BRIDGE_PORT = String(port);
  const asFile = path.join(config, 'as.json');
  fs.writeFileSync(asFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(asFile, 'utf8')), public_url: pub }) + '\n', { mode: 0o600 });
  child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
};
const start = async candidate => { boot(candidate); await fixtureListening(child, { port, timeout: 60_000 }); return child; };
const stop = async () => { if (!child || child.exitCode !== null || child.signalCode !== null) return; const gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await gone; };
assert.equal(spawnSync(process.execPath, ['bin/dot-worker.mjs', 'as-init', '--public-url', pub], { cwd: repo, env, stdio: 'ignore' }).status, 0);
await reservedPort({ attempts: 5, start });
const failures = [];
const check = async (name, fn) => { try { await fn(); console.log(`PASS ${name}`); } catch (e) { failures.push(name); console.log(`FAIL ${name}: ${e.stack.split('\n').slice(0, 4).join(' | ')}`); } };

const callback = 'https://agent.vendor.example/api/oauth/callback';
let secret, seen = []; // everything that came back from the ordinary address
const hit = async (url, { jar = new Map(), ...options } = {}) => {
  const res = await fetch(url, { redirect: 'manual', ...options, headers: { ...(options.headers ?? {}), ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}) } });
  for (const line of res.headers.getSetCookie()) { const pair = line.split(';')[0], i = pair.indexOf('='); jar.set(pair.slice(0, i), pair.slice(i + 1)); }
  const text = await res.text();
  seen.push(JSON.stringify([...res.headers]) + text);
  return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text) };
};
// What an app does with nothing but the address: 401, resource document, server document.
const discover = async address => {
  const refused = await hit(address, { method: 'POST', body: '{}' });
  assert.equal(refused.status, 401);
  const metadata = /resource_metadata="([^"]+)"/.exec(refused.headers.get('www-authenticate'))[1];
  const resource = (await hit(metadata)).json();
  assert.equal(resource.resource, address);
  const [issuer] = resource.authorization_servers;
  const server = (await hit(new URL(`/.well-known/oauth-authorization-server${new URL(issuer).pathname}`.replace(/\/$/, ''), issuer))).json();
  assert.equal(server.issuer, issuer);
  return { resource, server };
};
// The registration that Muse sends: not a "web" client, a scope, an https callback.
const register = (server, extra = {}) => hit(server.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ redirect_uris: [callback], client_name: 'Hosted agent', application_type: 'native', scope: 'dalan.read dalan.work', grant_types: ['authorization_code', 'refresh_token'], ...extra }) });
const signIn = async (address, { sendResource = true } = {}) => {
  const { server } = await discover(address);
  const registered = await register(server);
  assert.equal(registered.status, 201, registered.text);
  const client = registered.json().client_id, verifier = randomBytes(32).toString('base64url'), jar = new Map();
  const auth = await hit(`${server.authorization_endpoint}?${new URLSearchParams({ client_id: client, response_type: 'code', redirect_uri: callback, scope: 'dalan.read dalan.work', state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', ...(sendResource ? { resource: address } : {}) })}`, { jar });
  assert.equal(auth.status, 303, auth.text);
  const pageUrl = new URL(auth.headers.get('location'), pub).href, page = await hit(pageUrl, { jar });
  const code = /class="code">([A-Z0-9-]+)</.exec(page.text)?.[1];
  assert.ok(code, page.text);
  return { code, page: page.text, client, server, async finish({ wrongFirst = null } = {}) {
    let step = await hit(pageUrl, { jar });
    for (let i = 0; i < 4 && !step.headers.get('location')?.startsWith(callback); i++) step = await hit(new URL(step.headers.get('location'), pub), { jar });
    const given = new URL(step.headers.get('location'));
    assert.equal(given.searchParams.get('iss'), server.issuer);
    const exchange = endpoint => hit(endpoint, { method: 'POST', body: new URLSearchParams({ client_id: client, grant_type: 'authorization_code', code: given.searchParams.get('code'), redirect_uri: callback, code_verifier: verifier, ...(sendResource ? { resource: address } : {}) }) });
    if (wrongFirst) assert.equal((await exchange(wrongFirst)).json().error, 'invalid_target');
    const tokens = await exchange(server.token_endpoint);
    assert.equal(tokens.status, 200, tokens.text);
    return tokens.json();
  } };
};
const call = (address, token, method = 'tools/list', params = {}) => hit(address, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
const DOCUMENTS = ['/mcp', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/openid-configuration', '/oauth/reg', '/oauth/jwks'];
try {
  secret = fs.readFileSync(path.join(config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1].trim();
  const privateAddress = `${pub}/${secret}/mcp`;
  let first, second, address;
  await check('the ordinary address does not exist before its owner uses it', async () => {
    for (const at of DOCUMENTS) assert.equal((await hit(pub + at)).status, 404, at);
  });
  await check('one command adds the worker to the running bridge and prints one address without a secret', async () => {
    const out = run('--worker', 'muse');
    assert.equal(out.status, 0, out.stderr);
    assert.ok(!(out.stdout + out.stderr).includes(secret), 'the command printed the private path');
    address = `${pub}/mcp`;
    assert.ok(out.stdout.includes(address));
    assert.match(out.stdout, /in a terminal: .*connect approve CODE --worker muse/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(config, 'workers.json'), 'utf8')).workers.muse.repos, []);
  });
  await check('an app that knows only the address finds the sign-in; strangers\' sign-ins are not listed', async () => {
    for (const at of DOCUMENTS.slice(1, 6)) assert.equal((await hit(pub + at)).status, 200, at);
    first = await signIn(address);
    assert.equal(first.code.replaceAll('-', '').length, TYPED_CODE_LENGTH);
    assert.match(first.page, /wants to be your worker &quot;muse&quot;/);
    const pending = agent('pending');
    assert.deepEqual(pending.pending, []);
    assert.match(run('pending').stdout, /1 waiting\. Anybody can find this address/);
    assert.ok(!run('pending').stdout.includes(first.code), 'an agent could read the code here');
  });
  await check('an agent cannot approve while the owner has not allowed it, and cannot allow itself', async () => {
    const refused = run('approve', first.code, '--worker', 'muse');
    assert.notEqual(refused.status, 0); assert.match(refused.stderr, /human_confirmation_required/);
    const self = run('agents', 'on');
    assert.notEqual(self.status, 0); assert.match(self.stderr, /human_confirmation_required/);
    assert.equal(agent('agents').agents_may_connect, false);
    assert.equal(agent('list').connections.length, 0);
  });
  await check('a person approves the code from their page; the worker then works, at this address only', async () => {
    markTestHuman(root);
    const approved = run('approve', first.code, '--worker', 'muse');
    assert.equal(approved.status, 0, approved.stderr);
    first.tokens = await first.finish();
    assert.equal((await call(address, first.tokens.access_token)).status, 200);
    assert.ok((await call(address, first.tokens.access_token)).json().result.tools.some(tool => tool.name === 'claim'));
    assert.equal((await fetch(privateAddress, { method: 'POST', body: '{}', headers: { authorization: `Bearer ${first.tokens.access_token}` } })).status, 401, 'the sign-in of one address worked at the other');
    assert.equal(run('agents', 'on').status, 0);
  });
  await check('a token or a code that comes to the other address is refused there and stays good at its own', async () => {
    assert.equal(run('start', '--worker', 'lark').status, 0);
    const own = await signIn(privateAddress);
    const approved = run('approve', own.code, '--worker', 'lark');
    assert.equal(approved.status, 0, approved.stderr);
    const ends = [[privateAddress, own, await own.finish({ wrongFirst: first.server.token_endpoint })], [address, first, first.tokens]];
    for (const [i, [at, who, tokens]] of ends.entries()) {
      const refresh = (server, token) => hit(server.token_endpoint, { method: 'POST', body: new URLSearchParams({ client_id: who.client, grant_type: 'refresh_token', refresh_token: token }) });
      const wrong = await refresh(ends[1 - i][1].server, tokens.refresh_token);
      assert.equal(wrong.status, 400); assert.equal(wrong.json().error, 'invalid_target');
      const right = await refresh(who.server, tokens.refresh_token);
      assert.equal(right.status, 200, right.text);
      assert.equal((await call(at, right.json().access_token)).status, 200);
      if (who === first) first.tokens = right.json();
    }
    assert.equal(run('stop').status, 0);
    seen = seen.filter(text => !text.includes(secret)); // the private address may name itself
  });
  await check('a second account of the same product gets its own worker; an allowed agent passes its code on', async () => {
    fs.rmSync(path.join(root, '.dalan-test-human')); // nobody at a terminal from here on
    const opened = agent('--worker', 'muse-two');
    assert.deepEqual([opened.added, opened.agents_may_connect, opened.address], [true, true, address]);
    second = await signIn(address, { sendResource: false });
    const approved = run('approve', second.code, '--worker', 'muse-two');
    assert.equal(approved.status, 0, approved.stderr);
    second.tokens = await second.finish();
    for (const one of [first, second]) assert.equal((await call(address, one.tokens.access_token)).status, 200);
    const rows = Object.fromEntries(agent('list').connections.map(row => [row.worker, row]));
    assert.equal(rows['muse-two'].approved_through, 'agent'); assert.equal(rows.muse.approved_through, undefined);
  });
  await check('an agent never takes a connected worker\'s place', async () => {
    assert.match(run('--worker', 'muse').stderr, /already connected/);
    agent('--worker', 'muse', '--replace');
    const thief = await signIn(address);
    for (const more of [[], ['--replace']]) assert.notEqual(run('approve', thief.code, '--worker', 'muse', ...more).status, 0);
    assert.equal((await call(address, first.tokens.access_token)).status, 200);
    agent('stop');
  });
  await check('one worker is removed alone, and after a restart the other still works', async () => {
    agent('revoke', 'muse');
    assert.equal((await call(address, first.tokens.access_token)).status, 401);
    await stop(); await start(port);
    assert.equal((await call(address, second.tokens.access_token)).status, 200);
    const renewed = await hit(second.server.token_endpoint, { method: 'POST', body: new URLSearchParams({ client_id: second.client, grant_type: 'refresh_token', refresh_token: second.tokens.refresh_token }) });
    assert.equal(renewed.status, 200, renewed.text);
    assert.equal((await call(address, renewed.json().access_token)).status, 200);
  });
  await check('an agent cannot end a connection and then take that worker, nor one with a repository', async () => {
    for (const name of ['muse', 'crane']) {
      if (name === 'crane') {
        assert.equal(spawnSync(process.execPath, ['bin/dot-worker.mjs', 'worker', 'add', name], { cwd: repo, env }).status, 0);
        assert.equal(spawnSync(process.execPath, ['bin/dot-worker.mjs', 'worker', 'allow', name, 'example/project'], { cwd: repo, env }).status, 0);
      }
      const opened = agent('--worker', name);
      assert.deepEqual([opened.added, opened.agents_may_connect, opened.needs_terminal], [false, false, true], name);
      const thief = await signIn(address), refused = run('approve', thief.code, '--worker', name);
      assert.notEqual(refused.status, 0); assert.match(refused.stderr, /human_confirmation_required/);
    }
    agent('stop');
  });
  await check('a worker removed or added in the file while Dalan runs is connected; a refused command adds none', async () => {
    const file = () => JSON.parse(fs.readFileSync(path.join(config, 'workers.json'), 'utf8')).workers;
    assert.notEqual(run('--worker', 'robin', '--minutes', '99').status, 0); assert.equal(file().robin, undefined);
    assert.equal(agent('--worker', 'robin').added, true); agent('stop');
    assert.equal(spawnSync(process.execPath, ['bin/dot-worker.mjs', 'worker', 'remove', 'robin'], { cwd: repo, env }).status, 0);
    assert.equal(file().robin, undefined);
    assert.equal(agent('--worker', 'robin').added, true); assert.deepEqual(file().robin.repos, []);
    const robin = await signIn(address), approved = run('approve', robin.code, '--worker', 'robin');
    assert.equal(approved.status, 0, approved.stderr);
    assert.equal((await call(address, (await robin.finish()).access_token)).status, 200);
  });
  await check('without a window nobody can register or start a sign-in, and a refusal stores nothing', async () => {
    const before = agent('clients').clients.length;
    const refused = await register(second.server);
    assert.equal(refused.status, 403); assert.match(refused.text, /dalan connect --worker NAME/);
    assert.equal((await hit(`${second.server.authorization_endpoint}?response_type=code&client_id=${second.client}`)).status, 403);
    assert.equal(agent('clients').clients.length, before);
  });
  await check('a flood is bounded, shows the owner nothing, and leaves the private address free', async () => {
    agent('--worker', 'wren');
    const all = [];
    for (let i = 0; i < 4; i++) all.push(...await Promise.all(Array.from({ length: 10 }, () => register(second.server))));
    assert.equal(all.filter(r => r.status === 201).length, 30); assert.equal(all.filter(r => r.status === 429).length, 10);
    assert.equal((await register(second.server, { client_name: 'x'.repeat(9000) })).status, 429);
    assert.deepEqual(agent('pending').pending, []);
    agent('stop'); agent('start', '--worker', 'lark');
    const own = { redirect_uris: [callback], token_endpoint_auth_method: 'none' };
    const reg = await fetch(`${pub}/${secret}/oauth/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(own) });
    assert.equal(reg.status, 201, 'the private address had no place left');
    assert.equal((await register(second.server)).status, 403, 'a window of the private address opened the ordinary one');
    agent('stop');
  });
  if (process.platform === 'linux') await check('at a real terminal the command asks for the code, shows who asks, and connects on yes', async () => {
    const quote = word => `'${word}'`;
    const terminal = spawn('script', ['-qefc', [process.execPath, 'bin/dot-worker.mjs', 'connect', '--worker', 'finch'].map(quote).join(' '), '/dev/null'], { cwd: repo, env, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    // Each piece of output is looked at as it comes; the end of the command or of the time limit ends the wait.
    const gone = once(terminal, 'exit').then(() => { throw new Error(`the command ended:\n${out}`); });
    gone.catch(() => {});
    const until = words => Promise.race([gone, (async () => { while (!out.includes(words)) out += (await once(terminal.stdout, 'data', { signal: AbortSignal.timeout(30_000) }))[0]; })()]);
    try {
      await until('Type the code from the page:');
      assert.ok(out.includes(address) && !out.includes(secret));
      const finch = await signIn(address);
      terminal.stdin.write(`${finch.code.toLowerCase()}\n`);
      await until('Connect it? Type yes:');
      assert.match(out, /agent\.vendor\.example/);
      terminal.stdin.write('yes\n');
      await until('Connected as worker finch');
      assert.equal((await call(address, (await finch.finish()).access_token)).status, 200);
    } finally { terminal.stdin.end(); terminal.kill(); }
  });
  await check('a worker that exists is connected again although the record of repository permissions is damaged; a new one is refused', async () => {
    const audit = path.join(config, 'workers-audit.jsonl'), before = fs.readFileSync(audit);
    agent('stop');
    fs.appendFileSync(audit, '{"unfinished');
    try {
      assert.equal(agent('--worker', 'muse', '--replace').added, false);
      agent('stop');
      assert.notEqual(run('--worker', 'bittern').status, 0, 'a worker was added beside a damaged record');
    } finally { fs.writeFileSync(audit, before); }
  });
  await check('nothing that came back from the ordinary address holds the private path', async () => {
    assert.ok(seen.length > 60);
    assert.ok(!seen.some(text => text.includes(secret)), 'the private path was sent to a stranger');
  });
} finally {
  await stop();
  fs.rmSync(root, { recursive: true, force: true });
}
if (failures.length) { console.error(`${failures.length} failed: ${failures.join('; ')}`); process.exit(1); }
