import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { addControlColumns, lifecycleSchema } from './lifecycle.mjs';
import { Workspace } from './workspace.mjs';

// A synthetic hosted check uses real SQLite receipts; no subprocess is
// launched here. A new Workspace-shaped receiver simulates a lost heap.
test('automatic check admissions survive a lost heap, with exact busy retry',()=>runAttemptFixture());

async function runAttemptFixture() {
  const db=new DatabaseSync(':memory:');
  db.exec(lifecycleSchema);
  addControlColumns(db);
  db.exec("CREATE TABLE check_jobs(id TEXT PRIMARY KEY,request_id TEXT,claim_id TEXT,diff_sha256 TEXT,check_id TEXT,status TEXT,error TEXT);"+
    "CREATE TABLE check_runs(id TEXT PRIMARY KEY,phase TEXT)");
  const request='fixture-request',claim='fixture-claim',diff='1'.repeat(64);
  const lifecycle=(id,type,_actor,reason,grant,{scope}={})=>db.prepare("INSERT INTO lifecycle_events(request_id,claim_id,type,reason,scope,at,actor,source) VALUES(?,?,?,?,?,?,?,'live')")
    .run(id,grant.claim_id,type,reason,scope??null,'2026-12-19T00:00:00Z','system');
  let starts=0,preflights=0;
  const make=(mode,currentDiff=diff)=>Object.assign(Object.create(Workspace.prototype),{
    store:{db,lifecycle,assertClaim(){},transaction:fn=>fn(),
      assignmentMetadata:()=>({status:'claimed',execution:'host',assignment:{execution_scope:'implementation',inputs:[{github_repo:'example/fixture'}]}})},
    ensure:()=>({dir:'/inert',input:{base_sha:'base',github_repo:'example/fixture'}}),
    diff:()=>({sha256:currentDiff,paths:['fixture.txt']}),diffFilter:()=>null,diffScope:()=>null,finishCheckChoice:()=>'default',
    autoChecked:new Map(),activeChecks:new Set(),checkEffects:new Map(),pendingChecks:new Map(),
    check:async(id,grant,_subject,checkId)=>{
      if(mode==='refused'){preflights++;return {status:'capability_not_available',reason:'fixture refusal'};}
      const sequence=++starts,runId='fixture-run-'+sequence;
      const status=mode==='busy'?'busy':'failed';
      db.prepare('INSERT INTO check_jobs VALUES(?,?,?,?,?,?,?)').run(runId,id,grant,currentDiff,checkId,status,status==='busy'?'check_busy':'fixture failed');
      lifecycle(id,'check_started','system','check_id='+checkId+';check_run_id='+runId,{claim_id:grant},{scope:'automatic-check:'+currentDiff});
      return {status,check_run_id:runId};
    }
  });
  const run=receiver=>receiver.checkBeforeFinish(request,claim,'subject');
  try {
    const first=make('failed');
    await run(first);
    assert.equal(first.autoChecked.size,0,'no terminal entry in the heap');
    await run(make('failed'));
    assert.equal(starts,1,'a restarted receiver does not repeat a failed exact automatic check');
    const unavailable='2'.repeat(64);
    await run(make('refused',unavailable));
    await run(make('refused',unavailable));
    assert.equal(preflights,2,'safe preflight can be reevaluated without a host admission');
    assert.equal(starts,1,'a preflight refusal never becomes an apparent execution');
    const busy='3'.repeat(64), busyResult=await run(make('busy',busy));
    assert.equal(busyResult.reason,'check_busy');
    await run(make('failed',busy));
    assert.equal(starts,3,'a durable exact busy receipt allows one new attempt');
    await run(make('failed',busy));
    assert.equal(starts,3,'the earlier busy receipt cannot reopen a later failed attempt');
    const old='5'.repeat(64);
    db.prepare('INSERT INTO check_jobs VALUES(?,?,?,?,?,?,?)').run('fixture-legacy',request,claim,old,'default','failed','fixture failed');
    lifecycle(request,'check_started','system','check_id=default;check_run_id=fixture-legacy',{claim_id:claim});
    await run(make('failed',old));
    assert.equal(starts,3,'an exact unknown-provenance legacy attempt is conservatively fenced');
    const manual='4'.repeat(64);
    db.prepare('INSERT INTO check_jobs VALUES(?,?,?,?,?,?,?)').run('fixture-manual',request,claim,manual,'default','failed','fixture failed');
    lifecycle(request,'check_started','system','check_id=default;check_run_id=fixture-manual',{claim_id:claim},{scope:'manual-check'});
    await run(make('failed',manual));
    assert.equal(starts,4,'a new manual failure does not become an automatic reservation');
  } finally {db.close();}
}
