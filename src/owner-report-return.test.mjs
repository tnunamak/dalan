import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {captureOwnerReportArtifact,ownerReportArtifactBytes,prepareOwnerReportArtifact} from './owner-report-artifact.mjs';
const fixture=('Public documentation for a queue. Path-like text is not input.\r\n').repeat(405)+'End of report.\n';
test('sealed owner report keeps a long answer and original note exactly',()=>{
  const summary='Public documentation fixture';
  const progress=[{sequence:1,at:'2026-12-05T00:00:00.000Z',text:'Inert [example annotation] and literal blank line\r\n\r\n'}];
  const doc={format:'dalan-owner-report',version:1,summary,result:fixture,progress};
  const bytes=ownerReportArtifactBytes(prepareOwnerReportArtifact(doc));
  assert.equal(JSON.parse(bytes).result,fixture);
  assert.deepEqual(bytes,Buffer.from(JSON.stringify(doc)+'\n'));
});

import {createHash} from 'node:crypto';
import {ownerReportProjection,encodeRequesterResult,isExactOwnerArtifact} from './owner-report-return.mjs';

test('requester formatter keeps only exact-owner prose and only with independent authorization',()=>{
  const canary='ghp_'+'Q'.repeat(36);
  const result=fixture.repeat(2)+canary;
  const note=' leading\r\n'+canary+'\n\n';
  const row={request_id:'job',report:{result,summary:'summary '+canary,unrelated:canary},progress:[{sequence:2,note}],unrelated:canary,owner_report_exact:true};
  const owner=ownerReportProjection(row,true);
  const exact=JSON.parse(encodeRequesterResult(owner,true));
  assert.equal(exact.report.result,result);
  assert.equal(exact.report.summary,row.report.summary);
  assert.equal(exact.progress[0].note,note);
  assert(!exact.unrelated.includes(canary));
  assert(!exact.report.unrelated.includes(canary));
  assert(!encodeRequesterResult(owner,false).includes(canary));
  const generic=ownerReportProjection(row,false);
  assert.equal(generic.owner_report_exact,undefined);
  assert(!encodeRequesterResult(generic,true).includes(canary));
  const waited=JSON.parse(encodeRequesterResult({owner_report_exact:true,report_result:result,blocker_text:note,notice:canary},true));
  assert.equal(waited.report_result,result);
  assert.equal(waited.blocker_text,note);
  assert(!waited.notice.includes(canary));
});

test('archive exemption binds owner-generated artifact to the authoritative request and verified bytes',()=>{
  const bytes=Buffer.from(fixture);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const row={id:'a',kind:'owner-report',request_id:'job',size:bytes.length,sha256};
  const report={request_id:'job',workspace_evidence:{owner_report_artifact:{kind:'owner-report',artifact_id:'a',size:row.size,sha256}}};
  assert.equal(isExactOwnerArtifact(row,report,bytes),true);
  for(const field of ['id','kind','request_id','size','sha256'])assert.equal(isExactOwnerArtifact({...row,[field]:'different'},report,bytes),false);
  assert.equal(isExactOwnerArtifact(row,{...report,request_id:'other job'},bytes),false);
  assert.equal(isExactOwnerArtifact(row,report,Buffer.alloc(bytes.length)),false);
});

import {createRequesterWorkRoute} from './mcp-stdio.mjs';
import {Store} from './store.mjs';
test('owner MCP recovery keeps the stored receipt and exact inert text in both scopes',async()=>{
  const owner='paired-test-owner',handle='sg_'+'P'.repeat(26);
  const body='First ordinary sentence.\r\n'+['-----BEGIN','PRIVATE KEY-----'].join(' ')+'\nNOT_A_KEY\n'+
    ['-----END','PRIVATE KEY-----'].join(' ')+'\r\nLast ordinary sentence.\n';
  const store=new Store(':memory:');
  try {
    for(const scope of ['read-only','implementation']) {
      const id='fixture_exact_owner_'+scope;
      const a={schema_version:1,request_id:id,brief:'Inert report fixture.',inputs:[],expected_output:'Exact fixture.',execution_scope:scope};
      store.submit(a,{mode:'none'},null,owner,false);
      const claim=store.claim(id,'fixture-research-worker','fixture-subject',20);
      const done=store.finish(id,claim.claim_id,'completed','Inert report',body,'fixture-subject',null,'dot');
      const route=token=>createRequesterWorkRoute({credential:()=>token,call:async()=>{
        store.owner(id,token);
        return {...ownerReportProjection(store.get(id),true),request_id:id,subagent_id:handle};
      }});
      const result=await route(owner)('dalan_work_recover',{request_id:id,subagent_id:handle});
      assert.equal(result.structuredContent.report.receipt_id,done.receipt_id);
      assert.deepEqual(Buffer.from(result.structuredContent.report.result),Buffer.from(body));
      const denied=await route('unrelated-owner')('dalan_work_recover',{request_id:id,subagent_id:handle});
      assert.equal(denied.structuredContent.code,'owner_access_unavailable');
      assert.ok(!JSON.stringify(denied).includes('NOT_A_KEY'));
    }
  } finally {store.db.close();}
});

