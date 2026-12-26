#!/usr/bin/env node
// A finished result, or a worker's question, stays in sight of the work that asked for it, through the real bridge, command, MCP server and
// session-start hook. Each scenario is a way in which a result was lost in real use (docs/design/result-owner.md), and names what an agent
// sees when its next session begins. All scenarios run before the test says which of them failed.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import readline from 'node:readline';
import {portFromListeningBanner} from '../src/test-support/port.mjs';

const repo=resolve(import.meta.dirname,'..'), home=mkdtempSync(join(tmpdir(),'dalan-owner-'));
const env={...process.env,HOME:home,DALAN_LEGACY_PROFILE:'1',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_PORT:'0',PATH:`${join(home,'bin')}:${process.env.PATH}`};
for(const name of Object.keys(env)) if(/^(CLAUDE_CODE_SESSION_ID|CODEX_THREAD_ID|DALAN_HOME|DALAN_CONSUMER|T3CODE_)/.test(name)) delete env[name];
const config=join(home,'.config','dot-bridge');
mkdirSync(config,{recursive:true}); mkdirSync(join(home,'bin'));
writeFileSync(join(config,'limits.json'),JSON.stringify({max_claimed_outer_assignments:20}),{mode:0o600});
writeFileSync(join(home,'bin','dalan'),`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(repo,'bin/dalan.mjs'))} "$@"\n`,{mode:0o755});

let bridge, rpc;
async function start() {
  bridge=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']}); let output='';
  bridge.stderr.on('data',b=>{output+=b;});
  const port=await new Promise((done,no)=>{ bridge.stdout.on('data',b=>{ output+=b; const found=portFromListeningBanner(output); if(found) done(found); });
    bridge.once('exit',code=>no(new Error(`the bridge ended with ${code}: ${output.slice(-1500)}`))); });
  const secret=readFileSync(join(config,'env'),'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  rpc=async(name,args)=>{ const reply=await (await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}})})).json();
    assert.ok(!reply.error&&reply.result?.isError!==true,`${name}: ${JSON.stringify(reply).slice(0,600)}`);
    return reply.result.structuredContent??JSON.parse(reply.result.content[0].text); };
}
async function stop(signal='SIGTERM') { if(bridge.exitCode!==null||bridge.signalCode!==null) return; bridge.kill(signal); await once(bridge,'exit'); }
function run(argv,{input='',as={}}={}) { return new Promise(done=>{ const child=spawn(argv[0],argv.slice(1),{cwd:repo,env:{...env,...as}}); let out='',err='';
  child.stdout.on('data',b=>{out+=b;}); child.stderr.on('data',b=>{err+=b;}); child.on('close',code=>done({code,out,err})); child.stdin.end(input); }); }
const cli=(as,...args)=>run([process.execPath,'bin/dalan.mjs',...args],{as});

const session=thread=>({CLAUDE_CODE_SESSION_ID:randomUUID(),...(thread?{T3CODE_THREAD_ID:thread}:{})});
const job=(id,brief)=>({schema_version:1,request_id:id,brief,inputs:[],expected_output:'answer',execution_scope:'read-only'});
async function submit(as,brief) {
  const id=`req_${randomUUID()}`, sent=await run([process.execPath,'bin/dalan.mjs','submit','--consumer-waits','--stdin','--json'],{as,input:JSON.stringify(job(id,brief))});
  assert.equal(sent.code,0,sent.err); return id;
}
const finish=async id=>{ const {claim_id}=await rpc('claim',{request_id:id,claimant:'fixture'}); await rpc('finish',{request_id:id,claim_id,outcome:'completed',summary:'done',result:'the answer'}); return id; };
/** What an agent is shown as a session of its begins. `source` is the word that Claude Code gives the hook. */
async function begins(as,source='startup') {
  const {T3CODE_THREAD_ID,CLAUDE_CODE_SESSION_ID}=as;
  const hook=await run([process.execPath,'integrations/harnesses/claude/session-start-inbox.mjs'],{as:T3CODE_THREAD_ID?{T3CODE_THREAD_ID}:{},input:JSON.stringify({session_id:CLAUDE_CODE_SESSION_ID,source})});
  assert.equal(hook.code,0,hook.err); return hook.out?JSON.parse(hook.out).systemMessage:'';
}
const told=async(as,id,source)=>assert.ok((await begins(as,source)).includes(id),'the session that began was not told');
const silent=async(as,id,source)=>assert.ok(!(await begins(as,source)).includes(id),'a session was told of a result that is not its own, or twice');

