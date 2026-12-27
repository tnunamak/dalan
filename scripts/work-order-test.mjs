#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
process.env.DALAN_W1_LIVE = '1'; // asserts W1 order or caps (the W1 go-live switch, src/w1-chooser.mjs w1Live)
const home=fs.mkdtempSync(path.join(os.homedir(),'.tmp','dalan-move2-unit-'));
process.env.HOME=home;
const {compileWorkOrder,VERDICT_EXIT,formatVerdict,reasonsFromError}=await import('../src/work-order.mjs');
const {validateSubmission,validateSubmissionAsync,renderAssignment,submissionLimits}=await import('../src/submission-policy.mjs');
const {registerSecret}=await import('../src/redaction.mjs');
const {Store,QUEUE_WINDOW}=await import('../src/store.mjs');
const {admitAdapterCapabilities}=await import('../src/execution.mjs');
const {parseWorkers}=await import('../src/workers.mjs');
const {dropEmptyPost54FixtureState}=await import('../src/test-support/pre-worker-fixture.mjs');
const {observeTransition}=await import('../src/failure-type.mjs');
const {bridgeRefusal,unnamedWorkerRefusal,expectedWait,withExpectedWait}=await import('../src/acp-bridge.mjs');
const log=m=>console.log(`PASS ${m}`);
const files=['safe.txt','src/a.ts','src/dup.txt','docs/dup.txt'];
const scan=()=>({files,diff:'',diffFiles:[],symlinks:[]});
const assignment=(extra={})=>({schema_version:1,request_id:`req_${Math.random().toString(36).slice(2,12)}`,brief:'Inspect safe.txt',inputs:[{github_repo:'test/fixture',base_sha:'a'.repeat(40)}],scope_paths:['safe.txt'],expected_output:'findings',execution_scope:'read-only',...extra});
const state=(extra={})=>({paused:false,pause_reason:null,worker_break:null,queued:0,...extra});
const compile=(a,request={},deps={})=>compileWorkOrder({assignment:a,review:false,meta:{},target:'dot',jobExecution:'host',requiredCapabilities:null,...request},{render:renderAssignment,admitExecution:()=>{},validate:(p,{warnings})=>Promise.resolve().then(()=>validateSubmission(p,{scanInput:scan,warnings})),admitReadiness:()=>null,preflight:()=>null,state:()=>state(),kind:(r,p)=>r.meta?.task_kind??p.execution_scope,defaultValidity:()=>null,retryAfterSeconds:()=>120,...deps});
try {
  {
    const nested=reasonsFromError(new Error('hard sensitive content exclusion: inputs[0].input_patch (line 3, rule fixture)'));
    assert.equal(nested[0].code,'secret_content');
    assert.equal(nested[0].field,'inputs[0].input_patch');
    const unknown=reasonsFromError(new Error('hard sensitive content exclusion: inputs[0].unknown (rule fixture)'));
    assert.equal(unknown[0].field,'inputs');
    assert.doesNotMatch(unknown[0].message,/inputs\[0\]\.unknown/);
    const sentinel=['fixture','private','diagnostic','value'].join('-');
    registerSecret(sentinel);
    const located=await compile(assignment({inputs:[{url:`https://fixture.invalid/${sentinel}`}]}));
    assert.equal(located.verdict,'reject');
    assert.equal(located.reasons[0].code,'secret_content');
    assert.equal(located.reasons[0].field,'inputs[0].url');
    assert.ok(!JSON.stringify(located.reasons).includes(sentinel));
  }
  const fullWorker='configured-worker', availableWorker='available-worker';
  const queues={by_worker:{[fullWorker]:{queued_normal:5},[availableWorker]:{queued_normal:0}},default_worker:fullWorker};
  assert.equal(bridgeRefusal(queues,5,fullWorker,'normal'),`worker ${fullWorker} queue is full (5 queued, in-flight cap 5)`);
  assert.equal(bridgeRefusal(queues,5,availableWorker,'normal'),null);
  assert.throws(()=>bridgeRefusal(queues,5,undefined,'normal'),{failure_type:'worker_unavailable'});
  assert.equal(bridgeRefusal({by_worker:{[fullWorker]:{queued_normal:5}}},5,undefined,'normal'),bridgeRefusal(queues,5,fullWorker,'normal'));
  const workers={by_worker:{first:{queued_normal:0},second:{queued_normal:0}}};
  assert.match(unnamedWorkerRefusal(workers),/first, second\. Re-file with --worker NAME\.$/);
  assert.match(unnamedWorkerRefusal({by_worker:{...workers.by_worker,second:{paused:true}}}),/workers: first\. Re-file with --worker NAME\.$/);
  assert.equal(unnamedWorkerRefusal({by_worker:{first:{}}}),null);
  assert.equal(unnamedWorkerRefusal(workers,'first'),null);
  assert.throws(()=>bridgeRefusal(workers,5),{failure_type:'worker_unavailable'});
  assert.equal(bridgeRefusal(workers,5,'first'),null);
  const chosen='configured-worker';
  const waitQueues={by_worker:{[chosen]:{queued_normal:4,free_lanes:2,state:'ready'}},median_job_minutes:3};
  assert.deepEqual(expectedWait(waitQueues,chosen),{queued:4,free_lanes:2,state:'ready',minutes_estimate:6});
  assert.equal(expectedWait({...waitQueues,dispatch:{by_worker:{[chosen]:{queued_ahead:0}}}},chosen).minutes_estimate,0);
  assert.equal(expectedWait({...waitQueues,median_job_minutes:undefined},chosen).minutes_estimate,null);
  assert.match(withExpectedWait('Filed',{...waitQueues,median_job_minutes:undefined},chosen),/Expected wait: unknown/);
  assert.match(withExpectedWait('Filed',{...waitQueues,dispatch:{by_worker:{[chosen]:{state:'paused'}}}},chosen),/Expected wait: paused/);
  const ready = { by_worker: { [chosen]: { queued_normal: 0, free_lanes: 1, state: 'ready' } } };
  assert.equal(withExpectedWait('Filed', ready, null), 'Filed\nExpected wait: 0 minutes.');
  assert.equal(withExpectedWait('Filed', { ...waitQueues, default_worker: chosen, median_job_minutes: undefined }, null), 'Filed\nExpected wait: unknown.');
  let order=await compile(assignment()); assert.equal(order.verdict,'admissible'); assert.deepEqual(order.reasons,[]); assert.equal(VERDICT_EXIT.defer,4);
  {
    const initial=Date.parse('2026-11-29T10:00:00Z');
    const deadline=new Date(initial+100).toISOString();
    for (const advance of [99,100]) {
      let time=initial;
      const preview=await compile(assignment({valid_until:deadline}),{},{
        now:()=>time,validate:async payload=>{await Promise.resolve();time+=advance;return payload;}
      });
      assert.equal(preview.verdict,advance<100?'admissible':'reject');
      if (advance===100) assert.match(preview.reasons[0].message,/valid_until has expired/);
    }
  }
  order=await compile(assignment({scope_paths:['.env']})); assert.equal(order.verdict,'reject'); assert.equal(order.reasons[0].code,'sensitive_path_hard');
  order=await compile(assignment({scope_paths:['src/aa.ts']})); assert.equal(order.verdict,'clarify'); assert.deepEqual(order.reasons[0].candidates,['src/a.ts']); assert.match(formatVerdict(order),/fix:/);
  order=await compile(assignment(),{}, {state:()=>state({paused:true,pause_reason:'owner pause'})}); assert.equal(order.verdict,'defer'); assert.equal(order.reasons[0].code,'worker_paused');
  order=await compile(assignment(),{}, {admitExecution:()=>{throw new Error('capability_not_available: run_check (missing executor)');}}); assert.equal(order.verdict,'defer'); assert.equal(order.blocking,true);
  const required={jobExecution:'none',requiredCapabilities:['identified_questions']};
  for (const [adapter, profile] of [[undefined,'batch-claim-v1'],['protocol-v0','batch-claim-v1']]) {
    order=await compile(assignment(),required,{admitExecution:(p,r)=>admitAdapterCapabilities(adapter,r.requiredCapabilities,profile)});
    assert.equal(order.verdict,'reject','an unqualified adapter requires choosing a supported route');
    assert.equal(order.reasons[0].code,'capability_unsupported');
    assert.equal(order.reasons[0].field,'required_capabilities');
    assert.match(order.reasons[0].fix,/adapter.*catalog profile/);
    assert.doesNotMatch(formatVerdict(order),/install the executor|--execution worker|Retry in/);
  }
  order=await compile(assignment(),required,{admitExecution:(p,r)=>admitAdapterCapabilities('protocol-v0',r.requiredCapabilities,'protocol-v0')});
  assert.equal(order.verdict,'admissible','the qualified profile still admits the same requirement');
  order=await compile(assignment({execution_scope:'implementation',inputs:[{github_repo:'test/fixture',base_sha:'a'.repeat(40),head_sha:'b'.repeat(40)}]}),{}, {admitExecution:()=>{throw new Error('head_sha_unsupported: implementation scope cannot check a moving head');}}); assert.equal(order.verdict,'reject'); assert.equal(order.reasons[0].code,'head_sha_unsupported');
  order=await compile(assignment({scope_paths:['.env']}),{}, {state:()=>state({paused:true})}); assert.equal(order.verdict,'reject','scope rejection outranks defer');
  order=await compile(assignment({brief:'x'.repeat(submissionLimits.brief+41)})); assert.equal(order.bytes.over_by.brief,41); assert.equal(order.bytes.after_expansion,null);
  const adapterBrief='Repository note:\n'+'n'.repeat(400)+'\n\nInspect safe.txt';
  order=await compile(assignment({brief:adapterBrief})); assert.equal(order.bytes.brief,Buffer.byteLength(adapterBrief)); assert.ok(order.bytes.instructions>=order.bytes.brief);
  order=await compile(assignment({brief:'x'.repeat(submissionLimits.brief-20),output_paths:['new.md']})); assert.equal(order.verdict,'reject'); assert.ok(order.bytes.after_expansion.brief>submissionLimits.brief); assert.ok(order.bytes.over_by.brief>0);
  {
    const structured=assignment({objective:'Inspect the fixture',stop_rule:'Stop after the findings'});
    delete structured.brief;
    const template=[
      'Objective:\nInspect the fixture',
      `Exact inputs:\ntest/fixture at ${'a'.repeat(40)}`,
      'Read allow-list:\nsafe.txt',
      'Expected output:\nfindings',
      'Stop rule:\nStop after the findings',
    ].join('\n\n');
    for(const source of [structured,{...structured,brief:''}]) {
      assert.deepEqual(Buffer.from(renderAssignment(source).brief),Buffer.from(template),'empty or absent brief must preserve the old bytes');
    }
    const literal=assignment();
    assert.equal(renderAssignment(literal),literal,'free-form assignment remains untouched');

    for(const brief of [0,123,false,null,{},['not text']]) {
      const malformed={...structured,brief};
      const reason={code:'invalid_field',field:'brief',message:'brief must be text',fix:'send brief as a string and submit again'};
      const result=await compile(malformed,{}, {admitExecution:()=>assert.fail('do not admit a malformed brief')});
      assert.equal(result.verdict,'reject');
      assert.deepEqual(result.reasons,[{...reason,acceptable:'yes_after_fix'}]);
      assert.equal(result.bytes.brief,null);
      assert.equal(result.bytes.instructions,null);
      assert.deepEqual(result.bytes.invalid_fields,['brief']);
      // Real submits render before the compiler and map that early exception into the same typed refusal.
      assert.throws(()=>renderAssignment(malformed),error=>{
        assert.deepEqual(reasonsFromError(error),[{verdict:'reject',...reason}]);
        assert.deepEqual(error.bytes,result.bytes);
        return true;
      });
    }

    const section='\n\nRequester brief:\n';
    const requesterBrief='  Preserve these words: café.\r\n\tAnd the whitespace.  \n';
    const expected=template+section+requesterBrief;
    const wire={...structured,brief:requesterBrief};
    const identity=renderAssignment(wire);
    assert.deepEqual(Buffer.from(identity.brief),Buffer.from(expected),'the requester text must stay verbatim');
    assert.deepEqual(renderAssignment(identity),identity,'a repeated render before retry comparison must not nest the template');
    assert.equal(renderAssignment({...wire,brief:template}).brief,template+section+template,'a template authored by the requester is still literal text');

    const compiled=await compile(identity);
    assert.equal(compiled.verdict,'admissible');
    assert.equal(compiled.payload.brief,expected,'the worker-visible brief survives compilation and validation');
    assert.equal(compiled.bytes.brief,Buffer.byteLength(expected));
    const narrowed=validateSubmission(renderAssignment({...wire,scope_paths:['.']}),{
      excludeSensitive:true,scanInput:()=>({...scan(),files:['safe.txt','.env']}),
    });
    assert.deepEqual(narrowed.scope_paths,['safe.txt']);
    assert.ok(narrowed.brief.startsWith(expected+'\n\nBridge scope note:'),'scope narrowing rebuilds the template without nesting it');

    const identityStore=new Store(':memory:');
    try {
      identityStore.submit(compiled.payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,identity);
      const retry=renderAssignment(JSON.parse(JSON.stringify(wire)));
      assert.equal(identityStore.submit(retry,{mode:'none'},null,'fixture-owner').duplicate,true);
      assert.throws(()=>identityStore.checkRetry(renderAssignment({...wire,brief:requesterBrief+' changed'}),{mode:'none'},null,'fixture-owner'),/request_id conflict/);

      const oldWire={...wire,request_id:'req_old_render_fixture'};
      identityStore.submit({...oldWire,brief:template},{mode:'none'},null,'fixture-owner');
      assert.throws(()=>identityStore.checkRetry(renderAssignment(oldWire),{mode:'none'},null,'fixture-owner'),/request_id conflict/,'old identity never held this prose');
    } finally { identityStore.db.close(); }

    const renderedBytes=submissionLimits.brief+1;
    const wide=renderAssignment({...wire,brief:'é'+'x'.repeat(renderedBytes-Buffer.byteLength(template+section+'é'))});
    const oversized=await compile(wide);
    assert.equal(oversized.verdict,'reject');
    assert.equal(oversized.bytes.brief,renderedBytes);
    assert.equal(oversized.bytes.over_by.brief,1);
    await assert.rejects(validateSubmissionAsync(wide),{
      message:`brief: ${renderedBytes} UTF-8 bytes exceeds ${submissionLimits.brief}; cut at least 1 bytes`,
    },'the scanner thread also sees exactly one rendered template, refused before repository I/O');
    log('structured brief: verbatim bytes, scope narrowing, retry identity and rendered size');
  }
  const requested='2026-10-30T00:00:00.000Z', sized={valid_until:'2026-10-25T00:00:00.000Z',window_ms:900000,p90_ms:300000,samples:5};
  let deadlineCalls=0; order=await compile(assignment({valid_until:requested}),{}, {defaultValidity:()=>{deadlineCalls++;return sized;}}); assert.deepEqual([order.valid_until.source,order.valid_until.value],['requester',requested]); assert.equal(deadlineCalls,0,'explicit caller deadline avoids queue history');
  let defaultCalls=0; order=await compile(assignment(),{}, {defaultValidity:()=>{defaultCalls++;return sized;}}); assert.deepEqual([order.valid_until.source,order.valid_until.value],['queue_p90',sized.valid_until]); assert.equal(defaultCalls,1,'normal default reads queue history once');
  let retryCalls=0; const spy={defaultValidity:()=>sized,retryAfterSeconds:()=>{retryCalls++;return 120;}};
  for(const a of [assignment(),assignment({scope_paths:['.env']}),assignment({scope_paths:['src/aa.ts']})]) { const before=retryCalls; const out=await compile(a,{},spy); assert.notEqual(out.verdict,'defer'); assert.equal(retryCalls,before); }
  const beforeMalformed=retryCalls; const malformedPaused=await compile(assignment({brief:123}),{}, {...spy,validate:p=>p,state:()=>state({paused:true})}); assert.equal(malformedPaused.verdict,'reject'); assert.equal(retryCalls,beforeMalformed,'an invalid paused order must not request a defer retry hint');
  order=await compile(assignment(),{priority:'background'},spy); assert.equal(order.valid_until.value,null); assert.equal(order.valid_until.source,'suppressed_background');
  order=await compile(assignment(),{}, {...spy,state:()=>state({paused:true})}); assert.equal(order.valid_until.value,null); assert.equal(order.valid_until.source,'suppressed_paused');
  order=await compile(assignment(),{}, {...spy,state:()=>state({worker_break:{since:'now'}})}); assert.equal(order.valid_until.value,null); assert.equal(order.valid_until.source,'suppressed_usage_break');
  const beforeDeferred=retryCalls; order=await compile(assignment(),{}, {...spy,state:()=>state({paused:true}),retryAfterSeconds:()=>{retryCalls++;return 120;}}); assert.equal(order.verdict,'defer'); assert.equal(retryCalls,beforeDeferred+1);
  let invalidHistoryCalls=0; order=await compile(assignment({inputs:'bad'}),{}, {...spy,defaultValidity:()=>{invalidHistoryCalls++;return sized;}}); assert.equal(order.reasons.some(r=>r.field==='inputs'&&r.code==='invalid_field'),true); assert.equal(order.normalized_scope.inputs.count,0); assert.equal(invalidHistoryCalls,0,'malformed order skips queue history');
  assert.match(formatVerdict({verdict:'reject',reasons:[],bytes:{brief:null,instructions:null,limits:{brief:10,instructions:10}}}),/brief unknown[\s\S]*instructions unknown/);
  order=await compile(assignment({valid_until:'yesterday-ish'})); assert.equal(order.verdict,'reject'); assert.equal(order.reasons[0].code,'invalid_valid_until');
  order=await compile(assignment({valid_until:'2020-01-01T00:00:00.000Z'})); assert.equal(order.verdict,'reject'); assert.equal(order.reasons[0].code,'validity_expired');
  log('compiler: admissible, clarify, reject, defer, precedence, bytes, pinned head rejection, caller deadline');

  let now=Date.parse('2026-10-20T00:00:00Z'); const iso=ms=>new Date(ms).toISOString();
  const store=new Store(path.join(home,'queue.db'),{now:()=>now,capacity:50,backgroundMaxInFlight:50}); let seq=0;
  const put=(worker='dot',kind='review',extra={},defaultDeadline=null)=>{const p=assignment({request_id:`unit_${++seq}_${Math.random().toString(36).slice(2,6)}`,...extra}); store.submit(p,{mode:'none'},'',`owner_${seq}`,false,null,'normal',{task_kind:kind},p,null,worker,null,'host',null,defaultDeadline); return p.request_id;};
  const claim=(id,worker='dot')=>store.claim(id,'fixture','local-principal',50,null,worker);
  const emptyHistory=store.defaultValidUntil('dot','review'); assert.deepEqual([emptyHistory.source,emptyHistory.samples],['insufficient_history',0]);
  for(let i=0;i<4;i++){const id=put(); now+=2*60000; claim(id);}
  const thinHistory=store.defaultValidUntil('dot','review'); assert.equal(thinHistory.valid_until,null,'fewer than minimum samples retain no default'); assert.deepEqual([thinHistory.source,thinHistory.samples,thinHistory.min_samples],['insufficient_history',4,5]);
  const fifth=put(); now+=2*60000; claim(fifth);
  const evidence=store.queueWaitEvidence('dot','review'); assert.equal(evidence.samples,5); assert.equal(evidence.waits_ms[0],2*60000);
  const sizedWindow=store.defaultValidUntil('dot','review'); assert.equal(sizedWindow.p90_ms,2*60000); assert.equal(sizedWindow.window_ms,QUEUE_WINDOW.minMs);
  assert.equal(store.defaultValidUntil('lark','review').source,'insufficient_history','worker evidence is isolated'); assert.equal(store.defaultValidUntil('dot','implementation').source,'insufficient_history','kind evidence is isolated');
  const direct=(id,priority='normal',deadline=sizedWindow.valid_until,worker='dot')=>{const p=assignment({request_id:id});store.submit(p,{mode:'none'},'',`owner_${id}`,false,null,priority,{task_kind:'review'},p,null,worker,null,'host',null,deadline);return store.get(id);};
  store.db.prepare("UPDATE operator_state SET paused_at=?,reason='preview race'").run(iso(now));
  const pauseRace=direct('store_pause_race'); assert.deepEqual([pauseRace.valid_until,pauseRace.valid_until_source],[null,null],'transaction suppresses default and provenance after pause races preview');
  const pausedExplicit='2026-10-30T00:00:00.000Z',explicitPayload=assignment({request_id:'store_pause_explicit',valid_until:pausedExplicit}); store.submit(explicitPayload,{mode:'none'},'','owner_explicit',false,null,'normal',{task_kind:'review'},explicitPayload,null,'dot',null,'host',null,sizedWindow.valid_until); assert.equal(store.get('store_pause_explicit').valid_until,pausedExplicit,'explicit deadlines survive pause');
  store.db.prepare('UPDATE operator_state SET paused_at=NULL,reason=NULL').run();
  store.db.prepare("INSERT INTO worker_breaks(since,reason,source,usage,created_at) VALUES(?,?,'owner','{}',?)").run(iso(now),'fixture',iso(now));
  const breakDefault=direct('store_break_default'); assert.deepEqual([breakDefault.valid_until,breakDefault.valid_until_source],[null,null],'transaction suppresses default and provenance during owner usage break');
  for(const priority of ['normal','background']) { const p=assignment({request_id:`store_break_explicit_${priority}`,valid_until:pausedExplicit});store.submit(p,{mode:'none'},'','owner_'+priority,false,null,priority,{task_kind:'review'},p,null,'dot',null,'host',null,sizedWindow.valid_until);assert.deepEqual([store.get(p.request_id).valid_until,store.get(p.request_id).valid_until_source],[pausedExplicit,'requester'],'an explicit deadline survives break and background guards'); }
  store.db.prepare("UPDATE worker_breaks SET until=?,end_source='owner' WHERE until IS NULL").run(iso(now));
  const backgroundDefault=direct('store_background','background'); assert.deepEqual([backgroundDefault.valid_until,backgroundDefault.valid_until_source],[null,null],'background never receives a queue default or provenance');
  const defaultId=put('dot','review',{},sizedWindow.valid_until); assert.equal(store.get(defaultId).valid_until_source,'queue_p90'); assert.equal(store.get(defaultId).valid_until,sizedWindow.valid_until); assert.equal(JSON.parse(store.get(defaultId).assignment&&store.db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(defaultId).payload).valid_until,undefined,'default deadline stays outside request identity');
  // Add a second claim epoch. The first persisted claim remains the measurement endpoint.
  const claimRow=store.db.prepare('SELECT claim_id,epoch FROM claims WHERE request_id=?').get(fifth); now+=10*60000; store.lifecycle(fifth,'claimed','system','resume',{...claimRow,worker:'dot'}); assert.equal(store.queueWaitEvidence('dot','review').waits_ms[4],2*60000);
  for(let i=0;i<5;i++){const id=put('dot','review',{valid_until:iso(now+60000)}); now+=2*60000; store.sweepExpired(); assert.equal(store.get(id).cancelled_reason,'expired'); assert.equal(store.get(id).failure_type,'expired'); assert.equal(store.get(id).failure_type_source,'bridge_observed_transition');}
  const censored=store.queueWaitEvidence('dot','review'); assert.equal(censored.expired_lower_bounds,6); assert.ok(store.defaultValidUntil('dot','review').expired_lower_bounds===6);
  const ownerExpired=put('lark','review');now+=60000;store.cancel(ownerExpired,'expired');
  assert.equal(store.queueWaitEvidence('lark','review').samples,0,'owner reason text must not fabricate a system-expiry queue sample');
  const caller=iso(now+60000), id=put('dot','review',{valid_until:caller});
  assert.equal(store.get(id).valid_until,caller);
  assert.equal(store.get(id).valid_until_source,'requester');
  const ownerEnded=put();store.cancel(ownerEnded,'owner stopped');assert.deepEqual([store.get(ownerEnded).failure_type,store.get(ownerEnded).failure_type_source],['owner_cancelled','bridge_observed_transition']);
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the earlier fixture rows above stay queued, so cancel them (this test does not use them again) before claiming newer work.
  for(const {request_id:left} of store.db.prepare("SELECT request_id FROM assignments WHERE status='queued' AND target_worker='dot'").all()) store.cancel(left,'fixture cleanup');
  const leaseEnded=put(),leaseClaim=claim(leaseEnded);store.abandon(leaseEnded,{actor:'system',reason:'lease_expired'});store.cancel(leaseEnded,'owner stopped later');assert.deepEqual([store.get(leaseEnded).failure_type,store.get(leaseEnded).failure_type_source],['owner_cancelled','bridge_observed_transition']);
  assert.deepEqual(observeTransition({leaseExpired:true}),{type:'lease_expired',source:'bridge_observed_transition'});
  const reportEnded=put(),reportClaim=claim(reportEnded);store.finish(reportEnded,reportClaim.claim_id,'blocked','reason: other, opaque vendor text','');assert.deepEqual([store.get(reportEnded).failure_type,store.get(reportEnded).failure_type_source],['worker_blocked','worker_text_inference']);
  const recovered=put(),recoveredClaim=claim(recovered);
  store.lifecycle(recovered,'check_failed','system','earlier failed check',{claim_id:recoveredClaim.claim_id,epoch:1,worker:'dot'});
  store.finish(recovered,recoveredClaim.claim_id,'completed','fixed and verified','result');
  assert.equal(store.get(recovered).failure_type,null,'an earlier check failure is not the cause of a successful result');
  assert.equal(store.get(recovered).check_failed_observed,true,'the earlier check fact remains visible after recovery');
  log('queue sizing: worker and kind, first claim, censored expiry lower bounds, immutable caller deadline');
  log('failure provenance: expiry vs owner cancel vs observed lease expiry vs worker text inference');

  // Admission estimates keep observed claim/start times separate from censored jobs.
  {
    let clock=Date.parse('2026-10-21T00:00:00Z');
    const hist=new Store(path.join(home,'admission.db'),{now:()=>clock,capacity:50});
    // These history cases keep every grant live; raise the W1 pool cap K (default 8) to the capacity they use.
    hist.setPoolCap('dot',50,1,'operator');
    const create=(worker='dot',kind='review',extra={})=>{
      const p=assignment({request_id:`admission_${++seq}`,...extra});
      hist.submit(p,{mode:'none'},'',`owner_${seq}`,false,null,'normal',{task_kind:kind},p,null,worker,null,'host');
      return p.request_id;
    };
    const claimed=(wait,work=null,worker='dot',kind='review')=>{
      const id=create(worker,kind); clock+=wait;
      const grant=hist.claim(id,'fixture','local-principal',50,null,worker);
      assert.ok(grant.claim_id);
      if(work!==null) { clock+=work; hist.recordToolActivity(id,'local-principal',worker,'read_file',{workspace:true,claimId:grant.claim_id}); }
      return {id,grant};
    };
    try {
      for(const [wait,work] of [[1000,1000],[2000,2000],[3000,3000],[4000,null]]) claimed(wait,work);
      const thin=n=>({n,p50_ms:null,p90_ms:null,insufficient_history:true});
      assert.deepEqual(hist.admissionEvidence('dot','review').claimed,thin(4));
      claimed(5000);
      const abandoned=claimed(6000);
      hist.db.prepare('INSERT INTO progress(request_id,note,created_at,worker) VALUES(?,?,?,?)')
        .run(abandoned.id,'[bridge] run resumed: epoch 1 lease expired after 90s without activity; epoch 2 continues under a new claim',iso(clock),'dot');
      const expired=create('dot','review',{valid_until:iso(clock+30000)});
      clock+=60000;
      hist.sweepExpired();
      assert.equal(hist.get(expired).cancelled_reason,'expired');
      hist.cancel(create(),'expired'); // owner reason text is not a system expiry
      // Another worker's claim and another kind are not observations here.
      const lark=create('lark'); clock+=20; hist.lifecycle(lark,'claimed','system','fixture',{claim_id:'claim_lark',epoch:1,worker:'lark'});
      // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the still-open job sits in its own profile (domain) so it stays unclaimed without blocking later claims.
      hist.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run('["w1-fixture-other"]',create()); // still-open unclaimed work is not an observation
      claimed(30,30,'dot','build');
      const summary=(n,p50_ms,p90_ms)=>({n,p50_ms,p90_ms,insufficient_history:false});
      const cut=()=>hist.admissionEvidence('dot','review');
      assert.deepEqual(cut(),{worker:'dot',kind:'review',window_days:7,min_samples:QUEUE_WINDOW.minSamples,
        claimed:summary(6,3000,6000),started:thin(3),
        censored:{expired_unclaimed:1,cancelled_unclaimed:1,claimed_not_started:0,finished_unobserved_start:0}});
      claimed(7000,1000); claimed(8000,1000);
      assert.deepEqual(cut().started,summary(5,6000,9000));
      clock+=2*3600000;
      assert.deepEqual(cut().censored,{expired_unclaimed:1,cancelled_unclaimed:1,claimed_not_started:3,finished_unobserved_start:0});
      // A job that finished without a worker note did start; only its start time is unknown.
      const quiet=claimed(1000); hist.finish(quiet.id,quiet.grant.claim_id,'completed','done','done');
      assert.equal(cut().censored.finished_unobserved_start,1);
      assert.equal(cut().censored.claimed_not_started,3);
    } finally { hist.db.close(); }
    log('admission evidence: claim vs scoped work, sparse history, separately censored work');
  }

  {
    let clock=Date.parse('2026-10-21T00:00:00Z');
    const history=new Store(':memory:',{now:()=>clock,capacity:50});
    const owner='admission-fixture-owner';
    try {
      for(const [suffix,inboxAt,workAt] of [
        ['before',1000,3000], ['only',2000,null], ['after',2000,8000],
        ['ordinary_1',null,4000], ['ordinary_2',null,5000], ['ordinary_3',null,6000],
      ]) {
        const submittedAt=clock, requestId='admission_inbox_'+suffix;
        const order=assignment({request_id:requestId});
        history.submit(order,{mode:'none'},'',owner,false,null,'normal',{task_kind:'review'},order);
        const acknowledge=()=>{
          clock=submittedAt+inboxAt;
          const {message_id}=history.tell('Fixture inbox message',null,{requestId,capability:owner});
          history.ackMessage(message_id);
          assert.ok(history.get(requestId).progress.some(event=>event.kind==='ack_message'&&event.message_id===message_id));
        };
        if(inboxAt===1000) acknowledge();
        clock=submittedAt+1500;
        const {claim_id}=history.claim(requestId,'fixture','local-principal',50);
        if(inboxAt===2000) acknowledge();
        if(workAt!==null) {
          clock=submittedAt+workAt;
          history.recordToolActivity(requestId,'local-principal','dot','read_file',{workspace:true,claimId:claim_id});
        }
        history.finish(requestId,claim_id,'completed','done','done');
      }
      const observed=history.admissionEvidence('dot','review');
      assert.deepEqual(observed.started,{n:5,p50_ms:5000,p90_ms:8000,insufficient_history:false},
        'inbox acknowledgments must not replace scoped work evidence');
      assert.equal(observed.censored.finished_unobserved_start,1,'acknowledgment alone is not an observed start');
    } finally { history.db.close(); }
    log('admission evidence: inbox acknowledgments are displayed without counting as work starts');
  }

  // Equal timestamps do not mean equal queue rank. A retry describes the existing row, not a new hypothetical one.
  {
    let at=Date.parse('2026-01-03T00:00:00Z');
    const rank=new Store(path.join(home,'admission-list-order.db'),{now:()=>at,capacity:20});
    const add=(request_id,priority='normal')=>{
      const row=assignment({request_id});
      rank.submit(row,{mode:'none'},'',request_id,false,null,priority,{task_kind:'review'},row);
    };
    try {
      add('rank_older_skipped'); at+=1000;
      add('rank_same_before'); add('rank_subject'); add('rank_same_after');
      rank.db.prepare('UPDATE assignments SET skipped_at=? WHERE request_id=?').run(iso(at),'rank_older_skipped');
      const order=rank.queuedRows().map(row=>row.request_id);
      // v3 W1.1 (target-architecture-v3.md line 104): the queue follows the chooser's FIFO service order; a skipped mark no longer sends the older row to the back.
      assert.deepEqual(order,['rank_older_skipped','rank_same_before','rank_subject','rank_same_after']);
      for(const createdBefore of [null,iso(at)]) {
        const result=rank.admissionAnswer('dot','review','normal',{excludeIds:['rank_subject'],createdBefore});
        // The skipped row keeps its FIFO place (line 104, W1-10), so it is ahead of rank_subject with rank_same_before.
        assert.deepEqual(result.ahead,{count:2,oldest_age_ms:1000});
      }
      // A new background job is the fourth grant of the H,H,H,L ring (5b49394b, v3 W1.1), so three jobs are ahead of it, not four.
      assert.equal(rank.admissionAnswer('dot','review','background').ahead.count,3);
      // The skipped row is first in FIFO order (line 104, W1-10), so no job is ahead of it.
      assert.equal(rank.admissionAnswer('dot','review','normal',{excludeIds:['rank_older_skipped']}).ahead.count,0);
    } finally {rank.db.close();}
  }

  // A queue snapshot includes outstanding work without promising that a lane is reserved.
  {
    let at=Date.parse('2026-01-03T00:00:00Z');
    const snapshot=new Store(path.join(home,'admission-answer.db'),{now:()=>at,capacity:20});
    const add=(id,priority,extra={})=>{
      const row=assignment({request_id:id,...extra});
      snapshot.submit(row,{mode:'none'},'',id,false,null,priority,{task_kind:'review'},row);
    };
    try {
      add('answer_older_bg','background'); at+=1000;
      add('answer_normal','normal'); at+=1000;
      add('answer_expired','normal',{valid_until:iso(at+100)}); at+=1000;
      const normal=snapshot.admissionAnswer('dot','review','normal');
      assert.equal(normal.start,'queued');
      assert.deepEqual(normal.ahead,{count:1,oldest_age_ms:2000});
      assert.equal(normal.worker_state,'no_live_subscription');
      assert.deepEqual(normal.latency,snapshot.admissionEvidence('dot','review'));
      assert.deepEqual(snapshot.admissionAnswer('dot','review','background').ahead,{count:2,oldest_age_ms:3000});
      assert.deepEqual(snapshot.admissionAnswer('dot','review','normal',{excludeIds:['answer_normal']}).ahead,{count:0,oldest_age_ms:null});
      // A job submitted in the same millisecond is ahead. A job the worker passed over keeps its FIFO place (v3 line 104,
      // W1-10: no aging or demotion), so it stays ahead of a new job of its class.
      add('answer_same','normal');
      assert.equal(snapshot.admissionAnswer('dot','review','normal').ahead.count,2);
      snapshot.db.prepare('UPDATE assignments SET skipped_at=? WHERE request_id=?').run(iso(at),'answer_normal');
      assert.deepEqual(snapshot.admissionAnswer('dot','review','normal').ahead,{count:2,oldest_age_ms:2000});
      assert.equal(snapshot.admissionAnswer('dot','review','background').ahead.count,3);
      // With answer_same excluded, the passed-over answer_normal is still ahead in FIFO order.
      assert.equal(snapshot.admissionAnswer('dot','review','normal',{excludeIds:['answer_x','answer_same']}).ahead.count,1);
      snapshot.setPause('fixture pause');
      assert.equal(snapshot.admissionAnswer('dot','review','normal').worker_state,'paused');
    } finally { snapshot.db.close(); }
    log('admission answer: live rows ahead, priority, pause and thin history');
  }

  // Only work the same worker could pick up belongs in the admission count.
  {
    let at=Date.parse('2026-01-03T00:00:00Z');
    const repository='test/fixture', checkout=path.join(home,'ahead-pin');
    fs.mkdirSync(checkout);
    const git=(...args)=>execFileSync('git',['-C',checkout,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],
      {encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
    git('init','-q');
    fs.writeFileSync(path.join(checkout,'safe.txt'),'exact readiness fixture');
    git('add','safe.txt'); git('-c','commit.gpgsign=false','commit','-qm','fixture source');
    const base_sha=git('rev-parse','HEAD');
    const ready=(row,worker)=>{
      const input=row.inputs[0];
      if (!['dot','muse'].includes(worker)||input.github_repo!==repository||input.base_sha!==base_sha) return false;
      return git('cat-file','-t',input.base_sha)==='commit'&&git('show',input.base_sha+':safe.txt')==='exact readiness fixture';
    };
    const store=new Store(':memory:',{now:()=>at,capacity:2,repositoryOfferReady:ready,repositoryReady:ready});
    const add=(id,worker='dot',pin=base_sha)=>{
      const row=assignment({request_id:id,inputs:[{github_repo:repository,base_sha:pin}]});
      store.submit(row,{mode:'none'},'',id,false,null,'normal',{task_kind:'review'},row,null,worker);
      at+=1000;
    };
    try {
      add('ahead_policy_blocked'); add('ahead_withdrawal_fixture'); add('ahead_other_worker','muse'); add('ahead_eligible_fixture');
      // One row requires reapproval. Do not simulate a global profile outage:
      // the real listing deliberately fails closed for all rows after one.
      store.db.prepare('INSERT INTO destination_approvals VALUES(?,?,?,?,?)')
        .run('ahead_policy_blocked','retired-fixture-revision','{}','{}',iso(at));
      store.db.prepare('INSERT INTO destination_blocks(request_id,body) VALUES(?,?)').run('ahead_policy_blocked','{}');
      store.armFacadeWithdrawal('ahead_withdrawal_fixture','fixture-withdrawal');
      const pending=store.listPending('dot',{batch:true});
      assert.ok(pending.some(row=>row.request_id==='ahead_policy_blocked'&&row.blocked));
      assert.ok(pending.some(row=>row.request_id==='ahead_eligible_fixture'&&!row.blocked));
      assert.ok(!pending.some(row=>row.request_id==='ahead_withdrawal_fixture'||row.request_id==='ahead_other_worker'));
      const admission=store.admissionAnswer('dot','review','normal');
      assert.equal(admission.start,'queued');
      assert.deepEqual(admission.ahead,{count:1,oldest_age_ms:1000});
      assert.throws(()=>add('ahead_missing_pin','dot','0'.repeat(40)), /pinned_source_unavailable/);
    } finally { store.db.close(); }
  }

  {
    let nowTrack=Date.parse('2026-01-12T00:00:00Z');
    const profile=parseWorkers({workers:{
      dot:{connections:[{issuer:'https://fixture.invalid',subject:'dot',client_id:'fixture'}]},
      muse:{connections:[{issuer:'https://fixture.invalid',subject:'muse',client_id:'fixture'}]},
    }});
    const record=new Store(path.join(home,'track-record.db'),{now:()=>nowTrack,capacity:20,workers:profile});
    function add(label,kind='review',extra={},worker='dot') {
      const id='track_'+label, row=assignment({request_id:id,...extra});
      record.submit(row,{mode:'none'},'',id,false,null,'normal',{task_kind:kind},row,null,worker);
      return id;
    }
    function finish(id,outcome='completed',message='done',duration=60000,worker='dot') {
      // This fixture replays history by moving the fake clock back; forget the trusted-time high-water so each claim is judged on its own.
      record.db.prepare("DELETE FROM bridge_state WHERE key='w1_trusted_time_high_water'").run();
      const g=record.claim(id,'fixture','local-principal',20,null,worker);
      assert.ok(g.claim_id);
      nowTrack+=duration;
      record.finish(id,g.claim_id,outcome,outcome==='blocked'?`reason: other, ${message}`:message,message,'local-principal',null,worker);
    }
    try {
      const at=nowTrack, day=86400000;
      nowTrack=at-8*day;
      finish(add('old_outcome'));
      const slow=add('old_queue_recent_finish');
      const oldCancelled=add('old_queue_recent_cancel');
      nowTrack=at-day;
      finish(slow);
      record.cancel(oldCancelled,'owner stopped');
      // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the still-queued row sits in its own profile (domain) so later rows can be claimed while it stays queued.
      record.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run('["w1-fixture-other"]',add('recent_still_queued'));
      nowTrack=at;
      const integrated=add('integrated'); finish(integrated);
      record.lifecycle(integrated,'integrated','owner','fixture applied');
      record.lifecycle(integrated,'check_passed','system','fixture');
      const applied=add('applied'); finish(applied);
      record.decide(applied,'applied');
      const accepted=add('accepted'); finish(accepted,'completed','done',120000);
      record.decide(accepted,'accepted','findings useful but not applied');
      const passed=add('passed'); finish(passed,'completed','done',180000);
      record.decide(passed,'accepted');
      record.lifecycle(passed,'check_failed','system','fixture');
      record.lifecycle(passed,'check_passed','system','fixture');
      const failed=add('failed'); finish(failed);
      record.lifecycle(failed,'check_failed','system','fixture');
      const inferred=add('inferred'); finish(inferred,'blocked','Guardian denied this operation');
      assert.equal(record.get(inferred).failure_type_source,'worker_text_inference');
      const refused=add('refused'); finish(refused,'refused_by_provider','  Provider declined.\n');
      add('expired','review',{valid_until:iso(nowTrack+1000)});
      nowTrack+=2000;
      record.sweepExpired();
      const cancelled=add('cancelled'); record.cancel(cancelled,'owner stopped');
      const stale=add('stale');
      record.lifecycle(stale,'check_passed','system','earlier epoch',{claim_id:'claim-from-earlier-epoch'});
      record.lifecycle(stale,'check_failed','system','earlier epoch',{claim_id:'claim-from-earlier-epoch'});
      finish(stale);
      finish(add('plain'));
      finish(add('another_kind','build'));
      const otherWorker=add('another_worker','review',{},'muse');
      finish(otherWorker,'completed','done',900000,'muse');
      record.decide(otherWorker,'accepted');
      assert.equal(record.trackRecord('muse','review').accepted,1);
      // Same rule as recent_still_queued (v3 line 104): this row stays queued in its own profile so later rows can be claimed.
      record.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run('["w1-fixture-other"]',add('still_queued'));
      // Each finish above recorded a typed result that the bridge did not verify, so none counts as tested.
      const typed=record.trackRecord('dot','review');
      assert.equal(typed.check_passed,0);
      assert.equal(typed.outcomes.check_passed??0,0);
      assert.equal(typed.outcomes.checks_failed??0,0);
      // Remove only the typed-result rows, as a store from before them holds, so the legacy rule stays under test.
      record.db.exec(`DELETE FROM delegated_result_receipts WHERE request_id LIKE 'track!_%' ESCAPE '!';
        DELETE FROM delegated_result_obligations WHERE request_id LIKE 'track!_%' ESCAPE '!';
        DELETE FROM delegated_results WHERE request_id LIKE 'track!_%' ESCAPE '!';`);
      const got=record.trackRecord('dot','review');
      console.log('track record observation',JSON.stringify(got));
      assert.equal(got.accepted,2);
      assert.equal(got.check_passed,2);
      assert.deepEqual(got.claim_to_report,{source:'final_claim_to_report',n:10,min_samples:5,p50_ms:60000});
      assert.deepEqual(record.trackRecord('dot','build').claim_to_report,{source:'final_claim_to_report',n:1,min_samples:5,p50_ms:null});
      assert.deepEqual(got,{worker:'dot',kind:'review',window_days:7,n:13,accepted:2,accepted_by_actor_kind:{person:2,agent:0,policy:0,unknown:0},decisions_by_actor_kind:{person:{accepted:2,applied:1},agent:{},policy:{},unknown:{}},check_passed:2,claim_to_report:got.claim_to_report,session_length:{source:'bridge_observed_acquisition_runs',n:0,min_samples:5,window_days:7,p50_ms:null},unable_to_run_reasons:{expired:1,guardian_denied:1},outcomes:{
        landed:2,check_passed:1,checks_failed:1,refused_by_provider:1,
        unable_to_run:2,owner_cancelled:2,finished_unchecked:4,
      }});
      const admitted=record.admissionAnswer('dot','review','normal');
      assert.deepEqual(admitted.track_record,got);
      assert.deepEqual(admitted.claim_to_report,got.claim_to_report);
      const breakAt=nowTrack, until=iso(breakAt+60000);
      const marked=record.setBreak('Operator observed a reset',null,until);
      assert.deepEqual(record.breakForecast(marked.id),{until,until_source:'owner_reported'});
      assert.equal(record.activeBreak().until,null);
      assert.throws(()=>record.setBreak('Old reset',null,iso(breakAt-1)),/until must be in the future/);
      assert.equal(record.breakForecast(marked.id).until,until);
      nowTrack+=60000;
      assert.equal(record.admissionAnswer('dot','review','normal').worker_state,'break');
      assert.deepEqual(record.breakForecast(marked.id),{until:null,until_source:null});
      record.recordWorkerCall('local-principal','list_pending');
      assert.equal(record.activeBreak(),null);
      assert.equal(record.breaks().at(-1).end_source,'tool_call');
      assert.equal(record.breaks().at(-1).until,iso(nowTrack));
      const next=record.setBreak('Reset unknown');
      assert.deepEqual(record.breakForecast(next.id),{until:null,until_source:null});
      record.clearBreak();


      // Seed the durable legacy shapes before any terminal events exist.
      // The event journal is append-only; never erase a real completion to fake one.
      // A real pre-W2 row has no W2 return binding, so the W2 journal skips it (a65d86e4, recordW2Lifecycle returns early);
      // add() runs today's submit, which binds every row. Remove the binding so these rows look like real legacy rows. The
      // no-delete guard is lifted for that one statement only and put back as it was.
      const unbind=id=>{
        const guard=record.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='w2_return_binding_no_direct_delete'").get().sql;
        record.db.exec('DROP TRIGGER w2_return_binding_no_direct_delete');
        try { record.db.prepare('DELETE FROM w2_return_binding WHERE request_id=?').run(id); } finally { record.db.exec(guard); }
      };
      const legacyStatus=(id,status)=>{
        unbind(id);
        record.db.prepare('UPDATE assignments SET status=?, cancelled_at=NULL WHERE request_id=?').run(status,id);
      };
      const legacyFinish=id=>legacyStatus(id,'finished');
      const legacyCancel=id=>legacyStatus(id,'cancelled');
      const measure=()=>record.trackRecord('dot','review');
      const present=n=>assert.equal(measure().n,got.n+n);
      const latest=nowTrack, cutoff=latest-7*day;
      nowTrack=cutoff-2;
      const completed=add('fixture_legacy_completed');legacyFinish(completed);
      const wrongEvent=add('fixture_legacy_wrong_event');legacyCancel(wrongEvent);
      const durable=add('fixture_durable_outcome');finish(durable,'completed','done',0);
      const older=add('fixture_legacy_older');legacyFinish(older);
      record.lifecycle(completed,'completed','system','older outcome');
      nowTrack=cutoff;
      const exact=add('fixture_legacy_exact_boundary');legacyFinish(exact);
      nowTrack=latest;
      present(1); // exact boundary uses assignment time; one just outside does not
      record.lifecycle(wrongEvent,'completed','system','unrelated event for cancelled fixture');
      // durable is a W2-bound row, so its journal entry joins a transaction, as Store.lifecycle's callers must provide.
      record.inTransaction(()=>record.lifecycle(durable,'completed','system','later lifecycle than durable report'));
      present(1); // an unrelated or lower-precedence timestamp cannot admit an outcome
      record.lifecycle(completed,'completed','system','most recent outcome');
      record.lifecycle(wrongEvent,'cancelled','system','matching cancellation event');
      present(3); // two more outcomes enter regardless of legacy classification
      const beforeRefusals=record.trackRecord('muse','review').outcomes.refused_by_provider;
      const recordedSafetyBlocks=[
        "BLOCKED: The claimed assignment content did not pass this runtime's safety check, so this worker cannot act on it.\n",
        "BLOCKED: The claim tool result for this assignment did not pass a prompt-injection safety check. No action was taken.\n",
      ];
      for(const [index,text] of recordedSafetyBlocks.entries()) {
        const id=add('runtime_safety_'+index,'review',{},'muse');finish(id,'blocked',text,0,'muse');
        assert.equal(record.get(id).report.outcome,'refused_by_provider');
        assert.equal(record.get(id).report.result,text,'runtime refusal report is preserved verbatim');
      }
      const ordinary=add('ordinary_block','review',{},'muse');finish(ordinary,'blocked','The checkout is unavailable.',0,'muse');
      assert.equal(record.get(ordinary).report.outcome,'blocked','ordinary inability is not a provider refusal');
      assert.equal(record.trackRecord('muse','review').outcomes.refused_by_provider,beforeRefusals+2);
      for(const worker of ['dot','muse']) {
        for(let i=0;i<5;i++) {
          const acquisition=`session_${worker}_${i}`;
          for(let part=0;part<2;part++) {
            const id=add(`session_${worker}_${i}_${part}`,'review',{},worker);
            const grant=record.claim(id,'fixture','local-principal',20,null,worker,acquisition);
            nowTrack+=(worker==='dot'?60000:120000);
            record.finish(id,grant.claim_id,'completed','done','done','local-principal',null,worker);
          }
        }
        const unfinished=add(`session_${worker}_active`,'review',{},worker);
        record.claim(unfinished,'fixture','local-principal',20,null,worker,`session_${worker}_active`);
        assert.deepEqual(record.sessionLength(worker),{source:'bridge_observed_acquisition_runs',n:5,min_samples:5,window_days:7,p50_ms:worker==='dot'?120000:240000});
      }
      assert.deepEqual(record.sessionLength('no-history'),{source:'bridge_observed_acquisition_runs',n:0,min_samples:5,window_days:7,p50_ms:null});
      const windowEnd=nowTrack;
      const sessionPart=(label,run,shouldReport=true)=>{
        const id=add(label), grant=record.claim(id,'fixture','local-principal',20,null,'dot',run);
        if(shouldReport) {
          nowTrack+=1000;
          record.finish(id,grant.claim_id,'completed','done','done','local-principal',null,'dot');
        }
      };
      nowTrack=windowEnd-8*day;
      sessionPart('outside_window','old_finished');
      sessionPart('crossing_first','crossing');
      sessionPart('old_without_report','incomplete',false);
      nowTrack=windowEnd;
      sessionPart('crossing_last','crossing');
      sessionPart('recent_after_missing','incomplete');
      assert.deepEqual(record.sessionLength('dot'),{source:'bridge_observed_acquisition_runs',n:6,min_samples:5,window_days:7,p50_ms:120000},
        'one run finishes inside the window; an old incomplete claim still disqualifies its run');
    } finally { record.db.close(); }
    log('worker track record: distinct terminal outcomes; accepted alone is not landed; an earlier claim\'s check does not count');
  }

  // Construct an honest v44 fixture by removing only the additive v45 column, then upgrade twice.
  dropEmptyPost54FixtureState(store.db);
  assert.deepEqual(store.db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('worker_sessions','worker_runs','worker_run_limits')").all(),[]);
  store.db.exec('DROP INDEX IF EXISTS assignments_worker_status; ALTER TABLE assignments DROP COLUMN valid_until_source; PRAGMA user_version=44;'); store.db.close();
  const upgraded=new Store(path.join(home,'queue.db'),{now:()=>now,capacity:50,backgroundMaxInFlight:50});
  assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version,92); upgraded.migrate(); assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version,92);
  assert.equal(upgraded.db.prepare("SELECT name FROM pragma_table_info('assignments') WHERE name='valid_until_source'").get().name,'valid_until_source');
  assert.ok(upgraded.db.prepare('SELECT request_id,valid_until FROM assignments LIMIT 1').get());
  assert.equal(upgraded.db.prepare('SELECT valid_until_source FROM assignments WHERE valid_until IS NOT NULL LIMIT 1').get().valid_until_source,null,'historical deadline provenance remains NULL');
  upgraded.db.close(); log('migration: baseline v44 upgrade, idempotence, old-column read compatibility');
{
  // A secret refusal names where it is: the changed file, line and rule for the pinned change; the field otherwise.
  const [patch]=reasonsFromError(new Error('hard sensitive patch content exclusion: src/a.ts (removed line 11, rule password_url)'));
  assert.equal(patch.code,'secret_content'); assert.equal(patch.field,'inputs');
  assert.equal(patch.message,'the change to src/a.ts holds what looks like a secret value (removed line 11, rule password_url)');
  assert.match(patch.fix,/if it is made up, write it so that it says so/);
  const [brief]=reasonsFromError(new Error('hard sensitive content exclusion: expected_output (line 2, rule token_format)'));
  assert.equal(brief.field,'expected_output'); assert.match(brief.message,/^expected_output holds .* \(line 2, rule token_format\)$/);
  assert.equal(reasonsFromError(new Error('hard sensitive content exclusion: inputs[0].input_patch (line 3, rule password_url)'))[0].field,'inputs[0].input_patch');
  const [bare]=reasonsFromError(new Error('hard sensitive content exclusion'));
  assert.equal(bare.field,'brief'); assert.match(bare.fix,/^if it is real, take it out and refer to it by name; if it is made up,/);
  log('secret_content refusals name the file or field, line and rule');
}
} finally { fs.rmSync(home,{recursive:true,force:true}); }
console.log('work-order-test: PASS');