test('a resume prompt names only the owner recovery tool and exact arguments',async()=>{
  const {promptFor,RESUME_RESULT_KIND}=await import('./destinations/resume.mjs');
  assert.equal(typeof promptFor,'function');
  const request_id='fixture_plain_wake', id='evt_fixture';
  const result={request_id,status:'finished',report:{outcome:'completed',summary:'ordinary result'}};
  const pending={request_id,status:'claimed'};
  const question={id,request_id,kind:'blocker',body:JSON.stringify({note:'inert question'})};
  const notification={id,request_id,kind:RESUME_RESULT_KIND};
  for(const message of [promptFor(notification,result),promptFor(question,pending)]) {
    assert.match(message,/Call dalan_work_recover/);
    assert.ok(message.endsWith(JSON.stringify({request_id})+'.'));
    assert.doesNotMatch(message,/dalan get|subagent_id|consumer/);
  }
  const subagent_id='sg_'+'R'.repeat(26);
  assert.ok(promptFor(notification,result,subagent_id).endsWith(JSON.stringify({request_id,subagent_id})+'.'));
});

test('plain recovery uses the saved owner receipt and records receipt for the exact session reader',async()=>{
  const store=new Store(':memory:'), id='fixture_plain_recover', owner='paired-fixture-receipt';
  const {handleFrame}=await import('./mcp-stdio.mjs');
  const reader='session:claude:fixture-session';
  const inert={schema_version:1,request_id:id,brief:'Inert result',inputs:[],expected_output:'One result',execution_scope:'read-only'};
  try {
    store.submit(inert,'none',null,owner,false,null,'normal',null,undefined,null,'dot',null,'none',null,null,null,null,null,null,null,null,null,null,undefined,undefined,false,undefined,null,reader);
    const claim=store.claim(id,'fixture','fixture-subject',20);
    const done=store.finish(id,claim.claim_id,'completed','Result','saved prose','fixture-subject',null,'dot');
    let calls=0;
    const route=token=>createRequesterWorkRoute({
      credential:()=>{ throw new Error('plain recover must not derive a handle credential'); },
      savedOwnerCredential:request=>{ assert.equal(request,id); return token; },
      call:async(raw,{token})=>{
        calls++;
        const url=new URL(raw,'http://fixture.local');
        assert.equal(url.pathname,'/get'); assert.equal(url.searchParams.get('id'),id);
        assert.equal(url.searchParams.get('peek'),'1'); assert.equal(url.searchParams.get('receive'),'recover');
        assert.equal(url.searchParams.has('subagent_id'),false);
        assert.ok(url.searchParams.get('reader').split(',').includes(reader));
        store.owner(id,token);
        store.receiveResult(id,[reader],'recover');
        return {...ownerReportProjection(store.get(id),true),request_id:id};
      },
    });
    const invoke=(requesterWork,arguments_)=>handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'dalan_work_recover',arguments:arguments_}},{requesterWork});
    // The woken turn may run under a different session id from the one that asked; its explicit reader still counts.
    const sessionBefore=process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID='woken-under-another-session-id';
    let result;
    try { result=await invoke(route(owner),{request_id:id,consumer:reader}); }
    finally { if(sessionBefore===undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID=sessionBefore; }
    assert.equal(result.result?.structuredContent?.report?.receipt_id,done.receipt_id,JSON.stringify(result));
    assert.equal(result.result.structuredContent.report.result,'saved prose');
    assert.deepEqual(store.consumptionFor(id).map(r=>r.consumer),[reader],'exactly one receipt, for the stored consumer');
    const denied=await invoke(route('some-other-owner'),{request_id:id,consumer:reader});
    assert.doesNotMatch(JSON.stringify(denied),/saved prose/);
    const before=calls;
    const lacksReceipt=await invoke(createRequesterWorkRoute({credential:()=>{throw new Error('no handle');},savedOwnerCredential:()=>null,
      call:async()=>{calls++;return {};}}),{request_id:id});
    assert.match(JSON.stringify(lacksReceipt),/owner_access_unavailable/);
    const afterNoHandle=await invoke(route(owner),{request_id:id,after:3});
    assert.match(JSON.stringify(afterNoHandle),/after requires subagent_id/);
    const noId=await invoke(route(owner),{});
    assert.match(JSON.stringify(noId),/give subagent_id or request_id/);
    const invalid=await invoke(route(owner),{request_id:id,offer_fingerprint:'a'.repeat(64)});
    assert.match(JSON.stringify(invalid),/offer_fingerprint requires subagent_id/);
    assert.equal(calls,before,'bad arguments make no owner read');
  } finally {store.db.close();}
});

