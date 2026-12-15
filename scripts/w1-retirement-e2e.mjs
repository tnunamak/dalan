#!/usr/bin/env node
// v3 W1.2 explicit retirement through the real server: dalan retire and dalan abandon of a held run, over the admin socket.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';

const repo=resolve(new URL('..',import.meta.url).pathname),home=scratchDir('dalan-w1-retire-');
import { scratchDir } from '../src/test-support/scratch.mjs';
let port=null;
const pass=message=>console.log(`PASS ${message}`);
const payload=id=>({schema_version:1,request_id:id,brief:'retirement e2e',inputs:[],expected_output:'one result',execution_scope:'read-only'});
const env={...process.env,HOME:home, DALAN_LEGACY_PROFILE: '1', DALAN_CATALOG_PROFILE:'batch-claim-v1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_ALLOW_PRIVATE_WEBHOOKS:'1',DOT_BRIDGE_T3_DRY_RUN:'1'};
const cli=(...args)=>new Promise(done=>{const c=spawn(process.execPath,['bin/dalan.mjs',...args],{cwd:repo,env,stdio:['ignore','pipe','pipe']});let out='',err='';c.stdout.on('data',b=>out+=b);c.stderr.on('data',b=>err+=b);const parse=t=>{try{return JSON.parse(t);}catch{return t.trim();}};c.on('close',code=>done({code,out,err,value:out.trim()?parse(out):parse(err)}));});
const admin=(route,method='GET',body=null,headers={})=>new Promise((done,fail)=>{const bytes=body?JSON.stringify(body):'';const req=http.request({socketPath:join(home,'.local/share/dalan/admin.sock'),path:route,method,headers:{'content-type':'application/json','content-length':Buffer.byteLength(bytes),...headers}},res=>{let t='';res.on('data',b=>t+=b);res.on('end',()=>done({status:res.statusCode,value:JSON.parse(t)}));});req.on('error',fail);req.end(bytes);});
let service=null,side=null;
try {
  service=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
  let out='';service.stderr.on('data',b=>process.stderr.write(b));
  // Wait for the server's own banners (port and admin socket), or its exit, or 10 s.
  await new Promise(ready=>{
    const timer=setTimeout(ready,10000);
    const done=()=>{clearTimeout(timer);ready();};
    service.stdout.on('data',b=>{out+=b;port=portFromListeningBanner(out);if(port&&out.includes('admin socket')) done();});
    service.on('exit',done);
  });
  assert.ok(port&&out.includes('admin socket'),'server did not start');
  const secret=(await readFile(join(home,'.config/dalan/env'),'utf8')).match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const rpc=async(method,params={})=>(await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method,params})})).json();
  const tool=async(name,args)=>{const r=await rpc('tools/call',{name,arguments:args});return r.result.isError?{error:r.result.content[0].text}:JSON.parse(r.result.content[0].text);};
  side=new Store(join(home,'.local/share/dalan/bridge.db'));
  const typed=r=>{try {return JSON.parse(r.value.error??r.value).error;} catch {return r.value?.error??r.value;}};

  assert.equal((await admin('/retire/reviews')).value.error,'invalid operator key');
  assert.equal((await admin('/retire/decide','POST',{review_id:'w1rev_x',generation:0})).value.error,'invalid operator key');
  const shown=await cli('retire','policy','show','--pool','dot','--json');
  assert.equal(shown.code,0,shown.err); assert.equal(shown.value.enabled,false); assert.equal(shown.value.generation,0);
  pass('retirement routes need the operator key; the policy is off by default');

  // A held run: the hold is written directly (its lease stays live, so the server sweep leaves it alone).
  // The worker holds a write tool whose effects the bridge cannot observe (not a host command, which the host stop
  // observer can clear), so its old epoch keeps an outside effect and the fence cannot release its jobs.
  side.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
    .run('fixture_publish','fixture tool','{}',JSON.stringify({kind:'http'}),'0'.repeat(64),side.stamp());
  side.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,?,?)').run('fixture_publish','dot',side.stamp(),null,null);
  const id=`req_${randomUUID()}`;
  side.submit(payload(id),{mode:'none'},null,'owner');
  const c=await tool('claim',{request_id:id,claimant:'dot'});
  assert.equal(c.epoch,1);
  side.transaction(()=>side.holdStopUnprovedInTransaction(side.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id),'lease_expired'));
  const listed=await cli('retire','list','--json');
  assert.equal(listed.code,0,listed.err);
  const review=listed.value.reviews.find(r=>r.request_id===id);
  assert.equal(review.state,'open'); assert.equal(review.claim_id,c.claim_id);
  const refused=await cli('abandon',id,'--json');
  assert.notEqual(refused.code,0); assert.equal(typed(refused),'disabled',JSON.stringify(refused.value));
  assert.equal(side.stopUnprovedHold(id,c.claim_id).resolved_at,null);
  assert.equal(side.db.prepare('SELECT disposition FROM w1_debt_reviews WHERE review_id=?').get(review.review_id).disposition,'disabled');
  pass('dalan abandon of a held run is refused while retirement is off, and the refusal is journaled');

  assert.notEqual((await cli('retire','policy','set','--pool','dot','--generation','5','--enabled','true')).code,0,'a stale generation is refused');
  const set=await cli('retire','policy','set','--pool','dot','--generation','0','--enabled','true','--json');
  assert.equal(set.code,0,set.err); assert.equal(set.value.enabled,true); assert.equal(set.value.generation,1);
  const decided=await cli('retire','decide',review.review_id,'--generation','1','--json');
  assert.notEqual(decided.code,0); assert.ok(['cooling','old_epoch_unfenced'].includes(typed(decided)),JSON.stringify(decided.value));
  assert.equal(side.stopUnprovedHold(id,c.claim_id).resolved_at,null,'the lane stays charged');
  assert.equal(typed(await cli('retire','decide','w1rev_00000000-0000-0000-0000-000000000000','--generation','1','--json')),'review_not_found');
  assert.equal((await cli('retire','decide',review.review_id,'--json')).code,1,'decide needs --generation');
  pass('dalan retire policy set and decide reach the store; an ineligible decision is refused with its typed reason');
  pass('w1 retirement e2e');
} catch(error) { console.error(`FAIL ${error.stack||error}`); process.exitCode=1; }
finally { side?.db.close(); if(service&&service.exitCode===null){service.kill('SIGTERM');await new Promise(r=>service.once('exit',r));} await rm(home,{recursive:true,force:true}); }
