// OFF state of the detached T3 clarification question route (design section 0).
// The route is off by default and cannot turn on in this revision: T3 external
// admission is not shipped upstream, so the bridge cannot show it. A detached
// clarification ask therefore gets a typed refusal the requester can read. It is
// never silently held, never routed through the legacy message wake, never turned
// into a remoteChild, and the running child task node is never reused as the
// question node. Human-only purposes never elicit to the parent agent. The
// foreground ACP question path is untouched by this module.
// Left for the T3 upstream step (not built here): the binding tuple (section 1),
// states/messages/delivery (sections 2-3), restart recovery (section 4), the new
// upstream receipts (section 5), and the remaining refusal matrix beyond the OFF
// state (section 6). Narrower choice where the design leaves one open: only the
// literal boolean true counts as the bridge showing T3 external admission; an
// absent or non-boolean showing is treated as not shown.
export const DETACHED_QUESTION_ROUTE_SETTING='detached_question_route';
export const DETACHED_QUESTION_ROUTE_UNAVAILABLE='detached_question_route_unavailable';

const refuse=(code,message,details={})=>Object.assign(new Error(`${code}: ${message}`),{code,...details});

// Resolve the owner setting. Absent or false is off. Turning it on is refused
// with a typed reason while the bridge cannot show T3 external admission; a
// non-boolean value is refused as invalid rather than guessed at.
export function resolveDetachedQuestionRoute({setting=undefined,t3ExternalAdmission=undefined}={}) {
  if(setting!==undefined&&typeof setting!=='boolean')
    throw refuse('detached_question_route_invalid','detached_question_route must be true or false',
      {setting:DETACHED_QUESTION_ROUTE_SETTING,reason:'invalid_setting'});
  if(setting!==true)
    return Object.freeze({setting:DETACHED_QUESTION_ROUTE_SETTING,enabled:false,state:'off',reason:'route_disabled'});
  if(t3ExternalAdmission!==true)
    throw refuse(DETACHED_QUESTION_ROUTE_UNAVAILABLE,
      'detached_question_route cannot turn on until the bridge can show T3 external admission',
      {setting:DETACHED_QUESTION_ROUTE_SETTING,reason:'t3_external_admission_unavailable'});
  return Object.freeze({setting:DETACHED_QUESTION_ROUTE_SETTING,enabled:true,state:'on',reason:null});
}

// Checking a proposed owner setting value: turning off always succeeds, turning
// on succeeds only when T3 external admission is shown (see above).
export const checkDetachedQuestionRouteSetting=(value,options={})=>
  resolveDetachedQuestionRoute({setting:value,...options});

const refusal=({code,reason,purpose,workId,questionId,message})=>Object.freeze({
  state:'refused',code,reason,message,
  setting:DETACHED_QUESTION_ROUTE_SETTING,enabled:false,
  work_id:workId??null,question_id:questionId??null,purpose,
  expected_respondent:purpose==='clarification'?'parent_agent':'human_owner',
  held:false,wake:'none',elicited:false,remote_child:false,
  question_node:null,reused_task_node:false,
});

// Decide a detached ask (no held foreground turn). This only ever refuses in
// this revision: it elicits nothing, wakes nobody, creates no node and mutates
// no state, whatever the setting says. Delivery is the T3 upstream step.
export function detachedQuestionRefusal({purpose='clarification',setting=undefined,
    t3ExternalAdmission=undefined,nativeJob=undefined,workId=undefined,questionId=undefined}={}) {
  const who={purpose,workId,questionId};
  if(purpose!=='clarification')
    return refusal({...who,code:'human_only_purpose',reason:'human_only_purpose',
      message:'This question requires the human owner; it cannot be answered by the parent agent.'});
  if(nativeJob===false)
    return refusal({...who,code:DETACHED_QUESTION_ROUTE_UNAVAILABLE,reason:'legacy_job',
      message:'A detached clarification needs a native protocol job; this job cannot use the detached question route.'});
  let route;
  try { route=resolveDetachedQuestionRoute({setting,t3ExternalAdmission}); }
  catch(error) {
    return refusal({...who,code:error.code??DETACHED_QUESTION_ROUTE_UNAVAILABLE,
      reason:error.reason??'t3_external_admission_unavailable',message:error.message});
  }
  if(!route.enabled)
    return refusal({...who,code:DETACHED_QUESTION_ROUTE_UNAVAILABLE,reason:'route_disabled',
      message:'The detached question route is off; ask in the foreground session or wait for the answer in the inbox.'});
  return refusal({...who,code:DETACHED_QUESTION_ROUTE_UNAVAILABLE,reason:'detached_delivery_not_built',
    message:'Detached question delivery is not built in this revision; it waits on T3 external admission upstream.'});
}
