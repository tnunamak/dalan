import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ROUTE_NAMESPACE } from '../qualification/publication-routes.mjs';
import { PUBLISHER_ATTESTATION_SCHEMA } from '../src/publisher-credential.mjs';
import { createStewardOps, submitFailure } from '../src/steward-cli.mjs';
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

// One repository or more, with drafts that this steward published. `answers` is what GitHub and the bridge say; `asked` counts it.
function drafts(t,pulls,{decide=async()=>{},integrated=async()=>{},fetchGithub}={}) {
  const home=mkdtempSync(join(tmpdir(),'dalan-steward-drafts-')), w={clock:Date.parse('2030-01-01T00:00:00Z'),asked:[],effects:[],pulls:new Map(),activity:new Map(),decide,integrated};
  const record=w.record=openRecord(join(home,'steward'),{now:()=>new Date(w.clock)});
  t.after(()=>{record.close();rmSync(home,{recursive:true,force:true});});
  const count=(name,value)=>{w.asked.push(name);return value;};
  for(const {repo='fixture/one',pr,...more} of pulls) {
    const id=`fixture-draft-${repo.split('/')[1]}-${pr}`, head=String(pr).repeat(40), branch='dalan/'+id, url=`https://github.com/${repo}/pull/${pr}`;
    record.begin({key:'publish:'+id,object:id,action:'publish',input:'made up'});
    record.settle('publish:'+id,'done',JSON.stringify({pr,url,branch,head,base:'main'}));record.addPushed(repo,pr,head);
    w.pulls.set(repo+'#'+pr,{number:pr,url,head:branch,headSha:head,state:'open',merged:false,headRepositoryOwner:'fixture',isCrossRepository:false,
      authorId:12,headRepo:repo,baseRepo:repo,checks:[{name:'test',workflow:'ci',state:'passed'}],mergeable:'mergeable',base:'main',...more});
    w.activity.set(branch,[{activity_type:'branch_creation',ref:'refs/heads/'+branch,before:'0'.repeat(40),after:head,timestamp:'2026-12-26T12:00:00Z',actor:{id:12}}]);
  }
  const repos=Object.fromEntries([...new Set(pulls.map(p=>p.repo??'fixture/one'))].map(name=>[name,{name,repair:{worker:'dot',execution:'worker',max_fix_attempts:3},decide_merged:true}]));
  const repoOf=id=>[...w.pulls].find(([,p])=>p.head==='dalan/'+id)?.[0].split('#')[0];
  const policy={policy_sha256:'fixture',repos};w.repos=repos;
  const github={pullByNumber:async(repo,pr)=>count('pull',w.pulls.get(repo+'#'+pr)),recordedPullIdentity:async(repo,pr)=>count('identity',w.pulls.get(repo+'#'+pr)),
    publisherNumericId:async()=>count('publisher',12),branchActivity:async(repo,branch)=>count('activity',w.activity.get(branch)),
    baseBranchFailures:async()=>new Set(),failureBrief:async()=>({evidence:true,text:'made-up failure'}),...fetchGithub};
  const grantFile=join(home,'materialize.json');
  writeFileSync(join(home,'publisher.json'),JSON.stringify({schema:PUBLISHER_ATTESTATION_SCHEMA,service:'fixture',custody:'fixture',principal:'fixture-publisher',credential_kind:'fixture',
    credential_id:'sha256:'+'0'.repeat(16),generation:1,repositories:Object.keys(repos),permissions:['fixture'],reserved_namespace:ROUTE_NAMESPACE}),{mode:0o600});
  w.pass=async(minutes=5)=>{
    w.clock+=minutes*60_000;w.asked.length=0;w.effects.length=0;
    // One set of calls for each pass, as `dalan steward tick` makes it.
    const ops={...createStewardOps({home,receipts:join(home,'receipts')},{policy,grantFile,fetchGithub:github}),
      owns:async()=>true,scanReceipts:async()=>[],statuses:async()=>[],grantFingerprint:()=>'',
      getJob:async id=>w.getJob?.(id)??({request_id:id,status:id.startsWith('steward-')?'queued':'finished',report:{outcome:'completed'},target_worker:'dot',execution:'worker',
        assignment:{execution_scope:'implementation',scope_paths:['src'],inputs:[{github_repo:w.repoCase??repoOf(id)}]}}),
      submit:async args=>{w.effects.push('fix');await w.submit?.(args);},
      integrated:async(...args)=>{w.effects.push('integrated');await w.integrated(...args);},decide:async(...args)=>{w.effects.push('decide');await w.decide(...args);}};
    return runStewardPass({policy,record,ops,now:()=>new Date(w.clock)});
  };
  w.state=name=>record.get('pr:'+name)?.detail;
  return w;
}
const merged={state:'merged',merged:true,mergeCommit:'c'.repeat(40)}, failing={checks:[{name:'test',workflow:'ci',state:'failed'}]};

