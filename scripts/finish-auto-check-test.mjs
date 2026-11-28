#!/usr/bin/env node
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('dot-bridge.example.test');
// Build finish prompts once for an available check, then preserves an honest unchecked result.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { stopChild } from '../src/test-support/process.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';

// Keep the socket short and the cache under private owner-controlled parents.
const scratch = path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
const home = fs.mkdtempSync(path.join(scratch, 'hh-'));
const repo = path.join(home, 'repo');
const config = path.join(home, '.config/dot-bridge');
fs.mkdirSync(repo); fs.mkdirSync(config, { recursive: true });
let port;
const audience = 'https://dot-bridge.example.test';
const git = (...args) => { const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
fs.writeFileSync(path.join(repo, '.dot-bridge.json'), JSON.stringify({ checks: { default: { argv: ['/runtime/node', '-e', 'process.stdout.write("SHOULD_NOT_RUN")'], prerequisites: { binaries: [] } } } }));
const manifest={name:'http-prepared-fixture',version:'1.0.0'};
fs.writeFileSync(path.join(repo,'package.json'),JSON.stringify(manifest));
fs.writeFileSync(path.join(repo,'package-lock.json'),JSON.stringify({...manifest,lockfileVersion:3,packages:{'':manifest}}));
git('add', '.'); git('commit', '-qm', 'fixture');
const base = git('rev-parse', 'HEAD');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'host-policy-test', use: 'sig' };
const jwks = http.createServer((req, res) => res.end(JSON.stringify({ keys: [jwk] })));
await new Promise(resolve => jwks.listen(0, '127.0.0.1', resolve));
const jwksPort = jwks.address().port, issuer = `http://127.0.0.1:${jwksPort}/realm`;
fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({default_execution:'host',workers:{dot:{workspaceAllowed:true,connections:[{issuer,subject:'dot',client_id:'fixture-client'}],repos:['example-owner/fixture']}}}),{mode:0o600});
fs.writeFileSync(path.join(config, 'oauth.env'), `OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${audience}\nOAUTH_JWKS_URI=http://127.0.0.1:${jwksPort}/jwks\nOAUTH_ALLOWED_SUBJECTS=dot\n`, { mode: 0o600 });
const env = { ...process.env, HOME: home, DOT_BRIDGE_PORT: '0', DOT_BRIDGE_AUTH_MODE: 'oauth', DOT_BRIDGE_TEST_OAUTH: '1', DOT_BRIDGE_ENABLE_WORKSPACE: '1', DOT_BRIDGE_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '1', DOT_BRIDGE_WORKSPACE_ROOT: path.join(home, 'work'), DALAN_GITHUB_URL_EXAMPLE_OWNER_FIXTURE: repo };
const service = spawn(process.execPath, ['src/server.mjs'], { cwd: path.resolve(new URL('..', import.meta.url).pathname), env, stdio: ['ignore', 'pipe', 'pipe'] });
let ready = false, stderr = '';
let stdout = '';
service.stdout.on('data', b => { stdout += String(b); port = portFromListeningBanner(stdout); if (port) ready = true; });
service.stderr.on('data', b => { stderr += String(b); });
const token = () => {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'host-policy-test' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({ iss: issuer, aud: audience, exp: Math.floor(Date.now() / 1000) + 300, sub: 'dot', azp:'fixture-client', scope: 'dot-bridge.read dot-bridge.work' })).toString('base64url');
  const body = `${header}.${claims}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
};

try {
  for (let i = 0; i < 160 && !ready; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert(ready, `server did not start: ${stderr}`);
  const secret = fs.readFileSync(path.join(config, 'env'), 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const auth = token();
  const call = async (name, args) => {
    const response = await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${auth}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const body = await response.json();
    assert(!body.result.isError, body.result.content?.[0]?.text ?? 'MCP call failed');
    return JSON.parse(body.result.content[0].text);
  };

  const { Store } = await import('../src/store.mjs');
  const dbPath = path.join(home, '.local/share/dot-bridge/bridge.db');
  const budget={cpu_ms:10000,wall_ms:15000,memory_bytes:256*1024**2,processes:32,disk_write_bytes:8*1024**2,output_bytes:8192};
  const writeCheck=(code,wallMs=15000)=>fs.writeFileSync(path.join(config,'checks.json'),JSON.stringify({'example-owner/fixture':{checks:{default:{argv:['/runtime/node','-e',code],host_budget:{...budget,wall_ms:wallMs},timeout_ms:wallMs,output_bytes:8192},slow:{argv:['/runtime/node','-e','setTimeout(()=>console.log("SLOW_DONE"),6000)'],host_budget:budget,timeout_ms:15000,output_bytes:8192}}}}),{mode:0o600});
  writeCheck('console.log("CHECK_RAN")');
  fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({version:1,checks:[{repo:'example-owner/fixture',check_id:'default'},{repo:'example-owner/fixture',check_id:'slow'}]}),{mode:0o600});
  const patch=name=>`diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+hello\n`;
  const submit=(execution,scope='implementation')=>{
    const id=`req_${randomUUID()}`,assignment={schema_version:1,request_id:id,brief:'fixture',inputs:[{github_repo:'example-owner/fixture',base_sha:base}],expected_output:'report',execution_scope:scope};
    const store=new Store(dbPath);
    try{store.submit(assignment,'thread','environment','auto-check-owner',false,null,'normal',null,assignment,null,null,execution);}finally{store.db.close();}
    return id;
  };
  const rows=(sql,...args)=>{const db=new Store(dbPath);try{return db.db.prepare(sql).all(...args);}finally{db.db.close();}};
  const events=id=>rows("SELECT type,actor,reason FROM lifecycle_events WHERE request_id=? AND type LIKE 'check_%' ORDER BY id",id);
  const claimJob=async id=>{const claim=await call('claim',{request_id:id,claimant:'dot'});assert(claim.claim_id,JSON.stringify(claim));return claim.claim_id;};
  const finish=(id,claim_id)=>call('finish',{request_id:id,claim_id,outcome:'completed',summary:'done',result:'done'});
  const finishRaw=async(id,claim_id)=>{
    const response=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${auth}`},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'finish',arguments:{request_id:id,claim_id,outcome:'completed',summary:'done',result:'done'}}})});
    return (await response.json()).result;
  };
  const reported=id=>rows('SELECT 1 FROM reports WHERE request_id=?',id).length===1;

  // The first finish is actionable; the second cannot trap the worker.
  const a=submit('host'),aClaim=await claimJob(a);
  await call('apply_patch',{request_id:a,claim_id:aClaim,patch:patch('hello.txt')});
  const refused=await finishRaw(a,aClaim);
  assert.equal(refused.isError,true,'unchecked build finish must be refused once');
  assert.match(refused.content[0].text,/run_check.*check_id.*default/);
  assert.match(refused.content[0].text,/own host.*compiler.*toolchain/);
  assert.match(refused.content[0].text,/workspace_result/);
  assert(!reported(a),'refusal must not store a report');
  assert.equal(rows('SELECT 1 FROM check_jobs WHERE request_id=?',a).length,0);
  await finish(a,aClaim);
  assert(reported(a),'second finish accepts the unchecked report');
  const row=new Store(dbPath);let finished;
  try { finished=row.get(a); } finally { row.db.close(); }
  const {buildResultText}=await import('../src/acp-bridge.mjs');
  assert.match(buildResultText(finished,'done',null),/check not run/);
  assert.equal(rows("SELECT 1 FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='check_skipped' AND reason='finish_without_check'",a,aClaim).length,1,'refusal is durable and claim-bound');
  console.log('PASS unchecked build is refused once with guidance, then reports check not run');

  const b=submit('host'),bClaim=await claimJob(b);
  await call('apply_patch',{request_id:b,claim_id:bClaim,patch:patch('hello.txt')});
  assert.equal((await call('run_check',{request_id:b,claim_id:bClaim,check_id:'default'})).status,'completed');
  await finish(b,bClaim);
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?',b)[0].n,1);
  console.log('PASS a checked build finishes on its first attempt');

  // A receipt from an earlier holder cannot stand in for this claim's check.
  const stale=submit('host'),staleClaim=await claimJob(stale);
  await call('run_check',{request_id:stale,claim_id:staleClaim,check_id:'default'});
  const previous=new Store(dbPath);
  try {
    previous.db.prepare("UPDATE check_jobs SET claim_id='previous_claim' WHERE request_id=?").run(stale);
    previous.db.prepare("UPDATE check_runs SET claim_id='previous_claim' WHERE request_id=?").run(stale);
  } finally { previous.db.close(); }
  assert.equal((await finishRaw(stale,staleClaim)).isError,true);
  await finish(stale,staleClaim);
  assert.deepEqual(JSON.parse(rows('SELECT workspace_evidence FROM reports WHERE request_id=?',stale)[0].workspace_evidence).checks,[]);
  console.log('PASS an earlier claim check neither bypasses the prompt nor appears as current evidence');

  writeCheck('process.exit(3)');
  const failed=submit('host'),failedClaim=await claimJob(failed);
  await call('run_check',{request_id:failed,claim_id:failedClaim,check_id:'default'});
  await finish(failed,failedClaim);
  assert(reported(failed));
  assert.deepEqual(events(failed).map(e=>e.type),['check_started','check_failed']);
  console.log('PASS a failed check allows first finish');

  const running=submit('host'),runningClaim=await claimJob(running);
  await call('apply_patch',{request_id:running,claim_id:runningClaim,patch:patch('hello.txt')});
  const slow=call('run_check',{request_id:running,claim_id:runningClaim,check_id:'slow'});
  for(let i=0;i<100&&!events(running).length;i++)await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(events(running)[0]?.type,'check_started');
  await finish(running,runningClaim);
  assert(reported(running),'finish accepts a check that is still running');
  const runningReport=rows('SELECT workspace_evidence FROM reports WHERE request_id=?',running)[0];
  assert.equal(JSON.parse(runningReport.workspace_evidence).checks[0].status,'running');
  await slow;
  console.log('PASS a running check allows first finish and its status is captured');

  const empty=submit('host'),emptyClaim=await claimJob(empty);
  assert.equal((await finishRaw(empty,emptyClaim)).isError,true,'builds without a patch also prompt');
  await finish(empty,emptyClaim);
  console.log('PASS an implementation without a patch still prompts once');

  const read=submit('none','read-only'),readClaim=await claimJob(read);
  await finish(read,readClaim);
  assert(reported(read));assert.deepEqual(events(read),[]);
  console.log('PASS read-only finish needs no check');

  fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({version:1,checks:[{repo:'example-owner/fixture',check_id:'slow'}]}),{mode:0o600});
  const alternate=submit('host'),alternateClaim=await claimJob(alternate);
  const alternateRefusal=await finishRaw(alternate,alternateClaim);
  assert.equal(alternateRefusal.isError,true);
  assert.match(alternateRefusal.content[0].text,/check_id 'slow'/);
  await finish(alternate,alternateClaim);
  console.log('PASS guidance uses an available check when default is unavailable');

  fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({version:1,checks:[]}),{mode:0o600});
  const none=submit('host'),noneClaim=await claimJob(none);
  await call('apply_patch',{request_id:none,claim_id:noneClaim,patch:patch('hello.txt')});
  await finish(none,noneClaim);
  assert(reported(none));assert.deepEqual(events(none),[]);
  console.log('PASS a build with no available check finishes normally');

} finally {
  await stopChild(service);
  await new Promise(resolve => jwks.close(resolve));
  const thaw=dir=>{const stat=fs.lstatSync(dir);if(!stat.isDirectory()||stat.isSymbolicLink())return;fs.chmodSync(dir,0o700);for(const name of fs.readdirSync(dir))thaw(path.join(dir,name));};
  thaw(home);
  fs.rmSync(home, { recursive: true, force: true });
}
