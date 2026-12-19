// Shared fixture for the W6a tests: a real bridge process in built-in authorization mode, paired through the real OAuth path.
// The pairing steps live in start_window, approve and pair only. When pairing approval changes (a plan digest, a terminal
// confirmation), adapt those three methods and every test using the fixture follows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fixtureListening, reservedPort } from '../src/test-support/port.mjs';
import { CALLBACK, Vendor } from './live-trial/fake-vendor.mjs';
import { markTestHuman } from '../src/human-confirmation.mjs';

export const repo = path.resolve(new URL('..', import.meta.url).pathname);

// A bridge process in built-in authorization mode with its own home. Host checks are switched ON, so a refused host check
// below is refused for lack of a grant, not because the feature is off.
export class Bridge {
  constructor(root, workers) {
    this.home = path.join(root, 'home');
    this.config = path.join(this.home, '.config/dot-bridge');
    this.data = path.join(this.home, '.local/share/dot-bridge');
    this.workers = workers;
  }
  get env() {
    const env = { ...process.env, HOME: this.home, DOT_BRIDGE_PORT: String(this.port), DOT_BRIDGE_AUTH_MODE: 'builtin', DOT_BRIDGE_TEST_OAUTH: '1',
      NODE_ENV: 'test', DOT_BRIDGE_ALLOW_PRIVATE_WEBHOOKS: '1', DALAN_HOST_CHECKS: '1', DALAN_T3CODE_BIN: path.join(this.home, 'no-t3'),
      };
    // The test stands in for the person at the terminal who types the digest: a flag file in the fixture home
    // (src/human-confirmation.mjs), never an environment variable a real shell could inherit.
    markTestHuman(this.home);
    for (const key of Object.keys(env)) if (key.startsWith('DALAN_HOST_CHECK_UNIT')) delete env[key];
    return env;
  }
  cli(args, input) {
    const r = spawnSync(process.execPath, ['bin/dot-worker.mjs', ...args], { cwd: repo, env: this.env, input, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, json: () => JSON.parse(r.stdout) };
  }
  async start() {
    this.port = 1; // private setup placeholder; no listener or client uses it
    this.pub = `http://127.0.0.1:${this.port}`;
    fs.mkdirSync(this.config, { recursive: true });
    fs.writeFileSync(path.join(this.config, 'workers.json'), JSON.stringify({ workers: this.workers }), { mode: 0o600 });
    const init = this.cli(['as-init', '--public-url', this.pub]);
    assert.equal(init.code, 0, init.stderr + init.stdout);
    await reservedPort({attempts:3,start:async port=>{
      this.port=port; this.pub=`http://127.0.0.1:${port}`;
      const asFile=path.join(this.config,'as.json');
      const asConfig=JSON.parse(fs.readFileSync(asFile,'utf8'));
      fs.writeFileSync(asFile,JSON.stringify({...asConfig,public_url:this.pub})+'\n',{mode:0o600});
      this.child=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env:this.env,stdio:['ignore','pipe','pipe']});
      this.stderr='';
      this.child.stderr.on('data',b=>{this.stderr+=b;});
      await fixtureListening(this.child,{port,timeout:20_000});
    }});
    const secret = fs.readFileSync(path.join(this.config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
    this.resource = `${this.pub}/${secret}/mcp`;
    assert.equal(this.cli(['connect', 'allow-callback', CALLBACK]).code, 0);
  }
  async stop() {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGTERM');
      await new Promise(resolve => this.child.once('exit', resolve));
    }
  }
  sql(query, ...args) {
    const db = new DatabaseSync(path.join(this.data, 'bridge.db'), { readOnly: true });
    try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(query).all(...args); } finally { db.close(); }
  }
  // The one place a test asks for a paired worker. If the pairing approval step changes, adapt only this method.
  start_window(worker, extra = []) {
    this.cli(['connect', 'stop', '--json']);
    const r = this.cli(['connect', 'start', '--worker', worker, ...extra, '--json']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    return r.json();
  }
  approve(code, worker, replace = true) {
    const pending = this.cli(['connect', 'pending', '--json']);
    assert.equal(pending.code, 0, pending.stderr);
    const pairing = pending.json().pending.find(item => item.code === code);
    return this.cli(['connect', 'approve', code, '--worker', worker, ...(pairing?.native ? ['--confirm-redirect', pairing.redirect_uri] : []), ...(replace ? ['--replace'] : []), '--json']);
  }
  async pair(worker, { startArgs = [] } = {}) {
    const vendor = new Vendor(this);
    this.start_window(worker, startArgs);
    assert.equal((await vendor.register()).status, 201);
    const flow = await vendor.begin();
    assert.ok(flow.code, `no pairing code: ${flow.res.status}`);
    const approved = this.approve(flow.code, worker);
    assert.equal(approved.code, 0, approved.stderr + approved.stdout);
    const callback = await vendor.finish(flow);
    assert.ok(callback.code, JSON.stringify(callback).slice(0, 300));
    const tokens = await vendor.exchange(callback.code, flow.pkce.verifier);
    assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
    return { vendor, approval: approved.json(), access: tokens.body.access_token };
  }
  async tool(bearer, name, args = {}) {
    const res = await fetch(this.resource, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const body = await res.json();
    return { status: res.status, error: body.result?.isError === true, text: body.result?.content?.[0]?.text ?? '' };
  }
  async rpc(bearer, method, params = {}) {
    const res = await fetch(this.resource, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return res.json();
  }
  status() { return this.cli(['status', '--json']).json(); }
}
