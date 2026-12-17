import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseWorkerRuns} from './worker-runs.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {projectAdmission} from './mcp-stdio.mjs';
import {workerCheckPin,workerCheckReadiness} from './worker-check-pin.mjs';

test('git failure while checking cleanliness is unavailable, not dirty',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'worker-pin-'));
  try {
    const env={...process.env,GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
      GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'};
    const git=(...args)=>{const r=spawnSync('git',['-C',dir,...args],{encoding:'utf8',env});
      assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
    git('init','-q');
    fs.writeFileSync(path.join(dir,'file.txt'),'x\n');
    git('add','file.txt');
    git('commit','-qm','fixture');
    const commit=git('rev-parse','HEAD');
    fs.writeFileSync(path.join(dir,'.git','index'),'not an index');
    assert.equal(workerCheckPin(dir,commit,{request_id:'req-1',claim_id:'claim-1',
      repository:'example/project',selector:'node test'}).state,'worker_checkout_verification_unavailable');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('slow Git probes share one overall deadline and exhaustion is verification unavailable',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'worker-pin-deadline-'));
  try {
    const env={...process.env,GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
      GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'};
    const git=(...args)=>{const r=spawnSync('git',['-C',dir,...args],{encoding:'utf8',env});
      assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
    git('init','-q');
    fs.writeFileSync(path.join(dir,'file.txt'),'x\n');
    git('add','file.txt');
    git('commit','-qm','fixture');
    const commit=git('rev-parse','HEAD'), binding={request_id:'req-1',claim_id:'claim-1',repository:'example/project',selector:'node test'};
    // R-064: every probe sees the clock advance, as slow storage would, and the sum is what is bounded. The ten or
    // so probes of one check fit a generous deadline and cannot fit a short one, wherever it runs out.
    const ticking=step=>{let t=0;return ()=>(t+=step);};
    assert.equal(workerCheckPin(dir,commit,{...binding,deadlineMs:10_000,now:ticking(10)}).state,'exact_source_resolved');
    for(const deadlineMs of [1,35,65,95,100]) {
      assert.equal(workerCheckPin(dir,commit,{...binding,deadlineMs,now:ticking(10)}).state,'worker_checkout_verification_unavailable',`deadline ${deadlineMs}`);
    }
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('worker pin readiness advises about checks without gating a scoped patch',()=>{
  const base_sha='ab'.repeat(20), github_repo='example/project';
  const assignment={execution_scope:'implementation',inputs:[{base_sha,github_repo}],scope_paths:['src/example.mjs']};
  const readiness=workerCheckReadiness(assignment,'worker').worker_check_readiness;
  assert.deepEqual({...readiness,worker_action:undefined},{state:'worker_runtime_pin_unverified',runnable:false,repository:github_repo,commit:base_sha,worker_action:undefined});
  assert.match(readiness.worker_action,/scoped reads to prepare and return a patch against this exact revision, even without a verified checkout/i);
  assert.match(readiness.worker_action,/Only a check receipt bound to the pin requires verification/i);
  assert.match(readiness.worker_action,/which checks ran and which you could not run/i);
  assert.doesNotMatch(readiness.worker_action,/before editing|prepare a fresh checkout/i);
  assert.deepEqual(workerCheckReadiness(assignment,'host'),{});
});

test('build check history uses one result per work and retains evidence provenance',()=>{
  const store=new Store(':memory:',{now:()=>Date.parse('2030-01-02T00:00:00Z')});
  try {
    function build(id,{worker='dot',scope='implementation',runs=[],limit=null,events=[],stale=false}={}) {
      store.submit({schema_version:1,request_id:id,execution_scope:scope,brief:'Synthetic',inputs:[],expected_output:'Result'}, {mode:'none'},null,worker);
      const c=store.claim(id,'fixture',undefined,worker);
      for (const [type,reason] of events) store.lifecycle(id,type,'system',reason,{claim_id:c.claim_id});
      if(stale) store.lifecycle(id,'check_passed','system',null,{claim_id:'old-claim'});
      store.recordWorkerRuns(id,c.claim_id,{runs:runs.map(exit_code=>({command:'fixture check',exit_code,output_tail:'private output',kind:'check'})),run_limit:limit});
      store.finish(id,c.claim_id,'completed','fixture','private report','local-principal',null,worker);
      return c.claim_id;
    }
    build('worker_pass',{runs:[1,0,0],events:[['check_failed','check_id=default;phase=check;exit=1']]});
    build('bridge_pass',{runs:[1],events:[['check_passed','check_id=default'],['check_passed','check_id=default']]});
    build('both_pass',{runs:[0],events:[['check_passed','check_id=default']]});
    build('failed',{runs:[1],limit:'partial runner limits',events:[['check_failed','check_id=default;blocker=dependencies_unprepared']]});
    build('unavailable',{events:[['check_failed','check_id=default;phase=install;exit=1']],stale:true});
    build('legacy_no_evidence');
    build('legacy_failed',{events:[['check_failed',null]]});
    build('worker_limit',{limit:'no runner'});
    build('worker_skip',{runs:[77]});
    build('not_a_build',{scope:'read-only',runs:[0]});
    // Recreate the age of these historical results: no typed record existed.
    store.db.exec('DELETE FROM delegated_results');
    const record=store.trackRecord('dot','implementation');
    const report=record.could_not_check;
    assert.deepEqual(report,{
      n:9, window_days:7, count:6, unclassified_worker_runs:0,
      outcomes:{no_check_run:1,check_failed:2,check_unavailable:3},
      passing:{bridge_verified_only:1,worker_attested_only:1,both:1},
      evidence:{bridge_verified:6,worker_attested:6},
    });
    assert.deepEqual(projectAdmission({track_record:record}).track_record.could_not_check,report);
    assert.doesNotMatch(JSON.stringify(report),/private|fixture check/);
  } finally {store.db.close();}
});

test('source verification alone is not a passing check in requester output',()=>{
  const store=new Store(':memory:',{now:()=>Date.parse('2030-01-02T00:00:00Z')});
  try {
    const add=(id,kind,exit_code)=>{
      store.submit({schema_version:1,request_id:id,execution_scope:'implementation',brief:'Synthetic',inputs:[],expected_output:'Result'}, {mode:'none'},null,'dot');
      const claim=store.claim(id,'fixture');
      const command='node --test looks exactly like a test by name';
      const source_pin={request_id:id,claim_id:claim.claim_id,repository:'example/project',commit:'f'.repeat(40),tree:'a'.repeat(40),selector_sha256:createHash('sha256').update(command).digest('hex')};
      const runs=parseWorkerRuns([{command,exit_code,source_pin,...(kind===undefined?{}:{kind})}],undefined);
      store.recordWorkerRuns(id,claim.claim_id,runs);
      store.finish(id,claim.claim_id,'completed','fixture','private report');
      return store.workerRunsFor(id).worker_runs[0];
    };
    assert.equal(add('legacy_pin',undefined,0).kind,undefined);
    assert.equal(add('typed_pin','source_validation',0).kind,'source_validation');
    assert.equal(add('legacy_failure',undefined,1).exit_code,1);
    assert.equal(add('typed_check_with_pin','check',0).kind,'check');
    assert.throws(()=>parseWorkerRuns([{command:'example',exit_code:0,kind:'setup'}]),/kind must be check or source_validation/);
    const report=projectAdmission({track_record:store.trackRecord('dot','implementation')}).track_record.could_not_check;
    assert.equal(report.n,4);
    assert.equal(report.count,3);
    assert.deepEqual(report.outcomes,{no_check_run:3,check_failed:0,check_unavailable:0});
    assert.equal(report.passing.worker_attested_only,1);
    assert.equal(report.unclassified_worker_runs,2);
  } finally {store.db.close();}
});

test('a legacy green event never marks a new unverified result as bridge verified',()=>{
  const store=new Store(':memory:',{now:()=>Date.parse('2030-01-02T00:00:00Z')});
  try {
    const build=(request_id,legacyEvent)=>{
      store.submit({schema_version:1,request_id,execution_scope:'implementation',
        brief:'Synthetic',inputs:[],expected_output:'Result'},{mode:'none'},null,'dot');
      const {claim_id}=store.claim(request_id,'fixture',undefined,'dot');
      if(legacyEvent) store.lifecycle(request_id,'check_passed','system','check_id=default',{claim_id});
      if(request_id==='modern_unverified')
        store.lifecycle(request_id,'check_failed','system','check_id=default;phase=check;exit=1',{claim_id});
      store.finish(request_id,claim_id,'completed','fixture','private report','local-principal',null,'dot');
    };
    build('modern_unverified',true);
    build('legacy_green',true);
    store.db.prepare('DELETE FROM delegated_results WHERE request_id=?').run('legacy_green');
    const raw=store.get('modern_unverified').report;
    assert.equal(raw.outcome,'completed');
    assert.equal(raw.trust,'worker_attested');
    assert.equal(raw.delegated_result.verification.state,'not_run');
    assert.equal(raw.check_evidence_scope,'workspace_observation_not_candidate_verification');
    const rawObserved=store.get('modern_unverified').lifecycle_events.filter(event=>/^check_/.test(event.type));
    assert.deepEqual(new Set(rawObserved.map(event=>event.type)),new Set(['check_passed','check_failed']));
    assert(rawObserved.every(event=>event.evidence_scope==='workspace_observation_not_candidate_verification'));
    assert.equal(store.get('legacy_green').report.delegated_result,undefined);
    assert.equal(store.get('legacy_green').lifecycle_events.find(event=>event.type==='check_passed')?.evidence_scope,undefined);

    const metrics=store.trackRecord('dot','implementation');
    assert.equal(metrics.check_passed,1);
    assert.equal(metrics.outcomes.check_passed,1);
    assert.equal(metrics.outcomes.finished_unchecked,1);
    assert.equal(metrics.outcomes.checks_failed,0);
    const projected=projectAdmission({track_record:metrics}).track_record;
    assert.equal(projected.check_passed,1);
    assert.equal(projected.could_not_check.passing.bridge_verified_only,1);
    assert.equal(projected.could_not_check.evidence.bridge_verified,1);
    assert.equal(projected.could_not_check.outcomes.no_check_run,1);
    store.db.prepare("UPDATE delegated_results SET fields=json_set(fields,'$.verification.state','failed') WHERE request_id=?")
      .run('modern_unverified');
    const realFailure=store.trackRecord('dot','implementation');
    assert.equal(realFailure.outcomes.checks_failed,1);
    assert.equal(realFailure.could_not_check.outcomes.check_failed,1);
  } finally {store.db.close();}
});
