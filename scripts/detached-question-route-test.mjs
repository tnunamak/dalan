import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DETACHED_QUESTION_ROUTE_SETTING, DETACHED_QUESTION_ROUTE_UNAVAILABLE,
  resolveDetachedQuestionRoute, checkDetachedQuestionRouteSetting, detachedQuestionRefusal }
  from '../src/detached-question-route.mjs';
import { detachedQuestionRouteSetting } from '../src/limits.mjs';
import { handleDetachedQuestion } from '../integrations/t3/questions.mjs';

// The owner setting exists, defaults off, and refuses to turn on while the
// bridge cannot show T3 external admission, with a typed reason.
assert.equal(DETACHED_QUESTION_ROUTE_SETTING,'detached_question_route');
assert.deepEqual(resolveDetachedQuestionRoute(),{setting:'detached_question_route',enabled:false,state:'off',reason:'route_disabled'});
assert.equal(resolveDetachedQuestionRoute({setting:false}).enabled,false);
assert.equal(checkDetachedQuestionRouteSetting(false).state,'off');
assert.throws(()=>checkDetachedQuestionRouteSetting(true),
  error=>error.code===DETACHED_QUESTION_ROUTE_UNAVAILABLE&&error.reason==='t3_external_admission_unavailable');
assert.throws(()=>resolveDetachedQuestionRoute({setting:true,t3ExternalAdmission:'yes'}),
  error=>error.code===DETACHED_QUESTION_ROUTE_UNAVAILABLE,'only a literal showing of admission counts');
assert.throws(()=>resolveDetachedQuestionRoute({setting:'on'}),
  error=>error.code==='detached_question_route_invalid'&&error.reason==='invalid_setting');
assert.equal(resolveDetachedQuestionRoute({setting:true,t3ExternalAdmission:true}).enabled,true,
  'the setting seam opens only when admission is shown');
assert.equal(checkDetachedQuestionRouteSetting(true,{t3ExternalAdmission:true}).enabled,true,
  'check with admission shown opens');
// Options must never override the value being checked.
assert.throws(()=>checkDetachedQuestionRouteSetting(true,{setting:false}),
  error=>error.code===DETACHED_QUESTION_ROUTE_UNAVAILABLE&&error.reason==='t3_external_admission_unavailable',
  'options.setting cannot defeat the turn-on refusal');
assert.equal(checkDetachedQuestionRouteSetting(false,{setting:true}).state,'off',
  'options.setting cannot turn a checked-off value on');

// The owner setting is read from the owner limits policy; absent file or key is off.
const root=fs.mkdtempSync(path.join(os.homedir(),'.tmp','detached-question-'));
try {
  const file=path.join(root,'limits.json');
  assert.equal(detachedQuestionRouteSetting(file).enabled,false,'no policy file means off');
  const write=value=>{fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});fs.chmodSync(file,0o600);};
  write({});assert.equal(detachedQuestionRouteSetting(file).enabled,false,'absent key means off');
  write({detached_question_route:false});assert.equal(detachedQuestionRouteSetting(file).state,'off');
  write({detached_question_route:true});
  assert.throws(()=>detachedQuestionRouteSetting(file),
    error=>error.code===DETACHED_QUESTION_ROUTE_UNAVAILABLE&&error.reason==='t3_external_admission_unavailable',
    'the owner cannot turn it on without shown T3 external admission');
  write({detached_question_route:'yes'});
  assert.throws(()=>detachedQuestionRouteSetting(file),error=>error.code==='detached_question_route_invalid');
  write({});
  assert.equal(detachedQuestionRouteSetting(file,undefined,{setting:true,t3ExternalAdmission:true}).enabled,false,
    'absent owner value stays off even with override options');
} finally { fs.rmSync(root,{recursive:true,force:true}); }

// A detached clarification ask while off: typed refusal, nothing elicited, held,
// woken, manufactured as remoteChild, or reusing the child task node.
let touched=0;
const spy=async()=>{touched++;throw new Error('detached refusal must not touch the parent');};
const refused=await handleDetachedQuestion({workId:'job-1',questionId:'Q',purpose:'clarification',
  elicit:spy,say:spy,call:spy});
