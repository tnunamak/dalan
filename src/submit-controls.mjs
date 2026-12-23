// The request wire accepts controls, not coercions. These checks add no
// permission; the bridge still decides routing, scope and authority.
import { EXECUTIONS } from './execution.mjs';
import { PUBLICATION_INTENTS } from './delegated-frozen-requirements.mjs';
import { STATED_MINUTES_SHAPE, validStatedMinutes } from './stated-minutes.mjs';

export const INVALID_SUBMIT_CONTROLS='invalid_submit_controls';
export const SUBMIT_SCOPES=Object.freeze(['read-only','implementation']);
export const SUBMIT_PRIORITIES=Object.freeze(['normal','background']);
export const SUBMIT_EXECUTIONS=EXECUTIONS;
export const SUBMIT_PUBLICATIONS=PUBLICATION_INTENTS;
const booleanFields=['review','caller_waiting','consumer_waits','allow_main','exclude_sensitive',
  'queue_anyway','refuse_defer','dry_run','continuing_worker_selection','overlap'];
const positiveFields=['max_queued','defer_queued'];
const oneOf=(value,allowed)=>allowed.includes(value);
const optional=(o,k,predicate,message)=>{
  if(o?.[k]!==undefined&&!predicate(o[k]))throw invalid(k,message);
};
function invalid(field, message) {
  return Object.assign(new Error(`${field}: ${message}`),{code:INVALID_SUBMIT_CONTROLS,local_code:INVALID_SUBMIT_CONTROLS,
    verdict:'reject',reasons:[{code:INVALID_SUBMIT_CONTROLS,field,message,fix:'correct or omit the named submission control'}]});
}
export function validateSubmitControls(body,{preview=false,route='ordinary',legacyPolicyReplay=false,checkWaiting=true}={}) {
  for(const field of booleanFields) optional(body,field,v=>typeof v==='boolean','must be a boolean');
  for(const field of positiveFields) optional(body,field,v=>Number.isSafeInteger(v)&&v>0,'must be a positive integer');
  optional(body,'background',v=>v===true||(legacyPolicyReplay&&route==='policy'&&v===false),'must be true or omitted');
  optional(body,'consumer',v=>typeof v==='string','must be a string');
  optional(body,'minutes',validStatedMinutes,STATED_MINUTES_SHAPE);
  optional(body,'execution',v=>oneOf(v,EXECUTIONS),'must be none, worker or host');
  const assignment=body?.assignment;
  for(const [field,allowed] of [['execution_scope',SUBMIT_SCOPES],['publication',PUBLICATION_INTENTS]]) {
    if(assignment?.[field]!==undefined&&!oneOf(assignment[field],allowed))
      throw invalid(`assignment.${field}`,`must be one of ${allowed.join(', ')}`);
  }
  if(body.dry_run!==undefined&&body.dry_run!==preview) throw invalid('dry_run','must agree with the preview or submit operation');
  if(preview&&body.queue_anyway===true) throw invalid('queue_anyway','--dry-run stores nothing; it cannot be combined with --queue-anyway');
  if(preview&&route==='held') throw invalid('after','cannot preview a held follow-up');
  if(route==='policy') {
    for(const field of ['queue_anyway','refuse_defer','consumer_waits']) {
      if(body[field]===true) throw invalid(field,'is not supported by policy-routed submission');
    }
  }
  if(checkWaiting) validateSubmitWaiting(body);
}
export function validateSubmitWaiting(body,{exactReplay=false}={}) {
  if(!exactReplay&&body.background===true&&body.caller_waiting===true)
    throw invalid('caller_waiting','--caller-waiting cannot be combined with --background');
}
export function validateMcpSubmitControls(args,{preview=args.dry_run===true}={}) {
  optional(args,'priority_class',v=>oneOf(v,SUBMIT_PRIORITIES),'must be normal or background');
  validateSubmitControls({assignment:args.assignment,execution:args.execution,consumer:args.consumer,
    dry_run:args.dry_run,queue_anyway:args.queue_anyway,refuse_defer:args.refuse_defer,minutes:args.minutes,
    ...(args.priority_class==='background'?{background:true}:{})},{preview});
}

const SUBMIT_FLAGS=['--change','--stdin','--json','--review','--wait','--dry-run','--queue-anyway','--refuse-defer','--allow-scope-prune','--fix-scope','--background','--caller-waiting','--consumer-waits','--native-tasks','--allow-main','--exclude-sensitive','--pass-result','--worker-push'];
const SUBMIT_VALUES=['--repo','--minutes','--publication','--base','--consumer','--action','--eligible','--policy','--file','--brief','--worker','--thread','--deliver','--timeout','--execution','--require-capability','--objective-key','--revision','--task-kind','--source','--revises','--follows','--after','--on-failure','--sensitive-scope-override','--defer-if-queued','--producer-thread','--tool','--use-tool','--w2-retain-seconds','--w2-accept-shorter-seconds'];
export const SUBMIT_OPTIONS=[...SUBMIT_FLAGS,...SUBMIT_VALUES];
export function submitCliOptions(args) {
  const parsed=new Map(),unknown=[];
  for(let i=0;i<args.length;i++) {
    const token=args[i], isValue=SUBMIT_VALUES.includes(token);
    if(!isValue&&!SUBMIT_FLAGS.includes(token)) { if(token.startsWith('-'))unknown.push(token); continue; }
    const found=parsed.get(token)??[];
    // Preview is a safety control, never a value for a preceding bare option.
    const candidate=args[i+1];
    found.push(isValue?(candidate===undefined||candidate==='--dry-run'?undefined:args[++i]):true);
    parsed.set(token,found);
  }
  return {has:flag=>parsed.has(flag),value:flag=>parsed.has(flag)?parsed.get(flag)[0]:null,
    values:flag=>parsed.get(flag)??[],unknown};
}

export function validateSubmitCliEarly(options) {
  for(const flag of SUBMIT_VALUES)
    if(options.values(flag).includes(undefined))throw invalid(flag,'requires a value');
  for(const raw of options.values('--timeout')) {
    const timeout=Number(raw);
    if(!Number.isInteger(timeout)||timeout<1||timeout>3600)
      throw invalid('--timeout','must be an integer from 1 to 3600 seconds');
  }
}
