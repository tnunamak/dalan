#!/usr/bin/env node
// Execution capability: the per-job `execution` field (none|worker|host), its defaults, retry conflicts, executor-aware admission,
// required_capabilities, and the worker_attested label. Drives the real server over the admin socket.
import { startAdapter } from './acp-client.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { seedPinnedFixtureMirror } from '../src/test-support/pinned-fixture-mirror.mjs';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
import { DatabaseSync } from 'node:sqlite';
import { parseWorkers } from '../src/workers.mjs';
import { admitHostExecution, admissionExecution, mayFillInWorker, mayObserveImplicitHost, hostBackend, hostReadiness } from '../src/execution.mjs';
import { withConsumer } from './lib/test-consumer.mjs';
import { childOutput, directoryChanges, until } from '../src/test-support/until.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
// `dalan doctor` words the darwin case for the operator ("unavailable on macOS; ..."); the admission and
// hostReadiness() paths keep the "no host executor on darwin" wording. Each assertion uses its own pattern.
const unavailableReason = process.platform === 'linux' ? /resource_limits_unavailable/ : /unavailable on macOS: host checks are not available; jobs can still be delegated with --execution none \(no host checks\)/;
const unavailableHost = process.platform === 'linux' ? /capability_not_available: host_execution.*resource_limits_unavailable/ : /^capability_not_available: host_execution \(no host executor on darwin\)$/;

// ---- unit: profile default, readiness, capability admission ----
{
  const base={requested:undefined,admitted:undefined,profileDefault:'none',isNew:true,ordinary:true,
    assignment:{execution_scope:'implementation',inputs:[{github_repo:'test/fixture'}]}};
  for(const [over,expected] of [[{},true],[{requested:'none'},false],[{requested:'host'},false],
    [{admitted:'none'},false],[{isNew:false},false],[{ordinary:false},false],[{profileDefault:'worker'},false],
    [{profileDefault:'host'},false],[{assignment:{execution_scope:'read-only',inputs:base.assignment.inputs}},false],
    [{assignment:{execution_scope:'implementation',inputs:[]}},false],
    [{assignment:{execution_scope:'implementation',inputs:[{},{}]}},false]]) {
    assert.equal(mayObserveImplicitHost({...base,...over}),expected);
  }
  for(const [over,expected] of [[{implicitHostReady:true},'host'],[{implicitHostReady:false},'none'],
    [{requested:'none',implicitHostReady:true},'none'],[{requested:'worker',implicitHostReady:true},'worker'],
    [{admitted:'none',implicitHostReady:true},'none'],[{admitted:'host',implicitHostReady:true},'host'],
    [{profileDefault:'worker',implicitHostReady:true},'worker'],
    // The owner's check comes first; then the worker's own machine. A mode that somebody chose or that was admitted never changes.
    [{implicitHostReady:true,implicitWorker:true},'host'],[{implicitWorker:true},'worker'],
    [{requested:'none',implicitWorker:true},'none'],[{admitted:'none',implicitWorker:true},'none'],
    [{profileDefault:'host',implicitWorker:true},'host']]) {
    assert.equal(admissionExecution({...base,...over}).effective,expected);
  }
  // The fields of the job decide, never its words: a brief that forbids or demands tests changes nothing.
  for(const [over,expected] of [[{},true],[{assignment:{execution_scope:'implementation',inputs:[]}},true],
    [{assignment:{execution_scope:'implementation',brief:'Run nothing. Change nothing.'}},true],
    [{assignment:{execution_scope:'read-only',brief:'Change src/a.js and run the tests.'}},false],
    [{requested:'none'},false],[{requested:'worker'},false],[{requested:'host'},false],[{admitted:'none'},false],
    [{isNew:false},false],[{review:true},false],[{profileDefault:'worker'},false],[{profileDefault:'host'},false]]) {
    assert.equal(mayFillInWorker({...base,...over}),expected,JSON.stringify(over));
  }
  const one = { dot: { connections: [{ issuer: 'https://i.test', subject: 's', client_id: 'c' }] } };
  assert.equal(parseWorkers({ workers: one }).defaultExecution, 'none', 'profile mode without default_execution means none');
  assert.equal(parseWorkers({ workers: one, default_execution: 'host' }).defaultExecution, 'host');
  assert.equal(parseWorkers({ workers: one, default_execution: 'worker' }).defaultExecution, 'worker');
  assert.throws(() => parseWorkers({ workers: one, default_execution: 'sandbox' }), /invalid workers: default_execution/);
  assert.equal((await import('../src/workers.mjs')).LEGACY_PROFILE.defaultExecution, 'host', 'the legacy profile keeps host execution');
  assert.equal(hostReadiness(() => true).ready, false);
  assert.match(hostReadiness(() => true).reason, process.platform === 'linux' ? /resource_limits_unavailable/ : /no host executor/);
  assert.throws(() => admitHostExecution([]), /capability_not_available: host_execution/);
  if (process.platform === 'linux') {
    assert.deepEqual(hostReadiness(() => false), { ready: false, reason: 'bwrap not found' });
    assert.match(hostReadiness(f => f !== '/usr/bin/bash').reason, /^bash not found/, 'the fd-closing launcher is a prerequisite too');
  } else console.log('SKIP Linux prerequisite probes: bwrap and bash host executor is Linux-only');
  assert.throws(() => admitHostExecution(null, { readiness: { ready: false, reason: 'bwrap not found' } }), /^Error: capability_not_available: host_execution \(bwrap not found\)$/);
  assert.throws(() => admitHostExecution(['native_darwin_execution'], { readiness: { ready: true } }), /capability_not_available: native_darwin_execution \(linux-bwrap-pasta v\d+ declares unsupported\)/);
  assert.throws(() => admitHostExecution(['not_a_capability'], { readiness: { ready: true } }), /capability_not_available: not_a_capability .* declares unknown/);
  // The default pasta backend writes no control-group stop receipt, so a job that requires full-tree cancellation is refused.
  assert.throws(() => admitHostExecution(['full_tree_cancel_verified'], { readiness: { ready: true } }), /capability_not_available: full_tree_cancel_verified \(linux-bwrap-pasta v\d+ declares unsupported\)/);
  admitHostExecution(['private_loopback', 'read_scope_enforced'], { readiness: { ready: true } });

  const previousHostChecks = process.env.DALAN_HOST_CHECKS;
  try {
    delete process.env.DALAN_HOST_CHECKS;
    assert.equal(hostBackend({ ready: true }).capabilities.full_tree_cancel_verified, 'unsupported', 'the pasta backend has no systemd control-group receipt');
    process.env.DALAN_HOST_CHECKS = '1';
    const systemdBackend = hostBackend({ ready: true });
    assert.equal(systemdBackend.name, 'linux-bwrap-systemd');
    assert.equal(systemdBackend.version, '1', 'the opted-in systemd backend uses its own versioned capability table');
    assert.equal(systemdBackend.capabilities.full_tree_cancel_verified, 'verified');
    assert.equal(systemdBackend.measured_by.full_tree_cancel_verified, 'scripts/host-stop-production-path-test.mjs');
  } finally { if (previousHostChecks === undefined) delete process.env.DALAN_HOST_CHECKS; else process.env.DALAN_HOST_CHECKS = previousHostChecks; }
}

