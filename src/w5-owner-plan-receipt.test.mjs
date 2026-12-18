import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {runInNewContext} from 'node:vm';
import {Workspace} from './workspace.mjs';
import {Store} from './store.mjs';
import {freezeRequirements,isCheckStillPermitted} from './delegated-frozen-requirements.mjs';
import {companionDigest,planDigest} from './check-companions.mjs';
const {publicOwnerCheckReceipt}=await import('./check-companions.mjs');
import {describeHostCheckObservations} from './delegated-result-fields.mjs';
import {verifyMaterializedCandidate} from './delegated-candidate-verifier.mjs';
import {detectCheckWithOrigin,normalizeOwnerCheck} from './projects.mjs';

const file='companion.env', bytes=Buffer.from('FIXTURE_SUITE=selected\r\n');
const repo='fixture/target', check='touched', id='fixture-w5-plan';
const checkout={argv:['node','--test','--test-concurrency=2','{test_files}'],test_path_globs:['*.test.js'],companion:{repo:'fixture/unauthorized',path:'declared.env',digest:'b'.repeat(64)}};
const companion={repo:'fixture/approved',path:file,digest:companionDigest(bytes)};
const configured={argv:['node','--test','{test_files}'],test_path_globs:['*.test.js'],setup:{argv:['/usr/bin/true'],inputs:['deps.lock']},companion};
const config={ [repo]:{ verification_plan:{id:'fixture-owner-plan',version:4,checks:[check]},checks:{[check]:configured} } };
const cacheKey=`${'1'.repeat(64)}/${'2'.repeat(64)}`;
function fixture(t) {
  // Hosted checks expose /tmp through a symlink; use the physical fixture path.
  const root=realpathSync(mkdtempSync(join(tmpdir(),'dalan-w5-plan-'))),dir=join(root,'repo'),companionCacheDir=join(root,'companion-cache');
  mkdirSync(dir);
  t.after(()=>{spawnSync('chmod',['-R','u+w',root]);rmSync(root,{force:true,recursive:true});});
  const git=(...args)=>{
    const r=spawnSync('git',['-C',dir,...args],{encoding:'utf8',env:{...process.env,
      GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.com',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.com'}});
    assert.equal(r.status,0,r.stderr);return r.stdout.trim();
  };
  git('init','-q');
  writeFileSync(join(dir,file),bytes);
  writeFileSync(join(dir,'deps.lock'),'fixture-lock\n');
  writeFileSync(join(dir,'unit.test.js'),'// never executed\n');
  writeFileSync(join(dir,'.dalan.json'),JSON.stringify({checks:{[check]:checkout}}));
  git('add','.');git('commit','-qm','pinned inert fixture');
  const base=git('rev-parse','HEAD'), assignment={request_id:id,execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:base}]};
  const owner=normalizeOwnerCheck(configured,check),frozen=freezeRequirements(assignment,config);
  return {root,dir,base,owner,frozen,assignment,companionCacheDir};
}
const expectedCheck=(base,owner,digest)=>({
  plan_digest:digest,base_sha:base,issuer:'owner_host_check',
  setup:{state:'prepared',digest:planDigest(owner.setup),environment_key:cacheKey},
  companion:{...companion,algorithm:'sha256-blob-bytes',plan_digest:digest,base_sha:base,issuer:'owner_host_check'},
});

test('only the frozen owner setup reads the pinned declaration, never the checkout proposal',async t=>{
  const f=fixture(t),old=process.env.DALAN_CHECKS_FILE,fp=join(f.root,'checks.json');
  process.env.DALAN_CHECKS_FILE=fp;
  t.after(()=>{if(old===undefined)delete process.env.DALAN_CHECKS_FILE;else process.env.DALAN_CHECKS_FILE=old;});
  writeFileSync(fp,'{}',{mode:0o600});
  assert.equal(detectCheckWithOrigin(repo,f.dir,check).from,'workspace_file');
  assert.equal(Workspace.prototype.finishCheckChoice(repo,f.dir,['unit.test.js']),null);
  assert.equal(Workspace.prototype.resolveWorkspaceCheck({dir:f.dir,input:f.assignment.inputs[0],a:{assignment:f.assignment}},check).refusal?.startsWith('host_check_'),true);
  assert.equal(freezeRequirements(f.assignment,{}),null);
  writeFileSync(fp,JSON.stringify(config));chmodSync(fp,0o600);
  assert.equal(detectCheckWithOrigin(repo,f.dir,check).from,'owner_config');
  assert.equal(Workspace.prototype.finishCheckChoice(repo,f.dir,['unit.test.js']),check);
  const digest=f.frozen.checkDigests[check];
  assert.equal(digest,planDigest(f.owner));
  assert.equal(isCheckStillPermitted(f.frozen,config,check),true);
  writeFileSync(join(f.dir,file),'changed working tree, not the base\n');
  let setupCalls=0;
  const ws=Object.create(Workspace.prototype);
  ws.prepareOwnerSetup=async args=>{
    setupCalls++;
    assert.deepEqual(args.setup,f.owner.setup);
    assert.equal(args.companionMount.sandboxPath,'/companions/companion.env');
    assert.deepEqual(readFileSync(args.companionMount.hostPath),bytes);
    assert.deepEqual(args.companion,companion);
    return {state:'prepared',key:cacheKey,treePath:join(f.root,'fixture-cache')};
  };
  const options={repo,planDigest:digest,companionCacheDir:f.companionCacheDir};
  const out=await ws.prepareEnvironment(f.dir,f.base,f.owner,f.owner,options);
  assert.deepEqual(out.owner_check,expectedCheck(f.base,f.owner,digest));
  await assert.rejects(ws.prepareEnvironment(f.dir,f.base,f.owner,f.owner,{...options,planDigest:'e'.repeat(64)}),{code:'verification_definition_changed'});
  await assert.rejects(ws.prepareEnvironment(f.dir,f.base,{...f.owner,companion:{...companion,digest:'c'.repeat(64)}},f.owner,
    {...options,planDigest:undefined}),{code:'companion_digest_mismatch'});
  assert.equal(setupCalls,1,'neither unordered authorization nor a mismatched blob starts setup');
});

