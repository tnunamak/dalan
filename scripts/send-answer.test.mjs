// What a sender learns when the reply to a send is lost or the bridge fails: the job is there, it is not there yet, or nothing
// was sent. The CLI is real; the bridge is a stand-in that loses replies.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {adminRequest} from '../src/admin-http-client.mjs';
import {ownerReceiptFile} from '../src/paths.mjs';
import {requesterErrorFields} from '../src/requester-advice.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const env=(home,more={})=>{const e={...process.env,HOME:home,DALAN_HOME:home,NO_COLOR:'1',...more};
  for(const key of ['DALAN_WORKERS_FILE','npm_command','CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID','DALAN_CONSUMER']) delete e[key];return e;};

// `lose` replies to a send are lost after the job was stored (`stores`) or before.
async function bridge(t,{lose=0,stores=true,notStored=false,silent=false,unclear=false,conflict=false}) {
  const home=fs.mkdtempSync(path.join(process.env.TMPDIR??os.tmpdir(),'sa-'));
  const once=(...args)=>spawnSync(process.execPath,['bin/dalan.mjs',...args],{cwd:repo,env:env(home,{DALAN_LOOPBACK:'1'}),encoding:'utf8'});
  assert.equal(once('init','--worker','local','--public-url','http://127.0.0.1:8799').status,0);
  const root=once('paths','--data-root').stdout.trim();fs.mkdirSync(root,{recursive:true,mode:0o700});
  const jobs=new Map();let sends=0;
  const server=http.createServer((req,res)=>{let body='';req.on('data',b=>{body+=b;});req.on('end',()=>{
    const say=(code,value)=>{res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(value));},url=new URL(req.url,'http://x');
    if(silent&&sends) return req.socket.destroy();
    if(url.pathname==='/admission') return say(200,{exists:jobs.has(url.searchParams.get('id'))});
    if(url.pathname!=='/submit') return say(404,{error:'not found'});
    const id=JSON.parse(body).assignment.request_id;sends++;
    if(notStored) return say(503,{error:'Dalan could not get this job ready',stored:false,request_certainty:'declined',code:'DOT_BRIDGE_INFRASTRUCTURE',reason:'GitHub mirror fetch failed'});
    const duplicate=jobs.has(id);if(stores) jobs.set(id,(jobs.get(id)??0)+1);
    if(conflict&&sends>1) return say(400,{error:'request_id conflict'});
    if(unclear) return say(400,{error:'something failed',request_certainty:'unconfirmed'});
    if(sends<=lose) return req.socket.destroy();
    say(200,{request_id:id,status:'queued',duplicate,execution:'none'});
  });});
  const socket=path.join(root,'admin.sock');
  await new Promise(done=>server.listen(socket,done));
  t.after(()=>{server.close();fs.rmSync(home,{recursive:true,force:true});});
  const submit=()=>new Promise(done=>{const child=spawn(process.execPath,['bin/dalan.mjs','submit','--stdin','--json','--worker','local','--consumer','owner-digest'],{cwd:repo,env:env(home)});
    let stdout='',stderr='';child.stdout.on('data',b=>{stdout+=b;});child.stderr.on('data',b=>{stderr+=b;});child.on('close',code=>done({code,stdout,stderr,error:()=>JSON.parse(stderr.trim().split('\n').at(-1))}));
    child.stdin.end(JSON.stringify({schema_version:1,request_id:'send_answer_fixture',brief:'one fixture',inputs:[],expected_output:'one result',execution_scope:'read-only'}));});
  const receipt=()=>fs.existsSync(ownerReceiptFile(path.join(root,'receipts'),'send_answer_fixture'));
  return {jobs,submit,socket,receipt,sends:()=>sends};
}

test('the job is there and only its reply was lost: the sender gets the reply',async t=>{
  const b=await bridge(t,{lose:1}),r=await b.submit();
  assert.equal(r.code,0,r.stderr);assert.equal(JSON.parse(r.stdout).request_id,'send_answer_fixture');
  assert.match(r.stderr,/the job was sent once, as send_answer_fixture/);assert.equal(b.jobs.size,1);assert.equal(b.sends(),2);
});
test('the job is there and no reply gets through: the sender is told that it was sent, and one command',async t=>{
  const b=await bridge(t,{lose:9}),r=await b.submit(),e=r.error();
  assert.equal(r.code,1);assert.match(e.error,/^The job was sent and Dalan has it, as send_answer_fixture/);assert.equal(e.request_certainty,undefined);
  assert.equal(e.fix.length,1);assert.match(e.fix[0],/^do not send it again; read it with: dalan get send_answer_fixture$/);
});
test('the job is there and each reply is an unclear failure: the local record that reads it stays',async t=>{
  const b=await bridge(t,{unclear:true}),r=await b.submit();
  assert.equal(r.code,1);assert.match(r.error().error,/^The job was sent and Dalan has it, as send_answer_fixture/);assert.equal(b.receipt(),true);
});
test('the ID belongs to another job: the sender reads that, not that the job was sent',async t=>{
  const b=await bridge(t,{lose:1,conflict:true}),r=await b.submit();
  assert.equal(r.code,1);assert.match(r.error().error,/request_id conflict/);assert.doesNotMatch(r.stderr,/The job was sent/);assert.equal(b.receipt(),false);
});
test('the job is not there yet: the sender is told how to find out and which ID to keep',async t=>{
  const b=await bridge(t,{lose:9,stores:false}),r=await b.submit(),e=r.error();
  assert.equal(r.code,1);assert.equal(e.request_certainty,'unconfirmed');assert.match(e.error,/not there yet; it may still arrive/);
  assert.match(e.fix[0],/dalan get send_answer_fixture$/);assert.match(e.fix[1],/the same ID never makes a second job/);assert.equal(b.sends(),1);
});
test('Dalan stops answering: the sender is told that nobody knows, not that the job is missing',async t=>{
  const b=await bridge(t,{lose:9,silent:true}),r=await b.submit(),e=r.error();
  assert.equal(r.code,1);assert.equal(e.request_certainty,'unconfirmed');assert.match(e.error,/^Dalan does not answer\. Whether the job arrived is not known; its ID is send_answer_fixture\.$/);
  assert.match(e.fix[0],/dalan get send_answer_fixture$/);assert.equal(b.sends(),1);
});
test('the bridge failed before it stored the job: nothing was sent, for the command line and for the agents\' tools',async t=>{
  const b=await bridge(t,{notStored:true}),r=await b.submit(),e=r.error();
  assert.equal(r.code,1);assert.equal(e.request_certainty,'declined');assert.equal(e.code,'send_not_stored');assert.match(e.fix[0],/same dalan submit command again/);assert.equal(b.sends(),1);
  const error=await adminRequest(b.socket,'/submit',{method:'POST',payload:{assignment:{request_id:'send_answer_fixture'}},token:'x'}).then(()=>assert.fail('no job'),x=>x);
  const said=requesterErrorFields(error,{mutationSent:true,action:'submit'});
  assert.deepEqual([said.code,said.request_certainty,said.acceptable],['send_not_stored','declined','yes_after_fix']);assert.match(said.error,/nothing was sent and no job exists/);
  // Without that fact a failed bridge stays unconfirmed.
  assert.equal(requesterErrorFields({kind:'http',http_status:503,request_certainty:'unconfirmed'},{mutationSent:true,action:'submit'}).request_certainty,'unconfirmed');
});