// ---- server ----
const makeHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-exec-cap-'));
async function withServer({ port, workersFile, hideBwrap, hostFixture, hostChecksOn = hostFixture, files, ownerSetup, oauth }, fn) {
  const home = makeHome(), fixture = path.join(home, 'fixture');
  const env = { ...process.env, HOME: home, DOT_BRIDGE_PORT: String(port), DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE: fixture, ...(hostChecksOn?{DALAN_HOST_CHECKS:'1'}:{}), ...(hideBwrap ? { DOT_BRIDGE_TEST_HIDE_BWRAP: '1' } : {}), ...(oauth ? { DOT_BRIDGE_AUTH_MODE: 'oauth', DOT_BRIDGE_TEST_OAUTH: '1', DOT_BRIDGE_ENABLE_WORKSPACE: '1', DOT_BRIDGE_WORKSPACE_ROOT: path.join(home, 'work') } : {}) };
  const git = (...args) => { const r = spawnSync('git', ['-C', fixture, ...args], { encoding: 'utf8', env }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  fs.mkdirSync(path.join(home, '.local/share/dot-bridge'),{recursive:true,mode:0o700});
  fs.mkdirSync(fixture, { recursive: true });
  git('init'); git('config', 'user.name', 'F'); git('config', 'user.email', 'f@example.test');
  fs.mkdirSync(path.join(fixture, 'src')); fs.writeFileSync(path.join(fixture, 'src/a.js'), 'export const a=1;\n');
  // The default check needs a binary that is not on this host: only a host job may be blocked by it.
  fs.writeFileSync(path.join(fixture, '.dot-bridge.json'), JSON.stringify({ checks: { default: { argv: ['sh', '-c', 'true'], prerequisites: { binaries: [hostFixture?'bash':'definitely-missing-binary-xyz'] } } } }));
  for (const [name, text] of Object.entries(files ?? {})) { fs.mkdirSync(path.dirname(path.join(fixture, name)), { recursive: true }); fs.writeFileSync(path.join(fixture, name), text); }
  if (files) fs.rmSync(path.join(fixture, '.dot-bridge.json'));
  git('add', '-A'); git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  const profile=structuredClone(workersFile??{default_execution:'host',workers:{dot:{unmediated_effects:false,connections:[{issuer:'https://fixture.invalid',subject:'fixture',client_id:'fixture'}]}}});
  for(const worker of Object.values(profile.workers))worker.repos??=['test/fixture'];
  fs.mkdirSync(path.join(home,'.config/dot-bridge'),{recursive:true});fs.writeFileSync(path.join(home,'.config/dot-bridge/workers.json'),JSON.stringify(profile),{mode:0o600});
  if(hostFixture) {
    const budget={cpu_ms:1000,wall_ms:5000,memory_bytes:128*1024**2,processes:16,disk_write_bytes:1024**2,output_bytes:4096};
    const config=path.join(home,'.config/dot-bridge');
    fs.writeFileSync(path.join(config,'checks.json'),JSON.stringify({'test/fixture':{check_read_scope:'repository',checks:{default:{argv:['sh','-c','true'],prerequisites:{binaries:['bash']},host_budget:budget}}}}),{mode:0o600});
    fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({version:1,checks:[{repo:'test/fixture',check_id:'default'}]}),{mode:0o600});
  }
  ownerSetup?.({ home, fixture, env });
  if (oauth) { fs.writeFileSync(path.join(home, '.config/dot-bridge/oauth.env'), oauth.envFile, { mode: 0o600 }); seedPinnedFixtureMirror(fixture, path.join(home, 'work'), 'dot', 'test/fixture'); }
  const service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const serviceExit = new Promise(resolve => service.once('exit', resolve));
  let ready = false, stderr = '', stdout = ''; service.stdout.on('data', b => { stdout += b; if (String(b).includes('MCP listening')) ready = true; }); service.stderr.on('data', b => stderr += b);
  try {
    // Up to 30 s for a busy machine; it continues the moment the server listens or ends.
    await until(() => ready || service.exitCode !== null, childOutput(service), { timeoutMs: 30_000, label: 'the fixture server listens' });
    assert(ready, stderr);
    const admin = (route, body) => new Promise((resolve, reject) => { const req = http.request({ socketPath: path.join(home, '.local/share/dot-bridge/admin.sock'), path: route, method: 'POST', headers: { 'content-type': 'application/json' } }, res => { let b = ''; res.on('data', s => b += s); res.on('end', () => resolve({ code: res.statusCode, body: JSON.parse(b) })); }); req.on('error', reject); req.end(JSON.stringify(withConsumer(route,body))); });
    const db = () => new DatabaseSync(path.join(home, '.local/share/dot-bridge/bridge.db'));
    const row = id => { const d = db(); try { return d.prepare('SELECT execution,required_capabilities,payload FROM assignments WHERE request_id=?').get(id); } finally { d.close(); } };
    const untestedCause = id => { const d = db(); try { return JSON.parse(d.prepare('SELECT contribution FROM w5_admission WHERE request_id=?').get(id).contribution).preparation.cause; } finally { d.close(); } };
    const task = (extra = {}) => ({ schema_version: 1, request_id: `req_${randomUUID()}`, brief: 'Fix the bug in src/a.js', inputs: [{ github_repo: 'test/fixture', base_sha: base }], expected_output: 'A patch', execution_scope: 'implementation', scope_paths: ['src/a.js'], ...extra });
    const submit = (assignment, extra = {}) => admin('/submit', { delivery: 'none', assignment, owner_token: 'exec-cap-owner', ...extra });
    // One tool call as a worker, over the public MCP route.
    const work = async (name, args) => {
      const secret = fs.readFileSync(path.join(home, '.config/dot-bridge/env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
      const reply = await (await fetchForPublicHost('dot-bridge.example.test')(`http://127.0.0.1:${portFromListeningBanner(stdout)}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...(oauth ? { authorization: `Bearer ${oauth.token()}` } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json();
      const text = reply.result?.content?.[0]?.text ?? JSON.stringify(reply.error);
      assert(!reply.result?.isError && !reply.error, `${name}: ${text}`);
      return JSON.parse(text);
    };
    await fn({ submit, task, row, untestedCause, admin, home, work });
  } finally { if (service.exitCode === null) service.kill('SIGTERM'); await serviceExit; fs.rmSync(home, { recursive: true, force: true }); }
}

// A local sign-in service, so that a worker can use the tools that need a signed-in connection.
async function workerOauth() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = http.createServer((req, res) => res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'exec-cap', use: 'sig' }] })));
  await new Promise(resolve => jwks.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${jwks.address().port}/realm`, audience = 'https://dot-bridge.example.test';
  return { issuer, close: () => jwks.close(),
    envFile: `OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${audience}\nOAUTH_JWKS_URI=http://127.0.0.1:${jwks.address().port}/jwks\nOAUTH_ALLOWED_SUBJECTS=dot\n`,
    token: () => {
      const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      const body = `${part({ alg: 'RS256', kid: 'exec-cap' })}.${part({ iss: issuer, aud: audience, exp: Math.floor(Date.now() / 1000) + 300, sub: 'dot', azp: 'fixture', scope: 'dot-bridge.read dot-bridge.work' })}`;
      return `${body}.${sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
    } };
}

// The caller's own session must not decide where a fixture job's result goes.
const requesterEnv = home => { const env = { ...process.env, HOME: home, DALAN_HOME: home }; for (const name of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete env[name]; return env; };

// Call one requester tool in a real `dalan mcp` process, the program that every agent plugin starts, and return its answer.
async function agentTool(home, name, args, client) {
  const child = spawn(process.execPath, ['bin/dalan.mjs', 'mcp', ...(client ? ['--client', client] : [])], { cwd: repo, env: requesterEnv(home), stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = ''; child.stderr.on('data', b => err += b);
  const answer = new Promise((resolve, reject) => {
    child.stdout.on('data', b => { out += b; for (const line of out.split('\n').slice(0, -1)) { const m = JSON.parse(line); if (m.id === 2) { if (m.result.isError) console.error(name, JSON.stringify(m.result.structuredContent)); resolve(m.result.structuredContent ?? m.result); } } });
    child.once('exit', () => reject(new Error(`dalan mcp ended: ${err}`)));
  });
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name, arguments: args } });
  try { return await answer; } finally { child.kill('SIGTERM'); }
}

const handOver = (home, args) => agentTool(home, 'dalan_work_offer', { return_to: 'none', ...args });

// Legacy profile (no workers.json): host is the default, exactly as before this slice.
await withServer({ port: 0 }, async ({ submit, task, row, admin, home }) => {
  const legacy = task();
  const blocked = await submit(legacy);
  assert.equal(blocked.code, 400, 'owner default is host: the disabled executor blocks admission');
  assert.match(blocked.body.error, unavailableHost);
  assert.equal(row(legacy.request_id),undefined);
  const doctor=spawnSync(process.execPath,['bin/dalan.mjs','doctor','--json'],{cwd:repo,encoding:'utf8',env:{...process.env,HOME:home}});
  assert.equal(doctor.status,0,doctor.stderr);
  const status=JSON.parse(doctor.stdout);
  assert.equal(status.host_executor.ready,false);
  assert.match(status.host_executor.reason,unavailableReason);
  // On macOS `doctor` reports no backend at all; elsewhere it lists the historical values, none of them verified.
  assert(process.platform === 'darwin' ? status.backend === null : !Object.values(status.backend.capabilities).includes('verified'),'disabled executor must not advertise verified live capabilities');

  // none and worker jobs do not probe host prerequisites, so the same repository is admitted.
  for (const execution of ['none', 'worker']) {
    const t = task(), r = await submit(t, { execution });
    assert.equal(r.code, 200, JSON.stringify(r)); assert.equal(r.body.execution, execution);
    assert.equal(row(t.request_id).execution, execution, 'stored in a column');
    assert(!JSON.parse(row(t.request_id).payload).execution, 'never in the payload');
    assert.deepEqual(r.body.check_readiness.probed, [], 'no host probes');
    // A retry that omits the field is not judged; a retry that names another value is a conflict.
    assert.equal((await submit(t)).code, 200);
    assert.equal((await submit(t, { execution })).code, 200);
    const other = await submit(t, { execution: execution === 'none' ? 'worker' : 'none' });
    assert.equal(other.code, 400); assert.match(other.body.error, /request_id conflict/);
  }
  assert.equal((await submit(task(), { execution: 'bogus' })).code, 400);
  assert.match((await submit(task(), { execution: 'bogus' })).body.error, /invalid execution|execution: must be none, worker or host/);

  // Required capabilities are checked against the executor or adapter; unknown is refused.
  const refuse = async (extra, pattern) => { const t = task(), r = await submit(t, extra); assert.equal(r.code, 400, JSON.stringify(r)); assert.match(r.body.error, pattern); assert.equal(row(t.request_id), undefined, 'a refused submit stores no row'); };
  await refuse({ execution: 'host', required_capabilities: ['native_darwin_execution'] }, unavailableHost);
  await refuse({ execution: 'host', required_capabilities: ['immutable_input_snapshot'] }, unavailableHost);
  await refuse({ execution: 'host', required_capabilities: ['nope'] }, /invalid required_capabilities/);
  await refuse({ execution: 'worker', required_capabilities: ['private_loopback'] }, /capability_not_available: private_loopback/);
});

// Same fixture, repository fine, but this host models "no executor": a host job is refused with the named reason, never queued.
await withServer({ port: 0, hideBwrap: true }, async ({ submit, task, row }) => {
  const t = task({ scope_paths: ['src/a.js'] });
  const r = await submit(t, { execution: 'host' });
  assert.equal(r.code, 400); assert.equal(r.body.error, `capability_not_available: host_execution (${process.platform === 'linux' ? 'bwrap not found' : 'no host executor on darwin'})`); assert.equal(row(t.request_id), undefined);
  const legacyDefault = await submit(task());
  assert.equal(legacyDefault.code, 400); assert.equal(legacyDefault.body.error, `capability_not_available: host_execution (${process.platform === 'linux' ? 'bwrap not found' : 'no host executor on darwin'})`, 'the legacy default is host, so it is refused too');
  for (const execution of ['none', 'worker']) { const w = task(), ok = await submit(w, { execution }); assert.equal(ok.code, 200, JSON.stringify(ok)); assert.equal(row(w.request_id).execution, execution); }
});

// Profile mode: default_execution from workers.json; absent means none.
const dotWorker = { dot: { connections: [{ issuer: 'https://issuer.test', subject: 's', client_id: 'c' }] } };
await withServer({ port: 0, workersFile: { workers: dotWorker } }, async ({ submit, task, row }) => {
  const t = task(), r = await submit(t); assert.equal(r.code, 200, JSON.stringify(r)); assert.equal(r.body.execution, 'worker', 'a change that names no execution lets the worker run commands on its own machine'); assert.equal(row(t.request_id).execution, 'worker');
  assert.equal((await submit(t)).code, 200, 'retry keeps the stored default');
  assert.equal(row(t.request_id).execution,'worker');
  assert.ok(r.body.requester_advice?.some(a=>a.code==='implementation_untested'),'the sender still reads that Dalan runs no tests');
  const host = task(), h = await submit(host, { execution: 'host' }); assert.equal(h.code, 400, 'an explicit host job is refused while execution is disabled'); assert.match(h.body.error, unavailableHost);
});
await withServer({ port: 0, workersFile: { workers: dotWorker, default_execution: 'worker' } }, async ({ submit, task, row }) => {
  const t = task(), r = await submit(t); assert.equal(r.code, 200, JSON.stringify(r)); assert.equal(row(t.request_id).execution, 'worker');
});

// A job that asks for a change has the right to make it, whichever way it is sent. No check is set up on this computer.
await withServer({ port: 0, workersFile: { default_execution: 'none', workers: dotWorker } }, async ({ submit, task, row, admin, home }) => {
  const cli = (...args) => spawnSync(process.execPath, ['bin/dalan.mjs', ...args, '--json'], { cwd: repo, env: requesterEnv(home), encoding: 'utf8' });
  const file = (assignment, name = assignment.request_id) => { const to = path.join(home, `${name}.json`); fs.writeFileSync(to, JSON.stringify(assignment)); return to; };
  const own = ['--worker', 'dot', '--deliver', 'none', '--consumer', 'owner-digest'];
  const sendCli = (assignment, ...more) => { const run = cli('submit', '--file', file(assignment), ...own, ...more); assert.equal(run.status, 0, run.stderr + run.stdout); return JSON.parse(run.stdout); };
  const tool = async (name, args) => { const got = await agentTool(home, name, args); assert.ok(got.request_id, `${name}: ${JSON.stringify(got)}`); return got; };
  const ways = {
    'dalan submit': (assignment, execution) => sendCli(assignment, ...(execution ? ['--execution', execution] : [])),
    dalan_submit: (assignment, execution) => tool('dalan_submit', { return_to: 'none', consumer: 'owner-digest', worker: 'dot', assignment, ...(execution ? { execution } : {}) }),
    dalan_work_offer: (assignment, execution) => tool('dalan_work_offer', { return_to: 'none', worker: 'dot', assignment, ...(execution ? { execution } : {}) }),
  };
  for (const [way, send] of Object.entries(ways)) {
    const left = await send(task());
    assert.equal(row(left.request_id).execution, 'worker', `${way}: execution left out`);
    // `none` is a lawful wish (no tests wanted, or a computer without host checks): it is taken as it was sent, never refused.
    const none = await send(task(), 'none');
    assert.equal(row(none.request_id).execution, 'none', `${way}: none was asked for`);
    const reading = await send(task({ execution_scope: 'read-only', brief: 'Read src/a.js and change it in your answer.' }));
    assert.equal(row(reading.request_id).execution, 'none', `${way}: a reading job is as before, whatever its brief says`);
  }
  // The preview names the same mode as the send.
  const seen = await admin('/submit-preview', { delivery: 'none', assignment: task(), owner_token: 'exec-cap-owner' });
  assert.equal(seen.body.execution, 'worker', JSON.stringify(seen.body));
  // A review takes no edits, so it keeps the profile's mode.
  const review = task(), reviewed = await submit(review, { review: true });
  assert.equal(reviewed.code, 200, JSON.stringify(reviewed)); assert.equal(row(review.request_id).execution, 'none');
  // A job from before this version: stored as none with the field left out. The same send again keeps it.
  const before = task(); assert.equal((await submit(before)).code, 200);
  const db = new DatabaseSync(path.join(home, '.local/share/dot-bridge/bridge.db'));
  try { db.exec('PRAGMA busy_timeout=5000'); db.prepare("UPDATE assignments SET execution='none' WHERE request_id=?").run(before.request_id); } finally { db.close(); }
  const again = await submit(before);
  assert.equal(again.code, 200, JSON.stringify(again)); assert.equal(again.body.duplicate, true); assert.equal(again.body.execution, 'none');
  assert.equal(row(before.request_id).execution, 'none', 'a stored job keeps its mode');
  // A routing policy takes reading jobs only. A change is refused when it is sent, so none can wait there without its rights.
  const policy = path.join(home, 'policy.json');
  fs.writeFileSync(policy, JSON.stringify({ version: 1, allowed_workers: ['dot'] }));
  const routed = task(), refused = cli('submit', '--file', file(routed), '--policy', policy, '--deliver', 'none', '--consumer', 'owner-digest');
  assert.notEqual(refused.status, 0, refused.stdout); assert.match(refused.stderr + refused.stdout, /read-only assignments/);
  assert.equal(row(routed.request_id), undefined);
});
console.log('PASS a change that names no execution goes out with worker rights on every way to send it');

// A worker with a declared destination: the approval names the execution, so it decides. Nothing widens an approval for none.
{
  const destination = { operator: 'Fixture operator', provider: 'Fixture provider', data_categories: ['assignment', 'repository', 'results'], retention: '30 days', training: 'not used', terms: 'v1', region: null };
  await withServer({ port: 0, workersFile: { default_execution: 'none', workers: { dot: { ...dotWorker.dot, destination } } } }, async ({ submit, task, row, admin }) => {
    const revision = async execution => { const got = await admin('/submit-preview', { delivery: 'none', assignment: task(), owner_token: 'exec-cap-owner', execution }); assert.ok(got.body.destination_disclosure?.revision, JSON.stringify(got.body)); return got.body.destination_disclosure.revision; };
    for (const execution of ['none', 'worker']) {
      const job = task(), sent = await submit(job, { destination_revision: await revision(execution) });
      assert.equal(sent.code, 200, JSON.stringify(sent)); assert.equal(row(job.request_id).execution, execution, `approved for ${execution}`);
    }
    const unapproved = task(); assert.equal((await submit(unapproved)).code === 200, false); assert.equal(row(unapproved.request_id), undefined);
  });
}

// The real ordinary submit route sees owner policy and pinned prerequisites; no check is launched by this test.
const hostPositive = process.platform==='linux'&&['/usr/bin/bwrap','/usr/bin/bash','/usr/bin/systemd-run','/usr/bin/python3','/sys/fs/cgroup/cgroup.controllers'].every(p=>fs.existsSync(p));
if(hostPositive) {
  await withServer({port:0,workersFile:{workers:{dot:{...dotWorker.dot,auto_implementation:true}}},hostFixture:true},async({submit,task,row,home})=>{
    const job=task({scope_paths:['.']});
    const got=await submit(job);
    assert.equal(got.code,200,JSON.stringify(got));assert.equal(row(job.request_id).execution,'host');
    assert.equal((await submit(job)).body.execution,'host','replay keeps admitted host');
    // The same new job sent again and again while the first send is still looked at: one job, and no reply describes the checks
    // for an execution the job does not have. A send that meets the repository fetch of another one is told to come back.
    const twin=task({scope_paths:['.']});
    // One more send each time the server has answered a small question, so that they arrive at different moments of the first one.
    const answered=()=>new Promise((resolve,reject)=>http.get({socketPath:path.join(home,'.local/share/dot-bridge/admin.sock'),path:`/admission?id=${twin.request_id}`},res=>{res.resume();res.on('end',resolve);}).on('error',reject));
    const sends=[];
    for(let i=0;i<24;i++){sends.push(submit(twin));await answered();}
    const replies=await Promise.all(sends);
    const taken=replies.filter(x=>x.code===200);
    assert(replies.every(x=>x.code===200||/fetch already in progress/.test(x.body.reason)),JSON.stringify(replies.map(x=>x.body.reason??x.body.error)));
    assert(taken.length>1,'some sends met the stored or half-admitted job');
    assert.equal(taken.filter(x=>!x.body.duplicate).length,1);
    for(const {body} of taken) {
      assert.equal(body.execution,'host');
      const seen=body.check_readiness?.host_check_observation;
      if(seen)assert.equal(seen.execution,'host',JSON.stringify(body.check_readiness));
    }
    // The same through the tool that a coding agent uses to hand work over, as its own process speaks it.
    // Once with the worker named, and once as a plain request, where Dalan picks the worker.
    for(const args of [{worker:'dot',assignment:task({scope_paths:['.']})},{assignment:task({scope_paths:['.']})}]) {
      const offered=await handOver(home,args);
      assert.equal(offered.execution,'host',JSON.stringify(offered));assert.equal(row(offered.request_id).execution,'host');
      const again=await handOver(home,args);
      assert.equal(again.request_id,offered.request_id);assert.equal(again.execution,'host','the same hand-over sent again gives the same job');
    }
    // Every other way to hand a code change over. Each row returns the ID of the job that it made.
    // Codex, Cursor, the `dalan` subagent and the other agent plugins start the same `dalan mcp` program and use these tools.
    // Left out on purpose: routing policies (they refuse host checks), requests from other bridges and `dalan try` (text only),
    // and the steward (it always names the execution).
    const change=(extra={})=>task({scope_paths:['.'],...extra});
    const cli=(...args)=>new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,['bin/dalan.mjs',...args,'--json'],{cwd:repo,env:requesterEnv(home),stdio:['ignore','pipe','pipe']});
      let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);
      child.once('exit',code=>code===0?resolve(JSON.parse(out)):reject(new Error(`dalan ${args[0]}: ${err}${out}`)));
    });
    const file=assignment=>{const to=path.join(home,`${assignment.request_id}.json`);fs.writeFileSync(to,JSON.stringify(assignment));return to;};
    const stored=async(id,label)=>{
      await until(()=>row(id),directoryChanges(path.join(home,'.local/share/dot-bridge')),{timeoutMs:15_000,label:`${label}: job ${id}`});
      return id;
    };
    const markFinished=id=>{
      const db=new DatabaseSync(path.join(home,'.local/share/dot-bridge/bridge.db'));
      try{db.exec('PRAGMA busy_timeout=5000');assert.equal(db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id).changes,1);}finally{db.close();}
    };
    // The first submit of an agent that names no session, through the server `dalan setup --client X` writes: the
    // result has a reader (the owner, through that agent), and execution_scope may sit beside brief.
    const first=await agentTool(home,'dalan_submit',{return_to:'none',brief:'Fix the bug in src/a.js',worker:'dot',repo:'test/fixture',base:change().inputs[0].base_sha,execution_scope:'implementation'},'opencode');
    assert.ok(first.request_id&&!first.code,JSON.stringify(first));
    assert.equal(JSON.parse(row(await stored(first.request_id,'agent submit')).payload).execution_scope,'implementation');
    {
      const db=new DatabaseSync(path.join(home,'.local/share/dot-bridge/bridge.db'));
      try{assert.equal(db.prepare('SELECT consumer FROM assignments WHERE request_id=?').get(first.request_id).consumer,'owner-digest');}finally{db.close();}
    }
    // Two different answers to one question are refused with the repair, and nothing is sent.
    const torn=await agentTool(home,'dalan_submit',{return_to:'none',worker:'dot',execution_scope:'implementation',assignment:{brief:'x',execution_scope:'read-only'}},'opencode');
    assert.match(JSON.stringify(torn),/execution_scope.*only one/);
    const ways={
      'dalan submit':async()=>(await cli('submit','--file',file(change()),'--worker','dot','--deliver','none','--consumer','owner-digest')).request_id,
      'dalan submit --after, released later':async()=>{
        const first=(await cli('submit','--file',file(change()),'--worker','dot','--deliver','none','--consumer','owner-digest')).request_id, later=change();
        await cli('submit','--file',file(later),'--worker','dot','--deliver','none','--consumer','owner-digest','--after',first,'--on-failure','run');
        assert.equal(row(later.request_id),undefined,'the job waits for the one before it');
        markFinished(first);
        return stored(later.request_id,'held job');
      },
      'dalan_submit':async()=>(await agentTool(home,'dalan_submit',{return_to:'none',consumer:'owner-digest',worker:'dot',assignment:change()})).request_id,
      'dalan_work_correct':async()=>{
        const first=await handOver(home,{worker:'dot',assignment:change()});
        return (await agentTool(home,'dalan_work_correct',{subagent_id:first.subagent_id,prior_request_id:first.request_id,assignment:change()})).request_id;
      },
      'dalan_work_follow':async()=>{
        const first=await handOver(home,{worker:'dot',assignment:change()});
        markFinished(first.request_id);
        return (await agentTool(home,'dalan_work_follow',{return_to:'none',subagent_id:first.subagent_id,prior_request_id:first.request_id,assignment:change()})).request_id;
      },
      'a T3 child task (editor adapter)':async()=>{
        const checkout=path.join(home,'checkout'),git=(...args)=>{const r=spawnSync('git',args,{encoding:'utf8',env:{...process.env,HOME:home}});assert.equal(r.status,0,r.stderr);};
        git('clone','-q',path.join(home,'fixture'),checkout);git('-C',checkout,'remote','set-url','origin','https://github.com/test/fixture.git');
        fs.writeFileSync(path.join(home,'.config/dot-bridge/producer.json'),JSON.stringify({repo_selection:{exclude:[]},deny_path_terms:[]}));
        const adapter=startAdapter({HOME:home,DALAN_HOME:home,DOT_ACP_WORKER:'dot',DOT_ACP_BUILD_OWNERS:'test'},checkout);
        try {
          await adapter.init();const session=(await adapter.newSession(checkout)).sessionId;
          const turn=adapter.prompt(session,'[dot-decision:dec_default_test_1]\n[dot-build] src/a.js\nIn src/a.js, change 1 to 2.');
          return await Promise.race([stored('dec_default_test_1','adapter build'),turn.then(r=>{throw new Error(JSON.stringify(r));})]);
        } finally {adapter.child.kill('SIGTERM');await adapter.exited;}
      },
    };
    // One at a time: the bridge refuses a job while it fetches the same repository for another.
    for(const [way,send] of Object.entries(ways)) {
      const id=await send();assert.ok(id&&row(id),`${way}: no job was made`);
      assert.equal(row(id).execution,'host',`${way}: tested by default`);
    }
    const explicit=task({scope_paths:['.']});assert.equal((await submit(explicit,{execution:'none'})).body.execution,'none');
    fs.unlinkSync(path.join(home,'.config/dot-bridge/host-check-allowlist.json'));
    const fallback=task({scope_paths:['.']});assert.equal((await submit(fallback)).body.execution,'worker');
    const unapproved=await handOver(home,{worker:'dot',assignment:task({scope_paths:['.']})});
    assert.equal(unapproved.execution,'worker',JSON.stringify(unapproved));assert.equal(row(unapproved.request_id).execution,'worker');
    assert.equal(row(fallback.request_id).execution,'worker');
    assert.equal((await submit(job)).body.execution,'host','owner policy change does not rewrite the existing admission');
  });
}else console.log('SKIP host-default submit positive control: host prerequisites unavailable');

// `dalan checks enable` is all the owner does: the next ordinary job runs the tests (no --execution anywhere).
if (hostPositive) {
  const files = { 'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }), 'src/a.js': 'export const a=1;\n',
    'test/a.test.js': "import { test } from 'node:test';\ntest('a', () => {});\n" };
  const oauth = await workerOauth();
  const profile = { default_execution: 'none', workers: { dot: { workspaceAllowed: true, connections: [{ issuer: oauth.issuer, subject: 'dot', client_id: 'fixture' }] } } };
  // The real command, on a clone of the repository the job names.
  const enable = (...extra) => ({ home, fixture, env }) => {
    const run = spawnSync(process.execPath, ['bin/dalan.mjs', 'checks', 'enable', 'test/fixture', '--dir', fixture, '--yes', ...extra], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr + run.stdout);
  };
  await withServer({ port: 0, hostChecksOn: true, workersFile: profile, files, oauth, ownerSetup: enable() }, async ({ submit, task, row, untestedCause, work, home }) => {
    // The service has host checks on; the owner's shell does not set the variable. doctor reports the service.
    const doctor = JSON.parse(spawnSync(process.execPath, ['bin/dalan.mjs', 'doctor', '--json'], { cwd: repo, env: requesterEnv(home), encoding: 'utf8' }).stdout);
    assert.equal(doctor.host_executor.ready, true, JSON.stringify(doctor.host_executor));
    // A job that names only some paths cannot run a check that reads all of them; it says so.
    const narrow = await submit(task());
    assert.equal(narrow.body.execution, 'worker');
    assert.match(narrow.body.submission_warnings.join('\n'), /untested: scope_paths names only part/);
    assert.equal(untestedCause(narrow.body.request_id), 'part_of_repository');
    const without = await submit(task({ scope_paths: ['.'] }), { execution: 'none' });
    assert.equal(untestedCause(without.body.request_id), 'sent_without_tests');
    const job = task({ scope_paths: ['.'] }), accepted = await submit(job);
    assert.equal(accepted.body.execution, 'host', JSON.stringify(accepted.body));
    const claim = (await work('claim', { request_id: job.request_id, claimant: 'fixture', acquisition_id: 'fixture-1' })).claim_id;
    const checked = await work('run_check', { request_id: job.request_id, claim_id: claim, check_id: 'default' });
    assert.equal(checked.status, 'completed', JSON.stringify(checked));
    assert.equal(checked.exit_code, 0, JSON.stringify(checked));
    assert.match(checked.output_preview, /pass 1/);
    // The worker changes a file and finishes: the owner sees the tests of the finished patch, not "not_run".
    await work('apply_patch', { request_id: job.request_id, claim_id: claim, patch: 'diff --git a/src/b.js b/src/b.js\nnew file mode 100644\n--- /dev/null\n+++ b/src/b.js\n@@ -0,0 +1 @@\n+export const b = 2;\n' });
    await work('finish', { request_id: job.request_id, claim_id: claim, outcome: 'completed', summary: 'done', result: 'done' });
    const inbox = () => spawnSync(process.execPath, ['bin/dalan.mjs', 'inbox', '--all'], { cwd: repo, env: requesterEnv(home), encoding: 'utf8' }).stdout;
    await until(() => /bridge_verified passed/.test(inbox()), directoryChanges(path.join(home, '.local/share/dot-bridge')), { timeoutMs: 60_000, label: 'the finished patch is checked' });
  });
  console.log('PASS an enabled check runs for a job that names no execution');
  // A check with a setup step (Python, Rust and the like) counts too: the owner saw and approved the setup command.
  await withServer({ port: 0, hostChecksOn: true, workersFile: profile, files, ownerSetup: enable('--argv', '["sh","-c","true"]', '--setup', '{"argv":["sh","-c","true"],"inputs":["package.json"]}') }, async ({ submit, task }) => {
    assert.equal((await submit(task({ scope_paths: ['.'] }))).body.execution, 'host');
  });
  // A check enabled by an earlier version does not start running by itself; the job says so and names the command.
  const earlier = ({ home }) => {
    const config = path.join(home, '.config/dot-bridge'), budget = { cpu_ms: 1000, wall_ms: 5000, memory_bytes: 128 * 1024 ** 2, processes: 16, disk_write_bytes: 1024 ** 2, output_bytes: 4096 };
    fs.writeFileSync(path.join(config, 'checks.json'), JSON.stringify({ 'test/fixture': { checks: { default: { argv: ['sh', '-c', 'true'], host_budget: budget } }, verification_plan: { id: 'dalan-checks-enable', version: 1, checks: ['default'] } } }), { mode: 0o600 });
    fs.writeFileSync(path.join(config, 'host-check-allowlist.json'), JSON.stringify({ version: 1, checks: [{ repo: 'test/fixture', check_id: 'default' }] }), { mode: 0o600 });
  };
  await withServer({ port: 0, hostChecksOn: true, workersFile: profile, files, ownerSetup: earlier }, async ({ submit, task, untestedCause, home }) => {
    const accepted = await submit(task({ scope_paths: ['.'] }));
    assert.equal(accepted.body.execution, 'worker');
    assert.match(accepted.body.submission_warnings.join('\n'), /untested.*dalan checks enable test\/fixture/s);
    assert.equal(untestedCause(accepted.body.request_id), 'default_check_not_automatic');
    const listed = spawnSync(process.execPath, ['bin/dalan.mjs', 'checks', 'list'], { cwd: repo, env: requesterEnv(home), encoding: 'utf8' });
    assert.match(listed.stdout, /test\/fixture +default .*not run by itself.*dalan checks enable test\/fixture/s);
  });
  console.log('PASS an earlier enabled check is named and does not start running by itself');
  oauth.close();
} else console.log('SKIP enabled check runs by default: host prerequisites unavailable');

// worker_attested: a worker's own report is never labelled bridge_verified.
{
  const home = makeHome(); process.env.HOME = home;
  const { Store } = await import('../src/store.mjs');
  const store = new Store(path.join(home, 'db.sqlite'));
  const id = `req_${randomUUID()}`, payload = { schema_version: 1, request_id: id, brief: 'research', inputs: [], expected_output: 'report', execution_scope: 'read-only' };
  store.submit(payload, 'none', 'environment', 'owner', false, null, 'normal', null, payload, null, null, 'worker');
  const claim = store.claim(id, 'dot', 'subject', 99).claim_id;
  store.finish(id, claim, 'completed', 'done; all my tests passed', 'report', 'subject');
  const got = store.get(id);
  assert.equal(got.execution, 'worker'); assert.equal(got.report.trust, 'worker_attested');
  assert.doesNotMatch(JSON.stringify(got), /bridge_verified/);
  store.db.close(); fs.rmSync(home, { recursive: true, force: true });
}
console.log('execution-capability-test: PASS');
