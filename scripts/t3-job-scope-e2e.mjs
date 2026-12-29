import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('dot-bridge.example.test');
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign, randomUUID, createHash } from 'node:crypto';
import { createToolRegistry } from '../src/tool-registry.mjs';
import { Store } from '../src/store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { portFromListeningBanner } from '../src/test-support/port.mjs';

const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp/dalan-bridge-t3-scope-'));
const root = path.resolve(new URL('..', import.meta.url).pathname);
const jwks = http.createServer((req, res) => {
  if(req.url==='/.well-known/t3/environment') return res.end(JSON.stringify({orchestrationProtocolVersion:2,serverVersion:'fixture-server',environmentId:'fixture-environment'}));
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({keys: [jwk]})); });
const { privateKey, publicKey } = generateKeyPairSync('rsa', {modulusLength: 2048});
const jwk = {...publicKey.export({format: 'jwk'}), kid: 'test', alg: 'RS256', use: 'sig'};
await new Promise(resolve => jwks.listen(0, '127.0.0.1', resolve));
const jwksPort = jwks.address().port;
let port=null;
const issuer = `http://127.0.0.1:${jwksPort}/realms/fake`, audience = 'https://dot-bridge.example.test';
const configDir = path.join(home, '.config/dot-bridge');
fs.mkdirSync(configDir, {recursive: true});
fs.writeFileSync(path.join(configDir, 'oauth.env'), `OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${audience}\nOAUTH_JWKS_URI=http://127.0.0.1:${jwksPort}/jwks\nOAUTH_ALLOWED_SUBJECTS=fixture-subject\n`, {mode: 0o600});
const stub = path.join(home, 't3code-stub');
fs.writeFileSync(stub, `#!/usr/bin/env node
const args=process.argv.slice(2);
if(args.includes('fail-thread')) { console.error('stub failure'); process.exit(2); }
let body='';
process.stdin.on('data', chunk => body += chunk);
process.stdin.on('end', () => {
  let data={argv:args,stdin:body};
  if(args.includes('projects') && args.includes('list')) data={...data,projects:[{id:'project-1',workspaceRoot:'/repo/project-1',title:'Project 1'}]};
  else if(args.includes('create')) data={...data,project:{id:'project-1'},thread:{id:'thread-created',projectId:'project-1',latestRun:{runId:'run-created'}}};
  else if(args.includes('send')) data={...data,thread:{id:args[args.indexOf('--thread')+1],projectId:'project-1'},message:{messageId:'message-1'}};
  else if(args.includes('wait')) data={...data,thread:{id:args[args.indexOf('--thread')+1],projectId:'project-1',latestRun:{runId:'run-1'}},wait:{outcome:'completed'}};
  else if(args.includes('read')) data={...data,thread:{id:args[args.indexOf('--thread')+1],projectId:'project-1',turns:[]}};
  else if(args.includes('set')) data={...data,thread:{id:args[args.indexOf('--thread')+1],projectId:'project-1'},changed:true};
  else data={threads:['thread-1','thread-2','thread-3'].map(id=>({id,projectId:id,updatedAt:'2026-01-01'}))};
  data.runtime={environmentId:'fixture-environment'};
  if(args.includes('wait')) { require('fs').writeFileSync(process.env.HOME+'/waiting','1'); const timer=setInterval(()=>{ if(require('fs').existsSync(process.env.HOME+'/release-wait')) { clearInterval(timer); console.log(JSON.stringify({ok:true,data})); } },10); return; }
  require('fs').appendFileSync(process.env.HOME+'/effects',args.includes('send')?'send\\n':args.includes('set')?'set\\n':'');
  if(args.includes('send') && body==='held send') { require('fs').writeFileSync(process.env.HOME+'/sending','1'); const timer=setInterval(()=>{ if(require('fs').existsSync(process.env.HOME+'/release-send')) { clearInterval(timer); console.log(JSON.stringify({ok:true,data})); } },10); return; }
  console.log(JSON.stringify({ok:true,data}));
});
`, {mode: 0o755});
const env = {...process.env,DALAN_ENABLE_T3_TOOLS:'1', HOME: home, DALAN_LEGACY_PROFILE: '1', NODE_ENV: 'test', DOT_BRIDGE_TEST_OAUTH: '1', DOT_BRIDGE_AUTH_MODE: 'oauth', DOT_BRIDGE_PORT: '0', DALAN_T3CODE_BIN: stub, T3CODE_HOME: path.join(home, '.t3-unused')};
fs.mkdirSync(path.join(env.T3CODE_HOME,'userdata'),{recursive:true});
fs.writeFileSync(path.join(env.T3CODE_HOME,'userdata','server-runtime.json'),JSON.stringify({version:1,origin:`http://127.0.0.1:${jwksPort}`,serverVersion:'fixture-server'}));
let child;
function token(scope) {
  const head = Buffer.from(JSON.stringify({alg: 'RS256', kid: 'test'})).toString('base64url');
  const claims = Buffer.from(JSON.stringify({iss: issuer, aud: audience, exp: Math.floor(Date.now()/1000)+300, sub: 'fixture-subject', scope})).toString('base64url');
  const input = `${head}.${claims}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}
async function call(scope, secret, name, args) {
  const response = await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, {method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${token(scope)}`}, body: JSON.stringify({jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: {name, arguments: args}})});
  assert.equal(response.status, 200);
  return (await response.json()).result;
}
try {
  const start=async()=>{
  child = spawn(process.execPath, ['src/server.mjs'], {cwd: root, env, stdio: ['ignore', 'pipe', 'pipe']});
  let ready = false, output='', startupErrors='';
  child.stdout.on('data', chunk => {output+=String(chunk);port=portFromListeningBanner(output);if(port)ready=true;});
  child.stderr.on('data', chunk => {startupErrors+=String(chunk);process.stderr.write(chunk);});
  for (const deadline=performance.now()+60_000; performance.now()<deadline && !ready && child.exitCode===null && child.signalCode===null;) await new Promise(resolve => setTimeout(resolve, 50));
  assert(ready, `server did not start: ${startupErrors}`);
  };
  await start();
  const secret = fs.readFileSync(path.join(configDir, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const file=path.join(home,'.local/share/dot-bridge/bridge.db');
  const store=new Store(file);
  const payload={schema_version:1,request_id:'req_scoped',brief:'fixture',inputs:[],expected_output:'result',execution_scope:'read-only'};
  const fixtureEnvironment='fixture-environment';
  store.submit(payload,'thread-1',fixtureEnvironment,'owner');
  store.claim(payload.request_id,'fixture','fixture-subject',6,null,'dot');
  const other={...payload,request_id:'req_other_subject'};
  store.submit(other,'thread-2',null,'owner');
  store.claim(other.request_id,'fixture','other-subject',6,null,'dot');
  const unwrap=r=>{assert.equal(r.isError,false,r.content[0].text);return JSON.parse(r.content[0].text);};
  const denied=async(name,args)=>assert.equal((await call('dot-bridge.read dot-bridge.work',secret,name,args)).isError,true);
  const list=unwrap(await call('dot-bridge.read',secret,'t3_thread_list',{}));
  assert.deepEqual(list.threads.map(t=>t.id),['thread-1']);
  assert.equal(list.total,1);
  assert.deepEqual(list.projects.map(p=>p.id),['thread-1']);
  assert.equal(unwrap(await call('dot-bridge.read',secret,'t3_thread_read',{threadId:'thread-1'})).thread.id,'thread-1');
  const registry=createToolRegistry({store});
  const approve=(request_id,arguments_)=>registry.grant('t3_thread_send','dot',{version:1,request_id,
    thread_id:arguments_.threadId,environment_id:fixtureEnvironment,arguments:arguments_},{for:'10m'});
  const allowed={threadId:'thread-1',message:'allowed',idempotency_key:'allowed'};
  await denied('t3_thread_send',allowed);
  approve(payload.request_id,allowed);
  unwrap(await call('dot-bridge.work',secret,'t3_thread_send',allowed));
  for(const threadId of ['thread-2','thread-3']) {
    await denied('t3_thread_read',{threadId});
    await denied('t3_thread_send',{threadId,message:'denied'});
    await denied('t3_thread_set',{threadId,model:'denied'});
  }
  await denied('t3_thread_create',{prompt:'no arbitrary new thread'});
  store.db.prepare('UPDATE tool_grants SET scope=? WHERE worker=? AND tool=?').run(JSON.stringify({threads:[]}),'dot','t3_thread_read');
  await denied('t3_thread_read',{threadId:'thread-1'});
  store.db.prepare("UPDATE tool_grants SET scope=NULL WHERE worker='dot' AND tool='t3_thread_read'").run();
  const held={threadId:'thread-1',message:'held send',idempotency_key:'held-send'};
  approve(payload.request_id,held);
  const sending=call('dot-bridge.work',secret,'t3_thread_send',held);
  for(const deadline=performance.now()+15000;performance.now()<deadline&&!fs.existsSync(path.join(home,'sending'));)await new Promise(r=>setTimeout(r,20));
  assert(fs.existsSync(path.join(home,'sending')),'send entered stub');
  registry.revoke('t3_thread_send','dot');
  fs.writeFileSync(path.join(home,'release-send'),'1');
  assert.equal((await sending).isError,false,'a successful dispatched write must retain its receipt after revoke');
  await denied('t3_thread_send',{threadId:'thread-1',message:'after dispatched write'});
  const waiting=call('dot-bridge.read',secret,'t3_thread_wait',{threadId:'thread-1',timeoutMs:20000});
  for(const deadline=performance.now()+15000;performance.now()<deadline&&!fs.existsSync(path.join(home,'waiting'));)await new Promise(r=>setTimeout(r,20));
  assert(fs.existsSync(path.join(home,'waiting')),'wait entered stub');
  store.db.prepare("DELETE FROM tool_grants WHERE worker='dot' AND tool IN ('t3_thread_wait','t3_thread_send','t3_thread_set')").run();
  fs.writeFileSync(path.join(home,'release-wait'),'1');
  assert.equal((await waiting).isError,true,'revocation must reject the wait result');
  await denied('t3_thread_send',{threadId:'thread-1',message:'revoked'});
  await denied('t3_thread_set',{threadId:'thread-1',model:'revoked'});
  assert.equal(fs.readFileSync(path.join(home,'effects'),'utf8'),'send\nsend\n','only two granted sends reached CLI');
  child.kill('SIGTERM'); await new Promise(resolve=>child.once('exit',resolve));
  await start();
  await denied('t3_thread_send',{threadId:'thread-1',message:'still revoked after restart'});
  store.db.prepare("UPDATE claims SET lease_deadline_at='2000-01-01T00:00:00.000Z',lease_boot_id=NULL WHERE request_id='req_scoped'").run();
  await denied('t3_thread_read',{threadId:'thread-1'});
  assert.deepEqual(unwrap(await call('dot-bridge.read',secret,'t3_thread_list',{})).threads,[]);
  // Use separate claims: maintenance may abandon a deliberately corrupted lease.
  const malformed=[];
  for(const deadline of [null,'garbage']) for(const sameBoot of [true,false]) {
    const index=malformed.length,threadId=`thread-malformed-${index}`,request_id=`req_malformed_${index}`;
    store.submit({...payload,request_id},threadId,fixtureEnvironment,'owner');
    store.claim(request_id,'fixture','fixture-subject',6,null,'dot');
    assert.equal(unwrap(await call('dot-bridge.read',secret,'t3_thread_read',{threadId})).thread.id,threadId,'fixture has a live grant before corruption');
    const arguments_={threadId,message:'malformed lease',idempotency_key:'malformed-'+index};
    approve(request_id,arguments_);
    const lease=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(request_id);
    store.db.prepare('UPDATE claims SET lease_deadline_at=?,lease_boot_id=? WHERE request_id=?').run(deadline,sameBoot?lease.lease_boot_id:null,request_id);
    const result=await call('dot-bridge.work',secret,'t3_thread_send',arguments_);
    malformed.push({deadline,sameBoot,denied:result.isError,expired:store.leaseExpired({...lease,lease_deadline_at:deadline,lease_boot_id:sameBoot?lease.lease_boot_id:null})});
    // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; maintenance may requeue the corrupted-lease job at a new tail sequence, which would block the next fixture's claim, so cancel it.
    try{store.cancel(request_id,'fixture');}catch{}
  }
  assert.deepEqual(malformed,[null,'garbage'].flatMap(deadline=>[true,false].map(sameBoot=>({deadline,sameBoot,denied:true,expired:true}))),'NULL and unparseable deadlines must expire and deny writes with either clock');
  assert.equal(fs.readFileSync(path.join(home,'effects'),'utf8'),'send\nsend\n','malformed leases must dispatch no CLI writes');
  console.log('PASS malformed lease: NULL and garbage deadlines deny T3 writes with same-boot and fallback clocks');
  console.log('receipt',JSON.stringify(store.db.prepare('SELECT tool,result_status FROM t3_audit WHERE result_status=\'success\'').all()));
  store.db.close();
  console.log('PASS job-scoped T3: three threads, discovery, read/send/set/create denial, revoke during wait');
} finally {
  if (child && child.exitCode===null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); }
  await new Promise(resolve => jwks.close(resolve));
  fs.rmSync(home, {recursive: true, force: true});
}
