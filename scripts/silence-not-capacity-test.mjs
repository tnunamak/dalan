#!/usr/bin/env node
// A-18b (v3:41): "A single 429, silence or expired claim does not establish provider capacity." This covers the silence
// window. The server runs under the test clock preload (scripts/conformance/clock-preload.mjs: a file-driven clock and
// a manual maintenance tick), so a 300 s claim silence (limits.json worker_claim_silence_ms, its minimum) passes in
// milliseconds. One silence expiry must requeue the job and leave every piece of pull advice, the claim reply and the
// bridge's learned capacity records exactly as they were. Then 21 min of worker silence with work queued infers a usage
// break; that break must change neither pull advice nor learned or run limits. scripts/pull-width-unchanged-test.mjs
// covers 429s and expired leases; this file only adds silence.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { Store } from '../src/store.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const WIRED='silence changed capacity advice or records; v3:41 says a single silence does not establish provider capacity (A-18b)';
const SILENCE_MS=300000,CALL_TIMEOUT_MS=15000;
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'silence-not-capacity-'));
const clockFile=path.join(home,'clock'),ackFile=path.join(home,'tick-ack');
fs.writeFileSync(clockFile,'0');fs.writeFileSync(ackFile,'0');
let offset=0;
const BASE_MS=Date.now();
const env={...fixtureEnv(home),HOME:home,DALAN_CATALOG_PROFILE:'batch-claim-v1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DALAN_ALLOW_PRIVATE_WEBHOOKS:'1',
  DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'3600000',
  CONFORMANCE_CLOCK_FILE:clockFile,CONFORMANCE_TICK_ACK_FILE:ackFile,CONFORMANCE_BASE_MS:String(BASE_MS)};
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify({max_claimed_outer_assignments:8,worker_lane_capacity:8,
  worker_claim_silence_ms:{dot:SILENCE_MS}}),{mode:0o600});
const server=spawn(process.execPath,['--import','./scripts/conformance/clock-preload.mjs','src/server.mjs'],{cwd:repo,env,detached:true,stdio:['ignore','pipe','pipe']});
let output='',errors='',exited=false,port,secret,call=0;
const closed=new Promise(resolve=>server.once('exit',()=>{exited=true;resolve();}));
server.stdout.on('data',b=>{output+=b;const m=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output);if(m)port=Number(m[1]);});
server.stderr.on('data',b=>errors+=b);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function admin(route,body,headers={}) {
  return new Promise((resolve,reject)=>{
    const q=http.request({socketPath:path.join(home,'.local/share/dalan/admin.sock'),path:route,method:'POST',timeout:CALL_TIMEOUT_MS,headers:{'content-type':'application/json',...headers}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(b)}));});
    q.on('timeout',()=>q.destroy(new Error('admin call timed out: '+route)));q.on('error',reject);q.end(JSON.stringify(withConsumer(route,body)));
  });
}
async function rpc(name,args={}) {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',signal:AbortSignal.timeout(CALL_TIMEOUT_MS),headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name,arguments:args}})});
  const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
const submit=id=>admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)});
// The same advice projection as pull-width-unchanged-test: everything a reply says about how much to take or whether to wait.
const advice=reply=>{
  const {evidence,...rest}=reply;
  return {
    width:{claim_offer:reply.claim_offer,next_action:reply.next_action,recommended_claims:reply.recommended_claims,demand_source:reply.demand_source,free_lanes:reply.free_lanes,ready_queued:reply.ready_queued,evidence},
    holds:Object.fromEntries(Object.entries(rest).filter(([key])=>/hold|retry|backoff|wait|pause|defer|until|delay/i.test(key))),
  };
};
// Capacity the bridge could have learned or recorded: learned limits, worker breaks and run limits.
function capacityRecords() {
  const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{readOnly:true});
  try {
    const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name));
    const out={};
    for(const table of ['learned_limits','worker_breaks','worker_run_limits']) if(tables.has(table)) out[table]=db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
    assert.ok(Object.hasOwn(out,'learned_limits'),'the bridge has a learned_limits table to compare');
    return out;
  } finally { db.close(); }
}
// Atomic write: the preload reads the file on every Date.now(), so it must never see a truncated file.
const advance=ms=>{offset+=ms;fs.writeFileSync(clockFile+'.tmp',String(offset));fs.renameSync(clockFile+'.tmp',clockFile);};
async function tick() {
  const before=Number(fs.readFileSync(ackFile,'utf8'));
  assert.ok(server.kill('SIGUSR2'),'could not signal the scheduler');
  const until=Date.now()+CALL_TIMEOUT_MS;
  while(Number(fs.readFileSync(ackFile,'utf8'))!==before+1){assert.ok(Date.now()<until,'scheduler tick was not acknowledged');await sleep(10);}
}
const query=(sql,...args)=>{
  const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{readOnly:true});
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
};
// A webhook receiver for the worker's availability events. Break inference needs one event delivered (2xx) after the
// worker's last call, so the worker-silence phase below really infers a break.
const hook=http.createServer(async(req,res)=>{let body='';for await(const b of req)body+=b;const data=JSON.parse(body||'{}');
  if(data.type==='verification') res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({challenge:data.challenge}));
  else res.writeHead(204).end();});
