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

test('draft PR preference is opt-in and never replaces scope or publication authority',()=>{
  const repo='owner/example';
  const assignment={request_id:'fixture',execution_scope:'implementation',inputs:[{github_repo:repo}]};
  const allow={relationship_id:'rel_fixture',ended:false,publish_grant:['repo:'+repo]};
  const base='Observe scope.';
  const exact=base+' '+IMPLEMENTATION_PATCH_GUIDANCE;
  assert.equal(implementationGuidance(base,assignment),exact);
  assert.equal(implementationGuidance(base,assignment,{publish:'patch',publicationAuthority:allow}),exact);
  assert.equal(implementationGuidance(base,assignment,{publish:'draft_pr'}),exact);
  assert.equal(implementationGuidance(base,assignment,{publish:'draft_pr',publicationAuthority:{...allow,ended:true}}),exact);
  assert.equal(implementationGuidance(base,assignment,{publish:'draft_pr',publicationAuthority:{...allow,publish_grant:['repo:owner/other']}}),exact);
  assert.equal(implementationGuidance(base,assignment,{publish:'draft_pr',publicationAuthority:{...allow,publish_restriction:'attachment_lineage_unverified'}}),exact);
  assert.equal(implementationGuidance(base,{...assignment,inputs:[]},{publish:'draft_pr',publicationAuthority:allow}),exact);
  assert.equal(implementationGuidance(base,{...assignment,inputs:[...assignment.inputs,{github_repo:'owner/other'}]},{publish:'draft_pr',publicationAuthority:allow}),exact);
  const readonly={...assignment,execution_scope:'read-only'};
  assert.equal(implementationGuidance(base,readonly,{workspaceReads:true,publish:'draft_pr',publicationAuthority:allow}),
    implementationGuidance(base,readonly,{workspaceReads:true}));
  const draft=implementationGuidance(base,assignment,{publish:'draft_pr',publicationAuthority:allow});
  assert.match(draft,/sealed patch is required/);
  assert.match(draft,/dalan\/<request_id>/);
  assert.match(draft,/first line.*PR: <url>/);
  assert.match(draft,/never pushes a base or existing branch|Never push to the base or any existing branch/);
  assert.match(draft,/grants no permission/);
});

test('worker publish preference validates and reaches store claim guidance',()=>{
  const make=publish=>parseWorkers({workers:{helper:{repos:['owner/example'],...(publish===undefined?{}:{publish})}}},{builtin:true});
  assert.equal(make().workers.get('helper').publish,undefined);
  assert.equal(make('patch').workers.get('helper').publish,'patch');
  assert.equal(make('draft_pr').workers.get('helper').publish,'draft_pr');
  assert.throws(()=>make('merge'),/helper\.publish must be "patch" or "draft_pr"/);
  assert.throws(()=>make(null),/helper\.publish/);
  const assignment={request_id:'fixture',execution_scope:'implementation',inputs:[{github_repo:'owner/example'}]};
  const facade={workers:make('draft_pr'),workerClaimGapMs:()=>0,workerHeartbeatMs:()=>null,workspaceReadsAvailable:()=>false,publicationGuidanceOptions:Store.prototype.publicationGuidanceOptions,
    publicationAuthority(id){assert.equal(id,'fixture');return {relationship_id:'rel_fixture',ended:false,publish_grant:['repo:owner/example']};}};
  assert.match(Store.prototype.guidanceFor.call(facade,'helper',assignment),/open a draft pull request/);
  facade.publicationAuthority=()=>{throw new Error('unavailable');};
  assert.doesNotMatch(Store.prototype.guidanceFor.call(facade,'helper',assignment),/open a draft pull request/);
});

import {parseWorkerPushAsk,checkWorkerPushAsk,workerPushAsker} from './worker-self-push.mjs';
import {setWorkerSelfPush} from './workers.mjs';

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