import {IMPLEMENTATION_PATCH_GUIDANCE,implementationGuidance,implementationSubmissionWarnings,implementationCompletionWarning} from './implementation-patch-guidance.mjs';
import {parseWorkers} from './workers.mjs';

test('multi-result re-cut needs a patch even when dispositions come first',()=>{
  const idList=Array.from({length:2200},(_,i)=>'result-'+i+': re-derive the intended behavior').join('\n');
  const assignment={execution_scope:'implementation',brief:'Report every disposition first; patch still-applicable changes.\n'+idList};
  assert.match(implementationGuidance('Observe scope.',assignment),/sealed patch is required/);
  assert.match(implementationGuidance('Observe scope.',assignment),/dispositions never replace/);
  assert.equal(implementationSubmissionWarnings(assignment)[0]?.code,'implementation_brief_large');
  assert.deepEqual(implementationSubmissionWarnings({...assignment,execution_scope:'read-only'}),[]);
  const notes='result-1 applied\nresult-2 not applied: no longer relevant';
  const digest='a'.repeat(64);
  const evidence=(size)=>({diff_bytes:size,diff_sha256:digest,patch_artifact:{kind:'patch',size,sha256:digest}});
  assert.equal(implementationCompletionWarning(assignment.execution_scope,'completed',evidence(0))?.code,'implementation_patch_not_proven');
  assert.match(notes,/not applied: no longer relevant/);
  assert.equal(implementationCompletionWarning(assignment.execution_scope,'completed',evidence(42)),null);
  assert.equal(implementationCompletionWarning(assignment.execution_scope,'blocked',null),null);
});

// v3 Amendment 12 (worker self-publication). A job gets push guidance only when the worker setting is on, the job asked, its
// repository is on that worker's allowlist and, for a requester who is not the owner, the owner's grant covers it.
import {parseWorkerPushAsk,checkWorkerPushAsk,workerPushAsker,workerPushBranch,RESERVED_PUBLISHER_NAMESPACE} from './worker-self-push.mjs';
import {IMPLEMENTATION_NO_PUSH_GUIDANCE} from './implementation-patch-guidance.mjs';
import {formatGetSummary} from './get-summary.mjs';
import {setWorkerSelfPush,loadWorkers} from './workers.mjs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {withConsumer} from './test-support/fixture-consumer.mjs';

