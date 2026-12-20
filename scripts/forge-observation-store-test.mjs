import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {resolveHelp} from '../src/cli-help.mjs';
import {resolveOwnerJobVerification as resolveFencedOwnerVerification} from '../src/forge-verification.mjs';
import {createPublicationOperations,migratePublicationOperations,migratePublicationBinding} from '../src/publication-operations.mjs';
import {migrateForgeObservations, readForgeObservations, recordForgeObservationInTransaction} from '../src/forge-observation-store.mjs';

const base={request_id:'f_job',repo:'acme/example',patch_sha256:'c'.repeat(64),
  head_sha:'b'.repeat(40),pr_url:'https://github.com/acme/example/pull/19'};
const clock=Date.parse('2030-05-02T13:30:00Z');
const proof={...base,job_status:'finished',published_at:new Date(clock-60_000).toISOString(),branch:'fixture/pr',generation:1};
const owner={kind:'owner',subject:'fixture-owner'};
function setup(t){
  const db=new DatabaseSync(':memory:');
  migrateForgeObservations(db);migrateForgeObservations(db);
  t.after(()=>db.close());
  function record({state='passed',time=0,binding=proof,observer=owner,payload={}}={}){
    const checks=['passed','failed'].includes(state)?[{name:'unit',kind:'check_run',conclusion:state==='passed'?'success':'failure',url:null,state}]:[];
    const reason=state==='unreadable'?'forge_ci_unreadable':state==='none'?'forge_ci_none':null;
    db.exec('BEGIN IMMEDIATE');
    try{
      const out=recordForgeObservationInTransaction(db,{...base,head_sha:binding.head_sha,contract_version:1,
        state,checks,reason,observed_at:new Date(clock+time).toISOString(),...payload},{binding,observer,now:clock+2000});
      db.exec('COMMIT');return out;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  return {db,record,read:(binding=proof)=>readForgeObservations(db,binding)};
}

test('owner context and known version required before a finished, exact observation can be written',t=>{
  const f=setup(t);
  assert.throws(()=>f.record({observer:{kind:'worker',subject:'fixture-worker'}}),{code:'forge_observation_unauthorized'});
  assert.throws(()=>f.record({payload:{repo:'acme/other'}}),{code:'forge_observation_binding_mismatch'});
  assert.throws(()=>f.record({payload:{contract_version:2}}),{code:'forge_observation_version_unsupported'});
  assert.throws(()=>f.record({binding:{...proof,job_status:'claimed'}}),{code:'forge_observation_job_not_finished'});
  assert.equal(f.db.prepare('SELECT count(*) n FROM forge_observations').get().n,0);
});
test('receipt replay preserves the receipt and late results cannot change the currently observed state',t=>{
  const f=setup(t);
  const first=f.record({state:'pending'});
  assert.deepEqual(f.record({state:'pending'}),{...first,duplicate:true});
  const stale=f.record({state:'failed',time:-1});
  assert.equal(stale.reason,'forge_observation_stale_observation');
  assert.deepEqual(f.record({state:'failed',time:-1}),{...stale,duplicate:true});
  assert.equal(f.read().current.state,'pending');
  f.record({state:'passed',time:1});
  f.record({state:'unreadable',time:2});
  assert.equal(f.read().last_attempt.state,'unreadable');
  assert.equal(f.read().current.state,'passed');
  f.record({state:'passed',time:3});
  assert.equal(f.read().current.observed_at,new Date(clock+3).toISOString());
  assert.throws(()=>f.record({state:'failed',time:4}),{code:'forge_observation_conflict'});
});
test('a replaced head or generation gets a new chain and unknown versions are ignored',t=>{
  const f=setup(t);
  f.record();
  const replacement={...proof,head_sha:'d'.repeat(40),generation:2};
  assert.equal(f.read(replacement).current,null);
  f.record({state:'pending',binding:replacement});
  assert.equal(f.read(replacement).current.state,'pending');
  assert.equal(f.read().current.state,'passed');
  const sameHead={...proof,generation:3};
  assert.equal(f.record({binding:sameHead}).duplicate,false);
  assert.equal(f.read(sameHead).current.state,'passed');
  assert.throws(()=>f.db.prepare('UPDATE forge_observations SET contract_version=2 WHERE generation=3').run(),/append-only/);
  f.db.prepare(`INSERT INTO forge_observations (request_id,patch_sha256,head_sha,observation_digest,contract_version,repo,pr_url,branch,generation,
     state,checks_json,reason,observed_at,recorded_at,is_stale,observer_kind,observer_id,source)
     SELECT request_id,patch_sha256,head_sha,'future-digest',2,repo,pr_url,branch,4,
       state,'invalid future JSON',reason,observed_at,recorded_at,is_stale,observer_kind,observer_id,source
     FROM forge_observations WHERE generation=3`).run();
  assert.equal(f.read({...sameHead,generation:4}).current,null);
});

test('stored observations use the forge label, and bridge evidence remains decisive',async t=>{
  const {observationFromVerdict,verificationEvidence,forgeVerdict}=await import('../src/forge-verification.mjs');
  const f=setup(t);f.record();
  const view=f.read().current;
  const job={request_id:base.request_id,status:'finished',assignment:{inputs:[{github_repo:base.repo}]},
    report:{workspace_evidence:{patch_artifact:{sha256:base.patch_sha256}}}};
  assert.equal(verificationEvidence(job,{recordedForge:view}).label,'forge_ci');
  assert.equal(verificationEvidence({...job,status:'claimed'},{recordedForge:view}).label,'not_run');
  assert.equal(verificationEvidence(job,{recordedForge:{...view,patch_sha256:'a'.repeat(64)}}).label,'not_run');
  const bridge={...job,report:{...job.report,delegated_result:{verification:{state:'failed',checks:[]}}}};
  const evidence=verificationEvidence(bridge,{recordedForge:view});
  assert.equal(evidence.label,'bridge_verified');
  assert.deepEqual(evidence.evidence.map(entry=>entry.label),['bridge_verified','forge_ci']);
  const verdict=forgeVerdict({checkRuns:{total_count:1,check_runs:[{head_sha:base.head_sha,name:'unit',status:'completed',conclusion:'success'}]},status:{sha:base.head_sha,total_count:0,statuses:[]}},{publication:proof,now:clock});
  const obs=observationFromVerdict(proof,verdict,clock);
  assert.equal(obs.state,'passed');assert.equal(obs.head_sha,proof.head_sha);assert.equal(obs.label,undefined);
  assert.equal(observationFromVerdict({...proof,head_sha:'e'.repeat(40)},verdict,clock),null);
});

test("a newer explicit same-head rerun appends without rewriting history",t=>{
  const f=setup(t);
  const original=f.record();
  const rerun={state:"failed",time:2,payload:{reason:"forge_rerun"}};
  assert.throws(()=>f.record({state:"failed",time:1}),{code:"forge_observation_conflict"});
  const redirected=f.record(rerun);
  assert.equal(redirected.reason,"forge_rerun");
  assert.deepEqual(f.record(rerun),{...redirected,duplicate:true});
  assert.equal(f.read().current.state,"failed");
  assert.deepEqual(f.db.prepare("SELECT state,reason FROM forge_observations ORDER BY seq").all().map(x=>[x.state,x.reason]),[["passed",null],["failed","forge_rerun"]]);
  const stale=f.record({state:"passed",time:1,payload:{reason:"forge_rerun"}});
  assert.equal(stale.reason,"forge_observation_stale_observation");
  assert.equal(f.read().current.state,"failed");
  assert.throws(()=>f.record({state:"passed",time:2,payload:{reason:"forge_rerun"}}),{code:"forge_observation_conflict"});
  assert.equal(f.record().recorded_at,original.recorded_at);
  assert.equal(f.read().current.state,"failed");
  f.record({state:"unreadable",time:3});
  assert.equal(f.read().current.state,"failed");
});

test('owner get/wait seam uses only the current authenticated exact binding and preserves fallback',async t=>{
  const {resolveOwnerJobVerification}=await import('../src/forge-verification.mjs');
  const f=setup(t);f.record();
  const job={request_id:base.request_id,status:'finished',assignment:{inputs:[{github_repo:base.repo}]},
    report:{workspace_evidence:{patch_artifact:{sha256:base.patch_sha256}}}};
  const current=f.read().current;
  let requests=0,fallbacks=0;
  const fallback=()=>{fallbacks++;return {label:'legacy'};};
  const readOwnerEvidence=async id=>{assert.equal(id,job.request_id);requests++;return {generation_fence:1,binding:proof,current};};
  const checked=await resolveOwnerJobVerification(job,{readOwnerEvidence,fallback});
  assert.equal(checked.label,'forge_ci');assert.equal(checked.state,'passed');
  assert.equal(requests,1);assert.equal(fallbacks,0);
  assert.equal((await resolveOwnerJobVerification(job,{fallback})).label,'legacy');
  assert.equal((await resolveOwnerJobVerification(job,{readOwnerEvidence:async()=>({generation_fence:1,binding:{...proof,request_id:'other'},current}),fallback})).label,'not_run');
  assert.equal((await resolveOwnerJobVerification(job,{readOwnerEvidence:async()=>({generation_fence:1,binding:{...proof,head_sha:'d'.repeat(40)},current}),fallback})).label,'not_run');
  assert.equal((await resolveOwnerJobVerification(job,{readOwnerEvidence:async()=>{throw Object.assign(Error('fixture route off'),{http_status:404,code:'forge_observation_route_unavailable'});},fallback})).label,'legacy');
  assert.equal((await resolveOwnerJobVerification({...job,status:'claimed'},{readOwnerEvidence,fallback})).label,'legacy');
  assert.equal(requests,1);assert.equal(fallbacks,3);
});

test('bounded fleet counters keep forge, bridge, and not-run distinct',async t=>{
  const {summarizeForgeFleet}=await import('../src/forge-observation-store.mjs');
  const f=setup(t);f.record();
  const replacement={...proof,generation:2,head_sha:'d'.repeat(40)};
  const rows=[
    {request_id:'both',verification_state:'failed'},{request_id:'forge'},{request_id:'superseded'},
    {request_id:'pending'},{request_id:'bridge-pending',verification_state:'not_run',verification_reason:'verification_pending'},
    {request_id:'none'},{request_id:'not-sampled',verification_state:'passed'},
  ];
  const counts=summarizeForgeFleet(rows,id=>({
    both:f.read().current,forge:{state:'failed'},superseded:f.read(replacement).current,
    pending:{state:'pending'},none:{state:'none'},
  })[id],{limit:6});
  assert.deepEqual(counts,{scope:'recent_finished_completed',limit:6,truncated:true,sampled:6,
    bridge_verified:{passed:0,failed:1},forge_ci:{passed:1,failed:1,pending:1},not_run:2});
});

test('owner workflow opts into exactly the sealed draft; records, reads, and follows via injected adapters',async t=>{
  const {ownerForgeWorkflow}=await import('../src/forge-owner-workflow.mjs');
  const f=setup(t);
  const job={request_id:base.request_id,status:'finished',assignment:{inputs:[{github_repo:base.repo}]},
    report:{workspace_evidence:{patch_artifact:{sha256:base.patch_sha256}}}};
  let active=proof, version=1, running='pending', at=clock, checked=[], posts=[], fakeClock=0;
  const workflow=ownerForgeWorkflow({job,now:()=>at,
    get:async id=>{assert.equal(id,base.request_id);return {...(version===undefined?{}:{generation_fence:version}),binding:active,current:f.read(active).current};},
    post:async (id,value,{expectedBinding,signal})=>{
      signal?.throwIfAborted();assert.equal(id,base.request_id);
      if(expectedBinding.generation!==active.generation||expectedBinding.branch!==active.branch)
        throw Object.assign(new Error('binding differs'),{code:'forge_observation_binding_mismatch'});
      posts.push([value.head_sha,value.state,expectedBinding.generation]);
      return recordForgeObservationInTransaction(f.db,value,{binding:active,observer:owner,now:at});
    },
    readChecks:async ({repo,headSha,signal})=>{
      signal?.throwIfAborted();assert.equal(repo,base.repo);checked.push(headSha);
      const verdict=running;
      return {checkRuns:{total_count:1,check_runs:[{head_sha:headSha,name:'unit',status:verdict==='pending'?'in_progress':'completed',
          conclusion:verdict==='passed'?'success':verdict==='failed'?'failure':null}]},status:{sha:headSha,total_count:0,statuses:[]}};
    }});
  const draft={published:true,pr_url:proof.pr_url,verified_head_sha:proof.head_sha,branch:proof.branch,generation:proof.generation};
  assert.equal(await workflow.recordDraft({...draft,published:false}),null);
  assert.equal((await workflow.recordDraft({...draft,generation:2})).observation_not_recorded,true);
  assert.equal(posts.length,0);
  assert.equal((await workflow.recordDraft(draft)).receipt.state,'pending');
  assert.equal(checked.length,0);
  const tracked=await workflow.follow({timeoutMs:20000,now:()=>fakeClock,random:()=>.5,
    sleep:async ms=>{fakeClock+=ms;at+=ms;running='passed';}});
  assert.equal(tracked.state,'passed');
  assert.equal(tracked.observation_not_recorded,false);
  assert.ok(checked.every(x=>x===proof.head_sha));
  assert.equal(f.read().current.state,'passed');
  running='failed';at++;
  const corrected=await workflow.record({rerun:true});
  assert.equal(corrected.label,'forge_ci');assert.equal(corrected.state,'failed');
  assert.equal(corrected.receipt.reason,'forge_rerun');
  assert.equal(f.read().current.state,'failed');
  active={...proof,generation:9};
  const before=posts.length;
  assert.equal((await workflow.recordDraft(draft)).observation_not_recorded,true);
  version=undefined;
  assert.equal((await workflow.follow()).reason,'forge_observation_response_invalid');
  version=2;
  await assert.rejects(workflow.record(),{code:'forge_observation_version_unsupported'});
  assert.equal((await workflow.follow()).reason,'forge_observation_version_unsupported');
  assert.equal(posts.length,before);
});

test('public Forge commands reach dispatch rather than unknown-command help',()=>{
  for(const args of [['forge','record','fixture-job','--rerun','--json'],['forge','status','--json']])
    assert.equal(resolveHelp(args,{freeTextCommandHelp:true}),null);
  assert.match(resolveHelp(['forge','--help']).text,/forge record ID \[--rerun\]/);
});

test('owner write requires the current branch and generation in the Store transaction',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  migratePublicationOperations(db);migratePublicationBinding(db);
  const requestId='fixture-job', repo='fixture/repo', generation=7, op=requestId+'~'+generation, head='a'.repeat(40),
    branch='dalan/v1/'+'b'.repeat(40), patch='c'.repeat(64), pr='https://github.com/fixture/repo/pull/7', now=1_800_000_000_000;
  db.prepare(`INSERT INTO publication_operations(op_id,request_id,generation,repo,intent_sha256,intent_fields,branch_ref,commit_oid,
    stage,terminal,terminal_ms,terminal_detail,issue_deadline_ms,reconcile_deadline_ms,created_ms,pr_url)
    VALUES(?,?,?,?,?,?,?,?,'observed_draft','published',?,?,?,?,?,?)`)
    .run(op,requestId,generation,repo,'d'.repeat(64),'[]','refs/heads/'+branch,head,now-1000,
      '{"forge_observation_cut":2}',now+3000,now+4000,now-2000,pr);
  db.prepare('INSERT INTO forge_publication_links VALUES(?,?)').run(op,patch);
  const observe=db.prepare('INSERT INTO publication_observations(op_id,revision,at_ms,kind,data) VALUES(?,?,?,?,?)');
  observe.run(op,1,now-1400,'draft',JSON.stringify({exact:true,attributable:true,epoch:1,state:'open',head,pr_url:pr}));
  observe.run(op,2,now-1300,'branch_head',JSON.stringify({exact:true,head}));
  const transaction=fn=>{db.exec('BEGIN IMMEDIATE');try{const out=fn();db.exec('COMMIT');return out;}catch(error){db.exec('ROLLBACK');throw error;}};
  const publication=createPublicationOperations({db,clock:()=>now,transaction,readSealedPatch:()=>({repo,patch_sha256:patch}),
    verifyOwner:(id,token)=>{assert.equal(db.isTransaction,true);assert.equal(id,requestId);if(token!=='fixture-owner')throw Error('fixture denied');}});
  const body={contract_version:1,request_id:requestId,patch_sha256:patch,repo,head_sha:head,pr_url:pr,
    state:'passed',checks:[{kind:'check_run',name:'fixture',conclusion:'success',url:null,state:'passed'}],observed_at:new Date(now).toISOString()};
  const append=(fence,token='fixture-owner')=>publication.recordOwnerForgeObservation(requestId,token,body,fence);
  assert.equal(publication.ownerForgeEvidence(requestId,'fixture-owner').generation_fence,1);
  assert.throws(()=>append(undefined,'stranger'),/fixture denied/);
  assert.throws(()=>append(undefined),{code:'forge_observation_fence_required'});
  assert.throws(()=>append({branch}),{code:'forge_observation_fence_required'});
  assert.throws(()=>append({branch,generation:generation-1}),{code:'forge_observation_binding_mismatch'});
  assert.throws(()=>append({branch:'dalan/v1/'+'e'.repeat(40),generation}),{code:'forge_observation_binding_mismatch'});
  const count=()=>db.prepare('SELECT count(*) n FROM forge_observations').get().n;
  assert.equal(count(),0);
  assert.equal(append({branch,generation}).state,'passed');
  assert.equal(append({branch,generation}).duplicate,true);
  assert.equal(count(),1);
});

test('fenced empty or denied reads never select legacy local evidence',async()=>{
  const job={request_id:'fixture-job',status:'finished',assignment:{inputs:[{github_repo:'fixture/repo'}]},
    report:{workspace_evidence:{patch_artifact:{sha256:'a'.repeat(64)}}}};
  let fallbackCalls=0;
  const fallback=()=>{fallbackCalls++;return {label:'fixture-legacy'};};
  const read=readOwnerEvidence=>resolveFencedOwnerVerification(job,{readOwnerEvidence,fallback});
  const empty=await read(async()=>({generation_fence:1,binding:null,current:null}));
  assert.equal(empty.label,'not_run');
  assert.ok(empty.reasons.some(reason=>reason.reason==='not_published'));
  assert.equal((await read(async()=>{throw Object.assign(new Error('denied'),{http_status:403});})).label,'not_run');
  assert.equal((await read(async()=>({generation_fence:2,binding:null,current:null}))).label,'not_run');
  assert.equal(fallbackCalls,0);
  assert.equal((await read(undefined)).label,'fixture-legacy');
  assert.equal((await read(async()=>{throw Object.assign(new Error('route unavailable'),{
    http_status:404,code:'forge_observation_route_unavailable'});})).label,'fixture-legacy');
  assert.equal(fallbackCalls,2);
});

const fallbackFixtureJob={request_id:'fixture-job',status:'finished',assignment:{inputs:[{github_repo:'fixture/repo'}]},
  report:{workspace_evidence:{patch_artifact:{sha256:'a'.repeat(64)}}}};
for(const [name,get,expected] of [
  ['generic 404',async()=>{throw Object.assign(Error('not found'),{http_status:404});},undefined],
  ['marker on wrong status',async()=>{throw Object.assign(Error('not found'),{http_status:409,code:'forge_observation_route_unavailable'});},'forge_observation_route_unavailable'],
  ['null success',async()=>null,'forge_observation_response_invalid'],
  ['unmarked success',async()=>({binding:null,current:null}),'forge_observation_response_invalid'],
]) {
  test('owner get never falls back on '+name,async()=>{
    let fallbacks=0;
    const result=await resolveFencedOwnerVerification(fallbackFixtureJob,{readOwnerEvidence:get,
      fallback:()=>{fallbacks++;return {label:'unexpected legacy'};}});
    assert.equal(fallbacks,0);
    assert.equal(result.label,'not_run');
    assert.ok(result.reasons.some(entry=>entry.reason==='forge_ci_unreadable'));
  });
  test('owner record refuses '+name+' before observing or posting',async()=>{
    const unreachable=()=>assert.fail('must neither read forge nor write a receipt');
    const workflow=(await import('../src/forge-owner-workflow.mjs')).ownerForgeWorkflow({
      job:fallbackFixtureJob,get,post:unreachable,readChecks:unreachable});
    await assert.rejects(workflow.record(),error=>error.code===expected);
  });
}

test('only the exact disabled-route HTTP marker survives normalization and permits compatibility',async()=>{
  const {forgeObservationHttpErrorFields}=await import('../src/forge-verification.mjs');
  const {ownerForgeWorkflow}=await import('../src/forge-owner-workflow.mjs');
  const marker='forge_observation_route_unavailable';
  const transportError=(status,body)=>Object.assign(new Error(body.error??'fixture HTTP error'),{
    http_status:status,...forgeObservationHttpErrorFields(status,body)});
  const marked=transportError(404,{error:marker,code:marker});
  assert.equal(marked.code,marker);
  assert.equal(transportError(404,{error:marker}).code,undefined,'untyped body text is not authority');
  assert.equal(transportError(409,{error:marker,code:marker}).code,undefined);
  const get=async()=>{throw marked;};
  const fallback=()=>({label:'fixture legacy'});
  assert.equal((await resolveFencedOwnerVerification(fallbackFixtureJob,{readOwnerEvidence:get,fallback})).label,'fixture legacy');
  const unreachable=()=>assert.fail('must neither read forge nor write a receipt');
  const workflow=ownerForgeWorkflow({job:fallbackFixtureJob,get,post:unreachable,readChecks:unreachable});
  await assert.rejects(workflow.record(),error=>error===marked);
  assert.equal((await workflow.follow()).reason,marker);
});


// All adapters are inert; a bogus reply must not reach even a fake CI or receipt write.
const decoderJob={request_id:base.request_id,status:'finished',assignment:{inputs:[{github_repo:base.repo}]},
  report:{workspace_evidence:{patch_artifact:{sha256:base.patch_sha256}}}};
const goodRow={...base,state:'passed',reason:null,observed_at:new Date(clock).toISOString(),
  recorded_at:new Date(clock).toISOString(),
  checks:[{name:'unit',kind:'check_run',conclusion:'success',url:null,state:'passed'}]};
const marked=(binding,current)=>({generation_fence:1,binding,current,last_attempt:null});

test('strict marked get rejects malformed current and mismatched generation metadata without fallback',async()=>{
  for(const reply of [
    marked(proof,{...goodRow,checks:{}}),marked(proof,{...goodRow,checks:[]}),
    marked(proof,{...goodRow,head_sha:'d'.repeat(40)}),
    marked({...proof,generation:0},goodRow),marked(null,goodRow),marked(proof,undefined),
    {...marked(proof,goodRow),last_attempt:{...goodRow,recorded_at:'invalid'}},
  ]){
    const view=await resolveFencedOwnerVerification(decoderJob,{readOwnerEvidence:async()=>reply,
      fallback:()=>assert.fail('must not read legacy evidence')});
    assert.equal(view.label,'not_run');
    assert.ok(view.reasons.some(r=>r.reason==='forge_ci_unreadable'));
  }
});

test('strict marked record and draft refuse a malformed current before observing or writing',async()=>{
  const {ownerForgeWorkflow}=await import('../src/forge-owner-workflow.mjs');
  const effects=[];
  const workflow=ownerForgeWorkflow({job:decoderJob,now:()=>clock,
    get:async()=>marked(proof,{...goodRow,checks:[{...goodRow.checks[0],state:'pending'}]}),
    post:async()=>effects.push('post'),readChecks:async()=>effects.push('observe')});
  const capture=async f=>{try{return await f();}catch(error){return error.code;}};
  const record=await capture(()=>workflow.record());
  const draft=await workflow.recordDraft({published:true,pr_url:proof.pr_url,verified_head_sha:proof.head_sha,
    branch:proof.branch,generation:proof.generation});
  assert.deepEqual({record,draft,effects},{record:'forge_observation_response_invalid',
    draft:{observation_not_recorded:true},effects:[]});
});

test('strict marked follow rejects malformed binding and current before effects',async()=>{
  const {ownerForgeWorkflow}=await import('../src/forge-owner-workflow.mjs');
  for(const reply of [marked(proof,{...goodRow,checks:{}}),marked({...proof,branch:''},null)]){
    let elapsed=0;
    const effects=[];
    const workflow=ownerForgeWorkflow({job:decoderJob,now:()=>clock,get:async()=>reply,
      post:async()=>effects.push('post'),readChecks:async()=>effects.push('observe')});
    const view=await workflow.follow({timeoutMs:1,now:()=>elapsed,sleep:async ms=>{elapsed+=ms;}});
    assert.deepEqual([view.reason,effects],['forge_observation_response_invalid',[]]);
  }
});

test('follow deadline distinguishes unconfirmed latest read from qualified absence',async()=>{
  const {ownerForgeWorkflow}=await import('../src/forge-owner-workflow.mjs');
  const disabled='forge_observation_route_unavailable';
  const fail=(http_status,code)=>()=>{throw Object.assign(Error('inert HTTP refusal'),{http_status,code});};
  const empty=()=>marked(null,null);
  for(const [reads,expected] of [
    [[fail(404)],'forge_ci_unreadable'],[[fail(503)],'forge_ci_unreadable'],
    [[fail(409,disabled)],'forge_ci_unreadable'],[[empty,fail(404)],'forge_ci_unreadable'],
    [[fail(404),empty],'not_published'],[[empty],'not_published'],[[fail(404,disabled)],disabled],
  ]){
    let elapsed=0,read=0;
    const noEffects=()=>assert.fail('must not observe or write');
    const workflow=ownerForgeWorkflow({job:decoderJob,get:async()=>reads[Math.min(read++,reads.length-1)](),
      post:noEffects,readChecks:noEffects});
    const view=await workflow.follow({timeoutMs:16000,random:()=>.5,now:()=>elapsed,sleep:async ms=>{elapsed+=ms;}});
    assert.equal(view.reason,expected);
  }
});

test('follow does not report disabled on an exact marker delivered with the wrong status',async()=>{
  const {ownerForgeWorkflow}=await import('../src/forge-owner-workflow.mjs');
  let elapsed=0;
  const get=async()=>{throw Object.assign(Error('inert HTTP conflict'),{
    http_status:409,code:'forge_observation_route_unavailable'});};
  const noEffects=()=>assert.fail('must not observe or write');
  const workflow=ownerForgeWorkflow({job:decoderJob,get,post:noEffects,readChecks:noEffects});
  assert.equal((await workflow.follow({timeoutMs:1,now:()=>elapsed,sleep:async ms=>{elapsed+=ms;}})).reason,
    'forge_ci_unreadable');
});

test('follow timeout after an earlier qualified absence cannot use that stale absence',async()=>{
  const {ownerForgeWorkflow}=await import('../src/forge-owner-workflow.mjs');
  let elapsed=0,reads=0;
  const noEffects=()=>assert.fail('must not observe or write');
  const workflow=ownerForgeWorkflow({job:decoderJob,get:async()=>{
    if(++reads===1)return marked(null,null);
    elapsed=16_000;
    throw new DOMException('inert adapter timed out','TimeoutError');
  },post:noEffects,readChecks:noEffects});
  assert.equal((await workflow.follow({timeoutMs:16_000,random:()=>.5,now:()=>elapsed,
    sleep:async ms=>{elapsed+=ms;}})).reason,'forge_ci_unreadable');
  assert.equal(reads,2);
});
