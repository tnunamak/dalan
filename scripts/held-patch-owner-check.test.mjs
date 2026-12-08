#!/usr/bin/env node
// Worker mode cannot execute the repository check; the owner lands the fenced
// bytes from the finished report and records a real, digest-bound host receipt.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign, randomUUID, createHash } from 'node:crypto';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';

import { Store } from '../src/store.mjs';
import { loadSealedResult, verifySealedResult } from '../src/integrator.mjs';
await import('./require-integrator-host-budget.mjs');

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const scratch = path.join(os.homedir(), '.tmp', 'dalan-integrator');
fs.mkdirSync(scratch, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A local repository the bridge can mirror and check out.
const home = fs.mkdtempSync(path.join(scratch, 'dfc-'));
const repoDir = path.join(home, 'repo'), config = path.join(home, '.config/dot-bridge'), workRoot = path.join(home, 'work');
const run = (cmd, args, cwd) => { const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
fs.mkdirSync(repoDir);
run('git', ['init', '-q'], repoDir);
run('git', ['config', 'user.email', 'test@example.com'], repoDir);
run('git', ['config', 'user.name', 'Test'], repoDir);
fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'before\n');
fs.writeFileSync(path.join(repoDir, '.dot-bridge.json'), JSON.stringify({
  checks: { owner_check: { argv: ['/runtime/node', 'verify.mjs'] } },
}));
fs.writeFileSync(path.join(repoDir, 'verify.mjs'),
  "import assert from 'node:assert/strict'; import fs from 'node:fs'; assert.equal(fs.readFileSync('hello.txt','utf8'), 'after\\n');\n");
run('git', ['add', '.'], repoDir);
run('git', ['commit', '-qm', 'base'], repoDir);
const baseSha = run('git', ['rev-parse', 'HEAD'], repoDir);

// The bridge: OAuth fixture (workspace needs oauth), workspace enabled, finish_handoff for the handoff scenario.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', use: 'sig' };
const jwks = http.createServer((req, res) => res.end(JSON.stringify({ keys: [jwk] })));
await new Promise(r => jwks.listen(0, '127.0.0.1', r));
const issuer = `http://127.0.0.1:${jwks.address().port}/realm`, aud = 'https://dot-bridge.example.test';
fs.mkdirSync(config, { recursive: true });
fs.writeFileSync(path.join(config, 'oauth.env'), `OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${aud}\nOAUTH_JWKS_URI=${issuer.replace('/realm', '/jwks')}\nOAUTH_ALLOWED_SUBJECTS=dot\n`, { mode: 0o600 });
fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { dot: {
  connections: [{ issuer, subject: 'dot', client_id: 'fixture' }], repos: ['example-owner/fixture'], workspaceAllowed: true, finish_handoff: { wait_ms: 0 } } }, default_execution: 'none' }), { mode: 0o600 });
const env = { ...process.env, HOME: home, DALAN_PORT: '0', DALAN_AUTH_MODE: 'oauth', DALAN_TEST_OAUTH: '1',
  DALAN_ENABLE_WORKSPACE: '1', DALAN_T3_DRY_RUN: '1', DALAN_WORKSPACE_ROOT: workRoot, DALAN_GITHUB_URL_EXAMPLE_OWNER_FIXTURE: repoDir };