test('A12-1 worker push setting: off by default, boolean only, written by the owner beside the allowlist',()=>{
  const make=push=>parseWorkers({workers:{helper:{repos:['owner/example'],...(push===undefined?{}:{worker_push:push})}}},{builtin:true});
  assert.equal(make().workers.get('helper').workerSelfPush,false,'default off');
  assert.equal(make(false).workers.get('helper').workerSelfPush,false);
  assert.equal(make(true).workers.get('helper').workerSelfPush,true);
  for(const bad of ['yes',1,null,'true']) assert.throws(()=>make(bad),/helper\.worker_push must be boolean/);
  const dir=fs.mkdtempSync(path.join(os.homedir(),'.tmp','a12-setting-'));
  try {
    const file=path.join(dir,'workers.json');
    fs.writeFileSync(file,JSON.stringify({workers:{helper:{repos:['owner/example'],connections:[{issuer:'https://i.invalid',subject:'s',client_id:'c'}]}}}),{mode:0o600});
    assert.deepEqual(setWorkerSelfPush(file,'helper',true),{worker:'helper',worker_push:true,changed:true});
    const raw=JSON.parse(fs.readFileSync(file,'utf8'));
    assert.equal(raw.workers.helper.worker_push,true);
    assert.deepEqual(raw.workers.helper.repos,['owner/example'],'the allowlist is untouched');
    assert.equal(fs.statSync(file).mode&0o777,0o600);
    assert.equal(setWorkerSelfPush(file,'helper',true).changed,false);
    assert.throws(()=>setWorkerSelfPush(file,'nobody',true),/unknown worker/);
    assert.throws(()=>setWorkerSelfPush(file,'helper','on'),/on or off/);
    fs.chmodSync(file,0o644);
    assert.throws(()=>setWorkerSelfPush(file,'helper',false),/0600/,'a file others can write is refused');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('A12-1 the ask for worker push is refused at submit unless the job\'s own asker names it',()=>{
  assert.equal(parseWorkerPushAsk(undefined),undefined);
  assert.equal(parseWorkerPushAsk(true),true);
  for(const bad of ['true',1,null,{}]) assert.throws(()=>parseWorkerPushAsk(bad),{code:'worker_push_invalid'});
  assert.equal(workerPushAsker(true),'owner');
  assert.equal(workerPushAsker(false),'requester');
  const check=o=>checkWorkerPushAsk({asker:'requester',stored:null,assignment:{},...o});
  assert.deepEqual(check({wanted:true}),{asked_by:'requester'},'a requester asks on its own job');
  assert.deepEqual(check({wanted:true,asker:'owner'}),{asked_by:'owner'},'the owner asks on an owner job');
  assert.equal(check({wanted:undefined}),null);
  assert.equal(check({wanted:false}),null,'false asks for nothing');
  assert.throws(()=>check({wanted:true,existing:true,stored:{asked_by:'owner'}}),{code:'worker_push_not_owner'},'a requester cannot set it on an owner job');
  assert.throws(()=>check({wanted:true,asker:'owner',existing:true,stored:{asked_by:'requester'}}),{code:'worker_push_not_requester'},'the owner cannot set it on a requester\'s job');
  assert.throws(()=>check({wanted:true,existing:true,stored:null}),{code:'worker_push_changed'},'a retry cannot add the ask');
  assert.throws(()=>check({wanted:false,existing:true,stored:{asked_by:'requester'}}),{code:'worker_push_changed'},'a retry cannot drop the ask');
  assert.deepEqual(check({wanted:true,existing:true,stored:{asked_by:'requester'}}),{asked_by:'requester'},'an exact retry is accepted');
  assert.throws(()=>check({wanted:true,routed:true}),{code:'worker_push_route_unsupported'});
  assert.throws(()=>check({wanted:undefined,assignment:{worker_push:true}}),{code:'worker_push_misplaced'},'the field is not part of the assignment text');
});

// A job in each state the rule names. Store-level, so the guidance is the one a claim would carry.
function pushFixture(t,{setting=true,ask='requester',grant=['repo:owner/example'],repo='owner/example',allow=['owner/example'],id='a12_push_job_0001'}={}) {
  const workers=parseWorkers({workers:{helper:{repos:allow,...(setting===null?{}:{worker_push:setting})}}},{builtin:true});
  const store=new Store(':memory:',{workers});
  t.after(()=>store.db.close());
  store.db.prepare("INSERT OR IGNORE INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES('rel_a12','[\"requester\"]','helper','outbound_only','unknown','none',?)").run(store.stamp());
  if(grant) store.setPublishGrant('rel_a12',grant);
  const assignment={schema_version:1,request_id:id,brief:'Change it.',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}],expected_output:'patch',execution_scope:'implementation'};
  // The repository allowlist is checked at submit by the server; the Store fixture submits the job directly.
  store.submit(assignment,{mode:'none'},null,'owner',false,undefined,'normal',{},undefined,null,'helper');
  if(ask) store.recordWorkerPushAsk(id,ask);
  const stored=JSON.parse(store.db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(id).payload);
  return {store,id,guidance:()=>store.guidanceFor('helper',stored),mark:()=>store.workerPushAsk(id)};
}
const pushes=text=>/push a new branch named/.test(text);

test('A12-2 push guidance names a branch outside the publisher namespace and still asks for the sealed patch',t=>{
  const {guidance,id,mark}=pushFixture(t,{ask:'owner',grant:null});
  const text=guidance();
  assert.equal(pushes(text),true,'an owner job that asked, on an allowed repository, with the setting on');
  assert.ok(text.includes(`named worker/helper/${id} `));
  assert.match(text,/You still return the sealed patch/);
  assert.match(text,/sealed patch is required/);
  assert.equal(workerPushBranch('helper',id),`worker/helper/${id}`);
  assert.equal(`refs/heads/${workerPushBranch('helper',id)}`.startsWith(RESERVED_PUBLISHER_NAMESPACE),false);
  assert.equal(mark().guided_branch,`worker/helper/${id}`,'the guidance and the outside-effects mark are written together');
  // A reserved branch is never accepted, whoever supplies it.
  assert.equal(pushes(implementationGuidance('x',{execution_scope:'implementation'},{workerPush:{branch:'dalan/v1/anything'}})),false);
});

test('R-25 worker push turned on through the CLI takes effect on the running bridge without a restart',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'r25-push-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'workers.json');
  fs.writeFileSync(file,JSON.stringify({workers:{helper:{repos:['owner/example']}}})+'\n',{mode:0o600});
  // The running bridge as server.mjs wires it: the startup profile is read once, and the
  // destinationProfile resolver re-reads workers.json (the reload allow/deny already use).
  const store=new Store(':memory:',{workers:loadWorkers(file,{builtin:true}),
    destinationProfile:()=>loadWorkers(file,{builtin:true})});
  t.after(()=>store.db.close());
  const dalan=(...args)=>spawnSync(process.execPath,
    [fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url)),...args],
    {encoding:'utf8',env:{...process.env,HOME:dir,DALAN_HOME:dir,
      XDG_CONFIG_HOME:path.join(dir,'.config'),DALAN_WORKERS_FILE:file}});
  const job=id=>{
    const assignment={schema_version:1,request_id:id,brief:'Change it.',
      inputs:[{github_repo:'owner/example',base_sha:'a'.repeat(40)}],
      expected_output:'patch',execution_scope:'implementation'};
    store.submit(...withConsumer(Store,[assignment,{mode:'none'},null,'owner',false,undefined,'normal',{},undefined,null,'helper'],'owner-digest'));
    store.recordWorkerPushAsk(id,'owner');
    return JSON.parse(store.db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(id).payload);
  };
  const first=job('r25_push_job_0001');
  assert.equal(pushes(store.guidanceFor('helper',first)),false,'push is off at bridge start');
  let run=dalan('worker','push','helper','on','--json');
  assert.equal(run.status,0,run.stderr);
  assert.deepEqual(JSON.parse(run.stdout),
    {worker:'helper',worker_push:true,changed:true,restart_required:false},
    'the CLI reply says no restart is needed');
  const text=store.guidanceFor('helper',first);
  assert.equal(pushes(text),true,'the running bridge gives push guidance after the CLI change, with no restart');
  assert.ok(text.includes('named worker/helper/r25_push_job_0001 '));
  run=dalan('worker','push','helper','off');
  assert.equal(run.status,0,run.stderr);
  assert.match(run.stdout,/no restart/i,'the plain reply also says no restart is needed');
  const second=job('r25_push_job_0002');
  assert.equal(pushes(store.guidanceFor('helper',second)),false,'turning push off also takes effect without a restart');
  run=dalan('help','worker');
  assert.equal(run.status,0,run.stderr);
  assert.match(run.stdout,/push NAME on\|off[^\n]*no restart/i,'the help names that no restart is needed');
});

