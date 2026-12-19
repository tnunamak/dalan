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
} finally { fs.rmSync(root,{recursive:true,force:true}); }

// A detached clarification ask while off: typed refusal, nothing elicited, held,
// woken, manufactured as remoteChild, or reusing the child task node.
let touched=0;
const spy=async()=>{touched++;throw new Error('detached refusal must not touch the parent');};
const refused=await handleDetachedQuestion({workId:'job-1',questionId:'Q',purpose:'clarification',
  elicit:spy,say:spy,call:spy});
assert.equal(touched,0,'no elicitation, message wake or bridge call');
assert.deepEqual({...refused},{state:'refused',code:DETACHED_QUESTION_ROUTE_UNAVAILABLE,reason:'route_disabled',
  message:refused.message,setting:'detached_question_route',enabled:false,work_id:'job-1',question_id:'Q',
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
assert.equal(notBuilt.wake,'none');assert.equal(notBuilt.remote_child,false);assert.equal(notBuilt.reused_task_node,false);
// A legacy (non-native) job is refused typed too.
assert.equal(detachedQuestionRefusal({nativeJob:false}).reason,'legacy_job');

// Human-only purposes never elicit to the parent agent, detached or not, even
// with the setting on and admission shown.
for(const purpose of ['human_decision','authentication','tool_permission','anything_else']) {
  const human=await handleDetachedQuestion({workId:'job-1',questionId:'H',purpose,
    setting:true,t3ExternalAdmission:true,elicit:spy,say:spy,call:spy});
  assert.equal(human.code,'human_only_purpose',purpose);
  assert.equal(human.expected_respondent,'human_owner',purpose);
  assert.equal(human.elicited,false,purpose);
}
assert.equal(touched,0,'human-only questions never touch the parent agent');

console.log('PASS detached question route off: typed refusals, owner setting cannot turn on without T3 external admission, human-only never elicits');
