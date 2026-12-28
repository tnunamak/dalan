#!/usr/bin/env node
// A finished result, or a worker's question, stays in sight of the work that asked for it, through the real bridge, command, MCP server and
// the hook that runs as a turn begins (docs/design/result-owner.md). All scenarios run before the test says which of them failed.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import readline from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {adminSocketPath} from '../src/admin-socket.mjs';
import {portFromListeningBanner} from '../src/test-support/port.mjs';
import {HAND_ON_MS} from '../src/work-owner.mjs';

const repo=resolve(import.meta.dirname,'..'), home=mkdtempSync(join(tmpdir(),'dalan-owner-'));
const env={...process.env,HOME:home,DALAN_LEGACY_PROFILE:'1',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_PORT:'0',NODE_ENV:'test',PATH:`${join(home,'bin')}:${process.env.PATH}`};
for(const name of Object.keys(env)) if(/^(CLAUDE_CODE_SESSION_ID|CODEX_THREAD_ID|DALAN_HOME|DALAN_CONSUMER|T3CODE_)/.test(name)) delete env[name];
const config=join(home,'.config','dot-bridge');
mkdirSync(config,{recursive:true}); mkdirSync(join(home,'bin'));
writeFileSync(join(config,'limits.json'),JSON.stringify({max_claimed_outer_assignments:8}),{mode:0o600});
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
async function submit(as,brief,...flags) {
  const id=`req_${randomUUID()}`, sent=await run([process.execPath,'bin/dalan.mjs','submit',...(flags.length?flags:['--consumer-waits']),'--stdin','--json'],{as,input:JSON.stringify(job(id,brief))});
  assert.equal(sent.code,0,sent.err); return id;
}
const finish=async id=>{ const {claim_id}=await rpc('claim',{request_id:id,claimant:'fixture'}); await rpc('finish',{request_id:id,claim_id,outcome:'completed',summary:'done',result:'the answer'}); return id; };
/** What an agent is shown as its next turn begins: every command that the plugin runs for a prompt, as Claude Code runs it. */
const promptHooks=JSON.parse(readFileSync(join(repo,'integrations/harnesses/claude/hooks/hooks.json'),'utf8')).hooks.UserPromptSubmit.flatMap(entry=>entry.hooks.map(hook=>hook.command));
async function turn(as) {
  const {CLAUDE_CODE_SESSION_ID,...rest}=as; let shown='';
  for(const command of promptHooks) {
    const hook=await run(['sh','-c',command],{as:{...rest,CLAUDE_PLUGIN_ROOT:join(repo,'integrations/harnesses/claude')},input:JSON.stringify({session_id:CLAUDE_CODE_SESSION_ID,hook_event_name:'UserPromptSubmit',prompt:'go on'})});
    assert.equal(hook.code,0,hook.err); if(hook.out) shown+=JSON.parse(hook.out).hookSpecificOutput?.additionalContext??'';
  }
  return shown;
}
const told=async(as,id)=>assert.ok((await turn(as)).includes(id),'the turn that began did not say what waits');
const silent=async(as,id)=>assert.ok(!(await turn(as)).includes(id),'an agent was told of a result that is not its own, or that it has read');
const person=async()=>{ const seen=await cli({},'status','--json'); assert.equal(seen.code,0,seen.err); return JSON.stringify(JSON.parse(seen.out).waiting_for_person??[]); };
const beforePerson=async id=>assert.ok((await person()).includes(id),'it does not stand on the person\'s list');
const notBeforePerson=async id=>assert.ok(!(await person()).includes(id),'it stands on the person\'s list too early, or after it was read');
/** The time after which the next one in the line hears of it: the stored result, and the day Dalan began to look, become that much older. */
function passes(id) {
  const db=new DatabaseSync(join(home,'.local','share','dot-bridge','bridge.db')), older=at=>new Date(Date.parse(at)-HAND_ON_MS-1000).toISOString();
  try { db.exec('PRAGMA busy_timeout=5000');
    db.prepare('UPDATE reports SET created_at=? WHERE request_id=?').run(older(db.prepare('SELECT created_at at FROM reports WHERE request_id=?').get(id).at),id);
    db.prepare('UPDATE work_owner_since SET at=?').run(older(db.prepare('SELECT at FROM work_owner_since').get().at)); db.exec('DELETE FROM work_owner_scan'); } finally { db.close(); }
}
const ask=async(id,purpose)=>{ const {claim_id,epoch}=await rpc('claim',{request_id:id,claimant:'fixture'}); await rpc('call_tool_write',{tool:'ask_question',idempotency_key:id,arguments:{request_id:id,claim_id,question_id:'Q1',text:'Which one?',...(purpose?{purpose}:{})},schema_hash:(await rpc('list_tools',{})).tools.find(tool=>tool.name==='ask_question').schema_hash}); return id; };
const read=async(as,id)=>{ const got=await cli(as,'get',id,'--json'); assert.equal(got.code,0,got.err); return JSON.parse(got.out); };

