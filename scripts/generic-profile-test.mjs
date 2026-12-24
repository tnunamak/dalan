#!/usr/bin/env node
// Generic profile defaults, offline: `init` creates a named worker profile, `--legacy` keeps the old behavior, and `submit`
// without --worker is refused in profile mode (unless the profile has one worker). Real bridge on loopback, real CLI.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { portFromListeningBanner, reservedPort } from '../src/test-support/port.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tempRoot = process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(tempRoot, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = reservedPort;
const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${String(error.message).split('\n')[0]}`); }
}

class Host {
  constructor(name, authMode) { this.authMode = authMode; this.home = fs.mkdtempSync(path.join(tempRoot, `gp-${name}-`)); this.config = path.join(this.home, '.config/dalan'); this.workersFile = path.join(this.config, 'workers.json'); }
  get env() { return { ...process.env, HOME: this.home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: String(this.port), DOT_BRIDGE_AUTH_MODE: this.authMode, DOT_BRIDGE_TEST_OAUTH: '1', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', NODE_ENV: 'test' }; }
  cli(args, input) { const r = spawnSync(process.execPath, ['bin/dot-worker.mjs', ...args], { cwd: repo, env: this.env, input, encoding: 'utf8' }); return { code: r.status, stdout: r.stdout, stderr: r.stderr }; }
  async port_() { this.port = await freePort(); this.pub = `http://127.0.0.1:${this.port}`; }
  async start() {
    const started = await reservedPort({ start: candidate => new Promise((resolve, reject) => {
      this.port = candidate; this.pub = `http://127.0.0.1:${candidate}`;
      const asFile = path.join(this.config, 'as.json');
      if (fs.existsSync(asFile)) {
        const config = JSON.parse(fs.readFileSync(asFile, 'utf8'));
        config.public_url = this.pub;
        fs.writeFileSync(asFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
      }
      const child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '', errors = '', settled = false;
      const timer = setTimeout(() => finish(new Error('bridge startup timed out')), 15000);
      const finish = error => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (error) {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
          if (/EADDRINUSE/.test(errors)) error.code = 'EADDRINUSE';
          reject(error);
        } else resolve(child);
      };
      child.stdout.on('data', chunk => { output += String(chunk); if (portFromListeningBanner(output)) finish(); });
      child.stderr.on('data', chunk => { errors += String(chunk); this.stderr = errors; });
      child.once('error', finish);
      child.once('exit', code => finish(new Error(`bridge exited ${code}: ${errors}`)));
    }) });
    this.port = started.port;
    this.child = started.value;
  }
  async stop() { if (this.child && this.child.exitCode === null && this.child.signalCode === null) { this.child.kill('SIGTERM'); await new Promise(resolve => this.child.once('exit', resolve)); } }
  submit(id, worker) { return this.cli(['submit', '--stdin', '--json', ...(worker ? ['--worker', worker] : [])], JSON.stringify({ schema_version: 1, request_id: id, brief: `profile-test ${id}`, inputs: [], expected_output: 'one result', execution_scope: 'read-only' })); }
}

