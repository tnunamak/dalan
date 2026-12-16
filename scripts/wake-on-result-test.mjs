// Wake on result, offline: session identity, the inspector, the Store ledger's permit and caps (2 per chain, 4 per session, 8 per
// owner, a 15 minute window), and a resume through a fake `claude`.
// Real wake.mjs, real resume destination, real `dalan resume-run`; fake store and fake Claude Code processes. No model turn.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import { test, after } from 'node:test';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-wake-'));
const home=path.join(root,'home'), binDir=path.join(root,'bin'), configDir=path.join(home,'.config/dot-bridge');
const dataDir=path.join(home,'.local/share/dot-bridge'), claudeConfig=path.join(root,'claude-config');
const fixture=path.join(repo,'scripts/fixtures/wake-fake-claude.mjs'), callLog=path.join(root,'claude-calls.jsonl');
for(const dir of [home,binDir,configDir,dataDir,claudeConfig]) fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(path.join(binDir,'claude'),`#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,{mode:0o755});
Object.assign(process.env,{HOME:home,DALAN_HOME:home,PATH:`${binDir}${path.delimiter}${process.env.PATH}`,CLAUDE_CONFIG_DIR:claudeConfig,
  FAKE_CLAUDE_LOG:callLog,DALAN_RESUME_RUN_TIMEOUT_MS:'1500',WAKE_CONFIG:configDir,WAKE_DATA:dataDir,WAKE_TEST_QUALIFIED:'1'});
delete process.env.CLAUDE_CODE_SESSION_ID;
const wake=await import('../src/wake.mjs');
const {W2_LIMITS,W2_OWNER,createW2Effects,migrateW2Effects}=await import('../src/w2-effects.mjs');
const {createDestinations,parseDelivery}=await import('../src/destinations/index.mjs');
const sessions=[];
after(()=>{ for(const s of sessions) try { s.kill('SIGKILL'); } catch {} fs.rmSync(root,{recursive:true,force:true}); });

const calls=()=>fs.existsSync(callLog)?fs.readFileSync(callLog,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l)):[];
const resetCalls=()=>fs.rmSync(callLog,{force:true});
// A live fake Claude Code process (its argv0 is "claude"). Returns what it printed; end() closes it and waits for the exit.
async function session(id,steps,env={}) {
  const child=spawn(process.execPath,[fixture],{argv0:'claude',stdio:['pipe','pipe','inherit'],
    env:{...process.env,...(id?{CLAUDE_CODE_SESSION_ID:id}:{}),WAKE_STEPS:JSON.stringify(steps),...env}});
  sessions.push(child);
  let text=''; for await (const chunk of child.stdout) { text+=chunk; if(text.includes('\n')) break; }
  return {pid:child.pid,out:JSON.parse(text),
    end:async()=>{ const done=once(child,'exit'); child.stdin.end(); await done; }};
}
const wakeOn=on=>wake.setWake(configDir,'claude',on);

// The bridge side: a fake store around the real resume destination, inspector, gate and runner, with the real W2 ledger on an
// in-memory database (the ledger's own gates are tested in w2-effects-test; here quiet hours and installation are open).
function bridge({now=Date.now,qualified=()=>true,inspect,run}={}) {
  const held=new Map(), retired=[], entries=new Set(), rows=new Map(), readyAt=new Map();
  const db=new DatabaseSync(':memory:'); migrateW2Effects(db); db.exec('CREATE TABLE continuing_subagent_jobs(subagent_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE)');
  const rootOf=id=>{ let row=rows.get(id); for(let i=0;i<32;i++) { const prior=row?.follows?.request_id??row?.revises?.request_id; if(!prior||!rows.get(prior)) break; row=rows.get(prior); } return row?.request_id??id; };
  const effects=createW2Effects({db,clock:()=>now(),rootOf,readyOf:(requestId,eventId)=>readyAt.get(eventId)??null,gates:{check:()=>null}});
  // The owner turned wake on; each job below is submitted after it (v3:434: only such a job derives a session binding).
  effects.bind({owner:W2_OWNER,kind:'continue',route:'harness:claude',enabled:true,maxUnitCost:1});
  // R-23: bind() takes its own clock() for the master binding's updated_ms; stamp submits strictly after the stored
  // value, not after a clock read taken before bind, or a millisecond tick makes created_at equal updated_ms and the
  // strict submitted > updated_ms reserve check suppresses the wake.
  const onAt=db.prepare("SELECT updated_ms FROM w2_bindings WHERE owner_ref=? AND kind='continue' AND route='harness:claude'").get(W2_OWNER).updated_ms;
  const store={get:id=>rows.get(id),paused:()=>false,deliveryAttemptIsCurrent:()=>true,db,w2Effects:effects,
    transaction:fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(error) { db.exec('ROLLBACK'); throw error; } },
    holdDelivery:(id,reason)=>held.set(id,{...held.get(id),id,request_id:id.replace(/^n_/,''),kind:'t3',held_kind:'t3',created_at:'1',reason}),
    quietDelivery(){},heldDeliveries:()=>[...held.values()],retireHeld:(id,reason,opts)=>{retired.push([id,reason,opts]);held.delete(id);},
    releaseHeld:id=>held.delete(id)};
  const ledger={key:(...p)=>JSON.stringify(p),has:k=>entries.has(k),record:k=>entries.add(k)};
  const gate=wake.createWakeGate({configDir,qualified});
  const dest=createDestinations({store,ackLedger:ledger,resumeBridgeHome:dataDir,now,wakeGate:gate,...(run?{runResume:run}:{}),
    resumeCommands:{claude:[process.execPath,path.join(repo,'bin/dalan.mjs'),'resume-run','claude','{session_id}','{effect_id}','{prompt}']},
    inspectResumeSession:inspect??(async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,...wake.inspectClaudeSession({dataDir,sessionId})}))});
  return {held,retired,gate,rows,effects,db,
    async submit(requestId,route,extra={}) {
      const d=await dest.for(parseDelivery(route));
      const row={request_id:requestId,status:'finished',delivery_mode:route,thread_id:null,environment_id:null,
        target_worker:'w',report:{outcome:'completed',summary:'done'},parent_generation:await d.capture(parseDelivery(route)),
        created_at:new Date(Math.max(now(),onAt+1)).toISOString(),...extra};
      rows.set(requestId,row); readyAt.set(`n_${requestId}`,extra.readyMs??now());
      return {d,row,item:{id:`n_${requestId}`,request_id:requestId,kind:'t3'}};
    },
    send:({d,item})=>d.send(item,{started:{attempt_id:'a'}}),
    release:({d})=>d.releaseHeld()};
}
const dispositions=b=>b.db.prepare('SELECT request_id,state,reason FROM w2_effects ORDER BY rowid').all().map(r=>({...r}));

test('only the first transcript entrypoint can arm a Claude wake',()=>{
  const dir=path.join(root,'entrypoint-cases','projects','proj');
  fs.mkdirSync(dir,{recursive:true});
  const timestamp='2026-01-01T00:00:00.000Z';
  const cases=[
    ['0a88d798-dc7b-45dd-a5c3-430c59760011','cli','sdk-cli',false,'terminal'],
    ['0a88d798-dc7b-45dd-a5c3-430c59760012','sdk-cli','cli',true,'non-terminal'],
    // Changed expectation (P2-3): no entrypoint on the first conversation record is unknown, not native-followed.
    ['0a88d798-dc7b-45dd-a5c3-430c59760013',undefined,'cli',undefined,'unknown'],
    // W2cont-R14: a present-but-null or non-string entrypoint is unknown, not non-terminal.
    ['0a88d798-dc7b-45dd-a5c3-430c59760014',null,'cli',undefined,'unknown'],
    ['0a88d798-dc7b-45dd-a5c3-430c59760015',42,'cli',undefined,'unknown'],
  ];
  for(const [i,[sessionId,first,latest,nativeFollower,sessionClass]] of cases.entries()){
    const transcriptPath=path.join(dir,`${sessionId}.jsonl`);
    fs.writeFileSync(transcriptPath,[{type:'user',timestamp,entrypoint:first},{type:'user',timestamp,entrypoint:latest}]
      .map(row=>JSON.stringify(row)).join('\n')+'\n',{mode:0o600});
    wake.recordSession(dataDir,{pid:2_000_000_000+i,sessionId,transcriptPath,configDir:path.dirname(path.dirname(dir))});
    const historic=wake.inspectClaudeSession({dataDir,sessionId});
    assert.equal(historic.nativeFollower,nativeFollower);
    assert.equal(historic.sessionClass,sessionClass);
    const route=`resume:claude:${sessionId}`;
    // Only a terminal session keeps its route; non-terminal and unknown are both inbox-only (P2-3).
    assert.equal(wake.returnRoute({dataDir,returnTo:route}),sessionClass==='terminal'?route:'none');
  }
});

test('metadata records before the first entrypoint do not decide the class',()=>{
  // Real Claude Code transcripts open with records that carry no entrypoint (custom-title, session-owner, queue-operation).
  const dir=path.join(root,'entrypoint-meta','projects','proj');
  fs.mkdirSync(dir,{recursive:true});
  const timestamp='2026-01-01T00:00:00.000Z';
  const cases=[
    ['0a88d798-dc7b-45dd-a5c3-430c59760021',[{type:'custom-title',customTitle:'x'},{type:'user',timestamp,entrypoint:'cli'},{type:'user',timestamp,entrypoint:'sdk-cli'}],false,'terminal'],
    ['0a88d798-dc7b-45dd-a5c3-430c59760022',[{type:'session-owner'},{type:'queue-operation',timestamp},{type:'user',timestamp,entrypoint:'t3-code'},{type:'user',timestamp,entrypoint:'cli'}],true,'non-terminal'],
    // Changed expectation (P2-3): a conversation record with no entrypoint is unknown, not native-followed.
    ['0a88d798-dc7b-45dd-a5c3-430c59760023',[{type:'custom-title',customTitle:'x'},{type:'user',timestamp},{type:'user',timestamp,entrypoint:'cli'}],undefined,'unknown'],
  ];
  for(const [i,[sessionId,rows,nativeFollower,sessionClass]] of cases.entries()){
    const transcriptPath=path.join(dir,`${sessionId}.jsonl`);
    fs.writeFileSync(transcriptPath,rows.map(row=>JSON.stringify(row)).join('\n')+'\n',{mode:0o600});
    wake.recordSession(dataDir,{pid:2_000_000_100+i,sessionId,transcriptPath,configDir:path.dirname(path.dirname(dir))});
    const inspected=wake.inspectClaudeSession({dataDir,sessionId});
    assert.equal(inspected.nativeFollower,nativeFollower,sessionId);
    assert.equal(inspected.sessionClass,sessionClass,sessionId);
  }
});

test('no inspector means an inbox-only return even for an explicit route',()=>{
  assert.equal(wake.returnRoute({dataDir,returnTo:'resume:codex:unknown-session'}),'none');
});

// R-16: the ancestor walk stops at the nearest requester host. A Codex process started from a Claude Code terminal is the
// session that asked, so the Claude session above it must not take the result; a plain Claude ancestor still does.
test('the nearest host decides: a Codex-like process between the server and a Claude ancestor yields no claude route',async()=>{
  const hostScript=path.join(root,'nested-host.mjs');
  fs.writeFileSync(hostScript,[
    "import fs from 'node:fs'; import path from 'node:path';",
    "import {spawn,spawnSync} from 'node:child_process';",
    "if(!process.env.NESTED_IS_MIDDLE){",
    "  const dir=path.join(process.env.CLAUDE_CONFIG_DIR,'projects','proj'); fs.mkdirSync(dir,{recursive:true});",
    "  fs.writeFileSync(path.join(dir,process.env.CLAUDE_CODE_SESSION_ID+'.jsonl'),JSON.stringify({type:'user',entrypoint:'cli',timestamp:'2026-01-01T00:00:00.000Z',message:{role:'user',content:'hi'}})+'\\n');",
    "}",
    "if(process.env.NESTED_MIDDLE&&!process.env.NESTED_IS_MIDDLE){",
    "  const child=spawn(process.execPath,[process.argv[1]],{argv0:process.env.NESTED_MIDDLE,stdio:['ignore','pipe','inherit'],env:{...process.env,NESTED_IS_MIDDLE:'1'}});",
    "  child.stdout.pipe(process.stdout); child.on('exit',code=>process.exit(code??1));",
    "} else {",
    "  const probe=spawnSync(process.execPath,['--input-type=module','-e',`import {callerWakeDecision,currentSession} from ${JSON.stringify(process.env.WAKE_MODULE)}; const dataDir=process.env.WAKE_DATA; const decision=callerWakeDecision({dataDir}); const session=currentSession({dataDir}); process.stdout.write(JSON.stringify({decision,session:session?.session_id??null}));`],{encoding:'utf8',env:process.env});",
    "  process.stdout.write(probe.stdout||JSON.stringify({error:probe.stderr}));",
    "}",
  ].join('\n'));
  const nested=(name,middle,sessionId)=>new Promise((resolve,reject)=>{
    const data=path.join(root,name); fs.mkdirSync(data,{recursive:true});
    const child=spawn(process.execPath,[hostScript],{argv0:'claude',stdio:['ignore','pipe','inherit'],
      env:{...process.env,CLAUDE_CODE_SESSION_ID:sessionId,WAKE_DATA:data,WAKE_MODULE:path.join(repo,'src/wake.mjs'),...(middle?{NESTED_MIDDLE:middle}:{}),...(middle?{}:{NESTED_MIDDLE:''})}});
    sessions.push(child);
    let text=''; child.stdout.on('data',b=>{text+=b;}); child.on('error',reject);
    child.on('exit',()=>{ try { resolve({out:JSON.parse(text),data}); } catch { reject(new Error(text)); } });
  });
  const plainId='5b8e2f10-3a4c-4d5e-8f60-1a2b3c4d5e6f';
  const plain=await nested('nearest-plain',null,plainId);
  assert.equal(plain.out.decision.route,`resume:claude:${plainId}`,'a plain Claude ancestor still yields its route');
  assert.equal(plain.out.session,plainId);
  const nestedId='6c9f3011-4b5d-4e6f-9071-2b3c4d5e6f70';
  const under=await nested('nearest-codex','codex',nestedId);
  assert.equal(under.out.decision.route,'none','the nearest host is not Claude Code, so no claude route');
  assert.equal(under.out.decision.reason,'session_not_resumable','the receipt can say why there is no route');
  assert.equal(under.out.session,null,'no Claude session is recorded for a job another host asked for');
  assert.deepEqual(wake.readRecords(under.data),[],'the parent Claude session gets no record from this job');
});


// R-16 review fixes: stale per-pid files must not class a reused pid as Claude, a runtime-wrapped harness entry still
// counts as that harness, and the nearest Claude process's own hook record beats an inherited session id.
async function nestedFix(name,mode,sessionId,extra={}) {
  const hostScript=path.join(root,'nested-host-fix.mjs');
  const body=[
    "import fs from 'node:fs'; import path from 'node:path';",
    "import {spawn,spawnSync} from 'node:child_process';",
    "const mode=process.env.NESTED_MODE, middle=process.env.NESTED_IS_MIDDLE;",
    "if(!middle){",
    "  const dir=path.join(process.env.CLAUDE_CONFIG_DIR,'projects','proj'); fs.mkdirSync(dir,{recursive:true});",
    "  for(const id of [process.env.CLAUDE_CODE_SESSION_ID,process.env.HOOK_SESSION_ID].filter(Boolean))",
    "    fs.writeFileSync(path.join(dir,id+'.jsonl'),JSON.stringify({type:'user',entrypoint:'cli',timestamp:'2026-01-01T00:00:00.000Z',message:{role:'user',content:'hi'}})+'\\n');",
    "  if(mode==='hook'){ const {recordSession}=await import(process.env.WAKE_MODULE);",
    "    recordSession(process.env.WAKE_DATA,{pid:process.pid,sessionId:process.env.HOOK_SESSION_ID}); }",
    "  if(mode==='session-file'){ const own=path.join(process.env.CLAUDE_CONFIG_DIR,'sessions'); fs.mkdirSync(own,{recursive:true});",
    "    const dir=path.join(process.env.CLAUDE_CONFIG_DIR,'projects','proj');",
    "    fs.writeFileSync(path.join(dir,process.env.HOOK_SESSION_ID+'.jsonl'),JSON.stringify({type:'user',entrypoint:'cli',timestamp:'2026-01-01T00:00:00.000Z'})+'\\n');",
    "    const stat=(()=>{try{const s=fs.readFileSync('/proc/self/stat','utf8');return s.slice(s.lastIndexOf(')')+2).split(' ')[19];}catch{return undefined;}})();",
    "    fs.writeFileSync(path.join(own,process.pid+'.json'),JSON.stringify({pid:process.pid,sessionId:process.env.HOOK_SESSION_ID,procStart:stat})); }",
    "  if(mode==='env-elsewhere'){ const {recordSession}=await import(process.env.WAKE_MODULE);",
    "    recordSession(process.env.WAKE_DATA,{pid:process.ppid,sessionId:process.env.CLAUDE_CODE_SESSION_ID}); }",
    "  if(mode==='env-elsewhere-null'){ const rec=path.join(process.env.WAKE_DATA,'wake','sessions'); fs.mkdirSync(rec,{recursive:true});",
    "    fs.writeFileSync(path.join(rec,process.ppid+'.json'),JSON.stringify({harness:'claude',session_id:process.env.CLAUDE_CODE_SESSION_ID,pid:process.ppid,proc_start:null})); }",
    "}",
    "if(middle&&mode==='stale'){",
    "  const rec=path.join(process.env.WAKE_DATA,'wake','sessions'); fs.mkdirSync(rec,{recursive:true});",
    "  fs.writeFileSync(path.join(rec,process.pid+'.json'),JSON.stringify({harness:'claude',session_id:process.env.CLAUDE_CODE_SESSION_ID,pid:process.pid,proc_start:'stale-start'}));",
    "  const own=path.join(process.env.CLAUDE_CONFIG_DIR,'sessions'); fs.mkdirSync(own,{recursive:true});",
    "  fs.writeFileSync(path.join(own,process.pid+'.json'),JSON.stringify({pid:process.pid,session_id:process.env.CLAUDE_CODE_SESSION_ID,proc_start:'stale-start'}));",
    "}",
    "if(middle&&mode==='stale-unnamed'){",
    "  const own=path.join(process.env.CLAUDE_CONFIG_DIR,'sessions'); fs.mkdirSync(own,{recursive:true});",
    "  fs.writeFileSync(path.join(own,process.pid+'.json'),JSON.stringify({pid:process.pid,sessionId:process.env.CLAUDE_CODE_SESSION_ID,procStart:'1'}));",
    "}",
    "if(mode!=='hook'&&mode!=='session-file'&&mode!=='env-elsewhere'&&mode!=='env-elsewhere-null'&&!middle){",
    "  const wrapped=mode==='node-codex'||mode==='node-flag-codex';",
    "  const child=spawn(process.execPath,[...(mode==='node-flag-codex'?['--max-old-space-size=4096']:[]),wrapped?process.env.CODEX_ENTRY:process.argv[1]],",
    "    {argv0:wrapped?'node':mode==='stale-unnamed'?'sh':'codex',stdio:['ignore','pipe','inherit'],env:{...process.env,NESTED_IS_MIDDLE:'1'}});",
    "  child.stdout.pipe(process.stdout); child.on('exit',code=>process.exit(code??1));",
    "} else {",
    "  const probe=spawnSync(process.execPath,['--input-type=module','-e',`import {callerWakeDecision,currentSession} from ${JSON.stringify(process.env.WAKE_MODULE)}; const dataDir=process.env.WAKE_DATA; const decision=callerWakeDecision({dataDir}); const session=currentSession({dataDir}); process.stdout.write(JSON.stringify({decision,session:session?.session_id??null}));`],{encoding:'utf8',env:process.env});",
    "  process.stdout.write(probe.stdout||JSON.stringify({error:probe.stderr}));",
    "}",
  ].join('\n');
  fs.writeFileSync(hostScript,body);
  const codexEntry=path.join(root,'codex.js'); fs.writeFileSync(codexEntry,body);
  return new Promise((resolve,reject)=>{
    const data=path.join(root,name); fs.mkdirSync(data,{recursive:true});
    const child=spawn(process.execPath,[hostScript],{argv0:'claude',stdio:['ignore','pipe','inherit'],
      env:{...process.env,CLAUDE_CODE_SESSION_ID:sessionId,WAKE_DATA:data,WAKE_MODULE:path.join(repo,'src/wake.mjs'),
        NESTED_MODE:mode,CODEX_ENTRY:codexEntry,...extra}});
    sessions.push(child);
    let text=''; child.stdout.on('data',b=>{text+=b;}); child.on('error',reject);
    child.on('exit',()=>{ try { resolve({out:JSON.parse(text),data,pid:child.pid}); } catch { reject(new Error(text)); } });
  });
}
const parentSessionId='7d0a4112-5c6e-4f70-8a82-3c4d5e6f7081';
// R-32: a numeric procStart is only comparable against /proc. The platform cannot be faked here, so
// the comparison is a unit seam: no stat fields (macOS) keeps the pid-only check instead of losing
// the session to a date string that can never equal the number.
test('a session file start is compared only where /proc gave it',()=>{
  assert.equal(wake.sessionFileStartMatches(12345,null),true,'no /proc: pid-only, the file still counts');
  assert.equal(wake.sessionFileStartMatches('12345',null),true);
  const fields=Array(20).fill('0'); fields[19]='12345';
  assert.equal(wake.sessionFileStartMatches(12345,fields),true,'same incarnation');
  assert.equal(wake.sessionFileStartMatches(999,fields),false,'a reused pid still fails where /proc exists');
  assert.equal(wake.sessionFileStartMatches(undefined,null),true);
  assert.equal(wake.sessionFileStartMatches(null,fields),true);
  // P2-3: matching-or-uncheckable is not verified. Only a positive start match may prefer the
  // sessions file over the inherited env id; no /proc (macOS) or no start is unverified.
  assert.equal(wake.sessionFileStartVerified(12345,null),false,'no /proc: start cannot be verified');
  assert.equal(wake.sessionFileStartVerified('12345',null),false);
  assert.equal(wake.sessionFileStartVerified(12345,fields),true,'same incarnation is verified');
  assert.equal(wake.sessionFileStartVerified(999,fields),false);
  assert.equal(wake.sessionFileStartVerified(undefined,fields),false,'no start is unverified');
  assert.equal(wake.sessionFileStartVerified(null,null),false);
});
// R-32: runtime flags and a `run` subcommand before the entry still classify as that host.
test('a runtime flag or run subcommand before the entry still names the host',()=>{
  assert.equal(wake.hostNameFromArgs(['node','--max-old-space-size=4096','/x/codex.js']),'codex');
  assert.equal(wake.hostNameFromArgs(['node','--max-old-space-size','4096','/x/codex.js']),'codex');
  assert.equal(wake.hostNameFromArgs(['bun','run','codex']),'codex');
  assert.equal(wake.hostNameFromArgs(['deno','run','--allow-read','/x/gemini.js']),'gemini');
  assert.equal(wake.hostNameFromArgs(['node','/x/codex.js']),'codex');
  assert.equal(wake.hostNameFromArgs(['node','/x/other.js','codex']),'node','a later argument naming a host is not the entry');
  assert.equal(wake.hostNameFromArgs(['codex']),'codex');
  assert.equal(wake.hostNameFromArgs(['sh','-c','codex']),'sh');
  // P1-1: a value flag's path value is not the entry; the real host entry after it decides.
  for(const flag of ['--cpu-prof-dir','--heap-prof-dir','--diagnostic-dir','--report-dir'])
    assert.equal(wake.hostNameFromArgs(['node',flag,'/tmp/prof','/x/codex.js']),'codex',flag);
  assert.equal(wake.hostNameFromArgs(['node','--cpu-prof-name','codex','/x/other.js']),'node');
  assert.equal(wake.hostNameFromArgs(['node','--inspect-port','9229','/x/codex.js']),'codex');
  assert.equal(wake.hostNameFromArgs(['node','--env-file','.env','/x/codex.js']),'codex');
  assert.equal(wake.hostNameFromArgs(['node','--conditions','codex','/x/other.js']),'node');
  assert.equal(wake.hostNameFromArgs(['node','-C','codex','/x/other.js']),'node');
  assert.equal(wake.hostNameFromArgs(['node','--import','codex','/x/other.js']),'node');
  assert.equal(wake.hostNameFromArgs(['node','-r','codex','/x/other.js']),'node');
  assert.equal(wake.hostNameFromArgs(['node','--input-type','module','/x/codex.js']),'codex');
  assert.equal(wake.hostNameFromArgs(['deno','run','--allow-read','--allow-write','--allow-net','--allow-env','--allow-run','--allow-sys','--allow-ffi','--unstable','/x/codex.js']),'codex','no fixed flag cap');
  // P1-2: a flag value or a script argument naming a host does not invent that host.
  assert.equal(wake.hostNameFromArgs(['node','--title','codex','/x/other.js']),'node');
  assert.equal(wake.hostNameFromArgs(['node','--title=codex','/x/other.js']),'node');
  assert.equal(wake.hostNameFromArgs(['node','-e','codex']),'node');
  assert.equal(wake.hostNameFromArgs(['node','--eval','codex']),'node');
  assert.equal(wake.hostNameFromArgs(['node','-p','codex']),'node');
  assert.equal(wake.hostNameFromArgs(['node','--print','codex']),'node');
  assert.equal(wake.hostNameFromArgs(['node','other','codex']),'node','extensionless entry is the entry');
  assert.equal(wake.hostNameFromArgs(['node','run','codex']),'node','node has no run subcommand');
  assert.equal(wake.hostNameFromArgs(['bun','run','other','codex']),'bun');
  assert.equal(wake.hostNameFromArgs(['deno','run','--allow-read=/tmp','/x/codex.js']),'codex');
  assert.equal(wake.hostNameFromArgs(['node','--inspect','/x/codex.js']),'codex','optional-value flag takes no space value');
  assert.equal(wake.hostNameFromArgs(['node','--','/x/codex.js']),'codex');
});
test('stale record and sessions files on a reused Codex pid give no claude route',async()=>{
  const stale=await nestedFix('nearest-stale','stale',parentSessionId);
  assert.equal(stale.out.decision.route,'none','stale files on a Codex pid give no claude route');
  assert.equal(stale.out.decision.mode,'inbox_only');
  assert.equal(stale.out.decision.reason,'session_not_resumable');
  assert.equal(stale.out.session,null);
  const staleRecords=wake.readRecords(stale.data);
  assert.equal(staleRecords.length,1,'only the stale record remains; none was written for the parent');
  assert.equal(staleRecords[0].proc_start,'stale-start','the stale record was not refreshed');
});
test("a stale Claude sessions file (procStart) on a reused pid of a plain process does not make it the Claude host",async()=>{
  // Real Claude Code session files carry camelCase pid/procStart. The middle process (a shell) reused a pid whose file
  // is left over from an exited Claude process: the walk must pass it and reach the real Claude ancestor above.
  const r=await nestedFix('nearest-stale-unnamed','stale-unnamed',parentSessionId);
  assert.equal(r.out.session,parentSessionId,'the real Claude ancestor is the session');
  assert.deepEqual(wake.readRecords(r.data).map(x=>x.pid),[r.pid],'the record is written for the real Claude process, not the shell with the stale file');
});
test('a node-wrapped Codex entry between the caller and a Claude ancestor gets no session',async()=>{
  const wrapped=await nestedFix('nearest-node-codex','node-codex',parentSessionId);
  assert.equal(wrapped.out.decision.route,'none','node .../codex.js is the nearest host, so no claude route');
  assert.equal(wrapped.out.decision.reason,'session_not_resumable');
  assert.equal(wrapped.out.session,null);
  assert.deepEqual(wake.readRecords(wrapped.data),[]);
});
test('a node flag before the Codex entry between the caller and a Claude ancestor gets no session',async()=>{
  const wrapped=await nestedFix('nearest-node-flag-codex','node-flag-codex',parentSessionId);
  assert.equal(wrapped.out.decision.route,'none','node --flag .../codex.js is the nearest host');
  assert.equal(wrapped.out.session,null);
  assert.deepEqual(wake.readRecords(wrapped.data),[]);
});
test("a nested Claude with no hook record uses its own sessions file, not the inherited id",async()=>{
  const innerId='9f2c6334-7e8f-4a9a-8a04-5e6f708192a3';
  const r=await nestedFix('nearest-session-file','session-file',parentSessionId,{HOOK_SESSION_ID:innerId});
  assert.equal(r.out.session,innerId,"the sessions file names this process's session");
  assert.equal(r.out.decision.route,`resume:claude:${innerId}`);
});
test('an inherited id whose bridge record names a different live pid yields no session',async()=>{
  const r=await nestedFix('nearest-env-elsewhere','env-elsewhere',parentSessionId);
  assert.equal(r.out.session,null,'the inherited session belongs to another live process');
  assert.equal(r.out.decision.route,'none');
});
test('a null-start bridge record elsewhere does not prove the env session lives elsewhere',async()=>{
  const r=await nestedFix('nearest-env-elsewhere-null','env-elsewhere-null',parentSessionId);
  assert.equal(r.out.session,parentSessionId,'null proc_start is not proof of another live incarnation');
});
test("the nearest Claude process's hook record beats an inherited session id",async()=>{
  const innerId='8e1b5223-6d7f-4081-9b93-4d5e6f708192';
  const hook=await nestedFix('nearest-hook-wins','hook',parentSessionId,{HOOK_SESSION_ID:innerId});
  assert.equal(hook.out.session,innerId,"the nearest process's hook record beats the inherited session id");
  assert.equal(hook.out.decision.route,`resume:claude:${innerId}`);
});

test('an automatic wake tells the caller what it can read and that shell commands are unavailable',async()=>{
  const {promptFor}=await import('../src/destinations/resume.mjs');
  const request_id='req_prompt_tools';
  const prompt=promptFor({id:'notice_prompt_tools',request_id,kind:'t3'},
    {request_id,status:'finished',report:{outcome:'completed',summary:'not copied'}});
  assert.match(prompt,/Only dalan_work_recover reads the result/u);
  assert.match(prompt,/Shell commands are not available in this turn/u);
  assert.match(prompt,/Call dalan_work_recover with/u);
});

test('(f) the session is the route whether wake is off or on, an explicit none wins, no session means none',async()=>{
  wakeOn(false);
  const s=await session('cde64b12-4828-4ac5-8b25-3464a8f9ae50',[{transcript:'cde64b12-4828-4ac5-8b25-3464a8f9ae50'},{probe:true},{probe:true,returnTo:'resume:claude:6c936625-78c8-4f4a-885d-0691534db2e4'}]);
  assert.equal(s.out.route,'none','an explicit route without transcript proof remains inbox-only'); await s.end();
  const off=await session('0a7d2f31-6c1e-4a6f-9d0b-5d2c1f4e8a77',[{transcript:'0a7d2f31-6c1e-4a6f-9d0b-5d2c1f4e8a77'},{probe:true}]);
  assert.equal(off.out.route,'resume:claude:0a7d2f31-6c1e-4a6f-9d0b-5d2c1f4e8a77','wake off still records where the result belongs'); await off.end();
  wakeOn(true);
  const t=await session('4a788802-d67d-4648-8ced-116dde892346',[{transcript:'4a788802-d67d-4648-8ced-116dde892346'},{probe:true}]);
  assert.equal(t.out.route,'resume:claude:4a788802-d67d-4648-8ced-116dde892346');
  await t.end();
  const u=await session('66371338-c2ac-48d8-8a92-0125db1a779a',[{probe:true,returnTo:'none'}]); assert.equal(u.out.route,'none'); await u.end();
  const none=await session(null,[{probe:true}]); assert.equal(none.out.route,'none','no session known, no override'); await none.end();
});

test('(h) two live sessions and the hook record each find their own session',async()=>{
  wakeOn(true);
  const a=await session('87f01996-7daa-496d-81d4-ae79dadd82f5',[{transcript:'87f01996-7daa-496d-81d4-ae79dadd82f5'},{probe:true}]);
  const b=await session('fd6e6cc2-8291-41b5-8e95-3782508a411c',[{transcript:'fd6e6cc2-8291-41b5-8e95-3782508a411c'},{probe:true}]);
  assert.equal(a.out.route,'resume:claude:87f01996-7daa-496d-81d4-ae79dadd82f5'); assert.equal(b.out.route,'resume:claude:fd6e6cc2-8291-41b5-8e95-3782508a411c');
  const records=wake.readRecords(dataDir).filter(r=>[a.pid,b.pid].includes(r.pid));
  assert.deepEqual(records.map(r=>[r.pid,r.session_id]).sort(),[[a.pid,'87f01996-7daa-496d-81d4-ae79dadd82f5'],[b.pid,'fd6e6cc2-8291-41b5-8e95-3782508a411c']].sort());
  // No environment variable: the hook's record names the session, and it is rewritten when the session changes.
  const c=await session(null,[{transcript:'1a9ff00c-2da5-4873-8e04-11f6b12bd574'},{hook:'1a9ff00c-2da5-4873-8e04-11f6b12bd574'},{probe:true}]);
  assert.match(c.out.hook,/recorded/); assert.equal(c.out.route,'resume:claude:1a9ff00c-2da5-4873-8e04-11f6b12bd574');
  await a.end(); await b.end(); await c.end();
});

test('a session started without CLAUDE_CONFIG_DIR is recorded under its own HOME, not the bridge home, and can be woken',async()=>{
  // The CLI swaps HOME for the bridge home. Claude Code keeps this session under the caller's ~/.claude, so the record must too.
  const id='3c1f2a90-5b7e-4d21-9a3c-2f6e8b1d4c70', callerHome=path.join(root,'caller-home');
  const dir=path.join(callerHome,'.claude','projects','proj'); fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,`${id}.jsonl`),JSON.stringify({type:'user',entrypoint:'cli',timestamp:'2026-01-01T00:00:00.000Z',message:{role:'user',content:'hi'}})+'\n');
  const s=await session(null,[{hook:id}],{HOME:callerHome,CLAUDE_CONFIG_DIR:''});
  assert.match(s.out.hook,/recorded/);
  const record=wake.readRecords(dataDir).find(r=>r.pid===s.pid);
  assert.equal(record.config_dir,path.join(callerHome,'.claude'));
  assert.equal(record.transcript_path,path.join(dir,`${id}.jsonl`)); assert.equal(record.transcript_seen,true);
  assert.equal(record.config_explicit,false); assert.equal(record.home,callerHome);
  await s.end();
  assert.equal(wake.inspectClaudeSession({dataDir,sessionId:id}).state,'active');
  // The resumed turn starts as the session did: the caller's HOME and no CLAUDE_CONFIG_DIR (an explicit value would move the
  // login lookup), even though the bridge's own environment names one.
  resetCalls();
  const {resumeRun}=await import('../src/wake-cli.mjs');
  const out=await resumeRun(['claude',id,'eff_home','continue'],{dataDir,env:{...process.env,HOME:home,CLAUDE_CONFIG_DIR:claudeConfig}});
  assert.equal(out.state,'delivered');
  const [call]=calls(); assert.equal(call.config_env,null); assert.equal(call.home,callerHome); assert.equal(call.config,path.join(callerHome,'.claude'));
});

// The installation runner (src/w2-wake-runner.mjs runOwner) starts `dalan resume-run` with only PATH, the CLI path and the
// bridge home, then reads the last line of its output that parses as JSON. A pretty-printed result has no such line, so a
// wake the session received was recorded as not delivered.
test('resume-run, started as the installation runner starts it, answers on one line the runner can read',async()=>{
  const id='5c1e9a07-3b2d-4f68-9e41-a0d7c3b58f12';
  const s=await session(id,[{transcript:id},{hook:id}]);
  await s.end();
  const cli=path.join(repo,'bin/dalan.mjs');
  const child=spawn(process.execPath,[cli,'resume-run','claude',id,'eff_runner','continue'],{stdio:['ignore','pipe','inherit'],
    env:{PATH:process.env.PATH,DALAN_RESUME_RUN_CLI:cli,DALAN_HOME:home,DALAN_NO_FOLLOW:'1',DALAN_RESUME_RUN_TIMEOUT_MS:'1500'}});
  let out=''; child.stdout.on('data',chunk=>{ out+=chunk; });
  const [code]=await once(child,'close');
  assert.equal(code,0,out);
  let parsed=null;
  for(const line of out.trim().split('\n').reverse()) { try { parsed=JSON.parse(line); break; } catch {} }
  assert.equal(parsed?.state,'delivered',`the runner could not read: ${out}`);
});

test('a session started with CLAUDE_CONFIG_DIR is resumed with it, and a stale caller home never wins',async()=>{
  const id='8d2b6e41-0c3f-4a7e-b5d9-71e0c4f2a8b3';
  const s=await session(id,[{transcript:id},{hook:id}],{DALAN_CALLER_HOME:path.join(root,'stale-home')});
  const record=wake.readRecords(dataDir).find(r=>r.pid===s.pid);
  assert.equal(record.config_dir,claudeConfig); assert.equal(record.config_explicit,true);
  await s.end(); resetCalls();
  const {resumeRun}=await import('../src/wake-cli.mjs');
  assert.equal((await resumeRun(['claude',id,'eff_named','continue'],{dataDir,env:{...process.env,CLAUDE_CONFIG_DIR:''}})).state,'delivered');
  assert.equal(calls()[0].config_env,claudeConfig);
  // The turn gets the session's HOME even when it named a config folder and the runner's HOME is the bridge home.
  assert.equal(calls()[0].home,record.home);
  // A record from before config_explicit existed keeps naming its folder; the next check-in from the session rewrites it.
  const legacy={...record}; delete legacy.config_explicit; delete legacy.home;
  fs.writeFileSync(path.join(dataDir,'wake','sessions',`${s.pid}.json`),JSON.stringify(legacy));
  resetCalls();
  assert.equal((await resumeRun(['claude',id,'eff_legacy','continue'],{dataDir,env:{HOME:home,PATH:process.env.PATH,FAKE_CLAUDE_LOG:callLog}})).state,'delivered');
  assert.equal(calls()[0].config_env,claudeConfig);
  // HOME is not the bridge home here, so an inherited DALAN_CALLER_HOME is ignored.
  assert.equal(wake.callerHome({HOME:'/h/real',DALAN_HOME:'/h/bridge',DALAN_CALLER_HOME:'/h/stale'}),'/h/real');
  assert.equal(wake.callerHome({HOME:'/h/bridge',DALAN_HOME:'/h/bridge',DALAN_CALLER_HOME:'/h/real'}),'/h/real');
});

test('(a) a job from a session that then exits wakes it once, with the effect id, and the receipt is recorded',async()=>{
  wakeOn(true); resetCalls();
  const s=await session('ce2a0c58-5f4d-4bcf-88f1-0f0fe19d91a9',[{transcript:'ce2a0c58-5f4d-4bcf-88f1-0f0fe19d91a9',at:'2026-01-01T00:00:00.000Z'},{probe:true}]);
  const b=bridge(), job=await b.submit('req_wake_0001',s.out.route);
  await s.end();
  assert.equal((await b.send(job)).state,'delivered');
  assert.equal(calls().length,1);
  assert.equal(calls()[0].id,'ce2a0c58-5f4d-4bcf-88f1-0f0fe19d91a9');
  assert.match(calls()[0].prompt,/Dalan result ready for request req_wake_0001/);
  assert.ok(calls()[0].prompt.includes('[dalan wake ["req_wake_0001","n_req_wake_0001"]]'),'prompt carries the effect id');
  assert.equal((await b.send(job)).state,'delivered','replay recovers from the durable receipt');
  assert.equal(calls().length,1,'exactly one resume');
  assert.equal(b.effects.get(b.db.prepare('SELECT effect_key k FROM w2_effects').get().k).state,'host_accepted','sending was made durable, then the receipt');
  assert.equal(b.db.prepare('SELECT count(*) n FROM w2_effects').get().n,1,'the replay did not reserve twice');
  assert.match(fs.readFileSync(path.join(claudeConfig,'projects/proj/ce2a0c58-5f4d-4bcf-88f1-0f0fe19d91a9.jsonl'),'utf8'),/dalan wake/);
});

test('(b) a live session holds the wake, then it fires after the process exits',async()=>{
  wakeOn(true); resetCalls();
  const s=await session('b4c5a084-ff7e-420d-80e6-a2487038bdb5',[{transcript:'b4c5a084-ff7e-420d-80e6-a2487038bdb5'},{probe:true}]);
  const b=bridge(), job=await b.submit('req_live_0001',s.out.route);
  assert.equal((await b.send(job)).state,'pending');
  assert.equal(b.held.get(job.item.id).reason,'resume session not ready');
  assert.deepEqual(await b.release(job),[],'still running: not released');
  assert.equal(calls().length,0);
  await s.end();
  assert.deepEqual(await b.release(job),[job.item.id]);
  assert.equal((await b.send(job)).state,'delivered');
  assert.equal(calls().length,1);
});

test('(c) a lost runner reply is recorded uncertain and never sent again',async()=>{
  wakeOn(true); resetCalls();
  const s=await session('5021bf58-abb7-451e-847d-d2128571286a',[{transcript:'5021bf58-abb7-451e-847d-d2128571286a'},{probe:true}]);
  const b=bridge(), job=await b.submit('req_lost_0001',s.out.route); await s.end();
  process.env.FAKE_CLAUDE_MODE='silent';
  try {
    assert.equal((await b.send(job)).state,'uncertain');
    assert.equal((await b.send(job)).state,'uncertain');
  } finally { delete process.env.FAKE_CLAUDE_MODE; }
  assert.equal(calls().length,1);
  assert.deepEqual(dispositions(b),[{request_id:'req_lost_0001',state:'uncertain',reason:'resume_unconfirmed'}],'an unconfirmed send keeps its credit');
});

test('(g) a deleted transcript retires the wake; an unknown session stays pending',async()=>{
  wakeOn(true); resetCalls();
  const s=await session('4bc81e26-753f-42ae-81f6-7aa837089afd',[{transcript:'4bc81e26-753f-42ae-81f6-7aa837089afd'},{probe:true}]);
  const b=bridge(), job=await b.submit('req_gone_0001',s.out.route); await s.end();
  fs.rmSync(path.join(claudeConfig,'projects/proj/4bc81e26-753f-42ae-81f6-7aa837089afd.jsonl'));
  assert.equal(wake.inspectClaudeSession({dataDir,sessionId:'4bc81e26-753f-42ae-81f6-7aa837089afd'}).state,'deleted');
  assert.equal((await b.send(job)).state,'pending');
  await b.release(job);
  assert.deepEqual(b.retired.map(r=>[r[1],r[2]]),[['resume session deleted',{keepWait:true}]]);
  assert.equal(calls().length,0);
  // A record that never saw a transcript cannot prove one was deleted.
  const unseen=await session('593de56c-500a-4caf-86a8-a166f516f725',[{probe:true}]); await unseen.end();
  assert.equal(wake.inspectClaudeSession({dataDir,sessionId:'593de56c-500a-4caf-86a8-a166f516f725'}).state,'unknown');
  // No record at all: unknown, not deleted. It stays held and is never retired.
  const unknown=await b.submit('req_unknown_001','resume:claude:afcfcfa6-8ed3-4588-8dba-2ac5d474665d');
  assert.equal((await b.send(unknown)).state,'pending');
  await b.release(unknown);
  assert.equal(b.retired.length,1);
  assert.equal(b.held.get(unknown.item.id).reason,'resume session unknown');
});

test('(d) a native follow takes no turn: the native route is marked none; if a native caller holds the occurrence the resume send is refused',async()=>{
  wakeOn(true); resetCalls();
  // Stock Tasks auto-follow is exclusive native compatibility (v3:434): the submit carries return_to none, so no route exists.
  assert.equal(wake.returnRoute({returnTo:'none',configDir,dataDir}),'none');
  // A qualifying native caller of the same reserve wins the occurrence; the receiver then starts nothing and the inbox keeps the result.
  const s1=await session('0f6088d7-9aff-4078-876a-ce16f51816de',[{transcript:'0f6088d7-9aff-4078-876a-ce16f51816de'},{probe:true}]);
  const b=bridge(), first=await b.submit('req_perm_0001',s1.out.route); await s1.end();
  b.effects.bind({owner:W2_OWNER,kind:'continue',route:'resume:claude:0f6088d7-9aff-4078-876a-ce16f51816de',enabled:true,maxUnitCost:1});
  b.db.exec('BEGIN IMMEDIATE');
  assert.equal(b.effects.reserve({owner:W2_OWNER,requestId:'req_perm_0001',revision:0,eventId:'n_req_perm_0001',kind:'continue',route:'resume:claude:0f6088d7-9aff-4078-876a-ce16f51816de',
    caller:'native',bodyDigest:createHash('sha256').update('other').digest('hex'),cost:1}).state,'reserved');
  b.db.exec('COMMIT');
  const refused=await b.send(first);
  assert.deepEqual([refused.state,refused.reason],['suppressed','inbox_only:occurrence_conflict']);
  assert.equal(calls().length,0);
  // Receiver first: a native caller of the same occurrence is refused by the same reserve.
  const s2=await session('66ed29aa-3542-41a9-8ff1-06fb536a7cca',[{transcript:'66ed29aa-3542-41a9-8ff1-06fb536a7cca'},{probe:true}]);
  const second=await b.submit('req_perm_0002',s2.out.route); await s2.end();
  assert.equal((await b.send(second)).state,'delivered');
  b.db.exec('BEGIN IMMEDIATE');
  const native=b.effects.reserve({owner:W2_OWNER,requestId:'req_perm_0002',revision:0,eventId:'n_req_perm_0002',kind:'continue',route:'resume:claude:66ed29aa-3542-41a9-8ff1-06fb536a7cca',
    caller:'native',bodyDigest:b.db.prepare("SELECT body_digest d FROM w2_effects WHERE request_id='req_perm_0002'").get().d,cost:1});
  b.db.exec('COMMIT');
  assert.deepEqual([native.state,native.reason],['refused','occurrence_taken_by_other_caller']);
  assert.equal(calls().length,1);
});

test('(e) 2 per chain, 4 per session, 8 per owner, a 15 minute window: each refusal is typed, replays count once, the window lets them go',async()=>{
  wakeOn(true);
  let now=Date.parse('2026-06-01T00:00:00Z'); const clock=()=>now;
  const active=async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:1,sessionClass:'terminal',nativeFollower:false});
  const b=bridge({now:clock,inspect:active,run:async()=>({state:'delivered'})});
  const go=async(id,session,follows)=>{
    const job=await b.submit(id,`resume:claude:${session}`,follows?{follows:{request_id:follows}}:{});
    return {job,answer:await b.send(job)};
  };
  const reasonOf=r=>[r.answer.state,r.answer.reason];
  assert.equal(W2_LIMITS.continue.chain,2); assert.equal(W2_LIMITS.continue.binding24h,4); assert.equal(W2_LIMITS.continue.owner24h,8);
  // 2 per chain: a root and its follower are one chain.
  assert.equal((await go('chain_root_1','9037f39e-71b6-44e5-8550-b3b57c00b571')).answer.state,'delivered');
  assert.equal((await go('chain_next_1','9037f39e-71b6-44e5-8550-b3b57c00b571','chain_root_1')).answer.state,'delivered');
  const third=await go('chain_next_2','9037f39e-71b6-44e5-8550-b3b57c00b571','chain_next_1');
  assert.deepEqual(reasonOf(third),['suppressed','inbox_only:budget_exhausted:chain']);
  // 4 per session (distinct chains; the chain above already used 2 of its 4).
  for(let i=0;i<2;i++) assert.equal((await go(`bind_job_${i}`,'9037f39e-71b6-44e5-8550-b3b57c00b571')).answer.state,'delivered');
  assert.deepEqual(reasonOf(await go('bind_job_x','9037f39e-71b6-44e5-8550-b3b57c00b571')),['suppressed','inbox_only:budget_exhausted:binding']);
  // 8 per owner: 4 used; four more sessions' jobs, then the 9th is refused.
  for(let i=0;i<4;i++) assert.equal((await go(`owner_job_${i}`,`edd8f75f-ec0e-4889-886d-d2788910000${i}`)).answer.state,'delivered');
  assert.deepEqual(reasonOf(await go('owner_job_x','59c578da-908d-4006-8099-15a4474c5d4d')),['suppressed','inbox_only:budget_exhausted:owner']);
  // A retried effect is not counted twice: the same item replays its own disposition.
  const before=b.db.prepare('SELECT count(*) n FROM w2_effects').get().n;
  const replay=await b.send(await b.submit('owner_job_0','resume:claude:38a166c8-91d9-4252-8c2d-22058c305929',{readyMs:now}));
  assert.notEqual(replay.reason,'inbox_only:budget_exhausted:owner','a replay of a counted effect is not refused by the cap it already holds');
  assert.equal(b.db.prepare('SELECT count(*) n FROM w2_effects').get().n,before);
  // The refused results stay visible with their typed reasons.
  assert.ok(b.effects.status(W2_OWNER,now).recent.some(r=>r.reason==='inbox_only:budget_exhausted:owner'));
  assert.equal(b.effects.status(W2_OWNER,now).continue.owner_24h.remaining,0);
  // A wake 15 minutes after the result became ready is refused; one inside the window is not.
  now+=24*3600*1000+1;
  const old=await b.submit('late_job_1','resume:claude:79552da7-8254-45ad-87dc-7fa9b8c95ff4',{readyMs:now-W2_LIMITS.continue.windowMs});
  assert.deepEqual(reasonOf({answer:await b.send(old)}),['suppressed','inbox_only:window_expired']);
  const fresh=await b.submit('late_job_2','resume:claude:31cdda6e-0606-45a0-8c2a-963308176eb4',{readyMs:now-W2_LIMITS.continue.windowMs+1});
  assert.equal((await b.send(fresh)).state,'delivered','the 24 h counters rolled and the event is inside its window');
  assert.equal(fs.existsSync(path.join(dataDir,'wake/permits')),false,'no file permits');
  assert.equal(fs.existsSync(path.join(dataDir,'wake/log.jsonl')),false,'no wake log file');
  assert.equal(JSON.stringify(wake.readWakeConfig(configDir)).includes('caps'),false,'no caps in wake.json');
});

test('turning wake off holds a pending wake',async()=>{
  wakeOn(true); resetCalls();
  const s=await session('95f4763e-76c9-47c9-882f-05f5d0edc1cd',[{transcript:'95f4763e-76c9-47c9-882f-05f5d0edc1cd'},{probe:true}]);
  const b=bridge(), job=await b.submit('req_offl_0001',s.out.route); await s.end();
  wakeOn(false);
  assert.equal((await b.send(job)).state,'pending');
  assert.equal(b.held.get(job.item.id).reason,'wake on result is off for this harness');
  assert.equal(calls().length,0);
  wakeOn(true);
});

// A status that says qualified must mean it: live on the bridge AND a qualified (isolated-account) installation.
test('wake status is qualified only when the installation is, not merely when the bridge is live',async()=>{
  const {wakeStatus}=await import('../src/wake-cli.mjs');
  const sameUid={live:true,on:true,clarify:false,installation:{paired:true,isolation:'same-uid',qualified:false,
    qualification:'unqualified: same-UID shared setup (v3:374); protected automatic dispatch is refused'}};
  const s=wakeStatus({configDir,dataDir},sameUid);
  assert.equal(s.qualified,false); assert.equal(s.installation.qualified,false); assert.equal(s.reason,'installation_unqualified');
  const isolated=wakeStatus({configDir,dataDir},{...sameUid,installation:{...sameUid.installation,isolation:'isolated-account',qualified:true}});
  assert.equal(isolated.qualified,true); assert.equal('reason' in isolated,false);
});

// R-26: `dalan status` and `dalan wake status` read wake from the one bridge answer (`/w2/wake/status`), so an owner
// is never told wake is off and unpaired by one command while the other says it is on and qualified.
test('dalan status wake matches dalan wake status, and a failed wake request names its reason',async()=>{
  const r26Home=path.join(root,'r26-home'), r26Socket=path.join(r26Home,'.local/share/dot-bridge/admin.sock');
  fs.mkdirSync(path.dirname(r26Socket),{recursive:true,mode:0o700});
  fs.mkdirSync(path.join(r26Home,'.config/dot-bridge'),{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(r26Home,'.config/dot-bridge/wake.json'),JSON.stringify({harnesses:{claude:{enabled:true}}}));
  fs.writeFileSync(path.join(r26Home,'.config/dot-bridge/operator.key'),'fixture-operator-key\n',{mode:0o600});
  const bridgeWake={live:true,on:true,clarify:false,
    installation:{paired:true,isolation:'isolated-account',qualified:true},
    policy:{time_zone:'America/Chicago'},ledger:{wakes_24h:1}};
  let wakeFails=false, wakeHangs=false;
  const server=http.createServer((req,res)=>{
    const send=(code,value)=>{ const body=JSON.stringify(value);
      res.writeHead(code,{'content-type':'application/json','content-length':Buffer.byteLength(body)}); res.end(body); };
    if(req.method==='GET'&&req.url==='/w2/wake/status') {
      if(req.headers['x-operator-key']!=='fixture-operator-key') return send(401,{error:'operator key required'});
      if(wakeHangs) return; // never answers: status must time out short, not after 30 s (R-31i)
      return wakeFails?send(500,{error:'wake status down'}):send(200,bridgeWake);
    }
    if(req.method==='GET'&&req.url==='/status') return send(200,{configured_workers:{},by_worker:{},effects:null});
    res.writeHead(404).end();
  });
  await new Promise((resolve,reject)=>{ server.once('error',reject); server.listen(r26Socket,resolve); });
  fs.chmodSync(r26Socket,0o600);
  const run=args=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['bin/dalan.mjs',...args],{cwd:repo,
      env:{...process.env,HOME:r26Home,DALAN_HOME:''},stdio:['ignore','pipe','pipe']});
    let stdout='',stderr=''; child.stdout.on('data',c=>stdout+=c); child.stderr.on('data',c=>stderr+=c);
    child.once('error',reject); child.once('close',code=>resolve({code,stdout,stderr}));
  });
  try {
    const status=await run(['status','--json']); assert.equal(status.code,0,status.stderr);
    const wakeOnly=await run(['wake','status','--json']); assert.equal(wakeOnly.code,0,wakeOnly.stderr);
    const statusWake=JSON.parse(status.stdout).wake, wakeWake=JSON.parse(wakeOnly.stdout);
    for(const field of ['enabled','qualified','installation','policy','ledger'])
      assert.deepEqual(statusWake[field],wakeWake[field],`status wake.${field} matches wake status`);
    assert.equal(statusWake.enabled,true); assert.equal(statusWake.qualified,true);
    wakeFails=true;
    const down=await run(['status','--json']); assert.equal(down.code,0,down.stderr);
    const downWake=JSON.parse(down.stdout).wake;
    assert.equal(downWake.enabled,false); assert.equal(downWake.qualified,false);
    assert.equal(downWake.reason,'bridge_status_unavailable','a failed wake request names its reason, not a silent unpaired null set');
    wakeFails=false;
    // A local operator-key failure names the key, not the bridge, and status still succeeds (R-31g).
    fs.chmodSync(path.join(r26Home,'.config/dot-bridge/operator.key'),0o644);
    const badKey=await run(['status','--json']); assert.equal(badKey.code,0,badKey.stderr);
    assert.equal(JSON.parse(badKey.stdout).wake.reason,'operator_key_unavailable');
    fs.chmodSync(path.join(r26Home,'.config/dot-bridge/operator.key'),0o600);
    wakeHangs=true;
    const started=Date.now(), hung=await run(['status','--json']);
    assert.equal(hung.code,0,hung.stderr);
    assert.equal(JSON.parse(hung.stdout).wake.reason,'bridge_status_unavailable');
    assert.ok(Date.now()-started<10000,'a hung wake-status request delays status by seconds, not 30 s');
  } finally { await new Promise(resolve=>server.close(resolve)); }
});

// The help states the ledger's continuation caps and names no caps file.
test('dalan wake help matches the ledger caps and names no wake.json',async()=>{
  const {COMMANDS}=await import('../src/cli-help.mjs');
  const {W2_LIMITS:{continue:c}}=await import('../src/w2-effects.mjs');
  const text=COMMANDS.find(h=>h.name==='wake').detail.join('\n');
  assert.match(text,new RegExp(`${c.chain} wakes per chain of jobs, and ${c.binding24h} per session and ${c.owner24h} in all in 24 hours`));
  assert.equal(/wake\.json/.test(text),false); assert.equal(/Not available yet/.test(text),false);
  assert.doesNotMatch(text,/not enabled in this release/i); assert.match(text,/dalan wake policy --zone/); assert.match(text,/does not turn those sessions back on for jobs they handed over before it/);
});

// v3 Amendment 5: no automatic start until the bridge's W2 parts (policy, paired installation, wake on) are live in its Store.
test('until the bridge reports continuation live, wake on is refused and a saved switch starts nothing',async()=>{
  const {wakeCommand,wakeStatus}=await import('../src/wake-cli.mjs');
  const notLive={live:false,reason:'installation_missing',on:false};
  const request=async(route,method)=>route==='/w2/wake/on'?{ok:false,reason:'installation_missing',fix:'dalan wake pair --isolation isolated-account'}:
    route==='/w2/wake/status'?notLive:{ok:true};
  await assert.rejects(wakeCommand(['on'],{configDir,dataDir,request}),e=>e.code==='continuation_unavailable'&&
    e.message.startsWith('continuation_unavailable:w2_not_live_on_this_bridge')&&/installation_missing/.test(e.message)&&/inbox/.test(e.message)&&e.fix.length>1);
  assert.equal((await wakeCommand(['off'],{configDir,dataDir,request})).enabled,false,'off still works');
  wakeOn(true); // a switch saved by an earlier build
  assert.equal(wakeStatus({configDir,dataDir},notLive).enabled,false);
  assert.equal(wakeStatus({configDir,dataDir},notLive).qualified,false);
  resetCalls();
  const s=await session('da349a6e-89ec-489b-865a-49250bcd2cf3',[{transcript:'da349a6e-89ec-489b-865a-49250bcd2cf3'}]);
  const b=bridge({qualified:()=>false}), job=await b.submit('req_unq_00001','resume:claude:da349a6e-89ec-489b-865a-49250bcd2cf3'); await s.end();
  assert.equal((await b.send(job)).state,'pending');
  assert.match(b.held.get(job.item.id).reason,/not set up on this bridge/);
  assert.equal(calls().length,0,'no claude process was started');
  assert.equal(b.db.prepare('SELECT count(*) n FROM w2_effects').get().n,0,'nothing was reserved');
});

test('with the release switch off, dalan wake on fails with auto_continuation_not_enabled and saves no switch',async()=>{
  const {wakeCommand}=await import('../src/wake-cli.mjs');
  wakeOn(false);
  const request=async route=>route==='/w2/wake/on'?{ok:false,reason:'auto_continuation_not_enabled',fix:'Results and questions wait in the inbox: run dalan inbox.'}:
    route==='/w2/wake/status'?{live:false,reason:'auto_continuation_not_enabled',on:false}:{ok:true};
  await assert.rejects(wakeCommand(['on'],{configDir,dataDir,request}),e=>e.code==='auto_continuation_not_enabled'&&
    e.message.startsWith('auto_continuation_not_enabled')&&e.fix.some(f=>/inbox/.test(f)));
  assert.equal(wake.readWakeConfig(configDir).harnesses.claude?.enabled===true,false,'no switch was saved');
});

// --- review fixes (PR 981) ----------------------------------------------------------------------------------------------------
const uid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const {parseResumeAddress}=await import('../src/destinations/index.mjs');
const deadPid=async()=>{ const c=spawn(process.execPath,['-e','0']); await once(c,'exit'); return c.pid; };
test('(P1-2) a session with an older live record is running even when the newest record is dead',async()=>{
  wakeOn(true);
  const id=uid(3), s=await session(id,[{transcript:id},{probe:true}]);
  const dead=await deadPid();
  wake.recordSession(dataDir,{pid:dead,sessionId:id,configDir:claudeConfig,now:Date.now()+60000});
  try {
    const records=wake.readRecords(dataDir).filter(r=>r.session_id===id);
    assert.equal(records.length,2); assert.equal(records.sort((a,c)=>c.written_at-a.written_at)[0].pid,dead,'the dead record is the newest');
    assert.equal(wake.inspectClaudeSession({dataDir,sessionId:id}).state,'running');
    await s.end();
    assert.equal(wake.inspectClaudeSession({dataDir,sessionId:id}).state,'active','all records dead: resumable');
  } finally { fs.rmSync(path.join(dataDir,'wake/sessions',`${dead}.json`),{force:true}); }
});

test('(P1-3) a session id that starts with a dash is refused everywhere, and a Claude id must be a UUID',async()=>{
  wakeOn(true);
  const bad='--dangerously-skip-permissions', dead=await deadPid();
  assert.throws(()=>wake.recordSession(dataDir,{pid:dead,sessionId:bad,configDir:claudeConfig}),/invalid session record/);
  assert.throws(()=>wake.recordSession(dataDir,{pid:dead,sessionId:'not-a-uuid-at-all',configDir:claudeConfig}),/invalid session record/);
  assert.equal(parseResumeAddress(`claude:${bad}`),null);
  assert.equal(parseResumeAddress('claude:session-with-dashes'),null);
  assert.equal(parseResumeAddress('fixture:-leading-dash'),null);
  assert.ok(parseResumeAddress(`claude:${uid(4)}`)&&parseResumeAddress('fixture:session-100'));
  assert.throws(()=>wake.returnRoute({returnTo:`resume:claude:${bad}`,configDir,dataDir,qualified:()=>true}),/invalid return_to/);
  assert.equal(wake.returnRoute({returnTo:`resume:claude:${uid(4)}`,configDir,dataDir,qualified:()=>true}),'none','valid syntax alone is not permission to wake');
});

test('(P1-3) the runner passes the id as --resume=<id>, never a bare argument',async()=>{
  wakeOn(true); resetCalls();
  const id=uid(5), s=await session(id,[{transcript:id,at:'2026-01-01T00:00:00.000Z'},{probe:true}]);
  const b=bridge(), job=await b.submit('req_p13_equals',s.out.route); await s.end();
  assert.equal((await b.send(job)).state,'delivered');
  assert.equal(calls()[0].arg,`--resume=${id}`);
});

test('(P1-3) a record names a transcript only under the Claude projects folder, and a cwd only if it is a directory',async()=>{
  const id=uid(6), dead=await deadPid(), outside=path.join(root,'evil.jsonl'), real=path.join(claudeConfig,'projects/p6',`${id}.jsonl`);
  fs.writeFileSync(outside,''); fs.mkdirSync(path.dirname(real),{recursive:true}); fs.writeFileSync(real,'');
  try {
    let record=wake.recordSession(dataDir,{pid:dead,sessionId:id,transcriptPath:outside,cwd:path.join(root,'no-such-dir'),configDir:claudeConfig});
    assert.equal(record.cwd,null);
    assert.equal(record.transcript_path,real,'the outside path is ignored; the real transcript is found');
    fs.rmSync(real);
    record=wake.recordSession(dataDir,{pid:dead,sessionId:id,transcriptPath:outside,configDir:claudeConfig});
    assert.equal(record.transcript_path,null);
    const other=path.join(claudeConfig,'projects/p6/someone-else.jsonl'); fs.writeFileSync(other,'');
    assert.equal(wake.recordSession(dataDir,{pid:dead,sessionId:id,transcriptPath:other,configDir:claudeConfig}).transcript_path,null,'another session file');
    fs.writeFileSync(real,'');
    record=wake.recordSession(dataDir,{pid:dead,sessionId:id,transcriptPath:real,cwd:root,configDir:claudeConfig});
    assert.deepEqual([record.transcript_path,record.cwd],[real,root]);
  } finally { fs.rmSync(path.join(dataDir,'wake/sessions',`${dead}.json`),{force:true}); }
});

test('(P2-1) a resume route is quiet only while wake is on for the harness and the session was recorded',async()=>{
  const id=uid(7), s=await session(id,[{transcript:id},{probe:true}]);
  const quiet=(sessionId,harness='claude')=>wake.resumeIsQuiet({configDir,dataDir,harness,sessionId});
  try {
    wakeOn(false); assert.equal(quiet(id),false,'wake off');
    wakeOn(true); assert.equal(quiet(id),true);
    assert.equal(quiet(uid(8)),false,'no record for that session');
    assert.equal(quiet(id,'other'),false,'other harness');
  } finally { await s.end(); wakeOn(true); }
});

test('(P2-3) a claude that never writes the marker is killed, and only that child',async()=>{
  wakeOn(true);
  const id=uid(10), s=await session(id,[{transcript:id,at:'2026-01-01T00:00:00.000Z'},{probe:true}]); await s.end();
  const pidfile=path.join(root,'hang.pid'); fs.rmSync(pidfile,{force:true});
  Object.assign(process.env,{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_PIDFILE:pidfile});
  const {resumeRun}=await import('../src/wake-cli.mjs');
  let pid=null;
  try {
    await assert.rejects(resumeRun(['claude',id,'eff-hang','prompt'],{dataDir,env:process.env,timeoutMs:1500,pollMs:20}),/did not show/);
    pid=Number(fs.readFileSync(pidfile,'utf8'));
    for(const end=Date.now()+3000;Date.now()<end&&wake.processAlive(pid);) await new Promise(setImmediate);
    assert.equal(wake.processAlive(pid),false,'the hung child is gone');
    assert.equal(wake.processAlive(process.pid),true,'this process is untouched');
  } finally { delete process.env.FAKE_CLAUDE_MODE; delete process.env.FAKE_CLAUDE_PIDFILE; if(pid) try { process.kill(pid,'SIGKILL'); } catch {} }
});

test('(P2-3) resume-run reads only the bytes appended since the last poll',async()=>{
  wakeOn(true); resetCalls();
  const id=uid(11), s=await session(id,[{transcript:id,at:'2026-01-01T00:00:00.000Z'},{probe:true}]); await s.end();
  const file=path.join(claudeConfig,'projects/proj',`${id}.jsonl`);
  const big=JSON.stringify({type:'assistant',message:{content:'x'.repeat(1<<20)}})+'\n';
  fs.appendFileSync(file,big);
  const reads=[], real=fs.readSync;
  fs.readSync=(fd,buffer,...rest)=>{ if(buffer.length>=(1<<19)) reads.push(buffer.length); return real(fd,buffer,...rest); };
  const {resumeRun}=await import('../src/wake-cli.mjs');
  try { assert.equal((await resumeRun(['claude',id,'eff-tail','prompt'],{dataDir,env:process.env,timeoutMs:1500,pollMs:20})).state,'delivered'); }
  finally { fs.readSync=real; }
  assert.deepEqual(reads,[],'the existing megabyte is never read again');
});