test('a decision that the bridge refuses for good ends, and leaves later passes without an error',async t=>{
  const newer=drafts(t,[{pr:1,...merged}],{decide:async()=>{throw new Error('stale_revision: fixture was revised by fixture-2; its result is kept as evidence');}});
  const first=await newer.pass();
  assert.deepEqual(first.errors,[]);assert.deepEqual(newer.effects,['integrated','decide']);
  assert.match(first.actions.at(-1).result,/^not recorded: stale_revision/);
  assert.deepEqual([newer.record.get('decide:fixture-draft-one-1').state,JSON.parse(newer.record.get('decide:fixture-draft-one-1').detail).reason],['terminal','stale_revision']);
  assert.equal(newer.state('fixture/one#1'),'merged');
  assert.deepEqual((await newer.pass(24*60)).errors,[]);assert.deepEqual([newer.effects,newer.asked],[[],[]]);
  // The use is recorded with another commit already. That the result was used is still true.
  const other=drafts(t,[{pr:1,...merged}],{integrated:async()=>{throw new Error('integrated_revision_conflict: fixture was already integrated at '+'d'.repeat(40));}});
  assert.deepEqual((await other.pass()).errors,[]);assert.deepEqual(other.effects,['integrated','decide']);
  assert.equal(other.record.get('integrate:fixture-draft-one-1').state,'terminal');assert.equal(other.record.get('decide:fixture-draft-one-1').state,'done');
  await other.pass(24*60);assert.deepEqual([other.effects,other.asked],[[],[]]);
});

test('a decision that the bridge refuses for another reason is reported and tried again after an hour',async t=>{
  let answer='not now';
  const w=drafts(t,[{pr:1,...merged}],{decide:async()=>{if(answer)throw Object.assign(new Error(answer),{http_status:409});}});
  assert.deepEqual((await w.pass()).errors.map(e=>e.message),['not now']);
  assert.deepEqual((await w.pass()).errors,[]);assert.deepEqual([w.effects,w.asked],[[],[]]);
  answer=null;await w.pass(55);assert.deepEqual(w.effects,['decide']);assert.equal(w.state('fixture/one#1'),'merged');
});

test('a proof that could not be read is an error of the pass',async t=>{
  const w=drafts(t,[{pr:1}],{fetchGithub:{pullByNumber:async()=>{throw new Error('gh: authentication failed\nmore');}}});
  assert.deepEqual((await w.pass()).errors,[{object:'fixture/one#1',message:'its publisher could not be verified: gh: authentication failed'}]);
  assert.equal(w.state('fixture/one#1'),'publisher_proof_unreadable');
});

test('an answer that GitHub gives too early is asked for again on each pass for an hour, then once a day',async t=>{
  const w=drafts(t,[{pr:1,...failing}]), [branch,moves]=[...w.activity][0];
  w.activity.set(branch,[]);
  await w.pass();assert.deepEqual(w.effects,[]);assert.equal(w.state('fixture/one#1'),'branch_activity_unverified');
  w.activity.set(branch,moves);await w.pass();assert.deepEqual(w.effects,['fix'],'the next pass sends the fix job');

  const late=drafts(t,[{pr:1,...merged,mergeCommit:null}]);
  await late.pass();assert.equal(late.state('fixture/one#1'),'merge_commit_unverified');
  late.pulls.get('fixture/one#1').mergeCommit='c'.repeat(40);await late.pass();assert.deepEqual(late.effects,['integrated','decide']);

  const never=drafts(t,[{pr:1,...failing}]);never.activity.set([...never.activity][0][0],[]);
  for(let i=0;i<12;i++){await never.pass();assert(never.asked.length>0);}
  await never.pass();assert.deepEqual(never.asked,[]);
  await never.pass(23*60);assert.deepEqual(never.asked,[]);
  await never.pass(55);assert(never.asked.length>0,'a day later');
  await never.pass();assert.deepEqual(never.asked,[],'and not each pass again');
});

test('a pass reads each open pull request once, and asks for the proof only when something is due',async t=>{
  const quiet=drafts(t,[1,2,3,4].map(pr=>({pr})));
  await quiet.pass();assert.deepEqual(quiet.asked,['pull','pull','pull','pull']);assert.equal(quiet.state('fixture/one#4'),'passing');
  const due=drafts(t,[{pr:1,...failing},{pr:2,...merged},{repo:'fixture/two',pr:3,...failing}]);
  await due.pass();assert.deepEqual(due.effects,['fix','integrated','decide','fix']);
  assert.equal(due.asked.filter(x=>x==='publisher').length,1,'the number of the account is read once in a pass');
});