test('A12-2 every job that is not eligible is told to return the sealed patch and not push, and is not marked',t=>{
  const denied={
    'setting off':{setting:false},
    'setting absent':{setting:null},
    'setting on but the job did not ask':{ask:null},
    'repository not on the worker allowlist':{allow:['owner/other']},
    'requester ask with no owner grant':{grant:null},
    'requester ask with a grant for another repository':{grant:['repo:owner/other']},
  };
  for(const [name,options] of Object.entries(denied)) {
    const {guidance,mark}=pushFixture(t,options);
    const text=guidance();
    assert.equal(pushes(text),false,name);
    assert.ok(text.endsWith(IMPLEMENTATION_NO_PUSH_GUIDANCE),`${name}: sealed patch, no push`);
    assert.equal(mark()?.guided_at??null,null,`${name}: no outside-effects mark`);
  }
  const eligible=pushFixture(t,{});
  assert.equal(pushes(eligible.guidance()),true,'a requester ask with the owner grant is given the guidance');
  // The withdrawn grant is read at each claim, so it stops guidance for the next claim.
  eligible.store.setPublishGrant('rel_a12',null);
  assert.equal(pushes(eligible.guidance()),false);
  const restricted=pushFixture(t,{ask:'owner',grant:null});
  restricted.store.publicationAuthority=()=>({publish_restriction:'attachment_lineage_unverified'});
  assert.equal(pushes(restricted.guidance()),false,'a restricted job is patch only whoever asked');
  const readonly=implementationGuidance('Observe.',{execution_scope:'read-only',inputs:[]},{workerPush:{branch:'worker/helper/x'}});
  assert.equal(pushes(readonly),false);
});