const hosts = [];
const host = async (name, mode) => { const h = new Host(name, mode); await h.port_(); hosts.push(h); return h; };
try {
  const fresh = await host('fresh', 'builtin');
  await check('fresh init creates a generic profile (mode 0600, no capabilities, execution none)', async () => {
    const r = fresh.cli(['init', '--worker', 'lark', '--public-url', fresh.pub, '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(fresh.workersFile, 'utf8')), { workers: { lark: { unmediated_effects: true, repos: [] } }, default_execution: 'none' });
    assert.equal(fs.statSync(fresh.workersFile).mode & 0o777, 0o600);
  });
  await check('a second init refuses to overwrite and leaves workers.json unchanged', async () => {
    const before = fs.readFileSync(fresh.workersFile, 'utf8');
    const r = fresh.cli(['init', '--worker', 'other', '--public-url', fresh.pub, '--json']);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr + r.stdout, /already exists/);
    assert.equal(fs.readFileSync(fresh.workersFile, 'utf8'), before);
  });
  await check('init without --worker or --legacy is refused and writes nothing', async () => {
    const h = await host('noflag', 'builtin');
    const r = h.cli(['init', '--public-url', h.pub, '--json']);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr + r.stdout, /--worker NAME/);
    assert.equal(fs.existsSync(h.workersFile), false);
    assert.equal(fs.existsSync(path.join(h.config, 'as.json')), false);
  });
  await check('init rejects an invalid worker name and writes nothing', async () => {
    const h = await host('badname', 'builtin');
    assert.notEqual(h.cli(['init', '--worker', 'Bad Name', '--public-url', h.pub, '--json']).code, 0);
    assert.equal(fs.existsSync(h.workersFile), false);
  });
  await check('init --legacy writes no workers.json, creates the AS files and says legacy is for older single-worker hosts', async () => {
    const h = await host('legacy-init', 'builtin');
    const r = h.cli(['init', '--legacy', '--public-url', h.pub, '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(fs.existsSync(h.workersFile), false);
    assert.equal(fs.existsSync(path.join(h.config, 'as.json')), true);
    assert.match(r.stderr, /legacy mode .*is for older single-worker hosts/i);
    assert.equal(JSON.parse(r.stdout).workers_profile, null);
  });
  await check('init rejects --legacy together with --worker', async () => {
    const h = await host('both', 'builtin');
    assert.notEqual(h.cli(['init', '--legacy', '--worker', 'lark', '--public-url', h.pub, '--json']).code, 0);
  });

  await check('profile with one worker: submit without --worker defaults to it', async () => {
    await fresh.start();
    const r = fresh.submit('req_gp_single_01');
    assert.equal(r.code, 0, r.stderr);
    const stored = fresh.cli(['get', 'req_gp_single_01', '--peek', '--json']);
    assert.equal(stored.code, 0, stored.stderr);
    assert.equal(JSON.parse(stored.stdout).target_worker, 'lark');
    await fresh.stop();
  });
  const multi = await host('multi', 'builtin');
  await check('profile with two workers: submit without --worker is accepted, and Dalan picks one of them', async () => {
    assert.equal(multi.cli(['init', '--worker', 'a', '--public-url', multi.pub, '--json']).code, 0);
    fs.writeFileSync(multi.workersFile, JSON.stringify({ workers: { a: {}, b: {} }, default_execution: 'none' }), { mode: 0o600 });
    await multi.start();
    const r = multi.submit('req_gp_multi_000');
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!/unknown worker "dot"/.test(r.stderr), r.stderr);
    assert.equal(multi.submit('req_gp_multi_001', 'b').code, 0, 'explicit --worker still works');
    const folded = multi.submit('req_gp_multi_002', 'B');
    assert.equal(folded.code, 0, `a new job's worker name may differ in capitals: ${folded.stderr}`);
    const stored = multi.cli(['get', 'req_gp_multi_002', '--peek', '--json']);
    assert.equal(stored.code, 0, stored.stderr);
    assert.equal(JSON.parse(stored.stdout).target_worker, 'b');
    assert.notEqual(multi.submit('req_gp_multi_003', 'C').code, 0, 'an unknown name is still refused');
    await multi.stop();
  });

  const undeclared = await host('undeclared', 'builtin');
  await check('a worker that says nothing about acting outside Dalan: start and status give the edit, and Dalan changes nothing', async () => {
    assert.equal(undeclared.cli(['init', '--worker', 'lark', '--public-url', undeclared.pub, '--json']).code, 0);
    const write = lark => fs.writeFileSync(undeclared.workersFile, JSON.stringify({ workers: { lark, heron: { unmediated_effects: false } }, default_execution: 'none' }), { mode: 0o600 });
    write({});
    const before = fs.readFileSync(undeclared.workersFile, 'utf8');
    await undeclared.start();
    const edit = `add "unmediated_effects": true inside "workers" -> "lark" in ${undeclared.workersFile} and restart Dalan`;
    assert.ok(undeclared.stderr.includes(edit), undeclared.stderr);
    for (const args of [['status'], ['status', '--all']]) {
      const r = undeclared.cli(args);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(r.stdout.includes(edit), r.stdout);
      assert.doesNotMatch(r.stdout, /Worker heron does not say/);
    }
    assert.equal(fs.readFileSync(undeclared.workersFile, 'utf8'), before);
    await undeclared.stop();
    write({ unmediated_effects: false });
    undeclared.stderr = '';
    await undeclared.start();
    assert.doesNotMatch(undeclared.stderr + undeclared.cli(['status']).stdout, /does not say whether it can act outside Dalan/);
    await undeclared.stop();
  });
  const legacy = await host('legacy-submit', '');
  await check('legacy mode (no workers.json): submit without --worker still defaults to worker', async () => {
    await legacy.start();
    const r = legacy.submit('req_gp_legacy_01');
    assert.equal(r.code, 0, r.stderr);
    await legacy.stop();
  });
} finally {
  for (const h of hosts) { await h.stop(); fs.rmSync(h.home, { recursive: true, force: true }); }
}
if (failures.length) { console.log(`\n${failures.length} FAILED: ${failures.join('; ')}`); process.exit(1); }
console.log('\ngeneric profile: all checks passed');
