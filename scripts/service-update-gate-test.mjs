import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { initAsFiles } from '../src/as-files.mjs';
import { refuseDuringUpdate, updateWindowOpen } from '../src/service-update-gate.mjs';


function assertLocalJournalGate() {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-update-gate-fixture-'));
  const file=path.join(home,'update-transaction.json');
  const expectedRefusal=()=>[503,{'content-type':'application/problem+json','content-length':186,'retry-after':'15'},
    {type:'urn:dalan:problem:service-updating',title:'Service Unavailable',status:503,detail:'service_updating',
      code:'service_updating',error:'service_updating',retryable:true}];
  function project() {
    let allowed=0, code, headers, body;
    if(updateWindowOpen(home)) {
      refuseDuringUpdate({
        writeHead(status,nextHeaders){code=status;headers=nextHeaders;},
        end(text){body=JSON.parse(text);},
      });
    } else allowed++;
    return {allowed,refusal:code===undefined?null:[code,headers,body]};
  }
  const expected=blocked=>blocked?{allowed:0,refusal:expectedRefusal()}:{allowed:1,refusal:null};
  const cases=[
    ['absent',undefined,false],
    ['invalid JSON','{',true],
    ['JSON null','null',true],
    ['JSON array','[{"phase":"committed"}]',true],
    ['scalar JSON','"committed"',true],
    ['foreign shape','{"stage":"committed"}',true],
    ['phase is not a string','{"phase":null}',true],
    ['foreign phase','{"phase":"foreign_ready"}',true],
    ['damaged phase spelling','{"phase":"committed "}',true],
    ['prepared','{"phase":"prepared"}',false],
    ['switched','{"phase":"switched"}',true],
    ['committed','{"phase":"committed"}',false],
  ];
  try {
    const observed=cases.map(([label,raw])=>{
      if(raw!==undefined) fs.writeFileSync(file,raw,{mode:0o600});
      return [label,project()];
    });
    fs.rmSync(file);
    fs.mkdirSync(file);
    observed.push(['journal cannot be read as a file',project()]);
    fs.rmdirSync(file);
    observed.push(['absent after cleanup',project()]);
    assert.deepEqual(observed,[
      ...cases.map(([label,,hold])=>[label,expected(hold)]),
      ['journal cannot be read as a file',expected(true)],
      ['absent after cleanup',expected(false)],
    ]);
  } finally {
    fs.rmSync(home,{recursive:true,force:true});
  }
}
assertLocalJournalGate();

