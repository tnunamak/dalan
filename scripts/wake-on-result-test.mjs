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
  const db=new DatabaseSync(':memory:'); migrateW2Effects(db);
  const rootOf=id=>{ let row=rows.get(id); for(let i=0;i<32;i++) { const prior=row?.follows?.request_id??row?.revises?.request_id; if(!prior||!rows.get(prior)) break; row=rows.get(prior); } return row?.request_id??id; };
  const effects=createW2Effects({db,clock:()=>now(),rootOf,readyOf:(requestId,eventId)=>readyAt.get(eventId)??null,gates:{check:()=>null}});
  const store={get:id=>rows.get(id),paused:()=>false,deliveryAttemptIsCurrent:()=>true,db,w2Effects:effects,
    transaction:fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(error) { db.exec('ROLLBACK'); throw error; } },
    holdDelivery:(id,reason)=>held.set(id,{...held.get(id),id,request_id:id.replace(/^n_/,''),kind:'resume',held_kind:'resume',created_at:'1',reason}),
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
      const row={request_id:requestId,status:'finished',delivery_mode:'resume',thread_id:route.slice('resume:'.length),environment_id:null,
        target_worker:'w',report:{outcome:'completed',summary:'done'},parent_generation:await d.capture(parseDelivery(route)),...extra};
      rows.set(requestId,row); readyAt.set(`n_${requestId}`,extra.readyMs??now());
      return {d,row,item:{id:`n_${requestId}`,request_id:requestId,kind:'resume'}};
    },
    send:({d,item})=>d.send(item,{started:{attempt_id:'a'}}),
    release:({d})=>d.releaseHeld()};
}
const dispositions=b=>b.db.prepare('SELECT request_id,state,reason FROM w2_effects ORDER BY rowid').all().map(r=>({...r}));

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
  assert.equal(b.effects.get(b.db.prepare('SELECT effect_key k FROM w2_effects').get().k).state,'host_accepted','sending was made durable, then the receipt');
  assert.equal(b.db.prepare('SELECT count(*) n FROM w2_effects').get().n,1,'the replay did not reserve twice');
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
  assert.deepEqual(dispositions(b),[{request_id:'req_lost_0001',state:'uncertain',reason:'resume_unconfirmed'}],'an unconfirmed send keeps its credit');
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

test('(d) a native follow takes no turn: the native route is marked none; if a native caller holds the occurrence the resume send is refused',async()=>{
  wakeOn(true); resetCalls();
  // Stock Tasks auto-follow is exclusive native compatibility (v3:434): the submit carries return_to none, so no route exists.
  assert.equal(wake.returnRoute({returnTo:'none',configDir,dataDir}),'none');
  // A qualifying native caller of the same reserve wins the occurrence; the receiver then starts nothing and the inbox keeps the result.
  const s1=await session('sess-perm-0001',[{transcript:'sess-perm-0001'},{probe:true}]);
  const b=bridge(), first=await b.submit('req_perm_0001',s1.out.route); await s1.end();
  b.effects.bind({owner:W2_OWNER,kind:'continue',route:'resume:claude:sess-perm-0001',enabled:true,maxUnitCost:1});
  b.db.exec('BEGIN IMMEDIATE');
  assert.equal(b.effects.reserve({owner:W2_OWNER,requestId:'req_perm_0001',revision:0,eventId:'n_req_perm_0001',kind:'continue',route:'resume:claude:sess-perm-0001',
    caller:'native',bodyDigest:createHash('sha256').update('other').digest('hex'),cost:1}).state,'reserved');
  b.db.exec('COMMIT');
  const refused=await b.send(first);
  assert.deepEqual([refused.state,refused.reason],['suppressed','inbox_only:occurrence_conflict']);
  assert.equal(calls().length,0);
  // Receiver first: a native caller of the same occurrence is refused by the same reserve.
  const s2=await session('sess-perm-0002',[{transcript:'sess-perm-0002'},{probe:true}]);
  const second=await b.submit('req_perm_0002',s2.out.route); await s2.end();
  assert.equal((await b.send(second)).state,'delivered');
  b.db.exec('BEGIN IMMEDIATE');
  const native=b.effects.reserve({owner:W2_OWNER,requestId:'req_perm_0002',revision:0,eventId:'n_req_perm_0002',kind:'continue',route:'resume:claude:sess-perm-0002',
    caller:'native',bodyDigest:b.db.prepare("SELECT body_digest d FROM w2_effects WHERE request_id='req_perm_0002'").get().d,cost:1});
  b.db.exec('COMMIT');
  assert.deepEqual([native.state,native.reason],['refused','occurrence_taken_by_other_caller']);
  assert.equal(calls().length,1);
});

