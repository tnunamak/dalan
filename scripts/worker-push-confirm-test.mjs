// R-25c: `dalan worker push NAME on|off` says the change took effect without a restart only when the running
// bridge confirms, from the same reload its push decision uses, that it read the new setting. A bridge that is
// not running, is older than that reload, or fails to reload workers.json gets "restart if it does not take
// effect" instead. R-25b: the text reply is plain, not a JSON-quoted string.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { defaultPath } from '../src/paths.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-push-confirm-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

test('worker push bounds the optional confirmation with a short wall deadline',async()=>{
  const code=fs.readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const start=code.indexOf("      if(action==='push') {");
  const end=code.indexOf("      if(!['allow','deny']",start);
  assert.ok(start>=0&&end>start);
  const seen=[];
  const call=runInNewContext("(async()=>{let result,plainOutput;switch(action){case 'push':"+code.slice(start,end)+"}return result})()",{
    action:'push',name:'fixture',repo:'off',extra:[],file:'fixture',json:true,
    encodeURIComponent,operator:()=> 'inert',
    setWorkerSelfPush:()=>({changed:true}),
    request:(...args)=>{seen.push(args);throw new Error('inert confirmation unavailable');},
  });
  const result=await call;
  assert.equal(seen[0][4],2500);
  assert.equal(seen[0][5],true);
  assert.equal(result.bridge_confirmed,false);
  assert.equal(result.restart_required,null);
});

function cliHome(name, { operatorKey = true, entry = { repos: [] } } = {}) {
  const home = path.join(tmp, name), config = defaultPath(home, '.config/dot-bridge'), data = defaultPath(home, '.local/share/dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 }); fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const workersFile = path.join(config, 'workers.json');
  fs.writeFileSync(workersFile, JSON.stringify({ workers: { dot: entry } }) + '\n', { mode: 0o600 });
  if (operatorKey) fs.writeFileSync(path.join(config, 'operator.key'), 'k'.repeat(64) + '\n', { mode: 0o600 });
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), DALAN_WORKERS_FILE: workersFile, NO_COLOR: '1' };
  delete env.DALAN_HOME;
  return { home, env, workersFile, socket: adminSocketPath(data) };
}
// Asynchronous, so a fake bridge in this process can answer the CLI.
const dalan = (env, ...args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['bin/dalan.mjs', ...args], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
  child.on('error', reject); child.on('close', status => resolve({ status, stdout, stderr }));
});
async function fakeBridge(socket, answer) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://bridge');
    const [status, body] = answer(url);
    res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  return () => new Promise(resolve => server.close(resolve));
}

test('worker push says no restart is needed only when the running bridge confirms the new setting', async () => {
  const { env, socket } = cliHome('fake');
  // No bridge running.
  let run = await dalan(env, 'worker', 'push', 'dot', 'on');
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trimStart().startsWith('"'), false, `the text reply is plain, not JSON-quoted: ${run.stdout}`);
  assert.doesNotMatch(run.stdout, /no restart needed/, 'nothing confirmed the change, so the reply does not promise it took effect');
  assert.match(run.stdout, /^dot: worker push on .*; the running bridge has not confirmed it \(bridge not reachable/);
  assert.match(run.stdout, /restart the Dalan service if it does not take effect/);
  run = await dalan(env, 'worker', 'push', 'dot', 'on', '--json');
  let body = JSON.parse(run.stdout);
  assert.deepEqual([body.restart_required, body.bridge_confirmed, body.changed], [null, false, false]);

  // A bridge older than the /workers/push route.
  let close = await fakeBridge(socket, () => [404, { error: 'not found' }]);
  try {
    run = await dalan(env, 'worker', 'push', 'dot', 'off');
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^dot: worker push off; the running bridge has not confirmed it \(it is older and does not reload this setting\)/);
  } finally { await close(); }

  // A bridge whose reload of workers.json fails (the push decision then fails closed).
  close = await fakeBridge(socket, () => [200, { worker: 'dot', loaded: false, error: 'workers.json is not valid JSON' }]);
  try {
    run = await dalan(env, 'worker', 'push', 'dot', 'on');
    assert.match(run.stdout, /has not confirmed it \(it could not reload workers\.json: workers\.json is not valid JSON\)/);
    assert.doesNotMatch(run.stdout, /no restart needed/);
  } finally { await close(); }

  // A bridge that reads the setting just written; and one that still reads the old value.
  let live = true;
  close = await fakeBridge(socket, url => url.pathname === '/workers/push' && url.searchParams.get('worker') === 'dot'
    ? [200, { worker: 'dot', loaded: true, known: true, worker_push: live }] : [404, { error: 'not found' }]);
  try {
    run = await dalan(env, 'worker', 'push', 'dot', 'on');
    assert.equal(run.stdout.trim(), 'dot: worker push on (a job gets push guidance only when it asks, for an allowed repository) (already so); the running bridge has loaded it, no restart needed');
    run = await dalan(env, 'worker', 'push', 'dot', 'off', '--json');
    body = JSON.parse(run.stdout);
    assert.deepEqual([body.restart_required, body.bridge_confirmed, body.changed], [null, false, true], 'the bridge still reads on, so off is not confirmed');
    assert.equal(body.bridge_unconfirmed, 'it does not yet read the new setting');
    live = false;
    run = await dalan(env, 'worker', 'push', 'dot', 'off', '--json');
    body = JSON.parse(run.stdout);
    assert.deepEqual([body.restart_required, body.bridge_confirmed], [false, true]);
  } finally { await close(); }
});

test('the real bridge confirms a worker push change it has loaded', async () => {
  // The service needs a connection record for a worker; the CLI change does not touch it.
  const connection = { issuer: 'https://issuer.example.test', subject: 'fixture-subject', client_id: 'fixture-client', connection_id: 'fixture-connection' };
  const { env } = cliHome('real', { operatorKey: false, entry: { repos: [], connections: [connection] } });
  const serviceEnv = { ...env, DALAN_PORT: '0', DALAN_ALLOW_INSECURE_PUBLIC: '1', DALAN_BIND_HOST: '127.0.0.1', DALAN_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '0' };
  delete serviceEnv.DALAN_LEGACY_PROFILE;
  const service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env: serviceEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  await new Promise((resolve, reject) => {
    service.stdout.on('data', b => { output += b; if (output.includes('admin socket')) resolve(); });
    service.stderr.on('data', b => { errors += b; });
    service.on('exit', () => reject(new Error(`server exited early: ${errors}`)));
  });
  try {
    let run = await dalan(env, 'worker', 'push', 'dot', 'on');
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^dot: worker push on .*; the running bridge has loaded it, no restart needed$/m);
    run = await dalan(env, 'worker', 'push', 'dot', 'off', '--json');
    assert.deepEqual([JSON.parse(run.stdout).bridge_confirmed, JSON.parse(run.stdout).restart_required], [true, false]);
  } finally {
    await new Promise(resolve => { service.once('exit', resolve); service.kill('SIGTERM'); setTimeout(() => service.kill('SIGKILL'), 3000).unref(); });
  }
});
