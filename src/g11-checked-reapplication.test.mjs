import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {Store} from './store.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-g11-reapply-'));
process.env.DALAN_WORKSPACE_ROOT=path.join(root,'workspace');
const {Workspace}=await import('./workspace.mjs');
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const worker='dot',subject='fixture-subject',repo='fixture/repository';
let fixtureNo=0;

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(root,'repo-'));
  const store=new Store(path.join(dir,'store.db'));
  t.after(()=>store.db.close());
  const git=(...args)=>{
    const r=spawnSync('git',['-C',dir,...args],{encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'Fixture',
      GIT_AUTHOR_EMAIL:'fixture@example.test',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.test'}});
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  git('init','-q');
  fs.writeFileSync(path.join(dir,'.gitignore'),'store.db*\n');
  fs.writeFileSync(path.join(dir,'base.txt'),'base\n');
  git('add','.gitignore','base.txt');git('commit','-qm','pinned base');
  const base=git('rev-parse','HEAD'),id='fixture-g11-'+ ++fixtureNo;
  const assignment={schema_version:1,request_id:id,brief:'fixture sealed checked change',
    inputs:[{github_repo:repo,base_sha:base}],expected_output:'patch',execution_scope:'implementation'};
  store.submit(assignment,{mode:'none'},null,'fixture-owner',false,null,'normal',null,assignment,null,worker,'host');
  const grant=store.claim(id,'fixture',subject,5,null,worker,'acq-'+id,60000);
  store.db.prepare('INSERT INTO workspaces(request_id,claim_id,base_sha,path,created_at) VALUES(?,?,?,?,?)')
    .run(id,grant.claim_id,base,dir,store.stamp());
  const ws=new Workspace(store,false);
  ws.context=()=>null;
  ws.ensure=()=>({dir,input:assignment.inputs[0],a:{assignment}});
  const observe=()=>ws.diff(dir,base);
  ws.result=()=>{const current=observe();return {base_sha:base,diff_sha256:current.sha256,diff_bytes:current.bytes};}; // the live result also reports the diff size
  const addFile=()=>fs.writeFileSync(path.join(dir,'new.txt'),'new tested file\n');
  addFile();
  const diff=observe();
  const seal=()=>ws.saveArtifact(id,grant.claim_id,'patch',Buffer.from(diff.patch));
  const check=({exit=0,recordedBase=base,event=true,number=1}={})=>{
    const run='check_fixture_'+number;
    const now=store.stamp();
    store.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified)
      VALUES(?,?,?,?,?,'completed',?,1)`).run(run,id,grant.claim_id,'default',diff.sha256,now);
    store.db.prepare(`INSERT INTO check_runs(id,request_id,claim_id,check_id,exit_code,timed_out,output_artifact_id,output_sha256,duration_ms,created_at,diff_sha256,phase,evidence)
      VALUES(?,?,?,?,?,0,'fixture-output','fixture-sha',1,?,?,'check',?)`).run(run,id,grant.claim_id,'default',exit,now,diff.sha256,JSON.stringify({
        execution:'host',trust:'bridge_observed',base_sha:recordedBase,input_phase:'check',input_diff_sha256:diff.sha256,cancelled:false,diff_omissions:[],
      }));
    if(event) store.transaction(()=>store.lifecycle(id,exit===0?'check_passed':'check_failed','system',
      `check_id=default;check_run_id=${run}`,{claim_id:grant.claim_id}));
    return run;
  };
  const reject=()=>store.recordPatchAttempt(id,grant.claim_id,'rejected','new.txt already exists',subject,worker);
  const finish=(outcome='completed')=>store.finish(id,grant.claim_id,outcome,'Work summary','Checked fixture change',subject,
    null,worker,null,onRollback=>ws.snapshotInTransaction(id,grant.claim_id,subject,worker,onRollback));
  return {id,grant,ws,store,base,dir,diff,observe,seal,check,reject,finish,apply:()=>ws.apply(id,grant.claim_id,subject,diff.patch,worker)};
}

test('existing checked file is not reapplied and the original tested artifact can finish',t=>{
  const f=fixture(t),artifact=f.seal(), run=f.check();
  const before=f.observe();
  assert.deepEqual(f.apply(),{ok:false,error:'verified_patch_reapplication_rejected',diff_sha256:f.diff.sha256,
    checked_patch_reapplication:{state:'verified_patch_reapplication_rejected',base_sha:f.base,diff_sha256:f.diff.sha256,
      check_run_id:run,artifact_id:artifact.artifact_id}});
  assert.deepEqual(f.observe(),before);
  f.reject();
  const accepted=f.finish(),report=f.store.get(f.id).report;
  assert.equal(report.outcome,'completed');
  assert.equal(report.workspace_evidence.patch_artifact.artifact_id,artifact.artifact_id);
  assert.equal(report.workspace_evidence.checked_patch_reapplication.check_run_id,run);
  assert.equal(f.finish().receipt_id,accepted.receipt_id);
});

test('a replay on a different current tree is refused without applying old bytes',t=>{
  const f=fixture(t);
  f.seal();f.check();
  fs.unlinkSync(path.join(f.dir,'new.txt'));
  fs.writeFileSync(path.join(f.dir,'base.txt'),'different candidate input\n');
  const before=f.observe();
  assert.equal(f.apply().error,'checked_patch_input_changed');
  assert.deepEqual(f.observe(),before);
  assert.equal(fs.existsSync(path.join(f.dir,'new.txt')),false);
  f.reject();f.finish();
  assert.equal(f.store.get(f.id).report.outcome,'failed');
});

test('another base, missing artifact, and a genuine failed check cannot credit a replay',async t=>{
  for(const kind of ['different check base','missing artifact','later failed check','no bridge pass']) await t.test(kind,sub=>{
    const f=fixture(sub);
    if(kind!=='missing artifact')f.seal();
    f.check({...(kind==='different check base'?{recordedBase:'4'.repeat(40)}:{}),event:kind!=='no bridge pass'});
    if(kind==='later failed check')f.check({exit:1,number:2});
    const before=f.observe();
    assert.equal(f.apply().error,'checked_patch_evidence_unavailable');
    assert.deepEqual(f.observe(),before);
    f.reject();f.finish();
    assert.equal(f.store.get(f.id).report.outcome,'failed');
    assert.equal(f.store.get(f.id).report.workspace_evidence.checked_patch_reapplication,undefined);
  });
});

test('finish rechecks evidence after the retry is refused',async t=>{
  for(const kind of ['modified file','failed check','retired patch','worker actually failed']) await t.test(kind,sub=>{
    const f=fixture(sub),artifact=f.seal();
    f.check();
    assert.equal(f.apply().error,'verified_patch_reapplication_rejected');
    if(kind==='modified file')fs.writeFileSync(path.join(f.dir,'new.txt'),'changed after check\n');
    if(kind==='failed check')f.check({exit:1,number:2});
    if(kind==='retired patch')f.store.db.prepare("UPDATE artifacts SET retention_until='2000-01-01' WHERE id=?").run(artifact.artifact_id);
    f.reject();f.finish(kind==='worker actually failed'?'failed':'completed');
    assert.equal(f.store.get(f.id).report.outcome,'failed');
  });
});