const scenarios={
  async 'the thread moved to another account'() { const thread=randomUUID(), before=session(thread), id=await finish(await submit(before,'moved')); await told(session(thread),id); },
  async 'the context was compacted after it was told'() { const me=session(randomUUID()), id=await finish(await submit(me,'compacted')); await told(me,id); await silent(me,id,'resume'); await told(me,id,'compact'); },
  async 'another agent listed the inbox first'() { const me=session(randomUUID()), id=await finish(await submit(me,'listed')); assert.equal((await cli(session(),'inbox','--all','--json')).code,0); await told(me,id); },
  async 'another agent read the result first'() { const me=session(randomUUID()), id=await finish(await submit(me,'read by another')); assert.equal((await cli(session(),'get',id,'--json')).code,0); await told(me,id); },
  async 'a helper outside T3 sent the job and has ended'() { const me=session(), id=await offer(me,'sent by a helper'); await finish(id); await told(me,id); },
  async 'a question waits as the session begins'() { const me=session(randomUUID()), id=await submit(me,'asks'), {claim_id,epoch}=await rpc('claim',{request_id:id,claimant:'fixture'});
    await rpc('ask_question',{request_id:id,claim_id,epoch,question_id:'Q1',text:'Which one?'}); await told(me,id); },
  async 'the bridge is killed after the result is stored'() { const me=session(randomUUID()), id=await finish(await submit(me,'killed')); await stop('SIGKILL'); await start(); await told(me,id); },
  async 'its own read ends it, and another agent never hears of it'() { const me=session(randomUUID()), id=await finish(await submit(me,'own read')); await silent(session(randomUUID()),id); await silent(session(),id);
    assert.equal((await cli(me,'get',id,'--json')).code,0); await silent(me,id); await silent(me,id,'compact'); },
};
/** As the `dalan` helper of Claude Code does it: over the MCP server of the session that the helper works for. */
async function offer(as,brief) {
  const mcp=spawn(process.execPath,['bin/dalan.mjs','mcp'],{cwd:repo,env:{...env,...as},stdio:['pipe','pipe','ignore']}), open=new Map(); let n=0;
  readline.createInterface({input:mcp.stdout}).on('line',line=>{ const frame=JSON.parse(line); open.get(frame.id)?.(frame); });
  const ask=(method,params)=>new Promise((done,no)=>{ const id=++n; setTimeout(()=>no(new Error(`no answer to ${method}`)),30_000).unref(); open.set(id,done); mcp.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n'); });
  try {
    await ask('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'0'}}); mcp.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const id=`req_${randomUUID()}`, reply=(await ask('tools/call',{name:'dalan_work_offer',arguments:{assignment:job(id,brief),action:'Read it.'}})).result;
    assert.notEqual(reply.isError,true,JSON.stringify(reply).slice(0,600)); return id;
  } finally { mcp.kill(); await once(mcp,'exit'); }
}

const failed=[], only=process.argv[2];
try {
  await start();
  for(const [name,scenario] of Object.entries(scenarios)) if(!only||name.includes(only))
    try { await scenario(); console.log(`holds: ${name}`); } catch(error) { failed.push(name); console.log(`FAILS: ${name}: ${error.message.split('\n')[0]}`); }
} finally { await stop(); rmSync(home,{recursive:true,force:true}); }
assert.deepEqual(failed,[]);