test('A12-3 an ordinary result is never read as a push report: an unguided job is not refused or labelled, and a guided job\'s non-report line ends the report',t=>{
  for(const [name,options] of Object.entries({'setting off':{setting:false},'job did not ask':{ask:null}})) {
    const {store,id}=pushFixture(t,{...options,id:'a12_plain_'+name.replace(/\W/g,'_')});
    const claim=store.claim(id,'helper','local-principal',2,null,'helper','acq-plain');
    store.finish(id,claim.claim_id,'completed','Patch sealed.','Branch: fix login redirect\nBranch: dalan/v1/'+id+'\nPR: #123 fixes it\nPatch sealed.','local-principal',null,'helper');
    assert.equal(store.get(id).status,'finished',name);
    assert.deepEqual(store.get(id).worker_published,[],name+': nothing is recorded as pushed');
  }
  const {store,id}=pushFixture(t,{ask:'owner',grant:null,id:'a12_guided_loose_01'});
  const claim=store.claim(id,'helper','local-principal',2,null,'helper','acq-loose');
  store.finish(id,claim.claim_id,'completed','Patch sealed.','Branch: worker/helper/'+id+'\nBranch: foo (pushed)\nPR: not-a-url\nPatch sealed.','local-principal',null,'helper');
  assert.deepEqual(store.get(id).worker_published.map(item=>item.ref),['worker/helper/'+id],'the report ends at the first line that is not one');
});

