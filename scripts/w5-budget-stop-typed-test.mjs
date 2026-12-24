#!/usr/bin/env node
// v3 W5.3 failure table, row "Cancellation, supersession, ... no-start/wall/process/disk/output/service failure, incomplete stop":
// report not-run / timed-out / indeterminate with its phase, keep the observations, never count it as a failed test.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'budget-stop-'));
process.env.HOME=home;
process.env.DOT_BRIDGE_WORKSPACE_ROOT=path.join(home,'work');
process.env.DOT_BRIDGE_MIN_FREE_BYTES='0';
const {Store}=await import('../src/store.mjs');
const {Workspace}=await import('../src/workspace.mjs');
const {describeHostCheckObservations}=await import('../src/delegated-result-fields.mjs');
const {lifecycleMetrics}=await import('../src/lifecycle.mjs');
const repo=path.join(home,'repo');fs.mkdirSync(repo);
const git=(...args)=>{const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.test');
fs.writeFileSync(path.join(repo,'file.mjs'),'export const value=1;\n');
git('add','file.mjs');git('commit','-qm','synthetic');
const base=git('rev-parse','HEAD');
process.env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE=repo;
const store=new Store(path.join(home,'bridge.db')),ws=new Workspace(store,false);
store.setPoolCap('dot',64,1,'operator');
after(()=>store.db.close());

// A check row exactly as the live bridge records it: install output first, then the check's.
function record({status,phase,exit,blocker=null,timed_out=false}) {
  const request_id=`req_${randomUUID()}`,id=`check_${randomUUID()}`;
  const payload={schema_version:1,request_id,brief:'synthetic budget stop',inputs:[{github_repo:'test/fixture',base_sha:base}],expected_output:'patch',execution_scope:'implementation'};
  store.submit(payload,{mode:'none'},null,'owner',false,null,'normal',null,payload,null,null,'host');
  const claim_id=store.claim(request_id,'fixture',request_id,99).claim_id;
  const output='INSTALL\nadded 1 package\n\nCHECK\n';
  const artifact=ws.saveArtifact(request_id,claim_id,'check-output',Buffer.from(output));
  store.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at) VALUES(?,?,?,?,?,'running',?)")
    .run(id,request_id,claim_id,'default','synthetic',new Date().toISOString());
  const result={id,check_run_id:id,request_id,claim_id,check_id:'default',status,...(blocker?{blocker,error:blocker}:{}),phase,exit_code:exit,timed_out,cancelled:false,
    output_artifact_id:artifact.artifact_id,output_sha256:artifact.sha256,diff_sha256:'synthetic',output_preview:output,duration_ms:1,
    evidence:{trust:'bridge_verified',phase,...(blocker?{blocker}:{}),output_redaction_version:1,input_diff_sha256:'synthetic'}};
  const saved=ws.recordCheckResult(result,Buffer.from(output));
  return {request_id,claim_id,id,saved};
}
const stops={
  process:{status:'failed',phase:'check',exit:125,blocker:'budget exceeded: processes'},
  nostart:{status:'failed',phase:'not_started',exit:125,blocker:'host budget admission failed: service unavailable'},
  wall:{status:'failed',phase:'check',exit:125,blocker:'budget exceeded: wall',timed_out:true},
  unverified:{status:'failed',phase:'check',exit:125,blocker:'host budget stop unverified'},
};
const hostCheckSummary=request_id=>{
  const source=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const a=source.indexOf('function hostCheckSummary('),b=source.indexOf('function waitSummary(',a);
  return runInNewContext(source.slice(a,b)+'\nhostCheckSummary(request,{claim_id:null})',{store:{db:store.db,attemptWork:id=>store.attemptWork(id)},request:request_id,describeHostCheckObservations});
};
const expected={process:'not_run',nostart:'not_run',wall:'timed_out',unverified:'indeterminate'};

for(const [name,stop] of Object.entries(stops)) test(`${name}: every reader reports ${expected[name]} with its phase, never a failed test`,()=>{
  const {request_id,claim_id,id,saved}=record(stop);
  // the worker's run_check / workspace_result replies
  assert.equal(saved.outcome,expected[name]);
  const shown=ws.result(request_id,claim_id,request_id).checks.find(c=>c.check_run_id===id);
  assert.equal(shown.outcome,expected[name]);
  assert.equal(shown.phase,stop.phase);
  assert.equal(shown.exit_code,125,'the bridge exit code stays as an observation');
  assert.equal(shown.evidence.blocker,stop.blocker,'the blocker stays in the evidence');
  assert.match(shown.output_preview,/^INSTALL/,'the output stays');
  // the owner's get / wait summary
  const owner=hostCheckSummary(request_id);
  assert.doesNotMatch(owner.checks_summary,/default failed/,owner.checks_summary);
  assert.match(owner.checks_summary,expected[name]==='timed_out'?/timed out/:expected[name]==='indeterminate'?/indeterminate/:/not run/);
  assert.ok(owner.checks_summary.includes(stop.blocker),owner.checks_summary);
  assert.match(owner.checks_summary,new RegExp(stop.phase.replace('_','[ _]')));
  assert.equal(owner.checks[0].outcome,expected[name]);
  // queue/failure readers
  assert.equal(store.failureFields(request_id).check_failed_observed,false);
  store.finish(request_id,claim_id,'completed','fixture','private report',request_id,null,'dot');
  store.db.exec('DELETE FROM delegated_results');
  const record_=store.trackRecord('dot','implementation');
  assert.equal(record_.outcomes.checks_failed,0,'a stop is not a failed check in the queue outcomes');
});

test('a completed check with a failing exit is still a failed test',()=>{
  const {request_id,claim_id,id,saved}=record({status:'completed',phase:'check',exit:1});
  assert.equal(saved.outcome,'ran');
  assert.equal(ws.result(request_id,claim_id,request_id).checks.find(c=>c.check_run_id===id).outcome,'ran');
  assert.equal(store.failureFields(request_id).check_failed_observed,true);
  assert.match(hostCheckSummary(request_id).checks_summary,/failed \(exit 1\)/);
});

test('the lifecycle check counts do not count stops as failed tests',()=>{
  const s=new Store(':memory:',{now:()=>Date.parse('2026-10-28T00:00:00Z')});
  try {
    const request_id='req_metrics_stop',payload={schema_version:1,request_id,brief:'synthetic',inputs:[],expected_output:'report',execution_scope:'read-only'};
    s.submit(payload,{mode:'none'},null,'owner');
    s.lifecycle(request_id,'check_failed','system','check_id=default;check_run_id=c1;blocker=budget exceeded: processes');
    s.lifecycle(request_id,'check_failed','system','check_id=default;check_run_id=c2;phase=check;exit=1');
    const m=lifecycleMetrics(s,{since:new Date(Date.parse('2026-10-28T00:00:00Z')-60000).toISOString()});
    assert.equal(m.checks.failed.value,1);
  } finally {s.db.close();}
});
