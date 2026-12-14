// Wake on result, offline: session identity, the inspector, the one-effect permit, the caps, and a resume through a fake `claude`.
// Real wake.mjs, real resume destination, real `dalan resume-run`; fake store and fake Claude Code processes. No model turn.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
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

// The bridge side: a fake store and ledger around the real resume destination, inspector, gate and runner.
function bridge({now=Date.now,qualified=()=>true}={}) {
  const held=new Map(), retired=[], entries=new Set(), rows=new Map();
  const store={get:id=>rows.get(id),paused:()=>false,deliveryAttemptIsCurrent:()=>true,
    holdDelivery:(id,reason)=>held.set(id,{...held.get(id),id,request_id:id.replace(/^n_/,''),kind:'resume',held_kind:'resume',created_at:'1',reason}),
    quietDelivery(){},heldDeliveries:()=>[...held.values()],retireHeld:(id,reason,opts)=>{retired.push([id,reason,opts]);held.delete(id);},
    releaseHeld:id=>held.delete(id)};
  const ledger={key:(...p)=>JSON.stringify(p),has:k=>entries.has(k),record:k=>entries.add(k)};
  const gate=wake.createWakeGate({dataDir,configDir,get:id=>rows.get(id),now,qualified});
  const dest=createDestinations({store,ackLedger:ledger,resumeBridgeHome:dataDir,now,wakeGate:gate,
    resumeCommands:{claude:[process.execPath,path.join(repo,'bin/dalan.mjs'),'resume-run','claude','{session_id}','{effect_id}','{prompt}']},
    inspectResumeSession:async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,...wake.inspectClaudeSession({dataDir,sessionId})})});
  return {held,retired,gate,rows,
    async submit(requestId,route,extra={}) {
      const d=await dest.for(parseDelivery(route));
      const row={request_id:requestId,status:'finished',delivery_mode:'resume',thread_id:route.slice('resume:'.length),environment_id:null,
        target_worker:'w',report:{outcome:'completed',summary:'done'},parent_generation:await d.capture(parseDelivery(route)),...extra};
      rows.set(requestId,row); return {d,row,item:{id:`n_${requestId}`,request_id:requestId,kind:'resume'}};
    },
    send:({d,item})=>d.send(item,{started:{attempt_id:'a'}}),
    release:({d})=>d.releaseHeld()};
}

test('(f) wake off keeps the route none, on routes the session, an explicit none wins',async()=>{
  wakeOn(false);
  const s=await session('sess-off-0001',[{transcript:'sess-off-0001'},{probe:true},{probe:true,returnTo:'resume:claude:other-session-1'}]);
  assert.equal(s.out.route,'none'); await s.end();
  wakeOn(true);
  const t=await session('sess-on-00001',[{transcript:'sess-on-00001'},{probe:true}]);
  assert.equal(t.out.route,'resume:claude:sess-on-00001');
  await t.end();
  const u=await session('sess-on-00002',[{probe:true,returnTo:'none'}]); assert.equal(u.out.route,'none'); await u.end();
  const none=await session(null,[{probe:true}]); assert.equal(none.out.route,'none','no session known, no override'); await none.end();
});

test('(h) two live sessions and the hook record each find their own session',async()=>{
  wakeOn(true);
  const a=await session('sess-two-aaaa',[{transcript:'sess-two-aaaa'},{probe:true}]);
  const b=await session('sess-two-bbbb',[{transcript:'sess-two-bbbb'},{probe:true}]);
  assert.equal(a.out.route,'resume:claude:sess-two-aaaa'); assert.equal(b.out.route,'resume:claude:sess-two-bbbb');
  const records=wake.readRecords(dataDir).filter(r=>[a.pid,b.pid].includes(r.pid));
  assert.deepEqual(records.map(r=>[r.pid,r.session_id]).sort(),[[a.pid,'sess-two-aaaa'],[b.pid,'sess-two-bbbb']].sort());
  // No environment variable: the hook's record names the session, and it is rewritten when the session changes.
  const c=await session(null,[{hook:'sess-hook-0001'},{probe:true}]);
  assert.match(c.out.hook,/recorded/); assert.equal(c.out.route,'resume:claude:sess-hook-0001');
  await a.end(); await b.end(); await c.end();
});