test('A12-3 what a worker reports it pushed is recorded as worker_published, never verified, never in the ledger, and a reserved ref is refused',t=>{
  const {store,id}=pushFixture(t,{ask:'owner',grant:null});
  const claim=store.claim(id,'helper','local-principal',2,null,'helper','acq-a12');
  const finish=result=>store.finish(id,claim.claim_id,'completed','Patch sealed.',result,'local-principal',null,'helper');
  // A branch in the publisher namespace is refused, whatever its spelling, and the finish stores nothing.
  for(const ref of ['dalan/v1/'+id,'refs/heads/dalan/v1/'+id,'dalan/v1/deep/er','refs/heads/dalan/v1']) {
    assert.throws(()=>finish(`Branch: ${ref}\nPatch sealed.`),{code:'worker_published_reserved_ref'},ref);
  }
  assert.equal(store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(id).n,0,'a refused finish stores no report');
  assert.equal(store.db.prepare('SELECT count(*) n FROM worker_published').get().n,0);
  const url='https://github.com/owner/example/pull/12',branch=`worker/helper/${id}`;
  finish(`PR: ${url}\nBranch: ${branch}\nPatch sealed.`);
  const view=store.get(id);
  assert.deepEqual(view.worker_published.map(({kind,ref,url})=>({kind,ref,url})),[{kind:'pull_request',ref:null,url},{kind:'branch',ref:branch,url:null}]);
  for(const item of view.worker_published) {
    assert.equal(item.source,'worker_reported');assert.equal(item.w3_verified,false);assert.equal(item.counts_toward_w3,false);
    assert.match(item.label,/^worker_published: .*not a W3-verified publication.*never merges it$/);
  }
  assert.deepEqual(view.worker_push,{asked_by:'owner',guidance_let_worker_push:true,branch},'the owner view shows the ask and that the claim carried push guidance');
  assert.match(formatGetSummary(view,{id,cli:'dalan'}),/worker_published \(worker_reported, not a W3-verified publication, never merged by Dalan\): PR https:\/\/github\.com\/owner\/example\/pull\/12/);
  // It never enters the publication ledger and nothing that qualifies a route reads it.
  assert.equal(store.db.prepare('SELECT count(*) n FROM publication_operations').get().n,0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM publication_observations').get().n,0);
  for(const file of ['publication-operations.mjs','patch-apply.mjs','publication-prepare.mjs','publish-plan.mjs','publication-operations-client.mjs'])
    assert.doesNotMatch(fs.readFileSync(new URL('./'+file,import.meta.url),'utf8'),/worker_published/,`${file} must not read worker_published`);
  // A read-only report that opens with such lines is not a publication claim.
  const readOnly=new Store(':memory:');
  t.after(()=>readOnly.db.close());
  readOnly.submit({schema_version:1,request_id:'a12_readonly_01',brief:'Look.',inputs:[],expected_output:'notes',execution_scope:'read-only'},{mode:'none'},null,'owner',false);
  const roClaim=readOnly.claim('a12_readonly_01','dot','local-principal',2,null,'dot','acq-ro');
  readOnly.finish('a12_readonly_01',roClaim.claim_id,'completed','Notes.',`PR: ${url}\nNotes.`,'local-principal',null,'dot');
  assert.deepEqual(readOnly.get('a12_readonly_01').worker_published,[]);
});

function reportFinishFixture(t,id) {
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const owner='fixture-owner',subject='fixture-subject';
  const summary='Exact \u00e9 summary\r\n',result='Owner output only.\r\n\u96ea\n';
  const at='2026-12-05T00:00:00.000Z';
  store.submit({schema_version:1,request_id:id,brief:'Inert archive capacity fixture.',inputs:[],expected_output:'Fixture report.',execution_scope:'read-only'},{mode:'none'},null,owner,false);
  const claim=store.claim(id,'fixture-archive-reader',subject,20);
  assert.ok(claim.claim_id);
  const insert=store.db.prepare('INSERT INTO progress(request_id,note,created_at) VALUES(?,?,?)');
  return {
    store,owner,summary,result,at,
    notes(text,count=1) {
      return store.transaction(()=>{
        let row;
        for(let i=0;i<count;i++)row=insert.run(id,text,at);
        return Number(row.lastInsertRowid);
      });
    },
    finish(workspace,captureStore=store) {
      return store.finish(id,claim.claim_id,'completed',summary,result,subject,null,undefined,null,onRollback=>{
        const archive=captureOwnerReportArtifact(captureStore,workspace,{
          requestId:id,claimId:claim.claim_id,outcome:'completed',summary,result,onRollback,
        });
        return archive?{owner_report_artifact:archive}:null;
      });
    },
  };
}

for(const [label,note] of [
  ['raw UTF-8 order-limit','x'.repeat(4096)],
  ['escaped JSON order-limit','\n'.repeat(2048)],
]){
  test('owner finish keeps exact inline result without an oversized '+label+' archive',t=>{
    const id='fixture_archive_'+label.split(' ')[0],job=reportFinishFixture(t,id);
    const count=2100;
    job.notes(note,count);
    let rowsRead=0,writes=0;
    const db=job.store.db;
    const counted={db:{
      get isTransaction(){return db.isTransaction;},
      prepare(sql) {
        const statement=db.prepare(sql);
        if(!/\bFROM progress\b/i.test(sql))return statement;
        return {
          all(...args){const rows=statement.all(...args);rowsRead+=rows.length;return rows;},
          *iterate(...args){for(const row of statement.iterate(...args)){rowsRead++;yield row;}},
        };
      },
    }};
    const done=job.finish({saveArtifactInTransaction(){writes++;assert.fail('no artifact write is allowed after capacity is exceeded');}},counted);
    assert.equal(done.terminal,true);
    assert.equal(done.status,'finished');
    assert.equal(done.result_authority,true);
    assert.ok(rowsRead>0&&rowsRead<count,'archiving stops before reading the whole oversized history');
    assert.equal(writes,0);
    assert.equal(db.prepare('SELECT count(*) n FROM artifacts WHERE request_id=?').get(id).n,0);
    assert.equal(db.prepare('SELECT count(*) n FROM progress WHERE request_id=?').get(id).n,count);
    job.store.owner(id,job.owner);
    const saved=db.prepare('SELECT receipt_id,summary,result,workspace_evidence FROM reports WHERE request_id=?').get(id);
    assert.equal(saved.receipt_id,done.receipt_id);
    assert.equal(saved.workspace_evidence,null);
    const exact=JSON.parse(encodeRequesterResult(ownerReportProjection({report:saved},true),true));
    assert.equal(exact.report.summary,job.summary);
    assert.equal(exact.report.result,job.result);
  });
}

function fixtureArchiveSaver(t,store,mode) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-owner-archive-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'archive.json');
  const writer={saveArtifactInTransaction(id,claimId,kind,prepared,artifactId,onRollback) {
    const saved=ownerReportArtifactBytes(prepared);
    if(mode==='corrupt')saved[0]^=1;
    if(mode!=='missing'){
      fs.writeFileSync(file,saved,{mode:0o600});
      onRollback(()=>fs.rmSync(file,{force:true}));
    }
    store.db.prepare('INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,?,?,?,?,1,?)')
      .run(artifactId,id,claimId,kind,file,prepared.size,prepared.sha256,'2026-12-05T00:00:00.000Z');
    return {artifact_id:artifactId,kind,size:prepared.size,sha256:prepared.sha256};
  }};
  return {writer,file};
}

