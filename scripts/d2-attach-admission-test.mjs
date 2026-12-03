#!/usr/bin/env node
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { startAdapter } from './acp-client.mjs';
import { adminRequest, ownerToken, readOrCreateSecret } from '../src/acp-bridge.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { defaultPath } from '../src/paths.mjs';
import { Store } from '../src/store.mjs';

const home=await mkdtemp('/home/tnunamak/.tmp/d2-');
const data=defaultPath(home,'.local/share/dot-bridge');
const socket=adminSocketPath(data);
const secretFile=join(home,'test-owner-secret');
const secret=readOrCreateSecret(secretFile);
const target='admission_attach_fixture';
const second='admission_second_worker_fixture';
const brief='Review the synthetic admission fixture.';
const token=ownerToken(secret,target);
const secondToken=ownerToken(secret,second);
const dbPath=join(data,'bridge.db');
const payload=id=>({schema_version:1,request_id:id,brief,inputs:[],expected_output:'test',execution_scope:'read-only'});
const env={HOME:home,DALAN_HOME:home,DALAN_PORT:'0',DALAN_BIND_HOST:'127.0.0.1',
  DALAN_AUTH_MODE:'builtin',DALAN_TEST_OAUTH:'1',DALAN_LEGACY_PROFILE:'1',DALAN_ENABLE_WORKSPACE:'0',DOT_ACP_SOCKET:socket,DOT_ACP_SECRET_FILE:secretFile,
  DOT_ACP_STATE_DIR:join(home,'sessions'),DOT_ACP_HEARTBEAT_MS:'50'};
