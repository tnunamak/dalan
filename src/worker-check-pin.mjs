import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {gitEnv} from './git-env.mjs';
import {assignmentInput,verifyFetchedCommit} from './projects.mjs';

const oid=/^[a-f0-9]{40}$/;
const identifier=/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const repoName=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const digest=selector=>createHash('sha256').update(selector).digest('hex');
// One check has one overall monotonic deadline (a slow-but-successful probe must not add up to minutes); each Git
// probe keeps its own practical limit and gets no more than the time left. Exhaustion is verification unavailable.
export const WORKER_CHECK_PIN_DEADLINE_MS=60000, WORKER_CHECK_PIN_PROBE_MS=30000;
const exhausted=Symbol('worker_check_pin_deadline');
const git=(deadline,dir,...args)=>{
  const timeout=Math.floor(Math.min(WORKER_CHECK_PIN_PROBE_MS,deadline.remaining()));
  if(!(timeout>=1))throw exhausted;
  const result=spawnSync('git',['--no-replace-objects','-C',dir,...args],{encoding:'utf8',timeout,
    maxBuffer:8*1024*1024,
    env:{...gitEnv(),GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0'}});
  if(result.error?.code==='ETIMEDOUT')throw exhausted;
  return result.status===0?result.stdout.trim():null;
};
const treeAt=(deadline,directory,commit)=>{
  if(git(deadline,directory,'cat-file','-t',commit)!=='commit')return null;
  const tree=git(deadline,directory,'rev-parse','--verify',commit+'^{tree}');
  return oid.test(tree??'')&&git(deadline,directory,'cat-file','-t',tree)==='tree'?tree:null;
};

// This observes the worker's own existing checkout. The bridge never runs this for the worker.
export function workerCheckPin(directory,commit,{request_id,claim_id,repository,selector,deadlineMs=WORKER_CHECK_PIN_DEADLINE_MS,now=()=>performance.now()}={}){
  const reply=state=>({state,source:'worker_local_observation'});
  if(typeof commit!=='string'||!oid.test(commit))return reply('invalid_exact_pin');
  if(!identifier.test(request_id??'')||!identifier.test(claim_id??'')||!repoName.test(repository??'')||
    typeof selector!=='string'||!selector.trim()||Buffer.byteLength(selector)>512)return reply('invalid_check_binding');
  const end=now()+deadlineMs, deadline={remaining:()=>end-now()};
  try {
    let dir;
    try {dir=realpathSync(directory);} catch {return reply('worker_checkout_missing');}
    if(git(deadline,dir,'rev-parse','--show-toplevel')!==dir)return reply('worker_checkout_missing');
    const tree=treeAt(deadline,dir,commit);
    if(!tree)return reply('worker_pin_missing');
    if(git(deadline,dir,'rev-parse','--verify','HEAD')!==commit)return reply('worker_checkout_mismatch');
    // verifyFetchedCommit feeds this into a spawnSync timeout (projects.mjs probe):
    // floor it like git() above, and treat <1ms left as exhausted rather than
    // passing a fractional (ERR_OUT_OF_RANGE) or 0 (no timeout) value.
    const remainingMs=()=>{const left=Math.floor(deadline.remaining());if(!(left>=1))throw exhausted;return left;};
    try { verifyFetchedCommit(dir,commit,'worker',remainingMs); }
    catch(error) { return reply(error.mirrorIncomplete?'worker_checkout_incomplete':'worker_checkout_verification_unavailable'); }
    const index=git(deadline,dir,'ls-files','-v','-z');
    const status=git(deadline,dir,'status','--porcelain','--untracked-files=all','--ignore-submodules=none');
    if(index===null||status===null)return reply('worker_checkout_verification_unavailable');
    if(index.split('\0').some(entry=>/^[Sa-z] /.test(entry))||status!=='')
      return reply('worker_checkout_not_clean');
    return {...reply('exact_source_resolved'),receipt:{request_id,claim_id,repository,commit,tree,selector_sha256:digest(selector)}};
  } catch(error) {
    if(error===exhausted)return reply('worker_checkout_verification_unavailable');
    throw error;
  }
}
function pinnedInput(assignment,execution){
  if(execution!=='worker')return null;
  try {
    const input=assignmentInput(assignment);
    return !input.input_patch&&(!input.head_sha||input.head_sha===input.base_sha)?input:null;
  } catch {return null;}
}
export function workerCheckReadiness(assignment,execution){
  if(execution!=='worker'||!assignment?.inputs?.some(input=>input?.github_repo))return {};
  const input=pinnedInput(assignment,execution);
  if(!input)return {worker_check_readiness:{state:'worker_pin_input_unavailable',runnable:false,
    worker_action:'Pinned check receipts require one exact repository revision with no input patch.'}};
  return {worker_check_readiness:{state:'worker_runtime_pin_unverified',runnable:false,repository:input.github_repo,
    commit:input.base_sha,worker_action:'This is check advice, not a patch gate. Use authorized scoped reads to prepare and return a patch against this exact revision, even without a verified checkout. Only a check receipt bound to the pin requires verification: use verify-worker-check-pin.mjs in an already authorized checkout and return the receipt in runs[].source_pin. Report which checks ran and which you could not run, with the reason in run_limit.'}};
}

const fail=(code,detail,runIndex)=>Object.assign(new Error(
  `${code}: ${runIndex===undefined?'source_pin':`worker run ${runIndex+1} source_pin`}: ${detail}. Expected exactly six text fields: ${pinFields.join(', ')}.`),{code});
const pinFields=['request_id','claim_id','repository','commit','tree','selector_sha256'];
// Diagnostics name only fixed schema fields. Neither an unknown key nor any
// submitted value becomes part of an error, which may be relayed to the worker.
function pinShapeDetail(value) {
  if(!value||typeof value!=='object'||Array.isArray(value))return 'source_pin must be an object';
  const missing=pinFields.filter(key=>!Object.hasOwn(value,key));
  const formats={request_id:identifier,claim_id:identifier,repository:repoName,commit:oid,tree:oid};
  const invalid=pinFields.filter(key=>!missing.includes(key)&&(typeof value[key]!=='string'||(formats[key]&&!formats[key].test(value[key]))));
  const extra=Object.keys(value).some(key=>!pinFields.includes(key));
  return [missing.length?`missing field(s): ${missing.join(', ')}`:null,
    invalid.length?`invalid field(s): ${invalid.join(', ')}`:null,extra?'extra field(s)':null]
    .filter(Boolean).join('; ')||'unexpected field count';
}
export function parseWorkerCheckPin(value,command,runIndex) {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==pinFields.length||
    pinFields.some(key=>typeof value[key]!=='string')||!identifier.test(value.request_id)||!identifier.test(value.claim_id)||
    !repoName.test(value.repository)||!oid.test(value.commit)||!oid.test(value.tree))throw fail('worker_pin_invalid_receipt',pinShapeDetail(value)+'. source_pin is optional: send the same finish again without it, and the run is stored as your own statement, not bound to a commit',runIndex);
  if(value.selector_sha256!==digest(command))throw fail('worker_pin_selector_mismatch','selector_sha256 is not the digest of this command; hand in the pin that was made for it',runIndex);
  return Object.fromEntries(pinFields.map(key=>[key,value[key]]));
}
export function boundWorkerPinChecks(runs,{request,requestId,claimId,worker,previous}) {
  const observed=runs.flatMap((run,index)=>run.source_pin?
    [{...run.source_pin,run_index:index,exit_code:run.exit_code,source:'worker_reported',bridge_verified:false}]:[]);
  // Older reports contain neither side. A retry can recover an existing
  // receipt even if its workspace or mirror has gone away.
  if(previous!==undefined){
    if(JSON.stringify(previous)!==JSON.stringify(observed))throw fail('worker_pin_receipt_conflict','this result is already stored with other pins; send it again exactly as before');
    return previous;
  }
  if(!observed.length)return observed;
  const input=pinnedInput(request.assignment,request.execution);
  if(!input)throw fail('worker_pin_ineligible','this job has no single exact commit that a pin can be bound to');
  for(const receipt of observed){
    if(receipt.request_id!==requestId||receipt.claim_id!==claimId)throw fail('worker_pin_claim_mismatch','request_id or claim_id is not that of this job',receipt.run_index);
    if(receipt.repository!==input.github_repo||receipt.commit!==input.base_sha)throw fail('worker_pin_input_mismatch','repository or commit is not that of this job',receipt.run_index);
  }
  // Intake does not consult the bridge mirror: it may be slow or evicted,
  // and host readiness must not refuse a finish. Receipts stay
  // bridge_verified:false; tree identity is settled later, not at intake.
  return observed;
}