// While an update window is open (journal phase 'switched'), a candidate must acknowledge no mutation on any entry:
// public MCP/OAuth listener, admin socket, and background writers. Pause alone does not cover these paths.
const repo = fileURLToPath(new URL('..', import.meta.url));
const scratch = path.join(os.homedir(), '.tmp'); fs.mkdirSync(scratch, { recursive: true });
const home = fs.mkdtempSync(path.join(scratch, 'gate-')); fs.chmodSync(home, 0o700);
const config = path.join(home, '.config', 'dot-bridge'); fs.mkdirSync(config, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { codex: { repos: [] } } }), { mode: 0o600 });
initAsFiles(config, { publicUrl: 'https://gate.example.test' });
fs.writeFileSync(path.join(config, 'operator.key'), 'gate-operator-key\n', { mode: 0o600 });
const journal = path.join(home, 'update-transaction.json');
const writeJournal = phase => fs.writeFileSync(journal, JSON.stringify({ home, phase }), { mode: 0o600 });
writeJournal('switched');
const socket = path.join(home, '.local', 'share', 'dot-bridge', 'admin.sock');
// A socket timeout measures inactivity, not the time spent waiting for a whole response.
function boundedRequest(options, body, timeoutMs) {
  const budget = Math.max(1, Math.ceil(timeoutMs));
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const settle = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const req = http.request(options, res => {
      let text = '';
      res.on('data', d => text += d);
      res.on('error', settle);
      res.on('end', () => settle(null, { status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', settle);
    timer = setTimeout(() => {
      const error = new Error(`request deadline exceeded after ${budget}ms`);
      req.destroy(error);
      settle(error);
    }, budget);
    req.end(body);
  });
}
const admin = (method, route, body, timeoutMs = 4000, signal) => boundedRequest(
  { socketPath: socket, path: route, method, signal, headers: { 'x-operator-key': 'gate-operator-key', 'content-type': 'application/json' } },
  body ? JSON.stringify(body) : undefined, timeoutMs);
const pub = async (port, method, route, timeoutMs = 4000) => {
  const { status, headers } = await boundedRequest(
    { host: '127.0.0.1', port, path: route, method, headers: { host: 'gate.example.test' } },
    method === 'POST' ? '{}' : undefined, timeoutMs);
  return { status, headers };
};
// Poll within one monotonic budget; abort the outstanding request if the child exits.
async function waitForServiceCheck(attempt, { child: watched, budgetMs = 120000, stderr: readStderr = () => '' } = {}) {
  const deadline = performance.now() + budgetMs;
  const controller = new AbortController();
  let stopped;
  let wake;
  const exit = new Promise(resolve => { wake = resolve; });
  const onExit = (code, signal) => {
    if (stopped) return;
    stopped = new Error(signal ? `server exited by signal ${signal} (no exit code): ${readStderr()}`
      : `server exited (code ${code}): ${readStderr()}`);
    controller.abort(stopped);
    wake();
  };
  watched?.once('exit', onExit);
  const expired = error => new Error(`server did not start within ${budgetMs}ms deadline${error?` (${error.message})`:''}: ${readStderr()}`);
  try {
    if (watched && (watched.exitCode !== null || watched.signalCode !== null)) onExit(watched.exitCode, watched.signalCode);
    for (;;) {
      if (stopped) throw stopped;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw expired();
      let value;
      try { value = await Promise.race([attempt(remaining, controller.signal), exit]); }
      catch (error) {
        if (stopped) throw stopped;
        if (performance.now() >= deadline) throw expired(error);
        // Not listening yet; keep polling until the budget runs out.
      }
      if (stopped) throw stopped;
      const left = deadline - performance.now();
      if (left <= 0) throw expired();
      if (value) return value;
      let timer;
      try { await Promise.race([new Promise(resolve => { timer=setTimeout(resolve, Math.min(50, left)); }), exit]); }
      finally { clearTimeout(timer); }
    }
  } finally {
    watched?.off('exit', onExit);
  }
}
async function withTestServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(0,'127.0.0.1',() => { server.off('error',reject); resolve(); });
  });
  try { return await run(server.address().port); }
  finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
async function withGuard(promise, description) {
  let timer;
  try {
    return await Promise.race([promise,new Promise((_,reject) => {
      timer=setTimeout(() => reject(new Error(description)),1800);
    })]);
  } finally { clearTimeout(timer); }
}
// The guard must survive both quiet sockets and indefinitely active, unfinished responses.
async function assertStartupDeadlines() {
  await withTestServer(() => {}, async port => {
    const wait=waitForServiceCheck(
      (remaining,signal) => boundedRequest({host:'127.0.0.1',port,path:'/service-check',signal},undefined,remaining),
      {budgetMs:300});
    await assert.rejects(withGuard(wait,'silent-server wait hung past its budget'),/did not start within 300ms deadline/);
  });
  await withTestServer((_req,res) => {
    res.writeHead(200);
    res.write('.');
    let count=0;
    const trickle=setInterval(() => {
      if (++count===25) { clearInterval(trickle); res.end('.'); }
      else res.write('.');
    },100);
    res.on('close',() => clearInterval(trickle));
  },async port => {
    const wait=waitForServiceCheck(
      (remaining,signal) => boundedRequest({host:'127.0.0.1',port,path:'/service-check',signal},undefined,remaining),
      {budgetMs:300});
    await assert.rejects(withGuard(wait,'trickling peer held the request past the absolute budget'),/did not start within 300ms deadline/);
  });
  const signalled=spawn(process.execPath,['-e','setInterval(() => {}, 1000)'],{stdio:'ignore'});
  const exited=new Promise(resolve => signalled.once('exit',resolve));
  let receivedRequest=false;
  try {
    await withTestServer(() => {
      receivedRequest=true;
      signalled.kill('SIGTERM');
      // Deliberately leave the response open: this server is not owned by the watched child.
    },async port => {
      const wait=waitForServiceCheck(
        (remaining,signal) => boundedRequest({host:'127.0.0.1',port,path:'/service-check',signal},undefined,remaining),
        {child:signalled,budgetMs:5000});
      await assert.rejects(withGuard(wait,'in-flight socket hid the child exit'),/server exited by signal SIGTERM \(no exit code\)/);
      assert.ok(receivedRequest,'signal is sent only once the request arrives');
    });
    await exited;
    assert.equal(signalled.exitCode,null);
    assert.equal(signalled.signalCode,'SIGTERM');
  } finally {
    if (signalled.exitCode===null&&signalled.signalCode===null) { signalled.kill('SIGKILL'); await exited; }
  }
}
let child, stderr = '';
try {
  await assertStartupDeadlines();
  child = spawn(process.execPath, [path.join(repo, 'src/server.mjs')], { cwd: repo, env: { PATH: process.env.PATH, HOME: home, NODE_ENV: 'production', DALAN_AUTH_MODE: 'builtin', DALAN_BIND_HOST: '127.0.0.1', DALAN_PORT: '0', DALAN_CATALOG_PROFILE: 'stable' }, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
  // Poll until the admin socket answers. The guard is generous because a loaded runner can take far longer than 10 s to start
  // the server; a server that exits (by code or by signal only) fails at once, and each request gets the
  // remaining monotonic budget as its timeout so a silent open request cannot hang past the guard.
  const check = await waitForServiceCheck(async (remaining,signal) => {
    const r = await admin('GET', '/service-check', undefined, remaining, signal);
    return r.status === 200 ? JSON.parse(r.text) : null;
  }, { child, budgetMs: 120000, stderr: () => stderr });
  // A new version that writes its own rows before it is confirmed could not be undone: the database would differ from the saved copy.
  const versionRows = () => {
    const db = new DatabaseSync(path.join(home, '.local', 'share', 'dot-bridge', 'bridge.db'), { readOnly: true });
    try { return ['releases', 'tool_shapes', 'input_shapes'].map(name => db.prepare(`SELECT COUNT(*) n FROM worker_instruction_${name}`).get().n); }
    finally { db.close(); }
  };
  assert.deepEqual(versionRows(), [0, 0, 0], 'an unconfirmed version wrote rows of its own');
  // Inside the window: the self-check read stays available; every mutating entry is refused with a retryable status.
  assert.equal((await admin('GET', '/service-check')).status, 200);
  for (const [method, route] of [['POST', '/submit'], ['POST', '/pause'], ['POST', '/resume'], ['POST', '/reconcile']]) {
    const r = await admin(method, route, {});
    assert.equal(r.status, 503, `${method} ${route} was not refused during the update window (${r.status})`);
    assert.ok(r.headers['retry-after'], 'refusal must say when to retry');
  }
  for (const [method, route] of [['POST', '/'], ['POST', '/token'], ['POST', '/register']]) {
    const r = await pub(check.port, method, route);
    assert.equal(r.status, 503, `public ${method} ${route} was not refused during the update window (${r.status})`);
    assert.ok(r.headers['retry-after']);
  }
  // A worker's call is answered as a tool result with a time, never as an HTTP error that reads like a lost connection.
  const secret = fs.readFileSync(path.join(config, 'env'), 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const worker = async (body, headers = { authorization: `Bearer ${'x'.repeat(43)}` }) => {
    const r = await boundedRequest({ host: '127.0.0.1', port: check.port, path: `/${secret}/mcp`, method: 'POST',
      headers: { host: 'gate.example.test', 'content-type': 'application/json', ...headers } }, JSON.stringify(body), 4000);
    return { status: r.status, headers: r.headers, body: r.text ? JSON.parse(r.text) : null };
  };
  const call = { jsonrpc: '2.0', id: 'call-1', method: 'tools/call', params: { name: 'progress', arguments: { request_id: 'req_gate_1' } } };
  const held = await worker(call);
  assert.equal(held.status, 200, JSON.stringify(held));
  assert.equal(held.body.id, 'call-1');
  assert.equal(held.body.result.isError, true);
  const { error: _text, ...facts } = held.body.result.structuredContent;
  assert.deepEqual(facts, { code: 'service_updating', retryable: true, carried_out: false, retry_after_seconds: 15 });
  assert.match(held.body.result.content[0].text, /did not carry out this call\. Wait 15 seconds, then retry the same call/);
  assert.equal((await worker(call, {})).status, 503, 'a caller without a sign-in gets the plain refusal');
  assert.equal((await worker({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} })).status, 503, 'an unknown sign-in is not sent to sign in again while the token endpoint is closed');
  // After the commit point the same entries serve again without a restart.
  writeJournal('committed');
  assert.notEqual((await admin('POST', '/submit', {})).status, 503);
  assert.ok(versionRows().every(n => n > 0), 'the confirmed version is on record before the first call is answered');
  assert.notEqual((await pub(check.port, 'POST', '/token')).status, 503);
  assert.equal((await worker(call)).status, 401, 'after the window the sign-in counts again');
} finally {
  if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await new Promise(resolve => { const t = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 4000); child.once('exit', () => { clearTimeout(t); resolve(); }); }); }
  fs.rmSync(home, { recursive: true, force: true });
}