test('(a) a job from a session that then exits wakes it once, with the effect id, and the receipt is recorded',async()=>{
  wakeOn(true); resetCalls();
  const s=await session('sess-wake-0001',[{transcript:'sess-wake-0001',at:'2026-01-01T00:00:00.000Z'},{probe:true}]);
  const b=bridge(), job=await b.submit('req_wake_0001',s.out.route);
  await s.end();
  assert.equal((await b.send(job)).state,'delivered');
  assert.equal(calls().length,1);
  assert.equal(calls()[0].id,'sess-wake-0001');
  assert.match(calls()[0].prompt,/Dalan result for request req_wake_0001/);
  assert.ok(calls()[0].prompt.includes('[dalan wake ["req_wake_0001","n_req_wake_0001"]]'),'prompt carries the effect id');
  assert.equal((await b.send(job)).state,'delivered','replay recovers from the durable receipt');
  assert.equal(calls().length,1,'exactly one resume');
  assert.equal(wake.lastWake(dataDir).outcome,'delivered');
  assert.match(fs.readFileSync(path.join(claudeConfig,'projects/proj/sess-wake-0001.jsonl'),'utf8'),/dalan wake/);
});

test('(b) a live session holds the wake, then it fires after the process exits',async()=>{
  wakeOn(true); resetCalls();
  const s=await session('sess-live-0001',[{transcript:'sess-live-0001'},{probe:true}]);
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
  const s=await session('sess-lost-0001',[{transcript:'sess-lost-0001'},{probe:true}]);
  const b=bridge(), job=await b.submit('req_lost_0001',s.out.route); await s.end();
  process.env.FAKE_CLAUDE_MODE='silent';
  try {
    assert.equal((await b.send(job)).state,'uncertain');
    assert.equal((await b.send(job)).state,'uncertain');
  } finally { delete process.env.FAKE_CLAUDE_MODE; }
  assert.equal(calls().length,1);
  assert.equal(wake.lastWake(dataDir).outcome,'uncertain');
});

test('(g) a deleted transcript retires the wake; an unknown session stays pending',async()=>{
  wakeOn(true); resetCalls();
  const s=await session('sess-gone-0001',[{transcript:'sess-gone-0001'},{probe:true}]);
  const b=bridge(), job=await b.submit('req_gone_0001',s.out.route); await s.end();
  fs.rmSync(path.join(claudeConfig,'projects/proj/sess-gone-0001.jsonl'));
  assert.equal(wake.inspectClaudeSession({dataDir,sessionId:'sess-gone-0001'}).state,'deleted');
  assert.equal((await b.send(job)).state,'pending');
  await b.release(job);
  assert.deepEqual(b.retired.map(r=>[r[1],r[2]]),[['resume session deleted',{keepWait:true}]]);
  assert.equal(calls().length,0);
  // A record that never saw a transcript cannot prove one was deleted.
  const unseen=await session('sess-unseen-001',[{probe:true}]); await unseen.end();
  assert.equal(wake.inspectClaudeSession({dataDir,sessionId:'sess-unseen-001'}).state,'unknown');
  // No record at all: unknown, not deleted. It stays held and is never retired.
  const unknown=await b.submit('req_unknown_001','resume:claude:sess-never-0001');
  assert.equal((await b.send(unknown)).state,'pending');
  await b.release(unknown);
  assert.equal(b.retired.length,1);
  assert.equal(b.held.get(unknown.item.id).reason,'resume session unknown');
});

test('(d) a native follower and the resume send share one permit, in both orders',async()=>{
  wakeOn(true); resetCalls();
  // Follower first: the resume send does nothing and its held wake is retired; the inbox keeps the result.
  const s1=await session('sess-perm-0001',[{transcript:'sess-perm-0001'},{probe:true}]);
  const b=bridge(), first=await b.submit('req_perm_0001',s1.out.route); await s1.end();
  assert.equal(wake.takePermit(dataDir,'req_perm_0001','follower').ok,true);
  assert.equal((await b.send(first)).state,'pending');
  await b.release(first);
  assert.match(b.retired.at(-1)[1],/already taken by follower/);
  assert.equal(calls().length,0);
  // Resume first: the follower finds the permit taken.
  const s2=await session('sess-perm-0002',[{transcript:'sess-perm-0002'},{probe:true}]);
  const second=await b.submit('req_perm_0002',s2.out.route); await s2.end();
  assert.equal((await b.send(second)).state,'delivered');
  assert.deepEqual(wake.takePermit(dataDir,'req_perm_0002','follower'),{ok:false,holder:'resume'});
  assert.equal(calls().length,1);
});

