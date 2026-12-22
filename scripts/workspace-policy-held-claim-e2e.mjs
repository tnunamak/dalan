#!/usr/bin/env node
import assert from 'node:assert/strict';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign, randomUUID, createHash } from 'node:crypto';
import http from 'node:http';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { seedPinnedFixtureMirror } from '../src/test-support/pinned-fixture-mirror.mjs';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-workspace-policy-'));
const config=path.join(home,'.config/dot-bridge'),repo=path.join(home,'repo'),dbFile=path.join(home,'.local/share/dot-bridge/bridge.db');
let port;
let issuer;
const aud='https://dot-bridge.example.test';
fs.mkdirSync(config,{recursive:true});fs.mkdirSync(repo,{recursive:true});
const git=(...args)=>{const result=spawnSync('git',args,{cwd:repo,encoding:'utf8'});assert.equal(result.status,0,result.stderr);return result.stdout.trim();};
git('init','-q');git('config','user.email','test@example.com');git('config','user.name','Test');fs.writeFileSync(path.join(repo,'hello.txt'),'workspace fixture\n');git('add','.');git('commit','-qm','base');const base=git('rev-parse','HEAD');
seedPinnedFixtureMirror(repo,path.join(home,'work'),'dot','example-owner/fixture');
const workersFile=path.join(config,'workers.json');
// unmediated_effects:false makes an expired claim releasable by the fence, so its expiry ends it (v3 Amendment 6).
const writeWorkers=workspaceAllowed=>fs.writeFileSync(workersFile,JSON.stringify({workers:{dot:{connections:[{issuer,subject:'dot',client_id:'test-client'}],repos:['example-owner/fixture'],workspaceAllowed,unmediated_effects:false}}}),{mode:0o600});
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048}),jwk={...publicKey.export({format:'jwk'}),kid:'test',use:'sig'};
const jwks=http.createServer((_req,res)=>res.end(JSON.stringify({keys:[jwk]})));await new Promise(resolve=>jwks.listen(0,'127.0.0.1',resolve));
const jwksPort=jwks.address().port;issuer=`http://127.0.0.1:${jwksPort}/realm`;
writeWorkers(true);
fs.writeFileSync(path.join(config,'oauth.env'),`OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${aud}\nOAUTH_JWKS_URI=http://127.0.0.1:${jwksPort}/jwks\nOAUTH_ALLOWED_SUBJECTS=dot\n`,{mode:0o600});
const env={...process.env,HOME:home,DOT_BRIDGE_PORT:'0',DOT_BRIDGE_AUTH_MODE:'oauth',DOT_BRIDGE_TEST_OAUTH:'1',DOT_BRIDGE_ENABLE_WORKSPACE:'1',DOT_BRIDGE_WORKSPACE_ROOT:path.join(home,'work'),DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE:repo};
const cwd=path.resolve(new URL('..',import.meta.url).pathname),fetch=fetchForPublicHost('dot-bridge.example.test');
// This test owns claim expiry and abandonment. Remove the maintenance timer so its
// sweep cannot revoke the deliberately expired grant before finish checks it.
const withoutMaintenance = 'data:text/javascript,' + encodeURIComponent(`
  const interval = globalThis.setInterval;
  globalThis.setInterval = (callback, ...args) => {
    const timer = interval(callback, ...args);
    if (callback.name === 'maintain') clearInterval(timer);
    return timer;
  };
`);
let service,ready=false;
function launch(enableWorkspace){ready=false;let output='';service=spawn(process.execPath,['--import',withoutMaintenance,'src/server.mjs'],{cwd,env:{...env,DOT_BRIDGE_ENABLE_WORKSPACE:enableWorkspace?'1':'0'},stdio:['ignore','pipe','pipe']});service.stdout.on('data',chunk=>{output+=String(chunk);const actual=portFromListeningBanner(output);if(actual){port=actual;ready=true;}});service.stderr.on('data',chunk=>process.stderr.write(chunk));return service;}
async function waitReady(){for(let i=0;i<1200&&!ready;i++){if(service.exitCode!==null)throw new Error(`server exited ${service.exitCode}`);await new Promise(resolve=>setTimeout(resolve,50));}assert.ok(ready,'server ready');}
function token(){const header=Buffer.from(JSON.stringify({alg:'RS256',kid:'test'})).toString('base64url'),payload=Buffer.from(JSON.stringify({iss:issuer,aud,exp:Math.floor(Date.now()/1000)+300,sub:'dot',client_id:'test-client',scope:'dot-bridge.read dot-bridge.work'})).toString('base64url'),input=`${header}.${payload}`;return `${input}.${sign('RSA-SHA256',Buffer.from(input),privateKey).toString('base64url')}`;}
const auth=token();
async function rawTool(name,args){const secret=fs.readFileSync(path.join(config,'env'),'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];const response=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${auth}`},body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}})});const body=await response.json();if(!body.result)throw new Error(`MCP HTTP ${response.status}: ${JSON.stringify(body)}`);return body.result;}
async function tool(name,args){const result=await rawTool(name,args);if(result.isError)throw new Error(result.content?.[0]?.text??'tool failed');return JSON.parse(result.content[0].text);}
const {Store}=await import('../src/store.mjs');
const receipts=path.join(home,'.local/share/dot-bridge/receipts'),ownerToken=randomUUID();
function submit(execution_scope,inputs=[],fields={}){const request_id=`req_${randomUUID()}`,assignment={schema_version:1,request_id,brief:'workspace policy fixture',inputs,expected_output:'report',execution_scope,...fields},store=new Store(dbFile);store.submit(assignment,'thread','env',ownerToken);store.settlement.drain();store.db.close();fs.mkdirSync(receipts,{recursive:true});fs.writeFileSync(path.join(receipts,`${createHash('sha256').update(request_id).digest('hex')}.json`),JSON.stringify({request_id,token:ownerToken,body:JSON.stringify(assignment),thread:'thread'}),{mode:0o600});return request_id;}
function withStore(fn){const store=new Store(dbFile);try{return fn(store);}finally{store.db.close();}}
function activeClaims(request_id){return withStore(store=>store.db.prepare("SELECT count(*) n FROM claims WHERE request_id=? AND state='active'").get(request_id).n);}
function stateOf(request_id){return withStore(store=>({
  report:store.db.prepare('SELECT workspace_evidence FROM reports WHERE request_id=?').get(request_id)??null,
  lateEvidence:store.db.prepare('SELECT count(*) n FROM late_evidence WHERE request_id=?').get(request_id).n,
  workspaces:store.db.prepare('SELECT count(*) n FROM workspaces WHERE request_id=?').get(request_id).n,
  checkRuns:store.db.prepare('SELECT count(*) n FROM check_runs WHERE request_id=?').get(request_id).n,
  artifacts:store.db.prepare('SELECT count(*) n FROM artifacts WHERE request_id=?').get(request_id).n,
}));}
function writeOtherWorker(){fs.writeFileSync(workersFile,JSON.stringify({workers:{other:{connections:[{issuer,subject:'other',client_id:randomUUID()}],repos:[]}}}),{mode:0o600});}
async function stop(){if(service&&service.exitCode===null&&service.signalCode===null){const exited=new Promise(resolve=>service.once('exit',resolve));service.kill('SIGTERM');await exited;}}
try {
  launch(true);await waitReady();
  const implementation=submit('implementation',[{github_repo:'example-owner/fixture',base_sha:base}]);
  const claim=await tool('claim',{request_id:implementation,claimant:'allowed'});
  const files=await tool('list_files',{request_id:implementation,claim_id:claim.claim_id});assert.ok(files.files.includes('hello.txt'),'workspaceAllowed=true grants workspace access');
  writeWorkers(false);const denied=await rawTool('list_files',{request_id:implementation,claim_id:claim.claim_id});assert.equal(denied.isError,true);assert.match(denied.content[0].text,/capability_not_enabled/,'workspaceAllowed=false denies workspace access');await tool('finish',{request_id:implementation,claim_id:claim.claim_id,outcome:'completed',summary:'done',result:'done'});

  // A held implementation claim with no workspace grant or workspace effects
  // needs only its stored claim authority to file a plain report.
  writeWorkers(false);const plainImplementation=submit('implementation'),plainImplementationClaim=await tool('claim',{request_id:plainImplementation,claimant:'plain-implementation'});
  assert.equal(withStore(store=>store.db.prepare('SELECT count(*) n FROM workspaces WHERE request_id=?').get(plainImplementation).n),0,'plain finish fixture has no workspace');
  const noWorkspace=await rawTool('list_files',{request_id:plainImplementation,claim_id:plainImplementationClaim.claim_id});assert.equal(noWorkspace.isError,true,'ungranted claim cannot create workspace state');
  fs.writeFileSync(workersFile,'{ invalid json',{mode:0o600});
  const foreignFinish=await rawTool('finish',{request_id:plainImplementation,claim_id:randomUUID(),outcome:'completed',summary:'foreign',result:'must be refused'});
  assert.equal(foreignFinish.isError,true,'a foreign claim cannot use the broken-policy finish fallback');assert.match(foreignFinish.content[0].text,/invalid claim|enrollment could not be verified/);
  const artifactFinish=await rawTool('finish',{request_id:plainImplementation,claim_id:plainImplementationClaim.claim_id,outcome:'completed',summary:'artifact',result:'must validate',artifact_ids:[`art_${randomUUID()}`]});
  assert.equal(artifactFinish.isError,true,'an explicit artifact request is refused while the roster cannot be read');assert.match(artifactFinish.content[0].text,/enrollment could not be verified/);
  assert.equal(stateOf(plainImplementation).report,null,'foreign and artifact finish attempts did not persist a report');
  // r091-v3-w6-revoked-worker: a roster that cannot be read leaves enrollment unverifiable, and no claim effect is authorized until it can.
  const plainFinish=await rawTool('finish',{request_id:plainImplementation,claim_id:plainImplementationClaim.claim_id,outcome:'completed',summary:'done without workspace',result:'done'});
  assert.equal(plainFinish.isError,true,'a plain finish is refused while the worker roster cannot be read');assert.match(plainFinish.content[0].text,/enrollment could not be verified/);
  assert.equal(stateOf(plainImplementation).report,null,'the refused plain finish committed no report');
  assert.equal(activeClaims(plainImplementation),1,'the refused finish leaves the claim active');
  writeWorkers(false);
  const plainRetry=await rawTool('finish',{request_id:plainImplementation,claim_id:plainImplementationClaim.claim_id,outcome:'completed',summary:'done without workspace',result:'done'});
  assert.equal(plainRetry.isError,false,'the same plain finish succeeds once the roster can be read again');
  assert.ok(stateOf(plainImplementation).report,'plain report committed after the roster is readable');
  writeWorkers(false);const bogusArtifact=submit('implementation'),bogusArtifactClaim=await tool('claim',{request_id:bogusArtifact,claimant:'bogus-artifact'});
  const bogusFinish=await rawTool('finish',{request_id:bogusArtifact,claim_id:bogusArtifactClaim.claim_id,outcome:'completed',summary:'artifact',result:'must validate',artifact_ids:[`art_${randomUUID()}`]});
  assert.equal(bogusFinish.isError,true,'with a readable roster an unknown artifact request is still refused');assert.equal(stateOf(bogusArtifact).report,null);
  withStore(store=>{store.abandon(bogusArtifact,{actor:'operator',reason:'fixture released after artifact refusal'});store.cancel(bogusArtifact,'fixture cleanup after artifact refusal');});

  // Removing the held worker from a valid profile ends its old claim's effects: no report is committed after the removal.
  writeWorkers(false);const removedImplementation=submit('implementation'),removedImplementationClaim=await tool('claim',{request_id:removedImplementation,claimant:'removed-implementation'});
  writeOtherWorker();const removedFinish=await rawTool('finish',{request_id:removedImplementation,claim_id:removedImplementationClaim.claim_id,outcome:'completed',summary:'worker removed',result:'done'});
  assert.equal(removedFinish.isError,true,'a claim of a worker removed from the profile cannot finish');
  assert.equal(stateOf(removedImplementation).report,null,'no report is committed for a removed worker');
  withStore(store=>{store.abandon(removedImplementation,{actor:'operator',reason:'fixture released after removed-worker refusal'});store.cancel(removedImplementation,'fixture cleanup after removed-worker refusal');});
  writeWorkers(false);

  // A missing profile leaves enrollment unverifiable: the plain finish is refused, then succeeds when the profile is back.
  writeWorkers(false);const missingProfile=submit('implementation'),missingProfileClaim=await tool('claim',{request_id:missingProfile,claimant:'missing-profile'});
  fs.rmSync(workersFile);const missingFinish=await rawTool('finish',{request_id:missingProfile,claim_id:missingProfileClaim.claim_id,outcome:'completed',summary:'profile missing',result:'done'});
  assert.equal(missingFinish.isError,true,'plain finish is refused while the worker profile is missing');assert.match(missingFinish.content[0].text,/enrollment could not be verified/);assert.equal(stateOf(missingProfile).report,null);
  writeWorkers(false);
  const missingRetry=await rawTool('finish',{request_id:missingProfile,claim_id:missingProfileClaim.claim_id,outcome:'completed',summary:'profile restored',result:'done'});
  assert.equal(missingRetry.isError,false,'plain finish succeeds once the profile is restored');assert.ok(stateOf(missingProfile).report);

  // Declared output paths remain required workspace evidence when the policy read fails.
  writeWorkers(false);const outputAssignment=submit('implementation',[{github_repo:'example-owner/fixture',base_sha:base}],{output_paths:['result.txt']});
  const outputClaim=await tool('claim',{request_id:outputAssignment,claimant:'output-path'});fs.writeFileSync(workersFile,'{ invalid json',{mode:0o600});
  const outputFinish=await rawTool('finish',{request_id:outputAssignment,claim_id:outputClaim.claim_id,outcome:'completed',summary:'output path',result:'must not bypass'});
  assert.equal(outputFinish.isError,true,'output_paths cannot use the broken-policy fallback');assert.match(outputFinish.content[0].text,/enrollment could not be verified/);
  assert.equal(stateOf(outputAssignment).report,null,'output-path finish refusal did not persist a report');
  withStore(store=>store.abandon(outputAssignment,{actor:'operator',reason:'fixture released after required-evidence refusal'}));
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; cancel the requeued fixture so it is not an older queued job.
  withStore(store=>store.cancel(outputAssignment,'fixture cleanup after required-evidence refusal'));

  // Workspace and check evidence remain intact while policy is unavailable, then are captured after it is restored.
  writeWorkers(true);const evidenceRequest=submit('implementation',[{github_repo:'example-owner/fixture',base_sha:base}]);
  const evidenceClaim=await tool('claim',{request_id:evidenceRequest,claimant:'evidence'});
  await tool('list_files',{request_id:evidenceRequest,claim_id:evidenceClaim.claim_id});
  const checkRunId=`check_${randomUUID()}`,checkNow=new Date().toISOString(),checkOutput='fixture check output';
  withStore(store=>{
    // No runner was started for this completed fixture check; its stop is already known.
    store.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,finished_at,output_preview,stop_verified) VALUES(?,?,?,?,?,'completed',?,?,?,1)")
      .run(checkRunId,evidenceRequest,evidenceClaim.claim_id,'fixture-check','fixture-diff',checkNow,checkNow,checkOutput);
    store.db.prepare('INSERT INTO check_runs(id,request_id,claim_id,check_id,exit_code,timed_out,output_artifact_id,output_sha256,duration_ms,created_at,diff_sha256,phase,evidence) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(checkRunId,evidenceRequest,evidenceClaim.claim_id,'fixture-check',0,0,'',createHash('sha256').update(checkOutput).digest('hex'),1,checkNow,'fixture-diff','check',JSON.stringify({skipped_segments:0,skipped_segment_names:[],phase:'check',trust:'bridge_verified'}));
  });
  const beforeBrokenFinish=stateOf(evidenceRequest);fs.writeFileSync(workersFile,'{ invalid json',{mode:0o600});
  const evidenceFinish=await rawTool('finish',{request_id:evidenceRequest,claim_id:evidenceClaim.claim_id,outcome:'completed',summary:'evidence',result:'must capture'});
  assert.equal(evidenceFinish.isError,true,'existing workspace/check evidence requires a readable workspace policy');assert.match(evidenceFinish.content[0].text,/enrollment could not be verified/);
  const afterBrokenFinish=stateOf(evidenceRequest);assert.equal(afterBrokenFinish.report,null);assert.equal(afterBrokenFinish.workspaces,beforeBrokenFinish.workspaces);assert.equal(afterBrokenFinish.checkRuns,beforeBrokenFinish.checkRuns);assert.equal(afterBrokenFinish.artifacts,beforeBrokenFinish.artifacts);
  writeWorkers(true);await tool('finish',{request_id:evidenceRequest,claim_id:evidenceClaim.claim_id,outcome:'completed',summary:'evidence restored',result:'captured'});
  const evidence=JSON.parse(stateOf(evidenceRequest).report.workspace_evidence);
  assert.ok(evidence.patch_artifact?.artifact_id,'restored policy captured the existing workspace snapshot');
  assert.ok(evidence.checks.some(check=>check.check_id==='fixture-check'&&check.evidence?.trust==='bridge_verified'),'restored policy preserved existing check evidence');

  // Abandoned, cancelled, and expired grants cannot use the plain-finish fallback.
  writeWorkers(false);const abandonedRequest=submit('implementation'),abandonedClaim=await tool('claim',{request_id:abandonedRequest,claimant:'abandoned'});
  withStore(store=>store.abandon(abandonedRequest,{actor:'operator',reason:'fixture claim revocation'}));
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; cancel the requeued fixture so it is not an older queued job.
  withStore(store=>store.cancel(abandonedRequest,'fixture cleanup after claim revocation'));
  fs.writeFileSync(workersFile,'{ invalid json',{mode:0o600});
  const abandonedFinish=await rawTool('finish',{request_id:abandonedRequest,claim_id:abandonedClaim.claim_id,outcome:'completed',summary:'stale claim',result:'must be refused'});
  assert.equal(abandonedFinish.isError,true,'abandoned claim cannot use the broken-policy fallback');assert.match(abandonedFinish.content[0].text,/enrollment could not be verified/);assert.equal(stateOf(abandonedRequest).report,null);
  writeWorkers(false);
  const abandonedReadable=await rawTool('finish',{request_id:abandonedRequest,claim_id:abandonedClaim.claim_id,outcome:'completed',summary:'stale claim',result:'must be refused'});
  assert.equal(abandonedReadable.isError,true,'an abandoned claim is still refused with a readable roster');assert.match(abandonedReadable.content[0].text,/invalid claim/);assert.equal(stateOf(abandonedRequest).report,null);

  writeWorkers(false);const cancelledRequest=submit('implementation'),cancelledClaim=await tool('claim',{request_id:cancelledRequest,claimant:'cancelled'});
  fs.writeFileSync(workersFile,'{ invalid json',{mode:0o600});withStore(store=>store.cancel(cancelledRequest,'fixture cancellation'));
  const cancelledFinish=await rawTool('finish',{request_id:cancelledRequest,claim_id:cancelledClaim.claim_id,outcome:'completed',summary:'cancelled claim',result:'must not commit'});
  assert.equal(cancelledFinish.isError,true,'cancelled claim cannot use the broken-policy fallback');assert.match(cancelledFinish.content[0].text,/enrollment could not be verified/);
  assert.equal(stateOf(cancelledRequest).report,null);assert.equal(stateOf(cancelledRequest).lateEvidence,0,'a finish refused before enrollment is verified keeps no evidence');
  writeWorkers(false);
  const cancelledReadable=await rawTool('finish',{request_id:cancelledRequest,claim_id:cancelledClaim.claim_id,outcome:'completed',summary:'cancelled claim',result:'must not commit'});
  assert.equal(cancelledReadable.isError,true,'a cancelled claim is still refused with a readable roster');assert.match(cancelledReadable.content[0].text,/assignment_cancelled/);
  assert.equal(stateOf(cancelledRequest).report,null);assert.equal(stateOf(cancelledRequest).lateEvidence,1,'cancelled finish remains audit-only');

  writeWorkers(false);const expiredRequest=submit('implementation'),expiredClaim=await tool('claim',{request_id:expiredRequest,claimant:'expired'});
  withStore(store=>store.db.prepare('UPDATE claims SET lease_deadline_at=?,lease_deadline_monotonic_ms=0 WHERE request_id=?').run(new Date(0).toISOString(),expiredRequest));
  fs.writeFileSync(workersFile,'{ invalid json',{mode:0o600});
  const expiredFinish=await rawTool('finish',{request_id:expiredRequest,claim_id:expiredClaim.claim_id,outcome:'completed',summary:'expired claim',result:'must be refused'});
  assert.equal(expiredFinish.isError,true,'expired claim cannot use the broken-policy fallback');assert.match(expiredFinish.content[0].text,/enrollment could not be verified/);assert.equal(stateOf(expiredRequest).report,null);
  writeWorkers(false);
  const expiredReadable=await rawTool('finish',{request_id:expiredRequest,claim_id:expiredClaim.claim_id,outcome:'completed',summary:'expired claim',result:'must be refused'});
  assert.equal(expiredReadable.isError,true,'an expired claim is still refused with a readable roster');assert.match(expiredReadable.content[0].text,/lease_expired/);assert.equal(stateOf(expiredRequest).report,null);
  // The live lease sweeper may already have requeued this expired claim.
  // Exercise that order deterministically; cancellation accepts either state.
  withStore(store=>{store.startedMs=0;store.sweepStaleLeases();});
  assert.equal(activeClaims(expiredRequest),0,'the sweeper has already released the expired claim');
  withStore(store=>store.cancel(expiredRequest,'fixture cleanup after expired-claim refusal'));

  // r091-v3-w6-revoked-worker: while the worker roster is unreadable or no longer lists the worker, every call of an already held claim is
  // refused and commits nothing; the same claim carries on once the roster is back.
  const refusedWhileUnverified=async(request_id,claim_id,label)=>{
    const claimRetry=await rawTool('claim',{request_id,claimant:label});assert.equal(claimRetry.isError,true,`${label}: claim retry refused`);assert.match(claimRetry.content[0].text,/enrollment could not be verified/);
    for(const [name,args] of [['get',{request_id}],['progress',{request_id,claim_id,note:'blocked'}],['list_files',{request_id,claim_id}],['finish',{request_id,claim_id,outcome:'completed',summary:'blocked',result:'must not commit'}]]) {
      const refused=await rawTool(name,args);assert.equal(refused.isError,true,`${label}: ${name} refused`);assert.match(refused.content[0].text,/enrollment could not be verified/,`${label}: ${name}`);
    }
    assert.equal(stateOf(request_id).report,null,`${label}: nothing committed`);assert.equal(activeClaims(request_id),1,`${label}: claim stays active`);
  };
  writeWorkers(true);const held=submit('read-only'),heldClaim=await tool('claim',{request_id:held,claimant:'held'});
  fs.writeFileSync(workersFile,'{ invalid json',{mode:0o600});
  await refusedWhileUnverified(held,heldClaim.claim_id,'held');
  writeWorkers(true);
  assert.equal((await tool('claim',{request_id:held,claimant:'held'})).claim_id,heldClaim.claim_id,'exact retry returns the same claim once the roster is readable');
  await tool('progress',{request_id:held,claim_id:heldClaim.claim_id,note:'still working'});
  await tool('finish',{request_id:held,claim_id:heldClaim.claim_id,outcome:'completed',summary:'recovered',result:'done'});

  // The same holds for a held implementation claim with workspace access.
  writeWorkers(true);const heldWorkspace=submit('implementation',[{github_repo:'example-owner/fixture',base_sha:base}]);
  const heldWorkspaceClaim=await tool('claim',{request_id:heldWorkspace,claimant:'held-workspace'});
  fs.writeFileSync(workersFile,'{ invalid json',{mode:0o600});
  await refusedWhileUnverified(heldWorkspace,heldWorkspaceClaim.claim_id,'held-workspace');
  writeWorkers(true);
  assert.equal((await tool('claim',{request_id:heldWorkspace,claimant:'held-workspace'})).claim_id,heldWorkspaceClaim.claim_id,'the workspace claim carries on once the roster is readable');
  await tool('finish',{request_id:heldWorkspace,claim_id:heldWorkspaceClaim.claim_id,outcome:'completed',summary:'workspace policy restored',result:'done'});

  // Removing the worker from a valid roster refuses its held claim with the revoked-authority code; nothing is committed.
  writeWorkers(false);const removed=submit('read-only'),removedClaim=await tool('claim',{request_id:removed,claimant:'removed'});
  writeOtherWorker();
  for(const [name,args] of [['claim',{request_id:removed,claimant:'removed'}],['get',{request_id:removed}],['progress',{request_id:removed,claim_id:removedClaim.claim_id,note:'worker removed'}],
    ['finish',{request_id:removed,claim_id:removedClaim.claim_id,outcome:'completed',summary:'done',result:'done'}]]) {
    const refused=await rawTool(name,args);assert.equal(refused.isError,true,`removed worker: ${name} refused`);assert.equal(refused.structuredContent?.code,'worker_authority_revoked',`removed worker: ${name}`);
  }
  assert.equal(stateOf(removed).report,null,'a removed worker commits nothing');
  const foreign=await rawTool('progress',{request_id:removed,claim_id:randomUUID(),note:'foreign'});assert.equal(foreign.isError,true,'foreign grant remains refused');
  writeWorkers(false);
  await tool('finish',{request_id:removed,claim_id:removedClaim.claim_id,outcome:'completed',summary:'done',result:'done'});
  assert.ok(stateOf(removed).report,'the held claim finishes once the worker is enrolled again');
  fs.writeFileSync(workersFile,'{ invalid json',{mode:0o600});

  const fresh=submit('implementation');let admissionError;try{await tool('claim',{request_id:fresh,claimant:'fresh'});}catch(error){admissionError=error.message;}
  assert.match(admissionError??'',/enrollment could not be verified/,'new admission fails closed while the roster is unreadable');assert.equal(activeClaims(fresh),0,'malformed policy must not create a claim');
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; cancel the requeued fixture so it is not an older queued job.
  withStore(store=>store.cancel(fresh,'fixture cleanup after refused admission'));

  writeWorkers(true);const hostOff=submit('implementation',[{github_repo:'example-owner/fixture',base_sha:base}]);const offClaim=await tool('claim',{request_id:hostOff,claimant:'host-off'});await stop();launch(false);await waitReady();
  const offWorkspace=await rawTool('list_files',{request_id:hostOff,claim_id:offClaim.claim_id});
  assert.equal(offWorkspace.isError,true);assert.match(offWorkspace.content[0].text,/capability_not_enabled/,'host workspace disabled fails closed');
  fs.writeFileSync(workersFile,'{ invalid json',{mode:0o600});
  const offBroken=await rawTool('list_files',{request_id:hostOff,claim_id:offClaim.claim_id});
  assert.equal(offBroken.isError,true);assert.match(offBroken.content[0].text,/enrollment could not be verified/,'with host workspace disabled and an unreadable roster the call is still refused');
  console.log('PASS workspace policy: held claims commit nothing while the worker roster is unreadable or revokes the worker, and carry on once it is back; stale claims remain protected');
} finally {await stop();await new Promise(resolve=>jwks.close(resolve));fs.rmSync(home,{recursive:true,force:true});}
