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

test('authoritative recorded publisher proof gates repair and merge, including a fresh check before each effect',async t=>{
  const home=mkdtempSync(join(tmpdir(),'dalan-steward-proof-')), record=openRecord(join(home,'steward'),{now:()=>new Date(clock)});
  let clock=Date.parse('2030-01-01T00:00:00Z');
  t.after(()=>{record.close();rmSync(home,{recursive:true,force:true});});
  const repo='fixture/repo',id='fixture-proof-1226',branch='dalan/'+id,head='a'.repeat(40),url='https://github.com/'+repo+'/pull/9';
  const date='2026-12-26T12:00:00Z';
  const event={activity_type:'branch_creation',ref:'refs/heads/'+branch,before:'0'.repeat(40),after:head,timestamp:date,actor:{id:12,login:'publisher',type:'User'}};
  record.begin({key:'publish:'+id,object:id,action:'publish',input:'fixture'});
  record.settle('publish:'+id,'done',JSON.stringify({pr:9,url,branch,head,base:'main'}));record.addPushed(repo,9,head);
  const policy={policy_sha256:'fixture',repos:{[repo]:{name:repo,repair:{worker:'dot',execution:'worker',max_fix_attempts:3},decide_merged:true}}};
  const effects=[];
  let current={number:9,url,head:branch,headSha:head,state:'open',merged:false,headRepositoryOwner:'fixture',isCrossRepository:false,authorId:12,headRepo:repo,baseRepo:repo,checks:[{name:'test',workflow:'ci',state:'failed'}],mergeable:'mergeable',base:'main'};
  let publisher=12,activity=[event],look=0,reads=0,failOn=Infinity;
  const ops={
    owns:async x=>x===id,scanReceipts:async()=>[],statuses:async()=>[],grantFingerprint:()=>'',listPulls:()=>assert.fail('no list'),
    getRecordedPull:async()=>{reads++;return current;},recordedPublisherId:async()=>publisher,
    branchActivity:async()=>{if(++look>=failOn)throw Error('unreadable');return activity;},
    getJob:async x=>({request_id:x,status:'finished',report:{outcome:'completed'},target_worker:'dot',execution:'worker',assignment:{execution_scope:'implementation',scope_paths:['src'],inputs:[{github_repo:repo}]}}),
    baseFailures:async()=>new Set(),failureBrief:async()=>({evidence:true,text:'synthetic failure'}),submit:async x=>effects.push(['submit',x]),
    integrated:async (...args)=>effects.push(['integrated',...args]),decide:async (...args)=>effects.push(['decide',...args])
  };
  const pass=async(wait=24*3600_000)=>{clock+=wait;look=0;return runStewardPass({policy,record,ops,now:()=>new Date(clock)});};
  const original=current;
  for(const change of [{head:'renamed'},{number:10},{isCrossRepository:true,headRepo:'copy/repo'},{headSha:'b'.repeat(40)},{authorId:99},{base:'other'},
    {base:'other',state:'merged',merged:true,mergeCommit:'c'.repeat(40)}]){
    current={...original,...change};await pass();assert.deepEqual(effects,[]);
  }
  current=original;
  for(const wrong of [[],[{...event,actor:{...event.actor,id:99}}],[{...event,after:'b'.repeat(40)},event],
    [{...event,activity_type:'force_push'},{...event,after:'b'.repeat(40),activity_type:'push',actor:{...event.actor,id:99}},event]]){
    activity=wrong;await pass();assert.deepEqual(effects,[]);
  }
  activity=[event];publisher=99;await pass();assert.deepEqual(effects,[]);
  look=0;const before=reads;await pass(300_000);assert.equal(reads,before,'a failed proof is looked at once a day');publisher=12;
  failOn=2;await pass();assert.deepEqual(effects,[]);failOn=Infinity;
  await pass(300_000);await pass(300_000);assert.equal(effects.filter(x=>x[0]==='submit').length,1,'an unanswered proof is asked for again at the next pass');
  current={...original,state:'closed'};await pass();const closed=reads;await pass(300_000);assert.equal(reads,closed,'a closed one is looked at once a day');current=original;await pass();
  // A later head is allowed only when it is a recorded repair and the
  // newest activity identifies the publisher as the mover.
  const repair='d'.repeat(40);
  record.addPushed(repo,9,repair);
  current={...original,headSha:repair};
  activity=[{...event,activity_type:'push',before:head,after:repair,timestamp:'2026-12-26T13:00:00Z'},event];
  await pass();assert.equal(effects.filter(x=>x[0]==='submit').length,1,'adoption-like head evidence alone is not repair');
  record.begin({key:'apply:fixture',object:repo+'#9',action:'apply_fix',input:'fixture'});
  record.settle('apply:fixture','terminal',JSON.stringify({reason:'fix_ready',sha:repair}));
  await pass();await pass();assert.equal(effects.filter(x=>x[0]==='submit').length,2);
  current={...current,state:'merged',merged:true,mergeCommit:'c'.repeat(40)};
  activity=[{...event,activity_type:'branch_deletion',before:repair,after:'0'.repeat(40),timestamp:'2026-12-26T14:00:00Z'},...activity];
  await pass();await pass();assert.equal(effects.filter(x=>x[0]==='integrated').length,1);assert.equal(effects.filter(x=>x[0]==='decide').length,1);
});