test('(e) caps hold at each boundary and show why; the window lets them go',async()=>{
  wakeOn(true); fs.rmSync(path.join(dataDir,'wake/log.jsonl'),{force:true});
  let now=Date.parse('2026-06-01T00:00:00Z'); const clock=()=>now;
  const b=bridge({now:clock});
  const job=(id,session,follows)=>{ const row={request_id:id,thread_id:`claude:${session}`,...(follows?{follows:{request_id:follows}}:{})}; b.rows.set(id,row); return [row,{id:`n_${id}`,request_id:id}]; };
  const claim=(...args)=>b.gate.claim(...job(...args));
  // 2 per chain: a root and two followers are one chain.
  assert.equal(claim('chain_root_1','sess-cap-chain').ok,true);
  assert.equal(claim('chain_next_1','sess-cap-chain','chain_root_1').ok,true);
  const third=claim('chain_next_2','sess-cap-chain','chain_next_1');
  assert.equal(third.ok,false); assert.match(third.reason,/2 per chain/);
  assert.equal(b.gate.check(b.rows.get('chain_next_2')).ok,false);
  // 6 per session (distinct chains; the chain above already used 2 of its 6).
  for(let i=0;i<4;i++) assert.equal(claim(`bind_job_${i}`,'sess-cap-chain').ok,true);
  const seventh=claim('bind_job_x','sess-cap-chain');
  assert.match(seventh.reason,/6 per session/);
  // 12 per owner: 6 used; six more sessions' jobs, then the 13th is held.
  for(let i=0;i<6;i++) assert.equal(claim(`owner_job_${i}`,`sess-cap-own-${i}`).ok,true);
  assert.match(claim('owner_job_x','sess-cap-own-x').reason,/12 per owner/);
  // A retried effect is not counted twice; after the window the caps open again.
  const before=wake.readWakeLog(dataDir).length;
  assert.equal(claim('owner_job_0','sess-cap-own-0').ok,true);
  assert.equal(wake.readWakeLog(dataDir).length,before);
  now+=24*3600*1000+1;
  assert.equal(claim('owner_job_x','sess-cap-own-x').ok,true);
  // The owner may set them.
  fs.writeFileSync(path.join(configDir,'wake.json'),JSON.stringify({harnesses:{claude:{enabled:true}},caps:{owner:1}}));
  assert.match(claim('owner_job_y','sess-cap-own-y').reason,/1 per owner/);
  fs.writeFileSync(path.join(configDir,'wake.json'),JSON.stringify({harnesses:{claude:{enabled:true}}}));
});

test('turning wake off holds a pending wake; status shows the switch and the last wake',async()=>{
  wakeOn(true); resetCalls();
  const s=await session('sess-offl-0001',[{transcript:'sess-offl-0001'},{probe:true}]);
  const b=bridge(), job=await b.submit('req_offl_0001',s.out.route); await s.end();
  wakeOn(false);
  assert.equal((await b.send(job)).state,'pending');
  assert.equal(b.held.get(job.item.id).reason,'wake on result is off for this harness');
  assert.equal(calls().length,0);
  wakeOn(true);
});

// v3 Amendment 5: no automatic start until host receipt and quiet hours are live. The shipped default refuses everywhere.
test('until continuation is qualified, wake on is refused, the route stays none and a saved switch starts nothing',async()=>{
  const {wakeCommand,wakeStatus}=await import('../src/wake-cli.mjs');
  assert.equal(wake.continuationPartsLive(),false);
  assert.throws(()=>wakeCommand(['on'],{configDir,dataDir}),e=>e.code==='continuation_unavailable'&&e.message.startsWith('continuation_unavailable:host_receipt,installation,quiet_hours_not_live (v3 Amendment 5)')&&/inbox/.test(e.message)&&e.fix.length>0);
  assert.equal(wakeCommand(['off'],{configDir,dataDir}).enabled,false,'off still works');
  wakeOn(true); // a switch saved by an earlier build
  assert.equal(wakeStatus({configDir,dataDir}).enabled,false);
  assert.equal(wakeStatus({configDir,dataDir}).qualified,false);
  assert.equal(wake.returnRoute({configDir,dataDir,env:{CLAUDE_CODE_SESSION_ID:'sess-unq-00001'}}),'none');
  assert.equal(wake.returnRoute({returnTo:'resume:claude:sess-unq-00002',configDir,dataDir}),'none','an explicit return_to cannot start one either');
  resetCalls();
  const s=await session('sess-unq-00003',[{transcript:'sess-unq-00003'}]);
  const b=bridge({qualified:wake.continuationPartsLive}), job=await b.submit('req_unq_00001','resume:claude:sess-unq-00003'); await s.end();
  assert.equal((await b.send(job)).state,'pending');
  assert.match(b.held.get(job.item.id).reason,/not available yet/);
  assert.equal(calls().length,0,'no claude process was started');
  assert.equal(b.gate.claim(job.row,job.item).ok,false);
});