test('requester wait and independent verification expose the same five exact companion fields',async t=>{
  const f=fixture(t),plan=f.frozen.checkDigests[check],expected=expectedCheck(f.base,f.owner,plan);
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE check_jobs (id TEXT,request_id TEXT,check_id TEXT,claim_id TEXT,status TEXT,started_at INTEGER);
      CREATE TABLE check_runs (id TEXT,phase TEXT,exit_code INTEGER,timed_out INTEGER,duration_ms INTEGER,diff_sha256 TEXT,evidence TEXT);`);
  const diff='d'.repeat(64),report={claim_id:'fixture-claim',workspace_evidence:{base_sha:f.base,diff_sha256:diff,patch_artifact:{kind:'patch',sha256:diff}}};
  db.prepare('INSERT INTO check_jobs VALUES (?,?,?,?,?,?)').run('check_fixture',id,check,report.claim_id,'completed',1);
  db.prepare('INSERT INTO check_runs VALUES (?,?,?,?,?,?,?)').run('check_fixture','check',0,0,1,diff,
    JSON.stringify({input_phase:'check',input_diff_sha256:diff,owner_check:expected}));
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const project=()=>JSON.parse(JSON.stringify(runInNewContext(source.slice(source.indexOf('function hostCheckSummary('),source.indexOf('function waitSummary('))+
    '\nhostCheckSummary(id,report)',{id,report,store:{db},describeHostCheckObservations,publicOwnerCheckReceipt})));
  assert.deepEqual(project().checks[0].owner_check,expected);
  const candidate={request_id:id,report_id:'report_fixture',base_sha:f.base,patch_sha256:diff,tree_digest:'a'.repeat(40),
    execution_input_sha256:'d'.repeat(64),materialized_path:f.dir};
  const candidateRun=owner_check=>verifyMaterializedCandidate({frozen:f.frozen,candidate,
    stillPermitted:key=>isCheckStillPermitted(f.frozen,config,key),readTreeDigest:()=>candidate.tree_digest,
    runCheck:()=>({state:'exited',exit_code:0,execution_input_sha256:candidate.execution_input_sha256,
      owner_check,output:'ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ skipped 0\n'})});
  const result=await candidateRun(expected);
  assert.deepEqual(result.verification.checks[0].owner_check,expected);
  assert.deepEqual(result.receipts[0].owner_check,expected);
  assert.deepEqual(result.receipts[0].companion,expected.companion);
  assert.equal(result.verification.state,'passed');
  const mismatched=await candidateRun({...expected,companion:{...expected.companion,plan_digest:'e'.repeat(64)}});
  assert.equal(mismatched.receipts[0].owner_check,undefined,'a companion not tied to this plan cannot become evidence');
  report.workspace_evidence.patch_artifact.sha256='e'.repeat(64);
  assert.equal(project().checks[0].owner_check,undefined);
});

test('the ordinary workspace writer binds receipt metadata only to the observed check phase',t=>{
  const f=fixture(t),store=new Store(':memory:');
  t.after(()=>store.db.close());
  const payload={...f.assignment,inputs:[],schema_version:1,brief:'Fixture',expected_output:'Result',execution_scope:'read-only'};
  store.submit(payload,{mode:'none'},null,'fixture-owner');
  const claim=store.claim(id,'fixture');
  const ws=Object.create(Workspace.prototype);ws.store=store;
  const observation=expectedCheck(f.base,f.owner,f.frozen.checkDigests[check]);
  const diff='a'.repeat(64);
  for(const phase of ['install','check']) {
    const checkRunId='fixture-receipt-'+phase;
    store.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified)
      VALUES(?,?,?,?,?,'running',?,1)`).run(checkRunId,id,claim.claim_id,check,diff,store.stamp());
    const response=ws.recordCheckResult({id:checkRunId,request_id:id,claim_id:claim.claim_id,check_id:check,diff_sha256:diff,
      status:'completed',phase,exit_code:0,timed_out:false,output_artifact_id:'art_fixture_output',output_sha256:diff,output_preview:'fixture only',duration_ms:1,evidence:{base_sha:f.base}},
      Buffer.from('fixture output'),diff,undefined,{host_invoked:true,owner_check:observation});
    const recorded=JSON.parse(store.db.prepare('SELECT evidence FROM check_runs WHERE id=?').get(checkRunId).evidence);
    assert.deepEqual(response.evidence.owner_check,phase==='check'?observation:undefined);
    assert.deepEqual(recorded.owner_check,phase==='check'?observation:undefined);
  }
});