const scenarios={
  // Each of these happened.
  async 'a helper ended its turn, and the agent that started it hears of the result'() { const parent=session(), id=await finish(await offer(parent,'sent by a helper')); passes(id); await told(parent,id); await notBeforePerson(id); },
  async 'the session that waited has ended, and the result stands before the person'() { const id=await finish(await submit(session(),'its session ends')); await notBeforePerson(id); passes(id); await beforePerson(id);
    const words=await cli({},'status'); assert.match(words.out,new RegExp(`No agent took: .*${id}`)); await read({},id); await beforePerson(id); await read({DALAN_CONSUMER:'owner-digest'},id); await notBeforePerson(id); },
  async 'the sender named another reader, and hears of it all the same'() { const me=session(), id=await finish(await submit(me,'for the digest','--consumer','owner-digest','--action','Read it.')); await told(me,id); await read(me,id); await silent(me,id); },
  async 'nobody knows who sent it'() { const id=await finish(await submit({},'from a terminal','--consumer','owner-digest','--action','Read it.')); await beforePerson(id); },
  async 'the sender works on, and each turn says what waits until it is read'() { const me=session(randomUUID()), id=await finish(await submit(me,'works on')); await told(me,id); await told(me,id); await read(me,id); await silent(me,id); passes(id); passes(id); await notBeforePerson(id); },
  async 'the thread moved to another account'() { const thread=randomUUID(), id=await finish(await submit(session(thread),'moved')); await told(session(thread),id); },
  async 'a cancel says which question it ended, and before it the job does not look like one that nobody took'() { const me=session(randomUUID()), id=await ask(await submit(me,'asks'));
    const list=await cli(me,'jobs','--json'); assert.equal(JSON.parse(list.out).jobs.find(row=>row.request_id===id)?.waiting_on_answer?.question_id,'Q1','the list does not say that the job waits for an answer');
    const done=await cli(me,'cancel',id); assert.equal(done.code,0,done.err); assert.ok(done.out.includes('Q1'),`the reply does not name the question: ${done.out}`); },
  async 'a question that only a person may decide stands before the person at once'() { const id=await ask(await submit(session(randomUUID()),'asks a person'),'human_decision'); await beforePerson(id); },
  async 'a decision counts as a read'() { const me=session(randomUUID()), id=await finish(await submit(me,'decided')); const said=await cli(me,'decide',id,'not_useful'); assert.equal(said.code,0,said.err); await silent(me,id); },
  async 'a long turn hears of it with the next reply'() { const me=session(randomUUID()), id=await finish(await submit(me,'long turn')); passes(id); const reply=await cli(me,'status','--json'); assert.ok(reply.err.includes(id),`the reply did not say what waits: ${reply.err}`); JSON.parse(reply.out); },
  // The faults between two steps, and the promises to everybody else.
  async 'a question waits as the turn begins'() { const me=session(randomUUID()), id=await ask(await submit(me,'asks its sender')); await told(me,id); },
  async 'the bridge is killed after the result is stored'() { const me=session(randomUUID()), id=await finish(await submit(me,'killed')); await stop('SIGKILL'); await start(); await told(me,id); },
  async 'the bridge is killed after the hand-on, and still one agent answers'() { const parent=session(), id=await finish(await offer(parent,'killed after the hand-on')); passes(id); await told(parent,id); await stop('SIGKILL'); await start(); await told(parent,id); },
  async 'another agent never hears of it, and its look changes nothing'() { const me=session(randomUUID()), other=session(randomUUID()), id=await finish(await submit(me,'not for others')); await silent(other,id);
    assert.equal((await cli(other,'inbox','--all','--json')).code,0); await read(other,id); await told(me,id); },
  // Last: these jobs fill the first page of `dalan jobs`.
  async 'the full status command lists 120 unread results, including ones outside the usual page'() {
    const db=new DatabaseSync(join(home,'.local','share','dot-bridge','bridge.db')), at=new Date().toISOString();
    const ids=Array.from({length:120},(_,n)=>`fixture_unread_${String(n+1).padStart(3,'0')}`);
    try {
      db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
      for(const [n,id] of ids.entries()) {
        db.prepare("INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,source,task_kind,target_worker,consumer) VALUES(?,'{}','h','','','finished',?,'agent','review','dot','owner-digest')").run(id,at);
        db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)").run(id,`claim_${n}`,`report_${randomUUID()}`,at);
      }
      db.exec('COMMIT');
      const limited=await cli({},'status','--json'), full=await cli({},'status','--all','--json');
      assert.equal(limited.code,0,limited.err); assert.equal(full.code,0,full.err);
      const a=JSON.parse(limited.out).waiting_for_person,b=JSON.parse(full.out).waiting_for_person;
      assert.ok(a.count>=120); assert.equal(a.items.length,50); assert.equal(a.items_omitted,a.count-50);
      assert.equal(a.items_next,'dalan status --all --json');
      assert.equal(b.count,a.count); assert.equal(b.items.length,b.count); assert.equal(b.items_omitted,0);
      const listed=new Set(b.items.map(item=>item.request_id)); assert.deepEqual(ids.filter(id=>!listed.has(id)),[]);
      console.log(`dalan status --all --json: ${b.count} unread, ${b.items.length} listed, ${b.items_omitted} omitted; ${b.items[0].request_id} to ${b.items.at(-1).request_id}`);
    } finally {
      if(db.isTransaction) db.exec('ROLLBACK');
      for(const id of ids)db.prepare('INSERT OR REPLACE INTO work_reads VALUES(?,?,1)').run(id,at);
      db.close();
    }
  },
};
/** As the `dalan` helper of Claude Code does it: over the MCP server of the session that the helper works for. */
async function offer(as,brief) {
  const mcp=spawn(process.execPath,['bin/dalan.mjs','mcp'],{cwd:repo,env:{...env,...as,DOT_ACP_SOCKET:adminSocketPath(join(home,'.local','share','dot-bridge')),DOT_ACP_SECRET_FILE:join(config,'acp-secret')},stdio:['pipe','pipe','ignore']}), open=new Map(); let n=0;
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
