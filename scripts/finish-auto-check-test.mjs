#!/usr/bin/env node
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('dot-bridge.example.test');
// A patch must not reach finish unchecked: when the worker finishes a host implementation job with a diff and never called run_check,
// the bridge runs the owner's default check itself, so a check_* lifecycle event exists whether or not the worker remembered.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { stopChild } from '../src/test-support/process.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { seedPinnedFixtureMirror } from '../src/test-support/pinned-fixture-mirror.mjs';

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
fs.mkdirSync(path.join(repo,'test'));
fs.writeFileSync(path.join(repo,'test/chosen.test.mjs'),"import test from 'node:test';\ntest('chosen fixture',()=>{});\n");
fs.writeFileSync(path.join(repo,'test/other.test.mjs'),"import test from 'node:test';\ntest('unselected fixture',()=>{throw Error('unselected test ran');});\n");
git('add', '.'); git('commit', '-qm', 'fixture');
const base = git('rev-parse', 'HEAD');
seedPinnedFixtureMirror(repo,path.join(home,'work'),'dot','example-owner/fixture');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'host-policy-test', use: 'sig' };
const jwks = http.createServer((req, res) => res.end(JSON.stringify({ keys: [jwk] })));
await new Promise(resolve => jwks.listen(0, '127.0.0.1', resolve));
const jwksPort = jwks.address().port, issuer = `http://127.0.0.1:${jwksPort}/realm`;
fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({default_execution:'host',workers:{dot:{workspaceAllowed:true,connections:[{issuer,subject:'dot',client_id:'fixture-client'}],repos:['example-owner/fixture']}}}),{mode:0o600});
fs.writeFileSync(path.join(config, 'oauth.env'), `OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${audience}\nOAUTH_JWKS_URI=http://127.0.0.1:${jwksPort}/jwks\nOAUTH_ALLOWED_SUBJECTS=dot\n`, { mode: 0o600 });
const env = { ...process.env, HOME: home, DOT_BRIDGE_PORT: '0', DOT_BRIDGE_AUTH_MODE: 'oauth', DOT_BRIDGE_TEST_OAUTH: '1', DOT_BRIDGE_ENABLE_WORKSPACE: '1', DOT_BRIDGE_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '1', DALAN_FINISH_CHECK_WAIT_MS: '24000', DOT_BRIDGE_WORKSPACE_ROOT: path.join(home, 'work'), DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE: repo };
// Inject a one-shot cleanup failure in the fixture server only, on its private digest scratch.
const cleanupFault = path.join(home, 'throw-on-digest-cleanup');
const cleanupMarker = path.join(home, 'digest-cleanup-threw');
const retryFixture = path.join(home, 'retry-check-request');
const fullDisk = path.join(home, 'full-disk-at-report');
const installFixtureControls = `
  import fs from 'node:fs';
  import path from 'node:path';
  import { Workspace } from ${JSON.stringify(new URL('../src/workspace.mjs', import.meta.url).href)};

  const retryFixture = ${JSON.stringify(retryFixture)};
  const retriesHere = requestId => fs.existsSync(retryFixture) && fs.readFileSync(retryFixture, 'utf8') === requestId;
  const snapshotInTransaction = Workspace.prototype.snapshotInTransaction;
  Workspace.prototype.snapshotInTransaction = function(...args) {
    if (fs.existsSync(${JSON.stringify(fullDisk)})) { fs.rmSync(${JSON.stringify(fullDisk)}); throw new Error('No space left on device'); }
    return snapshotInTransaction.call(this, ...args);
  };
  const check = Workspace.prototype.check;
  const checkBeforeFinish = Workspace.prototype.checkBeforeFinish;
  Workspace.prototype.check = async function(requestId, ...args) {
    if (!retriesHere(requestId)) return check.call(this, requestId, ...args);
    const previous = this.checkResponseOptions;
    this.checkResponseOptions = {responseMs: 1000};
    try { return await check.call(this, requestId, ...args); }
    finally { this.checkResponseOptions = previous; }
  };
  Workspace.prototype.checkBeforeFinish = function(requestId, claimId, subject, worker, options) {
    return checkBeforeFinish.call(this, requestId, claimId, subject, worker,
      retriesHere(requestId) ? {...options,waitMs: 2500} : options);
  };

  const marker = ${JSON.stringify(cleanupMarker)};
  const trigger = ${JSON.stringify(cleanupFault)};
  const remove = fs.rmSync;
  fs.rmSync = (target, options) => {
    if (typeof target === 'string' && target.startsWith(${JSON.stringify(home + path.sep)}) &&
        path.basename(target).startsWith('digest-') && fs.existsSync(trigger)) {
      fs.unlinkSync(trigger);
      fs.writeFileSync(marker, 'synthetic cleanup failure');
      throw new Error('synthetic digest cleanup failure');
    }
    return remove(target, options);
  };`;