test('a pass sends at most one new fix job for each repository',async t=>{
  const w=drafts(t,[{pr:1,...failing},{pr:2,...failing},{pr:3,...failing},{repo:'fixture/two',pr:4,...failing}]);
  await w.pass();assert.deepEqual(w.effects,['fix','fix']);
  assert.deepEqual(['fixture/one#1','fixture/one#2','fixture/one#3','fixture/two#4'].map(w.state),['fix_running','fix_waiting','fix_waiting','fix_running']);
  await w.pass();assert.deepEqual(w.effects,['fix']);await w.pass();assert.deepEqual(w.effects,['fix']);
  await w.pass();assert.deepEqual(w.effects,[]);assert.equal(w.state('fixture/one#3'),'fix_running');
});

test('a publication record that cannot be used is named once, and works again when the settings name its repository',async t=>{
  const w=drafts(t,[{pr:1},{repo:'fixture/gone',pr:2}]), gone=w.repos['fixture/gone'];delete w.repos['fixture/gone'];
  w.record.begin({key:'publish:fixture-half',object:'fixture-half',action:'publish',input:'made up'});
  w.record.settle('publish:fixture-half','done',JSON.stringify({pr:3}));
  const named=pass=>pass.actions.filter(a=>a.action==='publisher_proof').map(a=>[a.object,a.result]);
  assert.deepEqual(named(await w.pass()),[['fixture/gone#2','repository_not_in_settings'],['fixture-half','publication_receipt_incomplete']]);
  assert.deepEqual([w.state('fixture/gone#2'),w.state('fixture-half')],['repository_not_in_settings','publication_receipt_incomplete']);
  assert.deepEqual(named(await w.pass()),[]);
  w.repos['fixture/gone']=gone;await w.pass();assert.equal(w.state('fixture/gone#2'),'passing');
});

test('a branch that was published without a pull request is no broken record',async t=>{
  const w=drafts(t,[{pr:1}]);
  w.record.begin({key:'publish:fixture-branch',object:'fixture-branch',action:'publish',input:'made up'});
  w.record.settle('publish:fixture-branch','done',JSON.stringify({url:null,pr:null,branch:'dalan/fixture-branch',head:'e'.repeat(40),base:'main'}));
  const {actions,errors}=await w.pass();
  assert.deepEqual([errors,actions.filter(a=>a.object==='fixture-branch'),w.state('fixture-branch')],[[],[],undefined]);
});

test('an early answer long ago does not use up the hour of a later one',async t=>{
  const w=drafts(t,[{pr:1,...failing}]), pull=w.pulls.get('fixture/one#1'), [branch,moves]=[...w.activity][0];
  w.activity.set(branch,[]);await w.pass();assert.equal(w.state('fixture/one#1'),'branch_activity_unverified');
  w.activity.set(branch,moves);pull.checks=[{name:'test',workflow:'ci',state:'passed'}];
  await w.pass();assert.equal(w.state('fixture/one#1'),'passing');
  await w.pass(7*24*60);Object.assign(pull,merged,{mergeCommit:null});
  await w.pass();assert.equal(w.state('fixture/one#1'),'merge_commit_unverified');
  pull.mergeCommit='c'.repeat(40);await w.pass();assert.deepEqual(w.effects,['integrated','decide']);
});

test('a pull request that is merged while a pass looks at it is recorded by the next pass',async t=>{
  let reads=0;
  const w=drafts(t,[{pr:1,...failing}],{fetchGithub:{pullByNumber:async()=>{
    const pull=w.pulls.get('fixture/one#1');if(++reads===2)Object.assign(pull,merged);return {...pull};}}});
  await w.pass();assert.deepEqual(w.effects,[]);
  await w.pass();assert.deepEqual(w.effects,['integrated','decide']);
});

test('a fix job whose answer is lost still counts as the one of this pass',async t=>{
  const w=drafts(t,[{pr:1,...failing},{pr:2,...failing}]);
  w.submit=async()=>{throw new Error('no answer');};
  assert.equal((await w.pass()).errors.length,1);assert.deepEqual(w.effects,['fix']);assert.equal(w.state('fixture/one#2'),'fix_waiting');
});

test('a fix job that is always refused gives the next pull request its turn, and is tried again after an hour',async t=>{
  const w=drafts(t,[{pr:1,...failing},{pr:2,...failing}]);let sent=0;
  w.submit=async()=>{if(++sent!==2) throw Object.assign(new Error('refused'),{http_status:409});};
  assert.equal((await w.pass()).errors.length,1);assert.equal(w.state('fixture/one#2'),'fix_waiting');
  assert.deepEqual((await w.pass()).errors,[]);
  assert.deepEqual([w.effects,w.state('fixture/one#1'),w.state('fixture/one#2')],[['fix'],'fix_not_sent','fix_running']);
  assert.equal((await w.pass(61)).errors.length,1);assert.equal(sent,3);
});