const server = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
let port = null, serverStderr = '';
server.stdout.on('data', b => { port = portFromListeningBanner(String(b)) ?? port; });
server.stderr.on('data', b => { serverStderr += b; process.stderr.write(b); });
const dataDir = path.join(home, '.local/share/dot-bridge');
const { DatabaseSync } = await import('node:sqlite');
let db = null;
try {
  const deadline = Date.now() + 20000;
  while (!port && server.exitCode === null && Date.now() < deadline) await sleep(50);
  assert(port, `bridge did not start: ${serverStderr}`);
  for (let i = 0; i < 200 && !fs.existsSync(path.join(dataDir, 'bridge.db')); i++) await sleep(50);
  db = new DatabaseSync(path.join(dataDir, 'bridge.db'));
  db.exec('PRAGMA busy_timeout=5000');

  const secret = fs.readFileSync(path.join(config, 'env'), 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const fetchPub = fetchForPublicHost(new URL(aud).host);
  const token = () => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test' })).toString('base64url');
    const p = Buffer.from(JSON.stringify({ iss: issuer, aud, exp: Math.floor(Date.now() / 1000) + 300, sub: 'dot', client_id: 'fixture', scope: 'dot-bridge.read dot-bridge.work' })).toString('base64url');
    const body = h + '.' + p;
    return body + '.' + sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url');
  };
  const call = async (name, args) => {
    const r = await fetchPub(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token() },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch { throw new Error(`${name} returned HTTP ${r.status}: ${text.slice(0, 300) || '(empty body)'}`); }
    return { isError: !!j.result.isError, text: j.result.content[0].text, data: j.result.isError ? null : JSON.parse(j.result.content[0].text) };
  };
  const ok = async (name, args) => { const r = await call(name, args); assert(!r.isError, `${name} failed: ${r.text}`); return r.data; };
  const socket = path.join(dataDir, 'admin.sock');
  const admin = (route, body, owner) => new Promise((resolve, reject) => {
    const q = http.request({ socketPath: socket, path: route, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(owner ? {'x-owner-capability':owner} : {}) } },
      r => { let b = ''; r.on('data', x => b += x); r.on('end', () => resolve({ status: r.statusCode, body: b ? JSON.parse(b) : null })); });
    q.on('error', reject); q.end(JSON.stringify(body));
  });
  const impl = id => ({ schema_version: 1, request_id: id, brief: `finish cleanup ${id}`, inputs: [{ github_repo: 'example-owner/fixture', base_sha: baseSha }], scope_paths: ['hello.txt'], expected_output: 'patch', execution_scope: 'implementation' });
  const submit = async assignment => { const r = await admin('/submit', { delivery: 'none', execution: 'worker', owner_token: 'fixture-owner', assignment }); assert(r.status === 200, `submit failed: ${JSON.stringify(r.body)}`); };
  const newJob = async () => { const id = `req_${randomUUID()}`; await submit(impl(id)); const claim = await ok('claim', { request_id: id, claimant: 'dot' }); await ok('list_files', { request_id: id, claim_id: claim.claim_id }); return { id, claimId: claim.claim_id }; };

  const job = await newJob();
  const args = {request_id:job.id,claim_id:job.claimId};
  const diff = [
    'diff --git a/hello.txt b/hello.txt',
    '--- a/hello.txt',
    '+++ b/hello.txt',
    '@@ -1 +1 @@',
    '-before',
    '+after',
    '',
  ].join('\n');
  await ok('apply_patch', {...args,patch:diff});
  const progress = await ok('workspace_result',args);
  assert.equal(progress.available_check_runnable.owner_check.reason,'host_execution_unavailable');
  const uploaded=Buffer.from('An uploaded note is not the fenced source patch.');
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  const note='art_inspection_note_ordinary';
  await ok('artifact_chunk',{...args,artifact_id:note,offset:0,data_base64:uploaded.toString('base64'),sha256:sha(uploaded),final:true});

  const done=await ok('finish',{...args,outcome:'blocked',summary:'Patch held; checks unavailable',result:'Use the owner host check.'});
  const response=await admin('/get?id='+job.id,null,'fixture-owner');
  assert.equal(response.status,200);
  assert.equal(response.body.report.receipt_id,done.receipt_id);
  const evidence=response.body.report.workspace_evidence;
  assert.equal(evidence.owner_verification?.reason,'worker_host_check_unavailable',
    'a finished worker-mode patch must carry an owner check handoff');
  assert.deepEqual(evidence.owner_verification.check_ids,['owner_check']);
  assert.equal(evidence.owner_verification.patch_artifact_id,evidence.patch_artifact.artifact_id);
  assert.notEqual(evidence.patch_artifact.artifact_id,note);
  const download=owner=>new Promise((resolve,reject)=>{
    const req=http.get({socketPath:socket,path:'/artifact?id='+evidence.patch_artifact.artifact_id,
      headers:{'x-owner-capability':owner}},res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>resolve({status:res.statusCode,bytes:Buffer.concat(chunks)}));
    });req.on('error',reject);
  });
  assert.notEqual((await download('wrong-owner')).status,200);
  const artifact=await download('fixture-owner');
  assert.equal(artifact.status,200);
  assert.equal(sha(artifact.bytes),evidence.owner_verification.patch_sha256);
  assert.equal(sha(artifact.bytes),progress.diff_sha256);
  assert.notDeepEqual(artifact.bytes,uploaded);

  const store=new Store(path.join(dataDir,'bridge.db'),{deferSubscriptionRetirement:true});
  try {
    const sealedResult=await loadSealedResult(store,job.id);
    assert.deepEqual(sealedResult.patch,artifact.bytes);
    assert.equal(sealedResult.patch_base_sha,baseSha);
    await assert.rejects(()=>verifySealedResult({store,sealedResult,repoDir,targetBaseRef:baseSha,checkId:'wrong',scratchRoot:home}),
      /check selector not offered/);
    const checked=await verifySealedResult({store,sealedResult,repoDir,targetBaseRef:baseSha,checkId:'owner_check',scratchRoot:home});
    assert.equal(checked.status,'verified');
    assert.equal(checked.verification_recorded,true);
    assert.equal(checked.verification.patch_digest,sha(artifact.bytes));
    assert.equal(checked.verification.patch_base_sha,baseSha);
    assert.equal(checked.verification.target_sha,baseSha);
    assert.deepEqual(checked.verification.checks.map(row=>[row.check_id,row.status]),[['owner_check','passed']]);
    assert.equal(fs.readFileSync(path.join(repoDir,'hello.txt'),'utf8'),'before\n');
  } finally { store.db.close(); }
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    const stopped = new Promise(r => server.once('exit', r));
    server.kill('SIGTERM');
    await Promise.race([stopped, sleep(5000).then(() => server.kill('SIGKILL'))]);
  }
  await new Promise(r => jwks.close(r));
  if (db) try { db.close(); } catch {}
  for (const dir of [workRoot, home]) { try { spawnSync('chmod', ['-R', 'u+w', dir]); } catch {} }
  fs.rmSync(home, { recursive: true, force: true });
}