const service = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(installFixtureControls), 'src/server.mjs'], { cwd: path.resolve(new URL('..', import.meta.url).pathname), env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  // Wait for the bridge's listening banner, or its exit, not a fixed time: a loaded host can take far longer than 4 s to start.
  for (let i = 0; i < 2400 && !ready && service.exitCode === null; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert(ready, `server did not start (exit ${service.exitCode}): ${stderr}`);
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
  writeCheck('console.log("AUTO_CHECK_RAN")');
  fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({version:1,checks:[{repo:'example-owner/fixture',check_id:'default'},{repo:'example-owner/fixture',check_id:'slow'}]}),{mode:0o600});
  const patch=name=>`diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+hello\n`;
  const submit=(execution,extra={})=>{
    const id=`req_${randomUUID()}`,assignment={schema_version:1,request_id:id,brief:'fixture',inputs:[{github_repo:'example-owner/fixture',base_sha:base}],expected_output:'report',execution_scope:'implementation',...extra};
    const store=new Store(dbPath);
    try{store.submit(assignment,'thread','environment','auto-check-owner',false,null,'normal',null,assignment,null,null,execution);}finally{store.settlement.drain();store.db.close();}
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
  const ownerReport=id=>{const db=new Store(dbPath);try{return db.get(id).report;}finally{db.db.close();}};

  // A worker can select an unchanged existing test after a source-only patch.
  fs.writeFileSync(path.join(config,'checks.json'),JSON.stringify({'example-owner/fixture':{checks:{
    tests:{argv:['/runtime/node','--test','{test_files}'],test_path_globs:['test/*.test.mjs'],host_budget:budget,timeout_ms:15000,output_bytes:8192}}}}),{mode:0o600});
  const allow=ids=>fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({version:1,checks:ids.map(check_id=>({repo:'example-owner/fixture',check_id}))}),{mode:0o600});
  allow(['tests']);
  const selection=submit('host'), selectionClaim=await claimJob(selection);
  await call('apply_patch',{request_id:selection,claim_id:selectionClaim,patch:patch('source.txt')});
  const selectArgs={request_id:selection,claim_id:selectionClaim,check_id:'tests'};
  const invalidSelection=await call('run_check',{...selectArgs,test_files:['test/missing.test.mjs']});
  assert.match(invalidSelection.reason,/check_test_files_unavailable/);
  assert.equal(rows('SELECT count(*) n FROM check_jobs WHERE request_id=?',selection)[0].n,0);
  const selected=await call('run_check',{...selectArgs,test_files:['test/chosen.test.mjs']});
  assert.equal(selected.status,'completed',JSON.stringify(selected));
  assert.equal(selected.exit_code,0,JSON.stringify(selected));
  assert.deepEqual(selected.test_paths,['test/chosen.test.mjs']);
  const selectionDetails=await call('get',{request_id:selection});
  assert.match(selectionDetails.available_check_details.tests,/test_files.*test\/\*\.test\.mjs/);
  assert.match(selectionDetails.check_guidance,/optional test_files/);
  console.log('PASS run_check selects the requested existing test and refuses a missing one');
  await finish(selection,selectionClaim);
  writeCheck('console.log("AUTO_CHECK_RAN")');
  allow(['default','slow']);

  // 1. A patch and no run_check: the bridge runs the check and records the outcome.
  const a=submit('host'),aClaim=await claimJob(a);
  await call('apply_patch',{request_id:a,claim_id:aClaim,patch:patch('hello.txt')});
  await finish(a,aClaim);
  const aEvents=events(a);
  assert.deepEqual(aEvents.map(e=>e.type),['check_started','check_passed'],JSON.stringify(aEvents));
  assert.match(aEvents[1].reason,/check_id=default/);
  assert.equal(rows("SELECT COUNT(*) n FROM check_jobs WHERE request_id=? AND status='completed'",a)[0].n,1);
  assert(reported(a),'the worker report is stored after the automatic check');
  console.log('PASS a patch finished without run_check gets a check_started and check_passed event from the bridge');
  // The asker's wait result says which checks ran on the owner's machine and how they ended; the worker's report cannot.
  const waitForResult=id=>new Promise((resolve,reject)=>{
    const req=http.request({socketPath:path.join(home,'.local/share/dot-bridge/admin.sock'),path:'/wait?id='+encodeURIComponent(id)+'&timeout=1&peek=1',
      method:'GET',headers:{'x-owner-capability':'auto-check-owner'}},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>{try{resolve(JSON.parse(body));}catch(e){reject(e);}});});
    req.on('error',reject);req.end();
  });
  const waited=await waitForResult(a);
  assert.equal(waited.status,'finished',JSON.stringify(waited));
  assert.deepEqual(waited.checks.map(c=>[c.check_id,c.status,c.exit_code,c.timed_out]),[['default','completed',0,false]],JSON.stringify(waited.checks));
  // A typed result keeps the factual exit but does not call a workspace check a verification of the change.
  assert.match(waited.checks_summary,/^Workspace check observations, not candidate verification: default observed exit 0 in \d+\.\d s \(matching recorded diff digest\)\.$/);
  assert.deepEqual(waited.checks.map(c=>[c.phase,c.diff_relation,c.claim_relation]),[['check','delivered','report_claim']]);
  console.log('PASS the wait result identifies the successful check of the delivered diff');

  // 2. The worker already checked this exact diff: no second run.
  const b=submit('host'),bClaim=await claimJob(b);
  await call('apply_patch',{request_id:b,claim_id:bClaim,patch:patch('hello.txt')});
  const ran=await call('run_check',{request_id:b,claim_id:bClaim,check_id:'default'});
  assert.equal(ran.status,'completed',JSON.stringify(ran));
  await finish(b,bClaim);
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?',b)[0].n,1,'one check for one diff');
  console.log('PASS a diff the worker already checked is not checked again');

  // 3. The worker checked an earlier diff and patched more: the new diff is checked.
  const c=submit('host'),cClaim=await claimJob(c);
  await call('apply_patch',{request_id:c,claim_id:cClaim,patch:patch('one.txt')});
  assert.equal((await call('run_check',{request_id:c,claim_id:cClaim,check_id:'default'})).status,'completed');
  await call('apply_patch',{request_id:c,claim_id:cClaim,patch:patch('two.txt')});
  await finish(c,cClaim);
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=? AND status=?',c,'completed')[0].n,2,'the changed diff is checked again');
  const revisedWait=await waitForResult(c);
  assert.deepEqual(revisedWait.checks.map(check=>[check.diff_relation,check.claim_relation]),[
    ['earlier','report_claim'],['delivered','report_claim'],
  ]);
  assert.match(revisedWait.checks_summary,/\(earlier diff\).*\(matching recorded diff digest\)/);
  console.log('PASS the wait result distinguishes the earlier check from the delivered diff check');

  // 4. A failing check is recorded and the report is still stored.
  writeCheck('process.exit(3)');
  const d=submit('host'),dClaim=await claimJob(d);
  await call('apply_patch',{request_id:d,claim_id:dClaim,patch:patch('hello.txt')});
  await finish(d,dClaim);
  assert.deepEqual(events(d).map(e=>e.type),['check_started','check_failed'],JSON.stringify(events(d)));
  assert.match(events(d)[1].reason,/phase=check/);
  assert(reported(d),'a failed check does not block the report');
  console.log('PASS a failing automatic check records check_failed and the report is still stored');

  // 5. No diff, or a job that may not run host checks: nothing runs.
  writeCheck('console.log("AUTO_CHECK_RAN")');
  const e=submit('host'),eClaim=await claimJob(e);
  await finish(e,eClaim);
  const f=submit('worker'),fClaim=await claimJob(f);
  await call('apply_patch',{request_id:f,claim_id:fClaim,patch:patch('hello.txt')});
  await finish(f,fClaim);
  const evidence=id=>{const db=new Store(dbPath);try{return db.get(id).report.workspace_evidence;}finally{db.db.close();}};
  assert.equal(evidence(f).checks.length,0);
  const narrow=submit('host',{scope_paths:['a.txt']}),narrowClaim=await claimJob(narrow);
  await call('apply_patch',{request_id:narrow,claim_id:narrowClaim,patch:patch('a.txt')});
  await finish(narrow,narrowClaim);
  assert.equal(evidence(narrow).checks.length,0);
  assert.deepEqual([e,f,narrow].map(id=>evidence(id).checks_skipped?.at(-1)?.reason?.split(':')[0]),['no_changes','execution_not_host','scope_paths_read_isolation_unavailable']);
  assert.deepEqual(events(narrow).map(e=>e.type),['check_skipped']);
  const scopeDb=new Store(dbPath);
  try {
    const scoped=scopeDb.db.prepare("SELECT reason,scope FROM lifecycle_events WHERE request_id=? AND type='check_skipped'").get(narrow);
    assert.match(scoped.reason,/^check_id=[^;]+;scope_paths_read_isolation_unavailable/);
    assert.equal(scoped.scope,'check-input:'+evidence(narrow).diff_sha256);
  } finally {scopeDb.db.close();}
  console.log('PASS narrow scope and non-host builds store the reason no check ran');
  console.log('PASS no patch and no host execution run no automatic check');

  // A worker's refused attempt is already the evidence that the check did not run.
  const refused=submit('worker'),refusedClaim=await claimJob(refused);
  await call('apply_patch',{request_id:refused,claim_id:refusedClaim,patch:patch('hello.txt')});
  const attempt=await call('run_check',{request_id:refused,claim_id:refusedClaim,check_id:'default'});
  assert.equal(attempt.status,'capability_not_available');
  assert.match(attempt.reason,/execution=worker/);
  await finish(refused,refusedClaim);
  assert.deepEqual(events(refused).map(e=>e.type),['check_skipped']);
  assert.match(events(refused)[0].reason,/^check_id=default;/);
  const reportStore=new Store(dbPath);
  try {
    const report=reportStore.get(refused).report;
    assert.equal(report.workspace_evidence.checks_skipped.length,1);
    const { buildResultText } = await import('../src/acp-bridge.mjs');
    assert.match(buildResultText(reportStore.get(refused),'DONE',null),/^Tests: Dalan has no test result for this change \(host_execution_not_used\)\. The worker listed no test run; .* Run the project's tests when you join this change\.$/m);
  } finally { reportStore.db.close(); }
  console.log('PASS a refused check is counted once and remains in the build result');

  // 5b. A skip caused by an error stores a stable code, never the raw error: a scope violation's JSON body or a path.
  const { checkSkipReason } = await import('../src/workspace.mjs');
  assert.equal(checkSkipReason(new Error(JSON.stringify({error:'scope_violation',message:'outside.txt is outside /home/x/work'}))),'scope_violation');
  assert.equal(checkSkipReason(new Error('ENOENT: no such file or directory, open \'/home/x/work/a\'')),'check_before_finish_error');
  assert.equal(checkSkipReason(new Error('host_check_not_allowlisted: owner allowlist does not permit this pair')),'host_check_not_allowlisted');
  assert.equal(checkSkipReason(new Error('')),'check_before_finish_error');
  const v=submit('host',{scope_paths:['a.txt']}),vClaim=await claimJob(v);
  await call('apply_patch',{request_id:v,claim_id:vClaim,patch:patch('a.txt')});
  const vDir=rows('SELECT path FROM workspaces WHERE request_id=?',v)[0]?.path;
  assert(vDir,'workspace path recorded');
  fs.writeFileSync(path.join(vDir,'outside.txt'),'planted\n');
  const vResult=await finishRaw(v,vClaim);
  assert(vResult.isError,'a scope violation still fails finish');
  assert.equal(events(v)[0]?.reason,'scope_violation',JSON.stringify(events(v)));
  // Release the claim so later sections have a free lane: remove the planted file and finish normally.
  fs.unlinkSync(path.join(vDir,'outside.txt'));
  await finish(v,vClaim);
  console.log('PASS an out-of-scope diff stores scope_violation, not the raw error');

  // 6. A check still running when the bounded finish wait ends does not defer the finish (v3 W5.1, 6fa36f1f).
  // The report is stored once, the check is a typed not run, and the same finish replays the same receipt.
  // Use shorter response and finish budgets for these requests only. The check still completes inside the real sandbox.
  const finishedWhileRunning=(reply,id)=>{
    assert.equal(reply.isError,false,reply.content?.[0]?.text);
    const receipt=JSON.parse(reply.content[0].text);
    assert.equal(receipt.request_id,id);
    assert.equal(receipt.status,'finished',JSON.stringify(receipt));
    assert.equal(receipt.deferred,undefined);
    assert.equal(receipt.reason,undefined);
    assert.equal(typeof receipt.receipt_id,'string');
    const verification=ownerReport(id).delegated_result.verification;
    assert.equal(verification.state,'not_run',JSON.stringify(verification));
    assert.equal(verification.reason,'check_still_running');
    return receipt.receipt_id;
  };
  const checkRunning=id=>rows("SELECT 1 FROM check_jobs WHERE request_id=? AND status='running'",id).length>0;
  const untilCheckEnds=async id=>{for(let i=0;i<400&&checkRunning(id);i++)await new Promise(resolve=>setTimeout(resolve,100));};
  writeCheck('setTimeout(()=>console.log("SLOW_CHECK_DONE"),5000)');
  const g=submit('host'),gClaim=await claimJob(g);
  fs.writeFileSync(retryFixture,g,{mode:0o600});
  await call('apply_patch',{request_id:g,claim_id:gClaim,patch:patch('hello.txt')});
  const gReceipt=finishedWhileRunning(await finishRaw(g,gClaim),g);
  assert(reported(g),'the report is stored while the check runs');
  fs.unlinkSync(retryFixture);
  await untilCheckEnds(g);
  const gReplay=await finish(g,gClaim);
  assert.equal(gReplay.receipt_id,gReceipt,'the same finish replays the first receipt');
  assert.equal(rows('SELECT COUNT(*) n FROM reports WHERE request_id=?',g)[0].n,1);
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?',g)[0].n,1,'the replay starts no second check');
  assert.equal(ownerReport(g).delegated_result.verification.reason,'check_still_running','the check ending later changes no report');
  console.log('PASS a check still running at finish is a typed not run, and the same finish replays one receipt');

  // 7. A check job that failed to complete does not stand in for a check of that diff.
  writeCheck('console.log("AUTO_CHECK_RAN")');
  const h=submit('host'),hClaim=await claimJob(h);
  await call('apply_patch',{request_id:h,claim_id:hClaim,patch:patch('hello.txt')});
  assert.equal((await call('run_check',{request_id:h,claim_id:hClaim,check_id:'default'})).status,'completed');
  const db=new Store(dbPath);try{db.db.prepare("UPDATE check_jobs SET status='failed' WHERE request_id=?").run(h);}finally{db.db.close();}
  await finish(h,hClaim);
  assert.equal(rows("SELECT COUNT(*) n FROM check_jobs WHERE request_id=? AND status='completed'",h)[0].n,1,'the bridge ran its own check');
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?',h)[0].n,2);
  console.log('PASS a failed check job does not count as a check of that diff');

  // 8. The worker started a different check and finishes while it runs: finish waits for it. Its completed run covers the diff.
  writeCheck('console.log("AUTO_CHECK_RAN")');
  const k=submit('host'),kClaim=await claimJob(k);
  await call('apply_patch',{request_id:k,claim_id:kClaim,patch:patch('hello.txt')});
  const slow=call('run_check',{request_id:k,claim_id:kClaim,check_id:'slow'});
  for(let i=0;i<100&&!events(k).length;i++)await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(events(k).length,1,'the slow check is running');
  await finish(k,kClaim);
  assert(reported(k),'finish waited for the worker\'s own check and stored the report');
  await slow;
  assert.deepEqual(events(k).map(e=>e.type),['check_started','check_passed'],JSON.stringify(events(k)));
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?',k)[0].n,1,'a completed check of any id covers the exact diff');
  console.log('PASS finish waits for a check the worker started under another id, and that check covers the diff');

  // 9. The worker's own check is running and there is nothing for the bridge to check (no patch): finish still waits for it.
  const m=submit('host'),mClaim=await claimJob(m);
  const slow2=call('run_check',{request_id:m,claim_id:mClaim,check_id:'slow'});
  for(let i=0;i<100&&!events(m).length;i++)await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(events(m).length,1,'the slow check is running on an empty diff');
  await finish(m,mClaim);
  assert(reported(m),'finish waited for the worker\'s own check even with no patch');
  await slow2;
  console.log('PASS finish waits for the worker\'s own check even when there is no patch to check');

  // 10. A worker check that ended in the install phase shows no test result and does not cover the diff.
  const n=submit('host'),nClaim=await claimJob(n);
  await call('apply_patch',{request_id:n,claim_id:nClaim,patch:patch('hello.txt')});
  assert.equal((await call('run_check',{request_id:n,claim_id:nClaim,check_id:'default'})).status,'completed');
  const db2=new Store(dbPath);try{db2.db.prepare("UPDATE check_runs SET phase='install' WHERE request_id=?").run(n);}finally{db2.db.close();}
  await finish(n,nClaim);
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?',n)[0].n,2,'the bridge ran its own check after an install-only worker check');
  console.log('PASS a worker check that ended in the install phase does not cover the diff');
  // 11. A cleanup exception after recording the check must not strand finish.
  const cleanup=submit('host'),cleanupClaim=await claimJob(cleanup);
  await call('apply_patch',{request_id:cleanup,claim_id:cleanupClaim,patch:patch('cleanup.txt')});
  fs.writeFileSync(cleanupFault,'armed');
  await finish(cleanup,cleanupClaim);
  assert.equal(fs.readFileSync(cleanupMarker,'utf8'),'synthetic cleanup failure');
  assert(reported(cleanup),'finish stores one report despite scratch cleanup failure');
  assert.deepEqual(events(cleanup).map(e=>e.type),['check_started','check_passed']);
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?',cleanup)[0].n,1);
  console.log('PASS scratch cleanup failure after recording the check does not strand finish');

  // 12. A late failing automatic check does not change the stored result; the replay does not restart it.
  writeCheck('setTimeout(()=>process.exit(3),5000)');
  const late=submit('host'),lateClaim=await claimJob(late);
  fs.writeFileSync(retryFixture,late,{mode:0o600});
  await call('apply_patch',{request_id:late,claim_id:lateClaim,patch:patch('late.txt')});
  const lateReceipt=finishedWhileRunning(await finishRaw(late,lateClaim),late);
  fs.unlinkSync(retryFixture);
  await untilCheckEnds(late);
  assert.equal((await finish(late,lateClaim)).receipt_id,lateReceipt);
  assert.equal(rows('SELECT COUNT(*) n FROM reports WHERE request_id=?',late)[0].n,1);
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?',late)[0].n,1);
  const lateVerification=ownerReport(late).delegated_result.verification;
  assert.equal(lateVerification.state,'not_run','a check that fails after intake is never a failed result');
  assert.equal(lateVerification.reason,'check_still_running');
  console.log('PASS a check that fails after finish changes no stored result and is not started again');

  // 13. A registered default outside the host allowlist is skipped, not started.
  writeCheck('console.log("DEFAULT_MUST_NOT_START")');
  fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({version:1,checks:[{repo:'example-owner/fixture',check_id:'slow'}]}),{mode:0o600});
  const denied=submit('host'),deniedClaim=await claimJob(denied);
  await call('apply_patch',{request_id:denied,claim_id:deniedClaim,patch:patch('hello.txt')});
  await finish(denied,deniedClaim);
  const deniedEvents=events(denied);
  assert.deepEqual(deniedEvents.map(e=>e.type),['check_skipped'],JSON.stringify(deniedEvents));
  assert.match(deniedEvents[0].reason,/host_check_not_allowlisted/);
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?',denied)[0].n,0);
  assert(reported(denied),'a policy-skipped default check does not prevent storing the worker report');
  console.log('PASS a registered default outside the host allowlist is skipped without starting a check job');

  // 14. A worker that only uploads its change as a file gets it applied and checked, and the stored patch carries it.
  writeCheck('console.log("AUTO_CHECK_RAN")');
  fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({version:1,checks:[{repo:'example-owner/fixture',check_id:'default'},{repo:'example-owner/fixture',check_id:'tests'}]}),{mode:0o600});
  const { createHash } = await import('node:crypto');
  const upload=async(id,claim,name,text)=>{
    const bytes=Buffer.from(text);
    await call('artifact_chunk',{request_id:id,claim_id:claim,artifact_id:name,offset:0,data_base64:bytes.toString('base64'),final:true,sha256:createHash('sha256').update(bytes).digest('hex')});
  };
  const up=submit('host'),upClaim=await claimJob(up);
  await upload(up,upClaim,'art_uploaded_change_01',patch('uploaded.txt'));
  await call('finish',{request_id:up,claim_id:upClaim,outcome:'completed',summary:'done',result:'Patch uploaded.',artifact_ids:['art_uploaded_change_01']});
  assert.deepEqual(events(up).map(e=>e.type),['check_started','check_passed'],JSON.stringify(events(up)));
  const upEvidence=JSON.parse(rows('SELECT workspace_evidence FROM reports WHERE request_id=?',up)[0].workspace_evidence);
  assert(upEvidence.patch_artifact,'the adopted upload becomes the stored patch: '+JSON.stringify(upEvidence).slice(0,300));
  assert(rows("SELECT 1 FROM progress WHERE request_id=? AND note LIKE '[bridge] applied the uploaded patch%'",up).length===1);
  console.log('PASS an uploaded patch is applied before the automatic check and kept as the stored patch');

  // 14 (series). The same for commits sent as one `git format-patch` file: they become one stored patch, and no note says that none came.
  const sent=path.join(home,'series'); git('worktree','add','-q','--detach',sent,base);
  const inSent=(...args)=>{const r=spawnSync('git',['-C',sent,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout;};
  for(const text of ['one\n','one\ntwo\n']) {fs.writeFileSync(path.join(sent,'series.txt'),text);inSent('add','.');inSent('commit','-qm','step '+text.length);}
  const mails=inSent('format-patch','--stdout',base); git('worktree','remove','--force',sent);
  const seriesJob=submit('host'),seriesClaim=await claimJob(seriesJob);
  await upload(seriesJob,seriesClaim,'art_uploaded_series_01',mails);
  await call('finish',{request_id:seriesJob,claim_id:seriesClaim,outcome:'completed',summary:'done',result:'Two commits in one file.',artifact_ids:['art_uploaded_series_01']});
  const seriesEvidence=JSON.parse(rows('SELECT workspace_evidence FROM reports WHERE request_id=?',seriesJob)[0].workspace_evidence);
  assert(seriesEvidence.patch_artifact?.size>0,'the series becomes the stored patch: '+JSON.stringify(seriesEvidence).slice(0,300));
  assert.match(seriesEvidence.diff_preview,/\+one\n\+two/);
  assert.equal(seriesEvidence.implementation_completion_warning,undefined);
  console.log('PASS commits sent as one format-patch file become the stored patch');

  // 14a. An uploaded patch that does not apply refuses a completed finish, so no report claims a change no check saw;
  // the reason is a progress note, and the worker can still finish blocked.
  const callRaw=async(name,args)=>{
    const response=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${auth}`},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    return (await response.json()).result;
  };
  const bad=submit('host'),badClaim=await claimJob(bad);
  await upload(bad,badClaim,'art_uploaded_change_02','diff --git a/missing.txt b/missing.txt\n--- a/missing.txt\n+++ b/missing.txt\n@@ -1 +1 @@\n-before\n+after\n');
  const notAdopted=await callRaw('finish',{request_id:bad,claim_id:badClaim,outcome:'completed',summary:'done',result:'Complete unified patch attached as art_uploaded_change_02.',artifact_ids:['art_uploaded_change_02']});
  assert.equal(notAdopted.isError,true,'a completed finish whose uploaded patch does not apply is refused: '+JSON.stringify(notAdopted).slice(0,400));
  assert.match(notAdopted.content[0].text,/uploaded_patch_not_adopted/);
  assert.equal(rows('SELECT 1 FROM reports WHERE request_id=?',bad).length,0,'no report is stored for the refused finish');
  assert.equal(rows('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?',bad)[0].n,0,'no check runs on the untouched base');
  assert.equal(rows("SELECT 1 FROM progress WHERE request_id=? AND note LIKE '[bridge] did not apply the uploaded patch art_uploaded_change_02%'",bad).length,1);
  await call('finish',{request_id:bad,claim_id:badClaim,outcome:'blocked',summary:'reason: patch_does_not_apply, the uploaded patch does not apply to the base',result:'The uploaded patch does not apply.',artifact_ids:['art_uploaded_change_02']});
  assert.equal(rows('SELECT outcome FROM reports WHERE request_id=?',bad)[0]?.outcome,'blocked');
  console.log('PASS an uploaded patch that does not apply refuses a completed finish with a progress note; blocked still stores');

  // 14a (again). A finish that fails behind the uploaded change, or that is turned back, leaves the folder as it was: the same change
  // can come again, and the note about it is there once.
  const twice=submit('host'),twiceClaim=await claimJob(twice);
  await upload(twice,twiceClaim,'art_uploaded_change_03',patch('twice.txt'));
  const handIn={request_id:twice,claim_id:twiceClaim,summary:'done',result:'Patch uploaded.',artifact_ids:['art_uploaded_change_03']};
  const folder=rows('SELECT path FROM workspaces WHERE request_id=?',twice)[0]?.path??path.join(home,'work/worktrees',twice);
  fs.writeFileSync(fullDisk,'');
  const failedLate=await callRaw('finish',{...handIn,outcome:'completed'});
  assert.equal(failedLate.isError,true,JSON.stringify(failedLate).slice(0,400));
  assert(rows("SELECT 1 FROM progress WHERE request_id=? AND note LIKE '[bridge] applied%'",twice).length===1,'the finish failed behind the adoption: '+failedLate.content[0].text);
  assert.equal(fs.existsSync(path.join(folder,'twice.txt')),false,'the change is out again');
  const turnedBack=await call('finish',{...handIn,outcome:'blocked',summary:'reason: tests_not_runnable, the typecheck did not run here'});
  assert.equal(turnedBack.deferred,true,JSON.stringify(turnedBack));
  assert.equal(fs.existsSync(path.join(folder,'twice.txt')),false,'also after a finish that is turned back');
  await call('finish',{...handIn,outcome:'completed'});
  assert(JSON.parse(rows('SELECT workspace_evidence FROM reports WHERE request_id=?',twice)[0].workspace_evidence).patch_artifact?.size>0);
  assert.equal(rows("SELECT 1 FROM progress WHERE request_id=? AND note LIKE '[bridge] applied%'",twice).length,1);
  console.log('PASS a finish with an uploaded patch that failed late can come again as it was');

  // 14b. A sealed patch finished blocked for a caveat is turned back once; the completed finish then stores the patch.
  const sp=submit('host'),spClaim=await claimJob(sp);
  await call('apply_patch',{request_id:sp,claim_id:spClaim,patch:patch('caveat.txt')});
  const turned=await call('finish',{request_id:sp,claim_id:spClaim,outcome:'blocked',summary:'reason: tests_not_runnable, the typecheck did not run here',result:'Patch sealed; typecheck not run.'});
  assert.equal(turned.deferred,true,JSON.stringify(turned));
  assert.equal(turned.reason,'sealed_patch_is_completed');
  assert.equal(rows('SELECT 1 FROM reports WHERE request_id=?',sp).length,0);
  // A tested patch is retained as one exact sealed artifact for recovery (row r091-g11-failed-with-good-patch); the turned-back
  // finish still stores no report, leaves the job claimed and names no result artifact.
  const retainedPatches=rows("SELECT id,sealed,size,sha256 FROM artifacts WHERE request_id=? AND kind='patch'",sp);
  assert.equal(retainedPatches.length,1,'the turned-back finish retains exactly the one checked patch: '+JSON.stringify(retainedPatches));
  assert.equal(retainedPatches[0].sealed,1);
  assert.equal(retainedPatches[0].sha256,rows("SELECT diff_sha256 FROM check_jobs WHERE request_id=? AND status='completed'",sp)[0]?.diff_sha256,'the retained patch is byte-identical to the diff the check observed');
  assert.equal(rows("SELECT status FROM assignments WHERE request_id=?",sp)[0]?.status,'claimed','the turned-back finish leaves the job claimed');
  await call('finish',{request_id:sp,claim_id:spClaim,outcome:'completed',summary:'Patch sealed; typecheck not run',result:'Patch sealed.\nNot run: typecheck.'});
  const spReport=rows('SELECT outcome,workspace_evidence FROM reports WHERE request_id=?',sp)[0];
  assert.equal(spReport.outcome,'completed');
  const stored=JSON.parse(spReport.workspace_evidence).patch_artifact;
  assert(stored?.size>0,'the completed report keeps the sealed patch');
  assert.equal(stored.sha256,retainedPatches[0].sha256,'the stored patch is byte-identical to the one the check observed');
  console.log('PASS a sealed patch finished blocked for a caveat is turned back once and then stored as completed');

  // Owner selection and the real check receipt, not a worker's narrative, are
  // what the requester gets for passing and failing changed-test fixtures.
  fs.writeFileSync(path.join(config,'checks.json'),JSON.stringify({'example-owner/fixture':{checks:{
    default:{argv:['/runtime/node','-e','throw Error("unexpected default check")'],host_budget:budget,timeout_ms:15000,output_bytes:8192},
    tests:{argv:['/runtime/node','--test','{test_files}'],test_path_globs:['test/*.test.mjs'],host_budget:budget,timeout_ms:15000,output_bytes:8192}
  }}}),{mode:0o600});
  allow(['default','tests']);
  for(const pass of [true,false]) {
    const changed=submit('host'), claim_id=await claimJob(changed), filename='test/changed.test.mjs';
    const testPatch=`diff --git a/${filename} b/${filename}\nnew file mode 100644\n--- /dev/null\n+++ b/${filename}\n@@ -0,0 +1,2 @@\n+import test from 'node:test';\n+test('selected changed test',()=>{${pass?'':'throw Error("intentionally red fixture")'}});\n`;
    await call('apply_patch',{request_id:changed,claim_id,patch:testPatch});
    const report='The usable implementation is returned unchanged.';
    await call('finish',{request_id:changed,claim_id,outcome:'completed',summary:'Implementation ready',result:report});
    const waited=await waitForResult(changed);
    assert.equal(waited.report_result,report);
    assert.deepEqual(events(changed).map(e=>e.type),['check_started',pass?'check_passed':'check_failed'],JSON.stringify(events(changed)));
    assert.match(events(changed).at(-1).reason,/check_id=tests/);
    const check=ownerReport(changed).workspace_evidence.checks.at(-1);
    assert.deepEqual(check.evidence.test_paths,[filename]);
    assert.equal(check.evidence.input_phase,'check');
    assert.match(check.evidence.host_budget.dependencies.lock_sha256,/^[a-f0-9]{64}$/);
    assert.match(waited.test_summary,pass?/^Tests: .*1 passed, 0 failed/:/^Tests: .*0 passed, 1 failed/);
    assert.match(waited.test_summary,/prepared from the base lockfile/);
    assert.ok(waited.test_summary.includes(check.output_artifact_id));
    assert.equal(waited.test_summary.includes('\n'),false);
  }
  // No allowed test request is not a blocked outcome and still returns the implementation.
  const unrun=await waitForResult(f);
  assert.equal(unrun.report_result,'done');
  assert.equal(ownerReport(f).outcome,'completed');
  assert.match(unrun.test_summary,/^Tests: Dalan has no test result for this change \(host_execution_not_used\)\. /);

  // 15. A blocked report with a change also gets its tests run, and the check chosen is the test-file check that matches the change.
  fs.writeFileSync(path.join(config,'checks.json'),JSON.stringify({'example-owner/fixture':{checks:{
    default:{argv:['/runtime/node','-e','console.log("DEFAULT_RAN")'],host_budget:budget,timeout_ms:15000,output_bytes:8192},
    tests:{argv:['/runtime/node','--test','{test_files}'],test_path_globs:['test/*.test.mjs'],host_budget:budget,timeout_ms:15000,output_bytes:8192}}}}),{mode:0o600});
  // 15a. A test-file check that cannot run this change (too many matching test files to select) falls back to the default check.
  const many=Array.from({length:17},(_,i)=>`diff --git a/test/many${i}.test.mjs b/test/many${i}.test.mjs\nnew file mode 100644\n--- /dev/null\n+++ b/test/many${i}.test.mjs\n@@ -0,0 +1,2 @@\n+import test from 'node:test';\n+test('m${i}', () => {});\n`).join('');
  const fb=submit('host'),fbClaim=await claimJob(fb);
  await call('apply_patch',{request_id:fb,claim_id:fbClaim,patch:many});
  await call('finish',{request_id:fb,claim_id:fbClaim,outcome:'completed',summary:'done',result:'seventeen tests added'});
  const fbEvents=events(fb);
  assert(fbEvents.some(e=>e.type==='check_passed'&&/check_id=default/.test(e.reason)),JSON.stringify(fbEvents));
  console.log('PASS a test-file check that cannot select the change falls back to the default check');

  const testPatch=`diff --git a/test/own.test.mjs b/test/own.test.mjs\nnew file mode 100644\n--- /dev/null\n+++ b/test/own.test.mjs\n@@ -0,0 +1,2 @@\n+import test from 'node:test';\n+test('own', () => {});\n`;
  const tf=submit('host'),tfClaim=await claimJob(tf);
  await call('apply_patch',{request_id:tf,claim_id:tfClaim,patch:testPatch});
  await call('finish',{request_id:tf,claim_id:tfClaim,outcome:'blocked',summary:'reason: tests_unrunnable could not run tests here',result:'patch applied; tests not run by the worker'});
  const tfEvents=events(tf);
  assert.deepEqual(tfEvents.map(e=>e.type),['check_started','check_passed'],JSON.stringify(tfEvents));
  assert.match(tfEvents[1].reason,/check_id=tests/);
  console.log('PASS a blocked report with a change runs the test-file check that matches the change');

} finally {
  await stopChild(service);
  await new Promise(resolve => jwks.close(resolve));
  const thaw=dir=>{const stat=fs.lstatSync(dir);if(!stat.isDirectory()||stat.isSymbolicLink())return;fs.chmodSync(dir,0o700);for(const name of fs.readdirSync(dir))thaw(path.join(dir,name));};
  thaw(home);
  fs.rmSync(home, { recursive: true, force: true });
}
