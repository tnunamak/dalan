import './bounded-request-intake.test.mjs';
import {bodyReceiveRefusal} from './builtin-http.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {ownerOperation,ownerOperations,ownerProblem,bindOwnerProblemResponse,tryWriteOwnerProblem} from './owner-http-problems.mjs';
import {DatabaseSync} from 'node:sqlite';
import {recentOwnedJobs} from './recent-requester-jobs.mjs';

test('owner recent jobs project an open verification as checking before filtering',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE assignments(request_id,status,target_worker,created_at,payload);
      CREATE TABLE claims(request_id,worker);
      CREATE TABLE policy_work_orders(request_id,state,routing,worker,created_at,child_request_id,payload);
      CREATE TABLE frozen_publication(request_id,fields);
      CREATE TABLE delegated_result_obligations(request_id,kind,state);
      INSERT INTO assignments(request_id,status,target_worker,created_at,payload) VALUES('fixture-job','finished','dot','2026-01-01','{}');
      INSERT INTO frozen_publication VALUES('fixture-job','{"base_ref":"dev"}');
      INSERT INTO delegated_result_obligations VALUES('fixture-job','verification','open');`);
    const item={id:'fixture-job',capability:'a'.repeat(64)};
    const store={db,nowMs:()=>Date.parse('2026-01-02'),
      owner:(id,proof)=>assert.deepEqual({id,capability:proof},item)};
    const {jobs}=recentOwnedJobs(store,{items:[item],filter:'checking'});
    assert.equal(jobs.length,1);
    assert.equal(jobs[0].status,'checking');
    assert.equal(jobs[0].target_branch,'dev');
    assert.deepEqual(recentOwnedJobs(store,{items:[item],filter:'finished'}).jobs,[]);
    db.prepare('DELETE FROM delegated_result_obligations').run();
    assert.equal(recentOwnedJobs(store,{items:[item],filter:'finished'}).jobs[0].status,'finished');
  } finally { db.close(); }
});


const api=JSON.parse(readFileSync(new URL('../docs/api/owner-v1.openapi.json',import.meta.url)));
test('OpenAPI 3.1 operations match the versioned private socket aliases and problem media type',()=>{
  assert.match(api.openapi,/^3\.1\./);
  assert.deepEqual(Object.keys(api.paths).sort(),Object.keys(ownerOperations).sort());
  for(const [path,route] of Object.entries(ownerOperations)){
    const op=api.paths[path][route.method.toLowerCase()];
    assert(op.operationId);
    assert.equal(ownerOperation(path,route.method).legacy,route.legacy);
    assert.deepEqual(ownerOperation(path,'DELETE'),{status:405,allow:route.method});
    assert.equal(ownerOperation(route.legacy,route.method),null);
  }
  assert.equal(ownerOperation('/mcp','POST'),null);
  assert.equal(ownerOperation('/owner/v2/status','GET'),null);
  assert.deepEqual(ownerOperation('/owner/v1/unknown','GET'),{status:404});
  assert(api.components.responses.OwnerProblem.content['application/problem+json']);
});
test('versions only, fixed safe error; owner mismatch indistinguishable from nonexistent job',()=>{
  const calls=[];
  const res={writeHead:(...args)=>calls.push(args),end:data=>calls.push(data)};
  assert.equal(tryWriteOwnerProblem(res,400,{error:'unchanged legacy RPC'}),false);
  bindOwnerProblemResponse(res);
  assert.equal(tryWriteOwnerProblem(res,200,{verdict:'reject'}),false);
  assert.equal(tryWriteOwnerProblem(res,400,{error:'invalid owner capability'}),true);
  assert.equal(calls[0][0],404);
  assert.equal(calls[0][1]['content-type'],'application/problem+json');
  assert.deepEqual(JSON.parse(calls[1]),ownerProblem(404,{error:'not found'}));
  const payload=ownerProblem(503,{error:'private fixture text',url:'https://example.invalid/?q=not-for-logs'});
  assert.doesNotMatch(JSON.stringify(payload),/private fixture text|not-for-logs/);
  assert.equal(payload.status,503);
});

test('versioned RFC 9457 uses the same hidden-resource shape for canonical typed requester denial',()=>{
  const typed={code:'owner_access_unavailable',error:'The original work is unavailable to this requester.'};
  assert.deepEqual(ownerProblem(400,typed),ownerProblem(404,{error:'not found'}));
});

const deferType='urn:dalan:owner-problem:admission-deferred';
const definitiveDefer={verdict:'defer',request_certainty:'declined',retry_after_seconds:300};

test('the versioned submit routes document the specific 409 admission problem',()=>{
  for(const path of ['/owner/v1/job/submit','/owner/v1/job/submit-w2'])
    assert.equal(api.paths[path].post.responses['409'].$ref,'#/components/responses/OwnerAdmissionDeferred');
  for(const path of ['/owner/v1/job/preview','/owner/v1/job/preview-w2'])
    assert.equal(api.paths[path].post.responses['409'],undefined);
  const {schema}=api.components.responses.OwnerAdmissionDeferred.content['application/problem+json'];
  assert.equal(schema.$ref,'#/components/schemas/AdmissionDeferred');
  const definition=api.components.schemas.AdmissionDeferred;
  assert.equal(definition.properties.type.const,deferType);
  assert.equal(definition.properties.status.const,409);
  assert.deepEqual(definition.properties.retry_after_seconds,{type:'integer',minimum:60,maximum:3600});
  assert.equal(definition.additionalProperties,false);
});

test('a definite versioned defer returns fixed 409 text and only a bounded retry hint',()=>{
  const calls=[];
  const res={writeHead:(...args)=>calls.push(args),end:data=>calls.push(data)};
  const raw={...definitiveDefer,error:'synthetic worker error',reasons:[{message:'synthetic reason'}],
    requester_advice:[{next:'synthetic next action'}],request_id:'synthetic original ID',owner_note:'synthetic owner field'};
  assert.equal(tryWriteOwnerProblem(res,409,raw),false,'legacy 409 passthrough is unchanged');
  assert.deepEqual(calls,[]);
  bindOwnerProblemResponse(res);
  assert.equal(tryWriteOwnerProblem(res,409,raw),true);
  const [status,headers]=calls[0],text=calls[1];
  assert.equal(status,409);
  assert.deepEqual(headers,{'content-type':'application/problem+json','cache-control':'no-store','content-length':Buffer.byteLength(text)});
  assert.deepEqual(JSON.parse(text),{type:deferType,status:409,title:'Admission deferred',
    detail:'This attempt did not queue work. Follow any retry interval and check readiness before trying again.',retry_after_seconds:300});
  assert.doesNotMatch(text,/synthetic|requester_advice|request_id|owner_note/);
  for(const retry of [60,3600])assert.equal(ownerProblem(409,{...definitiveDefer,retry_after_seconds:retry}).retry_after_seconds,retry);
});

test('only the definitive typed defer qualifies, and bad hints are never projected',()=>{
  for(const raw of [
    {},{verdict:'defer'},{...definitiveDefer,verdict:'unknown'},{...definitiveDefer,request_certainty:'unconfirmed'},
    {...definitiveDefer,request_certainty:'not_sent'},{error:'deferred: free-form fixture text',retry_after_seconds:300},
  ]) {
    const refusal=ownerProblem(409,raw);
    assert.equal(refusal.status,400);
    assert.equal(refusal.retry_after_seconds,undefined);
  }
  assert.equal(ownerProblem(400,definitiveDefer).status,400);
  assert.equal(ownerProblem(503,definitiveDefer).type,'urn:dalan:owner-problem:owner-store-unavailable');
  assert.equal(ownerProblem(503,definitiveDefer).retry_after_seconds,undefined);
  for(const retry of [undefined,null,'300',0,59,3601,60.5,NaN,Infinity]) {
    const problem=ownerProblem(409,{...definitiveDefer,retry_after_seconds:retry});
    assert.equal(problem.type,deferType);
    assert.equal(Object.hasOwn(problem,'retry_after_seconds'),false);
  }
});

test('hidden resource failures still dominate an apparent defer shape',()=>{
  assert.deepEqual(ownerProblem(409,{...definitiveDefer,code:'owner_access_unavailable'}),
    ownerProblem(404,{error:'not found'}));
});

test('local jobs filters by its displayed checking state before taking the first page', async t=>{
  const {readPage}=await import('./read-api.mjs');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=mkdtempSync(join(tmpdir(),'jobs-projection-')), file=join(dir,'jobs.db');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=new DatabaseSync(file);
  db.exec(`CREATE TABLE assignments(request_id,status,target_worker,priority,task_kind,source,objective_key,created_at,payload,cancelled_at,valid_until,skipped_at);
    CREATE TABLE claims(request_id,claimed_at,worker,state,abandoned_at,last_claim_activity_at,acquisition_id);
    CREATE TABLE reports(request_id,receipt_id,created_at,outcome,summary,result,worker);
    CREATE TABLE notifications(request_id,state,kind,body,uncertain_reason);
    CREATE TABLE lifecycle_events(request_id,at,id,type,source,reason);
    CREATE TABLE decisions(request_id,id,decision,actor_kind);
    INSERT INTO assignments(request_id,status,target_worker,created_at,payload) VALUES
      ('req_first','finished','fixture','2026-01-01T00:00:00.000Z','{}'),
      ('req_second','finished','fixture','2026-01-02T00:00:00.000Z','{}');
    INSERT INTO reports(request_id,receipt_id,outcome,summary,result) VALUES
      ('req_first','one','completed','first summary','first result'),
      ('req_second','two','completed','second summary','second result');`);
  const page=status=>readPage(file,'jobs',{limit:1,status});
  assert.equal(page('finished').jobs[0]?.request_id,'req_first','legacy store without an obligation table');
  try {
    db.exec("CREATE TABLE delegated_result_obligations(request_id,report_id,kind,state); INSERT INTO delegated_result_obligations VALUES('req_first','one','verification','open');");
    const checking=page('checking');
    assert.equal(checking.jobs[0]?.request_id,'req_first');
    assert.equal(checking.jobs[0].status,'checking');
    assert.deepEqual([checking.jobs[0].outcome,checking.jobs[0].summary,checking.jobs[0].result],[null,null,null]);
    assert.equal(page('finished').jobs[0]?.request_id,'req_second','checking cannot use up a finished page');
    db.exec("UPDATE delegated_result_obligations SET state='done'");
    assert.equal(page('checking').jobs.length,0);
    assert.equal(page('finished').jobs[0]?.result,'first result');
  } finally {db.close();}
});

test('a session is neither running nor stopped when its process identity is unverified',async()=>{
  const {processRecordState,inspectClaudeSession}=await import('./wake.mjs');
  assert.equal(processRecordState('start','start'),'running');
  assert.equal(processRecordState('start','other'),'stopped');
  assert.equal(processRecordState(null,null),'unknown');
  assert.equal(processRecordState(null,'start'),'unknown');
  assert.equal(processRecordState('start',''),'unknown');
  assert.equal(processRecordState(null,null,{alive:false}),'stopped');
  const sessionId='00000000-0000-4000-8000-000000000001';
  const sessionRecords=()=>[{session_id:sessionId,pid:99,proc_start:null,written_at:1}];
  const view=observe=>inspectClaudeSession({dataDir:'unused',sessionId,sessionRecords,observe});
  assert.equal(view(()=>processRecordState(null,null)).state,'unknown');
  assert.equal(view(()=>processRecordState('start','start')).state,'running');
});

test('timeout between checks preserves unknown stop and prevents a later check',async()=>{
  const {scheduleCommittedVerification}=await import('./delegated-verification-followup.mjs');
  const {settleOverdueVerifications}=await import('./delegated-results-store.mjs');
  const db=new DatabaseSync(':memory:');
  try {
    const tree='b'.repeat(64), input='c'.repeat(64), requestId='fixture-job', reportId='fixture-report';
    db.exec('CREATE TABLE reports(receipt_id,request_id,late); CREATE TABLE delegated_results(report_id,request_id,fields); CREATE TABLE delegated_result_obligations(report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at);');
    db.prepare('INSERT INTO reports VALUES(?,?,0)').run(reportId,requestId);
    db.prepare('INSERT INTO delegated_results VALUES(?,?,?)').run(reportId,requestId,JSON.stringify({verification:{state:'not_run'},candidate:{
      state:'materialized',request_id:requestId,report_id:reportId,base_sha:'a'.repeat(40),patch_sha256:'d'.repeat(64),
      tree_digest:tree,execution_input_sha256:input,materialized_path:'/fixture-candidate'}}));
    db.prepare("INSERT INTO delegated_result_obligations VALUES(?,?,'verification','open',?,NULL,'2000-01-01T00:00:00.000Z',NULL)")
      .run(reportId,requestId,reportId+':verification');
    const store={db,transaction(fn){db.exec('BEGIN');try{const value=fn();db.exec('COMMIT');return value;}catch(error){db.exec('ROLLBACK');throw error;}}};
    const calls=[];
    let phaseOpenAfterTimeout;
    const result=await scheduleCommittedVerification(store,{requestId,reportId,
      readRequirements:()=>({plan:{id:'owner-plan',version:1,checks:['first','second']},acceptance:[]}),
      stillPermitted:()=>true,readTreeDigest:()=>tree,
      runCheck:async ({check_id},gate)=>{
        calls.push(check_id);
        if(check_id==='first'){
          assert.deepEqual(store.transaction(()=>settleOverdueVerifications(db,{nowMs:Date.parse('2000-01-02T00:00:00.000Z')})),[requestId]);
          phaseOpenAfterTimeout=gate?.stillOpen();
        }
        return {state:'exited',exit_code:0,execution_input_sha256:input};
      }});
    assert.deepEqual(calls,['first']);
    assert.equal(phaseOpenAfterTimeout,false,'the current phase also sees the closed gate');
    assert.equal(result,null,'a late exit cannot replace the timeout');
    const leg=db.prepare('SELECT state,receipt FROM delegated_result_obligations').get();
    assert.equal(leg.state,'unresolved');
    assert.deepEqual(JSON.parse(leg.receipt),{state:'not_run',reason:'verification_timed_out',stop_verified:null});
  } finally {db.close();}
});

const notAttempted='urn:dalan:owner-problem:owner-work-not-attempted';
const unavailable='urn:dalan:owner-problem:owner-store-unavailable';
const timeout={code:'t3_metadata_timeout',error:'synthetic private timeout',request_id:'synthetic original receipt',
  detail:'synthetic internal path',retry_after_seconds:300,owner_token:'synthetic owner'};

test('503 before submission has a distinct fixed problem and no mutation receipt',()=>{
  const messages=[];
  const res={writeHead:(...args)=>messages.push(args),end:data=>messages.push(data)};
  const raw={...timeout,request_certainty:'declined'};
  assert.equal(tryWriteOwnerProblem(res,503,raw),false);
  assert.deepEqual(messages,[]);
  bindOwnerProblemResponse(res);
  assert.equal(tryWriteOwnerProblem(res,503,raw),true);
  const [[status,headers],text]=messages;
  assert.equal(status,503);
  assert.deepEqual(headers,{'content-type':'application/problem+json','cache-control':'no-store','content-length':Buffer.byteLength(text)});
  assert.deepEqual(JSON.parse(text),{type:notAttempted,status:503,title:'Owner work not attempted',
    detail:'This attempt did not submit or change work. If an earlier attempt might have run, reconcile its original request before retrying.',
    request_certainty:'declined'});
  assert.doesNotMatch(text,/synthetic|request_id|retry_after_seconds|owner_token/);
});

test('503 after a possible mutation remains unconfirmed; unrecognized states get only the conservative default',()=>{
  const messages=[];
  const res={writeHead:(...args)=>messages.push(args),end:data=>messages.push(data)};
  bindOwnerProblemResponse(res);
  assert.equal(tryWriteOwnerProblem(res,503,{...timeout,request_certainty:'unconfirmed'}),true);
  assert.equal(messages[0][0],503);
  assert.deepEqual(JSON.parse(messages[1]),{type:unavailable,status:503,title:'Owner store unavailable',
    detail:'The operation did not return a receipt. Reconcile the original request before retrying.',request_certainty:'unconfirmed'});
  for(const raw of [{},timeout,{...timeout,request_certainty:'unknown'},
    {...timeout,request_certainty:'DECLINED'},{...timeout,request_certainty:'not_sent'},
    {...timeout,code:'unknown_timeout',request_certainty:'declined'},
    {...timeout,code:'owner_access_unavailable',request_certainty:'declined'},
    {error:'synthetic says declined',request_certainty:'declined'}]){
    const problem=ownerProblem(503,raw);
    assert.equal(problem.type,raw.code==='owner_access_unavailable'?'urn:dalan:owner-problem:owner-not-found':unavailable);
    assert.equal(Object.hasOwn(problem,'request_certainty'),false);
    assert.doesNotMatch(JSON.stringify(problem),/synthetic/);
  }
  assert.equal(ownerProblem(400,{...timeout,request_certainty:'declined'}).request_certainty,undefined);
  assert.equal(ownerProblem(500,{...timeout,request_certainty:'declined'}).type,unavailable);
  assert.equal(ownerProblem(503,{code:'bridge_quiescing',request_certainty:'declined'}).type,'urn:dalan:owner-problem:bridge-quiescing');
});

test('OpenAPI declares the fixed no-attempt type and a closed non-identifying certainty extension',()=>{
  const def=api.components.schemas.Problem;
  assert(def.properties.type.enum.includes(notAttempted));
  assert.deepEqual(def.properties.request_certainty.enum,['declined','unconfirmed']);
  assert.equal(def.additionalProperties,false);
});

test('owner body reader refusals keep status and definite no-effect without echoing intake data',()=>{
  const cases=[
    ['body_too_large',413,'urn:dalan:owner-problem:owner-body-too-large'],
    ['body_receive_busy',503,notAttempted],
  ];
  for(const [code,status,type] of cases){
    const refusal=bodyReceiveRefusal({code});
    assert.equal(refusal.status,status);
    const raw={code:refusal.code,request_certainty:'declined',
      error:'synthetic body marker',request_id:'synthetic request',retry_after_seconds:300};
    const written=[];
    const res={writeHead:(...args)=>written.push(args),end:body=>written.push(body)};
    assert.equal(tryWriteOwnerProblem(res,status,raw),false);
    bindOwnerProblemResponse(res);
    assert.equal(tryWriteOwnerProblem(res,status,raw),true);
    assert.equal(written[0][0],status);
    assert.equal(written[0][1]['content-type'],'application/problem+json');
    const problem=JSON.parse(written[1]);
    assert.deepEqual(Object.keys(problem).sort(),['detail','request_certainty','status','title','type']);
    assert.equal(problem.type,type);
    assert.equal(problem.status,status);
    assert.equal(problem.request_certainty,'declined');
    assert.doesNotMatch(written[1],/synthetic/);
    assert.equal(ownerProblem(status,{...raw,request_certainty:'unconfirmed'}).request_certainty,undefined);
    assert.equal(ownerProblem(status,{...raw,code:'other_error'}).request_certainty,undefined);
    assert.equal(ownerProblem(status===413?503:413,raw).request_certainty,undefined);
  }
  const def=api.components.schemas.Problem;
  assert(def.properties.type.enum.includes(cases[0][2]));
  assert(def.properties.status.enum.includes(413));
  assert(def.allOf[0].then.properties.status.enum.includes(413));
});

test('the owner HTTP handler projects typed receive refusals before admission',async()=>{
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  function section(begin,end) {
    const start=source.indexOf(begin), stop=source.indexOf(end,start);
    assert.ok(start>=0&&stop>start,'registered fixture must still reach the production handler');
    return source.slice(start,stop);
  }
  // Capture the genuine handler without binding a socket. Inject only the receiver's
  // already-classified result; this fixture sends no body and never creates receive load.
  const admin=section('const adminServer=createReceiveHttpServer(async(req,res)=>{','\n});\n\nlet reconciliationFlight=')+'\n});';
  const write=section('function json(res, status, value, eventStream = null)','\nconst readPublicBody=');
  const make=Function('createReceiveHttpServer','readAdminBody','ownerOperation','bindOwnerProblemResponse',
    'bodyReceiveRefusal','tryWriteOwnerProblem','isProblemCandidate','recordMcpResponse','redactOutput',
    write+'\n'+admin+'\nreturn adminServer;');
  for(const [code,status,type] of [
    ['body_too_large',413,'urn:dalan:owner-problem:owner-body-too-large'],
    ['body_receive_busy',503,'urn:dalan:owner-problem:owner-work-not-attempted'],
  ]){
    let reads=0, wireStatus, wireHeaders, wireBody;
    const headers=new Map();
    const req={url:'/owner/v1/job/submit',method:'POST',headers:{}};
    const res={
      setHeader:(name,value)=>headers.set(name.toLowerCase(),value),
      writeHead:(value,fields)=>{wireStatus=value;wireHeaders=fields;res.headersSent=true;},
      end:body=>{wireBody=body;},
    };
    const handler=make(callback=>callback,async request=>{
      assert.equal(request,req);
      reads++;
      throw Object.assign(new Error('synthetic receiver message'),{code});
    },ownerOperation,bindOwnerProblemResponse,bodyReceiveRefusal,tryWriteOwnerProblem,
    ()=>false,()=>{},value=>value);
    await handler(req,res);
    assert.equal(reads,1);
    assert.equal(headers.get('connection'),'close');
    assert.equal(wireStatus,status);
    assert.equal(wireHeaders['content-type'],'application/problem+json');
    assert.equal(wireHeaders['cache-control'],'no-store');
    const problem=JSON.parse(wireBody);
    assert.deepEqual(Object.keys(problem).sort(),['detail','request_certainty','status','title','type']);
    assert.equal(problem.status,status);
    assert.equal(problem.type,type);
    assert.equal(problem.request_certainty,'declined');
    assert.doesNotMatch(wireBody,/synthetic receiver message/);
  }
});