const serverEnv={...env,PATH:process.env.PATH};
let server,serverExited,adapter;
try {
  execFileSync(process.execPath,[fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url)),'init','--worker','dot','--public-url','http://127.0.0.1:4200'],{env,cwd:process.cwd(),stdio:'pipe'});
  await mkdir(data,{recursive:true});
  const store=new Store(dbPath);
  try {
    for(const id of ['admission_ahead_fixture','admission_censored_fixture','admission_finished_fixture',target]) {
      const work=payload(id);
      store.submit(work,{mode:'none'},'',id===target?token:`fixture-${id}`,false,null,'normal',null,work);
    }
    const secondWork=payload(second);
    store.submit(secondWork,{mode:'none'},'',secondToken,false,null,'normal',{task_kind:'build'},secondWork,null,'lark');
    store.cancel('admission_censored_fixture','fixture cancelled');
    const finished='admission_finished_fixture';
    const claim=store.claim(finished,'fixture-worker');
    store.progress(finished,claim.claim_id,'fixture work started');
    store.finish(finished,claim.claim_id,'completed','fixture result','fixture result');
  } finally { store.db.close(); }

  server=spawn(process.execPath,[fileURLToPath(new URL('../src/server.mjs',import.meta.url))],{
    env:serverEnv,stdio:['ignore','pipe','pipe']
  });
  serverExited=once(server,'exit');
  let startup='';
  for(const stream of [server.stdout,server.stderr]) stream.on('data',b=>{startup+=b;});
  await until(()=>startup.includes('MCP listening'), 'test bridge listening',()=>startup);
  const route=`/get?id=${target}&peek=1`;
  const denied=await rawGet(socket,route+'&admission=1',ownerToken(secret,'admission_wrong_owner_fixture'));
  assert.equal(denied.status,400);
  assert.match(denied.body.error,/invalid owner capability/);
  assert.equal(denied.body.admission,undefined,'wrong-owner refusal must not include an admission estimate');
  const plain=await adminRequest(socket,route,{token});
  assert.equal(plain.admission,undefined,'ordinary GET must retain its original shape');
  const observed=await adminRequest(socket,route+'&admission=1',{token});
  const oracle=new Store(dbPath);
  try {
    const expected=oracle.admissionAnswer('dot','read-only','normal',{excludeIds:[target]});
    const {at: observedAt,ahead,...actual}=observed.admission ?? {};
    const {at: expectedAt,ahead:expectedAhead,...facts}=expected;
    assert.deepEqual(actual,facts);
    assert.equal(ahead.count,1);
    assert.equal(ahead.count,expectedAhead.count);
    assert.ok(Math.abs(ahead.oldest_age_ms-expectedAhead.oldest_age_ms)<=Date.parse(expectedAt)-Date.parse(observedAt)+50);
    assert.equal(actual.latency.censored.cancelled_unclaimed,1);
    assert.equal(actual.track_record.n,2);
  } finally { oracle.db.close(); }

  const secondObserved=await adminRequest(socket,`/get?id=${second}&peek=1&admission=1`,{token:secondToken});
  const secondOracle=new Store(dbPath);
  try {
    const expected=secondOracle.admissionAnswer('lark','build','normal',{excludeIds:[second]});
    const {at: observedAt,ahead,...actual}=secondObserved.admission;
    const {at: expectedAt,ahead:expectedAhead,...facts}=expected;
    assert.deepEqual(actual,facts);
    assert.equal(ahead.count,expectedAhead.count);
    assert.ok(Math.abs(ahead.oldest_age_ms-expectedAhead.oldest_age_ms)<=Date.parse(expectedAt)-Date.parse(observedAt)+50);
  } finally { secondOracle.db.close(); }

  adapter=startAdapter(env,home);
  await adapter.init();
  const {sessionId}=await adapter.newSession(home);
  const turn=adapter.prompt(sessionId,`[dot-decision:${target}]\n${brief}`);
  await until(()=>adapter.rawText('agent_message_chunk').includes(`Work ${target}.`),'adapter attachment',()=>adapter.stderr());
  const line=adapter.rawText('agent_message_chunk').split('\n').find(v=>v.startsWith(`Work ${target}.`));
  assert.ok(line.includes('1 job ahead'),`initial attachment did not show the original queue position: ${line}`);
  for(const fragment of ['1 job ahead','observed start: not enough history','cancelled unclaimed 1','worker no live subscription','track record for read-only (n 2, 7 days)']) {
    assert.ok(line.includes(fragment),`reattach did not show ${fragment}: ${line}`);
  }
  adapter.kill('SIGKILL');
  await adapter.exited;
  await turn.catch(()=>{});

  const advanced=new Store(dbPath);
  try {
    advanced.db.prepare("UPDATE assignments SET priority='background' WHERE request_id=?").run(target);
    for(const id of ['admission_later_ahead_one','admission_later_ahead_two']) {
      const work=payload(id);
      advanced.submit(work,{mode:'none'},'',`fixture-${id}`,false,null,'normal',null,work);
    }
  } finally { advanced.db.close(); }

  adapter=startAdapter(env,home);
  await adapter.init();
  await adapter.loadSession(sessionId,home);
  const resumed=adapter.prompt(sessionId,'Continue where you left off.');
  await until(()=>adapter.rawText('agent_message_chunk').includes(`Work ${target}: re-attached.`),'resumed queued work',()=>adapter.stderr());
  const resumedLine=adapter.rawText('agent_message_chunk').split('\n').find(v=>v.startsWith(`Work ${target}: re-attached.`));
  assert.ok(resumedLine.includes('3 jobs ahead'),`resume kept stale queue admission: ${resumedLine}`);
  adapter.kill('SIGKILL');
  await adapter.exited;
  await resumed.catch(()=>{});
} finally {
  if(adapter) {adapter.kill('SIGKILL');await adapter.exited;}
  if(server) {server.kill('SIGTERM');await serverExited;}
  await rm(home,{recursive:true,force:true});
}

async function until(predicate,label,context) {
  const deadline=Date.now()+7000;
  while(Date.now()<deadline) {if(predicate())return;await pause(15);}
  throw new Error(`Timed out: ${label}\n${context()}`);
}

function rawGet(socket,route,token) {
  return new Promise((resolve,reject)=>{
    const req=http.request({socketPath:socket,path:route,headers:{'x-owner-capability':token}},res=>{
      let body='';
      res.setEncoding('utf8');
      res.on('data',chunk=>body+=chunk);
      res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(body)}));
    });
    req.on('error',reject);
    req.end();
  });
}
