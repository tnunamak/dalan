import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStewardOps } from '../src/steward-cli.mjs';
import { openRecord } from '../src/steward-record.mjs';
import { runStewardPass } from '../src/steward.mjs';

test('automatic reconciliation reads only a known exact pull with the ordinary reader',async t=>{
  const home=mkdtempSync(join(tmpdir(),'dalan-steward-known-pull-'));
  const record=openRecord(join(home,'steward'));
  t.after(()=>{record.close();rmSync(home,{recursive:true,force:true});});
  const repo='fixture/repo', id='fixture-known-1219', branch='dalan/'+id, head='a'.repeat(40);
  const url=`https://github.com/${repo}/pull/7`;
  const rows=[];
  const known=(request,detail,{state='done',pushed=true}={})=>{
    const key='publish:'+request;
    record.begin({key,object:request,action:'publish',input:'inert fixture'});
    record.settle(key,state,JSON.stringify(detail));
    if(pushed)record.addPushed(repo,detail.pr,detail.head);
    rows.push(key);
  };
  known(id,{pr:7,url,head,branch});
  known('fixture-foreign-1219',{pr:8,url:'https://github.com/other/repo/pull/8',head,branch});
  known('fixture-orphan-1219',{pr:9,url:`https://github.com/${repo}/pull/9`,head,branch},{pushed:false});
  known('fixture-unknown-1219',{pr:10,url:`https://github.com/${repo}/pull/10`,head,branch},{state:'retry'});
  const policy={policy_sha256:'fixture',repos:{[repo]:{name:repo,repair:{},decide_merged:true}}};
  const calls=[];
  let answer={number:7,url,head:branch,headSha:head,state:'merged',merged:true,
    headRepositoryOwner:'fixture',isCrossRepository:false};
  const forbidden=()=>{throw new Error('unexpected side effect or discovery');};
  const ops=createStewardOps({home,receipts:join(home,'receipts'),request:forbidden,submitFile:forbidden,
    downloadBytes:forbidden,operatorHeaders:forbidden},{policy,fetchGithub:{
    pullByNumber:(name,n)=>{calls.push([name,n]);return answer;},
    baseBranchFailures:forbidden,failureBrief:forbidden,listDalanPulls:forbidden,
  }});
  ops.grantFingerprint=()=>''; // No publisher grant file is read by this fixture.
  ops.owns=async request=>request===id;
  assert.throws(()=>ops.listPulls(repo),/publisher_identity_unverified/);
  const before=record.all();
  const pass=()=>runStewardPass({policy,record,ops});
  for(const changed of [{headSha:'b'.repeat(40)},{url:'https://github.com/other/repo/pull/7'},
    {head:'other'},{number:8},{headRepositoryOwner:'other'},{isCrossRepository:true}]) {
    answer={number:7,url,head:branch,headSha:head,state:'merged',merged:true,
      headRepositoryOwner:'fixture',isCrossRepository:false,...changed};
    const refused=await pass();
    assert(!refused.actions.some(a=>a.result==='observed_merged'));
    assert.deepEqual(record.all(),before);
  }
  answer={number:7,url,head:branch,headSha:head,state:'merged',merged:true,headRepositoryOwner:'fixture',isCrossRepository:false};
  const good=await pass();
  assert.deepEqual(good.errors,[]);
  assert.deepEqual(good.actions.map(a=>[a.object,a.action,a.result]),[[repo+'#7','reconcile_pull','observed_merged']]);
  // Only what was seen is written down: no job, no decision.
  assert.deepEqual(record.all().filter(row=>!rows.includes(row.key)).map(row=>[row.key,row.action,row.detail]),[[`pr:${repo}#7`,'pr_state','merged']]);
  assert.equal(good.counts.decided,0);
  assert.equal(good.counts.fix_submitted,0);
  assert.equal(calls.length,7);
  assert(calls.every(([name,n])=>name===repo&&n===7),'no unproven PR number or repository was read');
});

test('a merged pull request is asked for once, a closed one once a day, an open one at each pass',async t=>{
  const home=mkdtempSync(join(tmpdir(),'dalan-steward-settled-pull-')), dir=join(home,'steward');
  let clock=new Date('2030-01-01T00:00:00Z'), record=openRecord(dir,{now:()=>clock});
  t.after(()=>{record.close();rmSync(home,{recursive:true,force:true});});
  const repo='fixture/repo', states={1:'merged',2:'closed',3:'open'}, calls=[];
  const pull=n=>({number:n,url:`https://github.com/${repo}/pull/${n}`,head:'dalan/job-'+n,headSha:String(n).repeat(40),
    state:states[n],merged:states[n]==='merged',headRepositoryOwner:'fixture',isCrossRepository:false});
  for(const n of [1,2,3]) {
    const {url,headSha:head,head:branch}=pull(n);
    record.begin({key:'publish:job-'+n,object:'job-'+n,action:'publish',input:'made up'});
    record.settle('publish:job-'+n,'done',JSON.stringify({pr:n,url,head,branch}));record.addPushed(repo,n,head);
  }
  const policy={policy_sha256:'fixture',repos:{[repo]:{name:repo,repair:{},decide_merged:true}}};
  const ops={owns:async()=>true,scanReceipts:async()=>[],statuses:async()=>[],grantFingerprint:()=>'',
    getRecordedPull:async(name,n)=>{calls.push(n);return pull(n);}};
  const asked=async(dryRun=false)=>{calls.length=0;const {errors}=await runStewardPass({policy,record,ops,dryRun,now:()=>clock});
    assert.deepEqual(errors,[]);return calls.join();};
  const later=ms=>{clock=new Date(clock.getTime()+ms);};
  assert.equal(await asked(true),'1,2,3');
  assert.equal(await asked(),'1,2,3','a dry run wrote nothing down');
  later(300_000); assert.equal(await asked(),'3');
  record.close();record=openRecord(dir,{now:()=>clock});
  later(300_000); assert.equal(await asked(),'3','the same after a restart');
  later(24*3600_000); assert.equal(await asked(),'2,3','the closed one again after a day');
  later(300_000); assert.equal(await asked(),'3');
  states[2]='open'; later(24*3600_000); assert.equal(await asked(),'2,3');
  later(300_000); assert.equal(await asked(),'2,3','opened again: asked for at each pass');
});
