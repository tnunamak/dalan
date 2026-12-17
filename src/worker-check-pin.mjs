import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {gitEnv} from './git-env.mjs';
import {assignmentInput,mirrorPath,verifyFetchedCommit} from './projects.mjs';

const oid=/^[a-f0-9]{40}$/;
const identifier=/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const repoName=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const digest=selector=>createHash('sha256').update(selector).digest('hex');
const git=(dir,...args)=>{
  const result=spawnSync('git',['--no-replace-objects','-C',dir,...args],{encoding:'utf8',timeout:30000,
    maxBuffer:8*1024*1024,
    env:{...gitEnv(),GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0'}});
  return result.status===0?result.stdout.trim():null;
};
const treeAt=(directory,commit)=>{
  if(git(directory,'cat-file','-t',commit)!=='commit')return null;
  const tree=git(directory,'rev-parse','--verify',commit+'^{tree}');
  return oid.test(tree??'')&&git(directory,'cat-file','-t',tree)==='tree'?tree:null;
};

// This observes the worker's own existing checkout. The bridge never runs this for the worker.
export function workerCheckPin(directory,commit,{request_id,claim_id,repository,selector}={}){
  const reply=state=>({state,source:'worker_local_observation'});
  if(typeof commit!=='string'||!oid.test(commit))return reply('invalid_exact_pin');
  if(!identifier.test(request_id??'')||!identifier.test(claim_id??'')||!repoName.test(repository??'')||
    typeof selector!=='string'||!selector.trim()||Buffer.byteLength(selector)>512)return reply('invalid_check_binding');
  let dir;
  try {dir=realpathSync(directory);} catch {return reply('worker_checkout_missing');}
  if(git(dir,'rev-parse','--show-toplevel')!==dir)return reply('worker_checkout_missing');
  const tree=treeAt(dir,commit);
  if(!tree)return reply('worker_pin_missing');
  if(git(dir,'rev-parse','--verify','HEAD')!==commit)return reply('worker_checkout_mismatch');
  try { verifyFetchedCommit(dir,commit,'worker'); }
  catch(error) { return reply(error.mirrorIncomplete?'worker_checkout_incomplete':'worker_checkout_verification_unavailable'); }
  const index=git(dir,'ls-files','-v','-z');
  const status=git(dir,'status','--porcelain','--untracked-files=all','--ignore-submodules=none');
  if(index===null||status===null)return reply('worker_checkout_verification_unavailable');
  if(index.split('\0').some(entry=>/^[Sa-z] /.test(entry))||status!=='')
    return reply('worker_checkout_not_clean');
  return {...reply('exact_source_resolved'),receipt:{request_id,claim_id,repository,commit,tree,selector_sha256:digest(selector)}};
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

const fail=code=>Object.assign(new Error(code),{code});
const pinFields=['request_id','claim_id','repository','commit','tree','selector_sha256'];
export function parseWorkerCheckPin(value,command) {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==pinFields.length||
    pinFields.some(key=>typeof value[key]!=='string')||!identifier.test(value.request_id)||!identifier.test(value.claim_id)||
    !repoName.test(value.repository)||!oid.test(value.commit)||!oid.test(value.tree))throw fail('worker_pin_invalid_receipt');
  if(value.selector_sha256!==digest(command))throw fail('worker_pin_selector_mismatch');
  return Object.fromEntries(pinFields.map(key=>[key,value[key]]));
}
export function boundWorkerPinChecks(runs,{request,requestId,claimId,worker,previous}) {
  const observed=runs.flatMap((run,index)=>run.source_pin?
    [{...run.source_pin,run_index:index,exit_code:run.exit_code,source:'worker_reported',bridge_verified:false}]:[]);
  // Older reports contain neither side. A retry can recover an existing
  // receipt even if its workspace or mirror has gone away.
  if(previous!==undefined){
    if(JSON.stringify(previous)!==JSON.stringify(observed))throw fail('worker_pin_receipt_conflict');
    return previous;
  }
  if(!observed.length)return observed;
  const input=pinnedInput(request.assignment,request.execution);
  if(!input)throw fail('worker_pin_ineligible');
  for(const receipt of observed){
    if(receipt.request_id!==requestId||receipt.claim_id!==claimId)throw fail('worker_pin_claim_mismatch');
    if(receipt.repository!==input.github_repo||receipt.commit!==input.base_sha)throw fail('worker_pin_input_mismatch');
  }
  // The already-prepared bridge mirror supplies the expected tree identity.
  // It supplies no evidence about the worker's checkout, and this path does not fetch.
  const expected=treeAt(mirrorPath(input.github_repo,{worker}),input.base_sha);
  if(!expected)throw fail('worker_pin_reference_unavailable');
  if(observed.some(receipt=>receipt.tree!==expected))throw fail('worker_pin_tree_mismatch');
  return observed;
}