test('a question that GitHub did not answer does not start the hour of an early answer again',async t=>{
  let down=false;
  const w=drafts(t,[{pr:1,...failing}],{fetchGithub:{branchActivity:async()=>{if(down) throw new Error('no answer');return [];}}});
  const wait=()=>w.record.get('proof_wait:fixture/one#1');
  await w.pass();const began=wait().created_at;
  down=true;await w.pass(30);assert.equal(w.state('fixture/one#1'),'publisher_proof_unreadable');
  down=false;await w.pass();
  assert.deepEqual([w.state('fixture/one#1'),wait().created_at],['branch_activity_unverified',began]);
});

test('observed merged is separate from refusal and old base-less receipt is not re-read',async t=>{
  const w=drafts(t,[{pr:1,...merged}]);
  const key='publish:fixture-draft-one-1', old=JSON.parse(w.record.get(key).detail);
  delete old.base;w.record.settle(key,'done',JSON.stringify(old));
  await w.pass();
  assert.equal(w.state('fixture/one#1'),'recorded_base_unknown');
  assert.equal(w.record.get('pr_observed:fixture/one#1')?.detail,'merged');
  assert.deepEqual(w.effects,[]);
  await w.pass(1441);
  assert(!w.asked.includes('pull'));
  assert.deepEqual(w.effects,[]);
});
test('three identical confirmed submit refusals stop with needs_owner, not waiting',async t=>{
  const w=drafts(t,[{pr:1,...failing}]);let sent=0;
  w.submit=async()=>{sent++;throw Object.assign(new Error('specific refusal'),{http_status:409});};
  await w.pass();assert.equal(w.state('fixture/one#1'),'fix_not_sent');
  await w.pass(61);assert.equal(w.state('fixture/one#1'),'fix_not_sent');
  await w.pass(61);assert.equal(w.state('fixture/one#1'),'needs_owner');
  await w.pass(61);assert.equal(sent,3);
});
test('lost submit answer recovers only matching admitted assignment, no second submit',async t=>{
  const w=drafts(t,[{pr:1,...failing}]);let known=null,sent=0;
  w.submit=async({payload,worker,execution})=>{
    sent++;const assignment=JSON.parse(payload);
    known={request_id:assignment.request_id,status:'queued',assignment,target_worker:worker,execution};
    throw new Error('connection reset');
  };
  w.getJob=id=>known?.request_id===id?known:undefined;
  await w.pass();
  assert.equal(w.state('fixture/one#1'),'fix_running');
  await w.pass(61);assert.equal(sent,1);
});
test('a repair that never reached Dalan is sent again after an hour, and not while Dalan gives no answer',async t=>{
  const w=drafts(t,[{pr:1,...failing}]);let sent=0,down=true;
  const fix=id=>id.startsWith('steward-');
  w.submit=async()=>{sent++;if(down) throw new Error('bridge is not running');};
  w.getJob=id=>{if(fix(id)) throw Object.assign(new Error(down?'bridge is not running':'no such job'),down?{}:{http_status:404});};
  await w.pass();assert.equal(w.state('fixture/one#1'),'fix_waiting');
  await w.pass(61);assert.deepEqual([sent,w.state('fixture/one#1')],[1,'fix_waiting']);
  down=false;await w.pass(61);
  assert.deepEqual([sent,w.state('fixture/one#1')],[2,'fix_running']);
});
test('another job under the same ID goes to the owner and nothing is sent again',async t=>{
  const w=drafts(t,[{pr:1,...failing}]);let sent=0;
  w.submit=async()=>{sent++;throw new Error('connection reset');};
  w.getJob=id=>id.startsWith('steward-')?{request_id:id,status:'queued',target_worker:'dot',execution:'worker',assignment:{request_id:id,brief:'something else'}}:undefined;
  await w.pass();await w.pass(61);await w.pass(61);
  assert.deepEqual([sent,w.state('fixture/one#1')],[1,'needs_owner']);
});
test('case-insensitive GitHub repository identity authorizes same exact scoped repair',async t=>{
  const w=drafts(t,[{pr:1,...failing}]);
  w.repoCase='Fixture/ONE';
  const r=await w.pass();
  assert.deepEqual(w.effects,['fix']);
  assert.equal(r.counts.fix_submitted,1);
});
test('a refused send carries the status of the bridge, and any other failure does not',()=>{
  const refused=submitFailure(1,'note\n'+JSON.stringify({error:'Not allowed here.',kind:'http',http_status:400})+'\n');
  assert.deepEqual([refused.message,refused.http_status],['Not allowed here.',400]);
  const lost=submitFailure(1,JSON.stringify({error:'Dalan is not running.',kind:'transport'}));
  assert.deepEqual([lost.message,lost.http_status],['Dalan is not running.',undefined]);
  assert.equal(submitFailure(7,'one\ntwo\nthree').message,'submit failed (exit 7): two three');
});