await new Promise(r=>hook.listen(0,'127.0.0.1',r));
const claimState=(id)=>{
  const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{readOnly:true});
  try { return db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status; } finally { db.close(); }
};
try {
  const deadline=Date.now()+10000;
  while(!port&&!exited&&Date.now()<deadline)await sleep(25);
  assert.ok(port,'isolated server did not become ready: '+errors);
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const op={'x-operator-key':fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim()};
  assert.equal((await admin('/pool',{op:'set_width',pool:'dot',width:8,evidence:'fixture: eight jobs start from one poll',generation:0},op)).status,200);
  const sub=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',signal:AbortSignal.timeout(CALL_TIMEOUT_MS),headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'events/subscribe',params:{name:'assignment.available',arguments:{},
      delivery:{mode:'webhook',url:`http://127.0.0.1:${hook.address().port}/hook`,secret:`whsec_${randomBytes(32).toString('base64')}`},ttlMs:7200000}})}).then(r=>r.json());
  assert.ok(sub.result?.id,'subscribe failed: '+JSON.stringify(sub));
  for(let i=0;i<8;i++) assert.equal((await submit('req_silence_'+i)).status,200);
  const pulls=async()=>({undeclared:advice(parse(await rpc('list_pending'))),declared:advice(parse(await rpc('list_pending',{free_slots:4})))});
  const baseline=await pulls();
  const recordsBefore=capacityRecords();
  assert.ok(baseline.undeclared.width.recommended_claims>=1,'baseline offers work: '+JSON.stringify(baseline));
  assert.deepEqual(baseline.undeclared.holds,{},'baseline carries no hold');

  // One worker claim with a long lease, so only silence can end it. The claim reply is the reply baseline.
  const claimReply=parse(await rpc('claim',{next:1,claimant:'fixture-silence',acquisition_id:'silence-1',lease_ms:3600000}));
  const grant=claimReply.claims[0];
  assert.ok(grant,'claimed a job: '+JSON.stringify(claimReply));
  assert.equal(claimState(grant.request_id),'claimed');
  // Just inside the silence window, the sweep leaves the claim alone: the fixture really depends on the window.
  advance(SILENCE_MS-1000);await tick();
  assert.equal(claimState(grant.request_id),'claimed','the claim must survive until its silence window ends');
  // Past the window, one maintenance tick ends the silent claim and requeues the job.
  advance(2000);await tick();
  assert.equal(claimState(grant.request_id),'queued','one silence expiry requeued the job (worker_claim_silence_ms 300000)');
  console.log('PASS the claim survives inside the 300 s silence window and one tick past it requeues the job');

  assert.deepEqual(await pulls(),baseline,`pull advice changed after one silence expiry; ${WIRED}`);
  assert.deepEqual(capacityRecords(),recordsBefore,`the bridge recorded capacity after one silence expiry; ${WIRED}`);
  const again=parse(await rpc('claim',{next:1,claimant:'fixture-silence',acquisition_id:'silence-2',lease_ms:3600000}));
  assert.ok(again.claims[0],'the requeued work can be claimed again');
  assert.deepEqual(advice(again),advice(claimReply),`claim reply advice changed after one silence expiry; ${WIRED}`);
  console.log('PASS one silence expiry leaves pull advice, the claim reply and learned capacity records unchanged');

  // Worker silence: the worker makes no call at all for longer than the usage-break window (worker_break_silence_ms,
  // default 20 min) while work is queued and an availability event reached it after its last call. The bridge infers a
  // usage break. v3:41 and the break design (src/store.mjs inferBreak: "reported and alerted, not held on") say that is not
  // capacity: no learned limit, no run limit, and the worker's next pull is offered the same work.
  // The second claim above (silence-2) made no call either, so the first tick past its window requeues its job too.
  const recordsBeforeQuiet=capacityRecords();
  const delivered=()=>query('SELECT max(last_event_2xx_at) at FROM subscriptions')[0]?.at;
  // The drain tick awaits the webhook send and its receipt before the preload acknowledges it.
  advance(1000);await tick();
  assert.ok(delivered(),'an availability event reached the worker after its last call: '+JSON.stringify(query('SELECT * FROM subscriptions')));
  advance(21*60000);await tick();
  // The server's alert pass (src/alerts.mjs breakAlerts) infers breaks on a real 60 s timer that the clock preload does
  // not capture. Make the same store.inferBreak call here, on the server's own database under the same test clock.
  const side=new Store(path.join(home,'.local/share/dalan/bridge.db'),{now:()=>BASE_MS+offset});
  try { side.inferBreak(); } finally { side.db.close(); }
  const inferred=()=>query("SELECT * FROM worker_breaks WHERE source='inferred'");
  assert.equal(inferred().length,1,'the bridge inferred one usage break from 21 min of worker silence: '+JSON.stringify(query('SELECT * FROM worker_breaks')));
  const recordsDuringBreak=capacityRecords();
  assert.deepEqual(recordsDuringBreak.learned_limits,recordsBeforeQuiet.learned_limits,`the bridge learned a limit from an inferred break; ${WIRED}`);
  assert.deepEqual(recordsDuringBreak.worker_run_limits,recordsBeforeQuiet.worker_run_limits,`the bridge set a run limit from an inferred break; ${WIRED}`);
  // The worker comes back: its pull is offered the same work, and coming back teaches nothing either.
  assert.deepEqual(await pulls(),baseline,`pull advice changed after 21 min of worker silence; ${WIRED}`);
  advance(1000);await tick();
  const recordsAfterQuiet=capacityRecords();
  assert.deepEqual(recordsAfterQuiet.learned_limits,recordsBeforeQuiet.learned_limits,`the bridge learned a limit after an inferred break; ${WIRED}`);
  assert.deepEqual(recordsAfterQuiet.worker_run_limits,recordsBeforeQuiet.worker_run_limits,`the bridge set a run limit after an inferred break; ${WIRED}`);
  console.log('PASS 21 min of worker silence infers a usage break, and it changes neither pull advice nor learned or run limits');
} finally {
  if(!exited){
    try{process.kill(-server.pid,'SIGTERM');}catch{}
    const grace=setTimeout(()=>{try{process.kill(-server.pid,'SIGKILL');}catch{}},5000);
    await closed;clearTimeout(grace);
  }
  await new Promise(r=>hook.close(r));
  if(process.env.KEEP_TEST_FIXTURES!=='1') fs.rmSync(home,{recursive:true,force:true});
}