assert.equal(touched,0,'no elicitation, message wake or bridge call');
assert.deepEqual({...refused},{state:'refused',code:DETACHED_QUESTION_ROUTE_UNAVAILABLE,reason:'route_disabled',
  message:refused.message,next_step:refused.next_step,setting:'detached_question_route',enabled:false,route_state:'off',work_id:'job-1',question_id:'Q',
  purpose:'clarification',expected_respondent:'parent_agent',held:false,wake:'none',elicited:false,
  remote_child:false,question_node:null,reused_task_node:false});
assert.match(refused.message,/detached question route is off/);

// Setting on without shown admission refuses the ask typed, not silently held.
const noAdmission=await handleDetachedQuestion({workId:'job-1',questionId:'Q',setting:true,elicit:spy,say:spy,call:spy});
assert.equal(noAdmission.code,DETACHED_QUESTION_ROUTE_UNAVAILABLE);
assert.equal(noAdmission.reason,'t3_external_admission_unavailable');
assert.equal(noAdmission.held,false);
// Even with admission shown, delivery is not built in this revision: still a
// typed refusal, never a legacy wake or a reused task node.
const notBuilt=detachedQuestionRefusal({setting:true,t3ExternalAdmission:true});
assert.equal(notBuilt.reason,'detached_delivery_not_built');
assert.equal(notBuilt.enabled,true,'refusal carries the resolved enabled state');
assert.equal(notBuilt.route_state,'on');
assert.match(notBuilt.next_step,/foreground|inbox/);
assert.equal(notBuilt.wake,'none');assert.equal(notBuilt.remote_child,false);assert.equal(notBuilt.reused_task_node,false);
// A legacy (non-native) job is refused typed too, with a next step.
const legacy=detachedQuestionRefusal({nativeJob:false});
assert.equal(legacy.reason,'legacy_job');assert.match(legacy.next_step,/native protocol job|foreground/);
// Invalid setting through the handler: typed, bare message, next step.
const invalid=await handleDetachedQuestion({workId:'job-1',questionId:'Q',setting:'yes',elicit:spy,say:spy,call:spy});
assert.equal(invalid.code,'detached_question_route_invalid');assert.equal(invalid.reason,'invalid_setting');
assert.doesNotMatch(invalid.message,/detached_question_route_invalid:/,'no duplicated code prefix');
assert.match(invalid.next_step,/foreground|inbox/);assert.equal(invalid.held,false);
// No-admission refusal also carries a next step and no duplicated prefix.
assert.match(noAdmission.next_step,/foreground|inbox/);
assert.doesNotMatch(noAdmission.message,/detached_question_route_unavailable:/);

// Human-only purposes never elicit to the parent agent, detached or not, even
// with the setting on and admission shown.
for(const purpose of ['human_decision','authentication','tool_permission','anything_else']) {
  const human=await handleDetachedQuestion({workId:'job-1',questionId:'H',purpose,
    setting:true,t3ExternalAdmission:true,elicit:spy,say:spy,call:spy});
  assert.equal(human.code,'human_only_purpose',purpose);
  assert.equal(human.expected_respondent,'human_owner',purpose);
  assert.equal(human.elicited,false,purpose);
  assert.equal(human.enabled,true,purpose);assert.equal(human.route_state,'on',purpose);
  assert.match(human.next_step,/human owner|foreground/,purpose);
}
assert.equal(touched,0,'human-only questions never touch the parent agent');

