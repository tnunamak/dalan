#!/usr/bin/env node
// Public wake signal (GET /signal/<token>), offline. A real built-in-mode bridge on loopback, the real `dot-worker connect
// signal-token` CLI over the owner socket, and a fake vendor that claims a job. No vendor traffic.
// The owned main server uses a fixture clock; all signal assertions still cross real HTTP.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { CALLBACK, Vendor } from './live-trial/fake-vendor.mjs';
import { portFromListeningBanner, reservedPort } from '../src/test-support/port.mjs';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
import { markTestHuman } from '../src/human-confirmation.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tempRoot = process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(tempRoot, { recursive: true });
const freePort = reservedPort;
const failures = [];
const signalClockSource = `
const fs = require('node:fs');
const file = process.env.DOT_BRIDGE_SIGNAL_CLOCK_FILE;
const RealDate = Date;
const now = () => Number(fs.readFileSync(file, 'utf8'));
globalThis.Date = class FixtureDate extends RealDate {
  constructor(...args) { super(...(args.length ? args : [now()])); }
  static now() { return now(); }
};
// The bridge's elapsed clock moves with the fixture wall clock. The authority clock (src/w4-clock.mjs) treats wall time
// that moves ahead of elapsed time as ambiguity and refuses new grants, so a fixture that skips wall time alone would
// look like a host clock step, not like time passing.
const realHr = process.hrtime.bigint.bind(process.hrtime), hrBase = realHr(), wallBase = now();
process.hrtime.bigint = () => hrBase + BigInt(now() - wallBase) * 1000000n;
`;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${String(error.message).split('\n')[0]}`); }
}

class Bridge {
  constructor(name, authMode, workers = ['muse']) { this.name = name; this.authMode = authMode; this.workers = workers; this.home = fs.mkdtempSync(path.join(tempRoot, `sig-${name}-`)); this.config = path.join(this.home, '.config/dot-bridge'); }
  get env() { return { ...process.env, HOME: this.home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: String(this.port), DOT_BRIDGE_AUTH_MODE: this.authMode, DOT_BRIDGE_TEST_OAUTH: '1', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', NODE_ENV: 'test' }; }
  initSignalClock() {
    this.clockFile = path.join(this.home, 'signal-clock');
    this.clockPreload = path.join(this.home, 'signal-clock.cjs');
    this.clockNow = Date.now();
    this.clockStats = { advances: 0, advancedMs: 0 };
    fs.writeFileSync(this.clockFile + '.next', String(this.clockNow), { mode: 0o600 });
    fs.renameSync(this.clockFile + '.next', this.clockFile);
    fs.writeFileSync(this.clockPreload, signalClockSource, { mode: 0o600 });
  }
  advanceClock(ms) {
    assert(Number.isFinite(ms) && ms >= 0);
    this.clockNow += ms;
    this.clockStats.advances++;
    this.clockStats.advancedMs += ms;
    fs.writeFileSync(this.clockFile + '.next', String(this.clockNow), { mode: 0o600 });
    fs.renameSync(this.clockFile + '.next', this.clockFile);
  }
  cli(args, input) { markTestHuman(this.home); const r = spawnSync(process.execPath, ['bin/dot-worker.mjs', ...args], { cwd: repo, env: { ...this.env }, input, encoding: 'utf8' }); return { code: r.status, stdout: r.stdout, stderr: r.stderr }; }
  async init() {
    this.port = await freePort(); this.pub = `http://127.0.0.1:${this.port}`;
    fs.mkdirSync(this.config, { recursive: true });
    if (this.authMode === 'builtin') fs.writeFileSync(path.join(this.config, 'workers.json'), JSON.stringify({ workers: Object.fromEntries(this.workers.map(w => [w, {}])) }), { mode: 0o600 });
    if (this.authMode === 'oauth') fs.writeFileSync(path.join(this.config, 'oauth.env'), `OAUTH_ISSUER=http://127.0.0.1:1/iss\nOAUTH_AUDIENCE=https://example.invalid/mcp\nOAUTH_JWKS_URI=http://127.0.0.1:1/jwks\nOAUTH_ALLOWED_SUBJECTS=nobody\n`, { mode: 0o600 });
    if (this.authMode === 'builtin') assert.equal(this.cli(['as-init', '--public-url', this.pub]).code, 0);
    return this;
  }
  async start() {
    const startAt = candidate => new Promise((resolve, reject) => {
      this.port = candidate; this.pub = `http://127.0.0.1:${candidate}`;
      if (this.authMode === 'builtin') {
        const config = JSON.parse(fs.readFileSync(path.join(this.config, 'as.json'), 'utf8'));
        config.public_url = this.pub;
        fs.writeFileSync(path.join(this.config, 'as.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
      }
      let output = '', errors = '';
      const env = this.clockPreload ? { ...this.env, DOT_BRIDGE_SIGNAL_CLOCK_FILE: this.clockFile } : this.env;
      const preload = this.clockPreload ? ['--require', this.clockPreload] : [];
      this.child = spawn(process.execPath, [...preload, 'src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => resolve(false), 15000);
      this.child.stdout.on('data', b => { output += String(b); if (portFromListeningBanner(output)) { clearTimeout(timer); resolve(true); } });
      this.child.stderr.on('data', b => { errors += String(b); });
      this.child.once('exit', () => {
        clearTimeout(timer);
        if (/EADDRINUSE/.test(errors)) reject(Object.assign(new Error(errors), { code: 'EADDRINUSE' }));
        else resolve(false);
      });
    });
    let ready;
    if (this.startedOnce) ready = await startAt(this.port);
    else {
      const started = await reservedPort({ start: async candidate => ({ ready: await startAt(candidate) }) });
      this.port = started.port; ready = started.value.ready;
    }
    assert.ok(ready, 'bridge startup');
    this.startedOnce = true;
    this.secret = fs.readFileSync(path.join(this.config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
    this.resource = `${this.pub}/${this.secret}/mcp`; this.oauth = `${this.pub}/${this.secret}/oauth`;
  }
  async stop() { if (this.child && this.child.exitCode === null && this.child.signalCode === null) { this.child.kill('SIGTERM'); await new Promise(resolve => this.child.once('exit', resolve)); } }
  logLines() { try { return fs.readFileSync(path.join(this.home, '.local/state/dot-bridge/requests.jsonl'), 'utf8'); } catch { return ''; } }
  start_window(worker) { this.cli(['connect', 'stop', '--json']); const r = this.cli(['connect', 'start', '--worker', worker, '--json']); assert.equal(r.code, 0, r.stderr); }
  approve(code, worker, replace = true) { const r = this.cli(['connect', 'approve', code, '--worker', worker, ...(replace ? ['--replace'] : []), '--json']); return { ...r, json: () => JSON.parse(r.stdout) }; }
  async tool(bearer, name, args = {}) {
    const res = await fetch(this.resource, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) });
    const body = await res.json();
    return body.result.isError ? { ok: false, error: body.result.content[0].text } : { ok: true, value: JSON.parse(body.result.content[0].text) };
  }
  submit(id, worker = 'muse') { return this.cli(['submit', '--stdin', '--json', '--worker', worker], JSON.stringify({ schema_version: 1, request_id: id, brief: `signal-test ${id}`, inputs: [], expected_output: 'one result', execution_scope: 'read-only' })); }
}

const main = await new Bridge('main', 'builtin').init();
main.initSignalClock();
const pair = await new Bridge('pair', 'builtin', ['alpha', 'beta']).init();
pair.initSignalClock();
const clockedBridges = [main, pair];
const oauthMode = await new Bridge('oauth', 'oauth').init();
const legacyMode = await new Bridge('legacy', '').init();
const roots = [pair.home, main.home, oauthMode.home, legacyMode.home];
const cleanup = async () => { await main.stop(); await pair.stop(); await oauthMode.stop(); await legacyMode.stop(); for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); };

const signalUrl = (base, token) => `${base}/signal/${token}`;
// Advance each test server's own limiter clock between normal polls.
async function valid(url) {
  const bridge = clockedBridges.find(bridge => bridge.pub === new URL(url).origin);
  assert(bridge, 'the request belongs to a clocked fixture');
  bridge.advanceClock(5500);
  return fetch(url);
}
async function signalBody(url) {
  const res = await fetch(url);
  assert.equal(res.status, 200);
  return res.text();
}

try {
  await main.start();
  const signalFile = path.join(main.config, 'signal-token.muse');
  const urlFile = path.join(main.config, 'signal-url.muse');
  let url, token, oldToken;
  const tokenOf = u => u.split('/signal/')[1];

  await check('404 before any token exists (a plausible token path)', async () => {
    assert.equal(fs.existsSync(signalFile), false);
    assert.equal((await fetch(signalUrl(main.pub, 'a'.repeat(64)))).status, 404);
    assert.equal((await fetch(signalUrl(main.pub, ''))).status, 404);
  });
  await check('owner command creates a 256-bit token (mode 0600) and prints only the private URL file path', async () => {
    const r = main.cli(['connect', 'signal-token']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), urlFile);
    url = fs.readFileSync(urlFile, 'utf8').trim(); token = tokenOf(url);
    assert.equal(fs.statSync(urlFile).mode & 0o777, 0o600);
    assert.equal(url, signalUrl(main.pub, token));
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.notEqual(token, main.secret, 'signal token must not be the MCP path secret');
    assert.equal(fs.readFileSync(signalFile, 'utf8').trim(), token);
    assert.equal(fs.statSync(signalFile).mode & 0o777, 0o600);
    const again = main.cli(['connect', 'signal-token', '--json']);
    assert.equal(again.code, 0, again.stderr);
    assert.deepEqual(Object.keys(JSON.parse(again.stdout)).sort(), ['path', 'poll_interval_seconds', 'rotated', 'worker']);
    assert.equal(JSON.parse(again.stdout).path, urlFile);
    for (const output of [r.stdout + r.stderr, again.stdout + again.stderr]) {
      assert.ok(!output.includes(token) && !output.includes(url) && !output.includes(main.secret), 'credential leaked by connect output');
    }
    assert.equal(tokenOf(fs.readFileSync(urlFile, 'utf8').trim()), token, 'a second call must keep the token');
    const victim = path.join(main.home, 'owner-file');
    fs.writeFileSync(victim, 'unchanged', { mode: 0o600 });
    fs.rmSync(urlFile); fs.symlinkSync(victim, urlFile);
    assert.equal(main.cli(['connect', 'signal-token']).code, 0);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'unchanged', 'URL write followed a symlink');
    assert.equal(fs.lstatSync(urlFile).isSymbolicLink(), false);
    fs.chmodSync(urlFile, 0o644);
    assert.equal(main.cli(['connect', 'signal-token']).code, 0);
    assert.equal(fs.statSync(urlFile).mode & 0o777, 0o600, 'existing permissive file not replaced privately');
    // Poll interval: one value, whatever the route. stdout stays the private file path.
    const plain = main.cli(['connect', 'signal-token']);
    assert.match(plain.stderr, /Hook poll interval: 60 s/);
  });
  await check('work false with an empty queue; headers and body are exact', async () => {
    const res = await valid(url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.equal(await res.text(), '{"work":false,"ready_queued":0}');
  });
  // A commit is visible on the first permitted signal read.
  const reqId = `req_sig_${randomUUID().slice(0, 8)}`;
  await check('submitting a job for the worker is visible on the next read', async () => {
    const submitted = main.submit(reqId);
    assert.equal(submitted.code, 0, submitted.stderr);
    assert.equal(JSON.parse(submitted.stdout).admission.worker_state, 'no_live_subscription',
      'a signal token alone does not establish an authorized work connection');
    assert.equal(await signalBody(url), '{"work":true,"ready_queued":1}', 'first poll sees the commit');
  });
  await check('a poll-only Muse receives normal work without a push subscription', async () => {
    const vendor = new Vendor(main);
    assert.equal(main.cli(['connect', 'allow-callback', CALLBACK]).code, 0);
    main.start_window('muse');
    assert.equal((await vendor.register()).status, 201);
    const muse = await vendor.connect('muse', { windowOpen: true });
    const nextId = `req_sig_${randomUUID().slice(0, 8)}`;
    const submission = main.submit(nextId);
    assert.equal(submission.code, 0, submission.stderr);
    const accepted = JSON.parse(submission.stdout);
    assert.equal(accepted.status, 'queued');
    assert.equal(accepted.admission.start, 'queued');
    assert.equal(accepted.admission.ahead.count, 1);
    assert.equal(accepted.admission.worker_state, 'signal_poll', 'the bound poll route is available without push');
    assert.equal(accepted.admission.reserved_until, undefined);
    const ownedStatus = main.cli(['status', '--json']);
    assert.equal(ownedStatus.code, 0, ownedStatus.stderr);
    const worker = JSON.parse(ownedStatus.stdout).by_worker.muse;
    assert.equal(worker.subscriptions_active, 0);
    assert.equal(worker.queued_normal, 2);
    assert.equal(worker.event_subscription.state, 'signal_poll');
    assert.equal(worker.event_subscription.alert, null);
    assert.equal(worker.queued_without_active_subscription, false);
    assert.equal(worker.capacity.source, 'signal_policy');

    main.advanceClock(60_000);
    assert.equal(await signalBody(url), '{"work":true,"ready_queued":2}');
    const pending = await main.tool(muse.access, 'list_pending');
    assert.deepEqual(pending.value.assignments.map(row => row.request_id), [reqId, nextId]);
    const claim = await main.tool(muse.access, 'claim', { request_id: reqId, claimant: 'muse' });
    assert.equal(claim.ok, true, JSON.stringify(claim));
    const result = 'Exact result from the poll-only job.';
    const finished = await main.tool(muse.access, 'finish', { request_id:reqId, claim_id:claim.value.claim_id,
      outcome:'completed', summary:result, result });
    assert.equal(finished.ok, true, JSON.stringify(finished));
    const recovered = main.cli(['get', reqId, '--json']);
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.equal(JSON.parse(recovered.stdout).report.result, result);
    assert.equal(await signalBody(url), '{"work":true,"ready_queued":1}');
    const following = await main.tool(muse.access, 'claim', { request_id: nextId, claimant: 'muse' });
    assert.equal(following.ok, true, JSON.stringify(following));
    assert.equal(await signalBody(url), '{"work":false,"ready_queued":0}', 'first poll sees the claim');
  });
  await check('wrong, missing and look-alike tokens answer 404 with an empty body', async () => {
    for (const bad of ['b'.repeat(64), token.slice(0, 63), `${token}0`, token.toUpperCase(), `${token}/x`, 'x']) {
      const res = await fetch(signalUrl(main.pub, bad));
      assert.equal(res.status, 404, bad.length + ' chars');
      assert.equal(await res.text(), '');
    }
    assert.equal((await fetch(`${main.pub}/signal`)).status, 404);
  });
  await check('POST with the right token is refused (405); wrong token with POST is 404', async () => {
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    assert.equal((await fetch(signalUrl(main.pub, 'c'.repeat(64)), { method: 'POST' })).status, 404);
  });
  await check('a Host header other than the public host is refused (421)', async () => {
    const status = await new Promise((resolve, reject) => {
      import('node:http').then(({ default: http }) => {
        const req = http.request({ host: '127.0.0.1', port: main.port, path: `/signal/${token}`, headers: { host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject); req.end();
      });
    });
    assert.equal(status, 421);
  });
  await check('rotate: old URL 404 at once, new URL works, file replaced', async () => {
    const r = main.cli(['connect', 'signal-token', '--rotate']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), urlFile);
    const fresh = fs.readFileSync(urlFile, 'utf8').trim(), freshToken = tokenOf(fresh);
    assert.match(freshToken, /^[a-f0-9]{64}$/); assert.notEqual(freshToken, token);
    assert.equal((await fetch(url)).status, 404, 'old URL still works');
    const res = await valid(fresh);
    assert.equal(res.status, 200);
    assert.equal(fs.readFileSync(signalFile, 'utf8').trim(), freshToken);
    assert.equal(fs.statSync(signalFile).mode & 0o777, 0o600);
    oldToken = token; url = fresh; token = freshToken;
  });
  await check('burst from one address: 429 with Retry-After; a wrong token is still 404, not 429', async () => {
    const before = main.clockStats.advancedMs;
    main.advanceClock(16000); // refill the real server limiter
    const statuses = [];
    let retry = null;
    for (let i = 0; i < 8; i++) { const res = await fetch(url); statuses.push(res.status); if (res.status === 429) retry = res.headers.get('retry-after'); await res.text(); }
    assert.equal(statuses[0], 200);
    assert.ok(statuses.includes(429), statuses.join(','));
    assert.equal(statuses.filter(s => s === 200).length, 3, statuses.join(','));
    assert.match(retry ?? '', /^\d+$/);
    main.advanceClock(4999);
    assert.equal((await fetch(url)).status, 429, 'the bucket is still empty before a refill interval');
    main.advanceClock(1);
    assert.equal((await fetch(url)).status, 200, 'one refill interval admits a request');
    assert.equal(main.clockStats.advancedMs - before, 21000);
    assert.equal((await fetch(signalUrl(main.pub, 'd'.repeat(64)))).status, 404);
  });
  await check('log lines have kind signal, status and work, and never the token or the path secret', async () => {
    const text = main.logLines();
    const lines = text.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.kind === 'signal');
    assert.ok(lines.length >= 10, `${lines.length} signal lines`);
    assert.ok(lines.some(e => e.status === 200 && e.work === true) && lines.some(e => e.status === 200 && e.work === false));
    assert.ok(lines.some(e => e.status === 404) && lines.some(e => e.status === 429) && lines.some(e => e.status === 405));
    for (const e of lines) assert.deepEqual(Object.keys(e).filter(k => !['at', 'kind', 'status', 'work', 'worker'].includes(k)), []);
    assert.ok(lines.filter(e => e.status === 200).every(e => typeof e.worker === 'string' && e.worker !== ''), 'an answered signal line names its worker');
    assert.ok(lines.filter(e => e.status !== 200).every(e => !Object.hasOwn(e, 'worker')), 'a refused signal line names no worker');
    assert.ok(!text.includes(token) && !text.includes(oldToken), 'token in log');
    assert.ok(!text.includes('/signal/'), 'signal path in log');
  });

  console.log('SIGNAL_CLOCK_STATS advances=' + main.clockStats.advances + ' advanced_ms=' + main.clockStats.advancedMs);
  assert(main.clockStats.advancedMs >= 21000, 'fixture clock did not cover cache and limiter windows');

  // Per-worker tokens: a hook for one worker learns nothing about another worker's queue.
  const tokenFile = (b, w) => path.join(b.config, `signal-token.${w}`);
  let aUrl, bUrl;
  await check('two workers: signal-token needs --worker, creates signal-token.<worker> (0600), unknown worker refused', async () => {
    await pair.start();
    const bare = pair.cli(['connect', 'signal-token']);
    assert.notEqual(bare.code, 0);
    assert.match(bare.stderr, /--worker NAME/);
    assert.notEqual(pair.cli(['connect', 'signal-token', '--worker', 'nobody']).code, 0);
    pair.cli(['connect', 'signal-token', '--worker', 'alpha']);
    pair.cli(['connect', 'signal-token', '--worker', 'beta']);
    aUrl = fs.readFileSync(path.join(pair.config, 'signal-url.alpha'), 'utf8').trim();
    bUrl = fs.readFileSync(path.join(pair.config, 'signal-url.beta'), 'utf8').trim();
    assert.notEqual(tokenOf(aUrl), tokenOf(bUrl));
    for (const [w, u] of [['alpha', aUrl], ['beta', bUrl]]) {
      assert.equal(fs.readFileSync(tokenFile(pair, w), 'utf8').trim(), tokenOf(u));
      assert.equal(fs.statSync(tokenFile(pair, w)).mode & 0o777, 0o600);
    }
    assert.equal(fs.existsSync(path.join(pair.config, 'signal-token')), false);
  });
  await check("work for beta only: alpha's URL stays false, beta's turns true", async () => {
    assert.equal(pair.submit(`req_sig_${randomUUID().slice(0, 8)}`, 'beta').code, 0);
    assert.equal(await (await valid(bUrl)).text(), '{"work":true,"ready_queued":1}');
    const res = await valid(aUrl);
    assert.equal(await res.text(), '{"work":false,"ready_queued":0}');
  });
  await check('the signal log names the worker whose token answered: alpha false, beta true', async () => {
    await valid(aUrl); await valid(bUrl);
    const answered = pair.logLines().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.kind === 'signal' && e.status === 200);
    assert.ok(answered.some(e => e.worker === 'alpha' && e.work === false), 'alpha line');
    assert.ok(answered.some(e => e.worker === 'beta' && e.work === true), 'beta line');
    assert.ok(answered.every(e => ['alpha', 'beta'].includes(e.worker)), 'only configured workers');
  });
  await check("rotating alpha's token leaves beta's URL and file untouched", async () => {
    const before = fs.readFileSync(tokenFile(pair, 'beta'), 'utf8');
    pair.cli(['connect', 'signal-token', '--worker', 'alpha', '--rotate']);
    const fresh = fs.readFileSync(path.join(pair.config, 'signal-url.alpha'), 'utf8').trim();
    assert.notEqual(tokenOf(fresh), tokenOf(aUrl));
    assert.equal((await fetch(aUrl)).status, 404, 'old alpha URL still works');
    assert.equal(fs.readFileSync(tokenFile(pair, 'beta'), 'utf8'), before);
    assert.equal(await (await valid(bUrl)).text(), '{"work":true,"ready_queued":1}');
    assert.equal(await (await valid(fresh)).text(), '{"work":false,"ready_queued":0}');
  });
  await check('the wake address of a removed worker ends at once, and a new worker of the same name does not answer at it', async () => {
    const old = tokenOf(bUrl), files = [tokenFile(pair, 'beta'), path.join(pair.config, 'signal-url.beta')];
    // The shared file from before there was one for each worker is silent while there are two, and may not wake the one that is left.
    const shared = path.join(pair.config, 'signal-token');
    fs.writeFileSync(shared, `${'e'.repeat(64)}\n`, { mode: 0o600 });
    assert.equal(pair.cli(['worker', 'remove', 'beta']).code, 0);
    assert.equal(fs.existsSync(shared), false, 'the shared address outlived the removal');
    assert.equal((await fetch(bUrl)).status, 404, 'the running service still answers for the removed worker');
    assert.deepEqual(files.filter(f => fs.existsSync(f)), []);
    await pair.stop();
    // What a removal by an earlier version, or an edit of workers.json by hand, left behind.
    for (const f of files) fs.writeFileSync(f, `${old}\n`, { mode: 0o600 });
    assert.equal(pair.cli(['worker', 'add', 'beta']).code, 0);
    await pair.start();
    assert.equal((await fetch(signalUrl(pair.pub, old))).status, 404, 'the old address works again');
    assert.equal(pair.cli(['connect', 'signal-token', '--worker', 'beta']).code, 0);
    assert.notEqual(tokenOf(fs.readFileSync(files[1], 'utf8').trim()), old);
  });
  await pair.stop();

  // Migration: the live single-worker host has one legacy signal-token file and a hook already polling its URL.
  await check('a legacy single signal-token file keeps answering for the one configured worker; no new file on a repeat call', async () => {
    const solo = await new Bridge('solo', 'builtin', ['muse']).init();
    roots.push(solo.home);
    solo.initSignalClock();
    clockedBridges.push(solo);
    const legacyToken = 'f'.repeat(64);
    fs.writeFileSync(path.join(solo.config, 'signal-token'), `${legacyToken}\n`, { mode: 0o600 });
    try {
      await solo.start();
      const privateUrl = path.join(solo.config, 'signal-url.muse');
      assert.equal(solo.cli(['connect', 'signal-token']).stdout.trim(), privateUrl);
      assert.equal(solo.cli(['connect', 'signal-token', '--worker', 'muse']).stdout.trim(), privateUrl);
      assert.equal(fs.readFileSync(privateUrl, 'utf8').trim(), signalUrl(solo.pub, legacyToken), 'legacy URL changed');
      assert.equal(fs.existsSync(tokenFile(solo, 'muse')), false);
      assert.equal(await (await valid(signalUrl(solo.pub, legacyToken))).text(), '{"work":false,"ready_queued":0}');
      // A second worker comes and goes: the hook of the first one still gets its answer, before and after a restart.
      const stillAnswers = async when => assert.equal((await valid(signalUrl(solo.pub, legacyToken))).status, 200, when);
      assert.equal(solo.cli(['worker', 'add', 'other']).code, 0);
      await stillAnswers('the first worker lost its wake address when a second one was added');
      await solo.stop(); await solo.start();
      await stillAnswers('the first worker lost its wake address at the next start');
      assert.equal(solo.cli(['worker', 'remove', 'other']).code, 0);
      await stillAnswers('the first worker lost its wake address when the second one was removed');
      await solo.stop(); await solo.start();
      await stillAnswers('the first worker lost its wake address at the start after that');
      assert.equal(solo.cli(['connect', 'signal-token', '--rotate']).stdout.trim(), privateUrl);
      const rotated = fs.readFileSync(privateUrl, 'utf8').trim();
      assert.notEqual(tokenOf(rotated), legacyToken);
      assert.equal((await fetch(signalUrl(solo.pub, legacyToken))).status, 404, 'legacy token must die on rotate');
      assert.equal((await valid(rotated)).status, 200);
      assert.equal(fs.existsSync(path.join(solo.config, 'signal-token')), false);
    } finally { await solo.stop(); }
  });
  await main.stop();

  await check('catalog golden test still passes', async () => {
    const r = spawnSync(process.execPath, ['scripts/catalog-golden-test.mjs'], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  // The route does not exist outside built-in mode: even a token file in the config dir changes nothing.
  for (const mode of [oauthMode, legacyMode]) {
    await check(`route absent in ${mode.name} mode (404 even with a token file present)`, async () => {
      fs.writeFileSync(path.join(mode.config, 'signal-token'), `${'e'.repeat(64)}\n`, { mode: 0o600 });
      await mode.start().catch(() => { throw new Error(`${mode.name} bridge did not start`); });
      const request = mode === oauthMode ? fetchForPublicHost('example.invalid') : fetch;
      assert.equal((await request(signalUrl(mode.pub, 'e'.repeat(64)))).status, 404);
      const r = mode.cli(['connect', 'signal-token']);
      assert.notEqual(r.code, 0, 'owner command must fail without the built-in server');
      await mode.stop();
    });
  }
} finally {
  await cleanup();
}
if (failures.length) { console.log(`\n${failures.length} FAILED: ${failures.join('; ')}`); process.exit(1); }
console.log('\nsignal endpoint: all checks passed');