test('(e) 2 per chain, 4 per session, 8 per owner, a 15 minute window: each refusal is typed, replays count once, the window lets them go',async()=>{
  wakeOn(true);
  let now=Date.parse('2026-06-01T00:00:00Z'); const clock=()=>now;
  const active=async({harness,sessionId,bridgeHome})=>({harness,sessionId,bridgeHome,state:'active',createdAt:1});
  const b=bridge({now:clock,inspect:active,run:async()=>({state:'delivered'})});
  const go=async(id,session,follows)=>{
    const job=await b.submit(id,`resume:claude:${session}`,follows?{follows:{request_id:follows}}:{});
    return {job,answer:await b.send(job)};
  };
  const reasonOf=r=>[r.answer.state,r.answer.reason];
  assert.equal(W2_LIMITS.continue.chain,2); assert.equal(W2_LIMITS.continue.binding24h,4); assert.equal(W2_LIMITS.continue.owner24h,8);
  // 2 per chain: a root and its follower are one chain.
  assert.equal((await go('chain_root_1','sess-cap-chain')).answer.state,'delivered');
  assert.equal((await go('chain_next_1','sess-cap-chain','chain_root_1')).answer.state,'delivered');
  const third=await go('chain_next_2','sess-cap-chain','chain_next_1');
  assert.deepEqual(reasonOf(third),['suppressed','inbox_only:budget_exhausted:chain']);
  // 4 per session (distinct chains; the chain above already used 2 of its 4).
  for(let i=0;i<2;i++) assert.equal((await go(`bind_job_${i}`,'sess-cap-chain')).answer.state,'delivered');
  assert.deepEqual(reasonOf(await go('bind_job_x','sess-cap-chain')),['suppressed','inbox_only:budget_exhausted:binding']);
  // 8 per owner: 4 used; four more sessions' jobs, then the 9th is refused.
  for(let i=0;i<4;i++) assert.equal((await go(`owner_job_${i}`,`sess-cap-own-${i}`)).answer.state,'delivered');
  assert.deepEqual(reasonOf(await go('owner_job_x','sess-cap-own-x')),['suppressed','inbox_only:budget_exhausted:owner']);
  // A retried effect is not counted twice: the same item replays its own disposition.
  const before=b.db.prepare('SELECT count(*) n FROM w2_effects').get().n;
  const replay=await b.send(await b.submit('owner_job_0','resume:claude:sess-cap-own-0',{readyMs:now}));
  assert.notEqual(replay.reason,'inbox_only:budget_exhausted:owner','a replay of a counted effect is not refused by the cap it already holds');
  assert.equal(b.db.prepare('SELECT count(*) n FROM w2_effects').get().n,before);
  // The refused results stay visible with their typed reasons.
  assert.ok(b.effects.status(W2_OWNER,now).recent.some(r=>r.reason==='inbox_only:budget_exhausted:owner'));
  assert.equal(b.effects.status(W2_OWNER,now).continue.owner_24h.remaining,0);
  // A wake 15 minutes after the result became ready is refused; one inside the window is not.
  now+=24*3600*1000+1;
  const old=await b.submit('late_job_1','resume:claude:sess-late-0001',{readyMs:now-W2_LIMITS.continue.windowMs});
  assert.deepEqual(reasonOf({answer:await b.send(old)}),['suppressed','inbox_only:window_expired']);
  const fresh=await b.submit('late_job_2','resume:claude:sess-late-0002',{readyMs:now-W2_LIMITS.continue.windowMs+1});
  assert.equal((await b.send(fresh)).state,'delivered','the 24 h counters rolled and the event is inside its window');
  assert.equal(fs.existsSync(path.join(dataDir,'wake/permits')),false,'no file permits');
  assert.equal(fs.existsSync(path.join(dataDir,'wake/log.jsonl')),false,'no wake log file');
  assert.equal(JSON.stringify(wake.readWakeConfig(configDir)).includes('caps'),false,'no caps in wake.json');
});

test('turning wake off holds a pending wake',async()=>{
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
  assert.equal(b.db.prepare('SELECT count(*) n FROM w2_effects').get().n,0,'nothing was reserved');
});