test('below the limit the owner archive still binds exact Unicode, line endings and ordered progress',t=>{
  const id='fixture_archive_exact',job=reportFinishFixture(t,id);
  const rows=['Inert \u96ea\r\n','\nSecond note with "quotes" and \\slashes'].map(text=>({sequence:job.notes(text),at:job.at,text}));
  const {writer,file}=fixtureArchiveSaver(t,job.store,'exact');
  const done=job.finish(writer);
  assert.equal(done.status,'finished');
  const saved=job.store.get(id).report,bytes=fs.readFileSync(file);
  const wanted={format:'dalan-owner-report',version:1,summary:job.summary,result:job.result,progress:rows};
  assert.equal(saved.receipt_id,done.receipt_id);
  assert.deepEqual(bytes,Buffer.from(JSON.stringify(wanted)+'\n'));
  assert.equal(saved.workspace_evidence.owner_report_artifact.sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(saved.workspace_evidence.owner_report_artifact.size,bytes.length);
});

test('archive capacity handling does not hide an invalid stored progress row',t=>{
  const id='fixture_archive_invalid',job=reportFinishFixture(t,id);
  job.notes(Buffer.from([0x78]));
  assert.throws(()=>job.finish({saveArtifactInTransaction(){assert.fail('invalid input must not write an artifact');}}),/invalid owner report artifact document/);
  assert.equal(job.store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status,'claimed');
  assert.equal(job.store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(id).n,0);
});

for(const [mode,error] of [['corrupt',/owner report artifact integrity failure/],['missing',{code:'ENOENT'}]]){
  test('archive capacity handling does not hide '+mode+' artifact bytes',t=>{
    const id='fixture_archive_'+mode,job=reportFinishFixture(t,id);
    const {writer}=fixtureArchiveSaver(t,job.store,mode);
    assert.throws(()=>job.finish(writer),error);
    assert.equal(job.store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status,'claimed');
    assert.equal(job.store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(id).n,0);
    assert.equal(job.store.db.prepare('SELECT count(*) n FROM artifacts WHERE request_id=?').get(id).n,0);
  });
}