// Integration through the real server route: an idle requester is not a
// detached session, so idle/waiting/human T3 and owner-digest asks all park
// normally (no typed refusal), a human-only ask raises the owner alert, and
// startup rejects an invalid detached_question_route setting.
{
  const { DotBridgeAdapter } = await import('./conformance/adapter-dot-bridge.mjs');
  const adapter=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'questions-v1'}});
  try {
    await adapter.init(); await adapter.reset();
    const submit=async(name,consumer,waiting=false)=>{
      const id=adapter.requestId(name),cap=adapter.ownerToken(name);
      const assignment={schema_version:1,request_id:id,brief:`detached question fixture ${name}`,inputs:[],expected_output:'one answer',execution_scope:'read-only'};
      const sent=await adapter.admin('POST','/submit',{consumer,assignment,delivery:'none',owner_token:cap,caller_waiting:waiting});
      assert.ok(sent.value,JSON.stringify(sent));
      const grant=(await adapter.mcp('W1','claim',{request_id:id,claimant:'W1',acquisition_id:`acq-${name}`,lease_ms:60000})).value;
      assert.ok(grant?.claim_id,JSON.stringify(grant));
      return {id,cap,grant};
    };
    // An idle requester is not evidence of a detached session. No submitted job
    // or session schema on this pin declares the future detached ask mode.
    for(const [name,consumer,waiting,purpose] of [
      ['idle_t3','t3:thread-idle1234',false,'clarification'],
      ['waiting_t3','t3:thread-wait1234',true,'clarification'],
      ['human_t3','t3:thread-human1234',false,'human_decision'],
      ['foreground_owner','owner-digest',false,'clarification'],
    ]) {
      const job=await submit(name,consumer,waiting);
      const asked=await adapter.mcp('W1','ask_question',{request_id:job.id,claim_id:job.grant.claim_id,
        question_id:'Q',text:'Which fixture option?',purpose});
      assert.notEqual(asked.value?.code,DETACHED_QUESTION_ROUTE_UNAVAILABLE,JSON.stringify(asked));
      assert.equal(asked.value?.question_id,'Q',JSON.stringify(asked));
      assert.equal(adapter.q1('SELECT purpose FROM job_questions WHERE request_id=?',job.id).purpose,purpose);
      assert.equal(adapter.q1('SELECT count(*) n FROM question_parks WHERE request_id=?',job.id).n,1);
      if(purpose!=='clarification') {
        // The server's log() writes only to the request log file under the
        // adapter home (stateDir/requests.jsonl), never to child stdout, so
        // poll that file for the owner-alert entry naming this job. Fails if
        // the alert is not written within the deadline.
        const logFiles=['dot-bridge','dalan'].map(app=>
          path.join(adapter.home,'.local/state',app,'requests.jsonl'));
        const readAlert=()=>{
          for(const file of logFiles) {
            let text=''; try { text=fs.readFileSync(file,'utf8'); } catch { continue; }
            for(const line of text.split('\n').filter(Boolean)) {
              let entry; try { entry=JSON.parse(line); } catch { continue; }
              if(entry.kind==='alert'&&entry.title==='Dalan question for you'&&
                 String(entry.message??'').includes(job.id)) return entry;
            }
          }
          return null;
        };
        let alert=null;
        for(let i=0;i<100&&!alert;i++) {
          alert=readAlert();
          if(!alert) await new Promise(resolve=>setTimeout(resolve,100));
        }
        assert.ok(alert,'server writes the human-only owner alert to requests.jsonl under the adapter home');
      }
    }
    // Startup rejects an invalid setting typed, like t3ReadToolsOff.
    const limitsFile=path.join(adapter.home,'.config/dot-bridge/limits.json');
    const limits=JSON.parse(fs.readFileSync(limitsFile,'utf8'));
    await adapter.killServer();
    fs.writeFileSync(limitsFile,JSON.stringify({...limits,detached_question_route:'yes'}),{mode:0o600});
    await assert.rejects(()=>adapter.startServer(),/detached_question_route_invalid/,'startup rejects invalid detached_question_route');
    fs.writeFileSync(limitsFile,JSON.stringify({...limits,detached_question_route:true}),{mode:0o600});
    await assert.rejects(()=>adapter.startServer(),/detached_question_route_unavailable/,'startup refuses turn-on without shown admission');
    fs.writeFileSync(limitsFile,JSON.stringify(limits),{mode:0o600});
    await adapter.startServer();
  } finally { await adapter.close(); }
}

console.log('PASS detached question route off: typed policy refusals, normal questions still park, and owner setting stays closed without T3 external admission');
