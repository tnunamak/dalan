// Validation for an owner route that has independently read the finished job and
// exact publication binding. Calling this helper does not authorize a write.
import { createHash } from 'node:crypto';
import { FORGE_OBSERVATION_CONTRACT_VERSION as version } from './contract-versions.mjs';
import { redactSinkText } from './redaction.mjs';

const fields=new Set(['contract_version','request_id','patch_sha256','repo','head_sha','pr_url','state','checks','reason','observed_at']);
const checkFields=new Set(['name','kind','conclusion','url','state']);
const sha40=/^[0-9a-f]{40}$/, sha64=/^[0-9a-f]{64}$/;
const repoFormat=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const reasons={
  passed:new Set([null,'forge_rerun']),
  failed:new Set([null,'forge_rerun']),
  pending:new Set([null,'forge_ci_pending']),
  none:new Set(['forge_ci_none']),
  unreadable:new Set(['forge_ci_unreadable']),
};
const fieldsOnly=(a,keys)=>a!==null&&typeof a==='object'&&!Array.isArray(a)&&Object.keys(a).every(key=>keys.has(key));
const refusal=code=>Object.assign(new Error(code),{code});
const boundedText=(value,limit)=>value===null?null:typeof value==='string'&&value.length<=limit?redactSinkText(value.replace(/[\u0000-\u001f\u007f]/g,' ')):undefined;

export function normalizeForgeObservation(value, binding, now=Date.now()) {
  if(binding?.job_status!=='finished') throw refusal('forge_observation_job_not_finished');
  if(!fieldsOnly(value,fields)||!Object.hasOwn(reasons,value.state))
    throw refusal('forge_observation_invalid_state');
  if(value.contract_version!==version) throw Object.assign(refusal('forge_observation_version_unsupported'),{
    supported_versions:[version],sent_version:Number.isSafeInteger(value.contract_version)?value.contract_version:null,
    fix:'Send forge observation contract_version 1.',
  });
  if(value.state==='pending'&&value.reason==null)
    value={...value,reason:'forge_ci_pending'};
  if(value.state==='unreadable'&&value.checks?.length)
    throw refusal('forge_observation_invalid_state');
  if(!repoFormat.test(value.repo??'')||!sha40.test(value.head_sha??'')||!sha64.test(value.patch_sha256??'') ||
    typeof value.pr_url!=='string'||!value.pr_url.startsWith('https://github.com/'+value.repo+'/pull/') ||
    !/^[1-9]\d{0,9}$/.test(value.pr_url.split('/').at(-1)) ||
    value.pr_url!=='https://github.com/'+value.repo+'/pull/'+value.pr_url.split('/').at(-1) ||
    !['request_id','repo','patch_sha256','head_sha','pr_url'].every(key=>typeof value[key]==='string'&&value[key]===binding[key]))
    throw refusal('forge_observation_binding_mismatch');
  const at=Date.parse(value.observed_at),published=Date.parse(binding.published_at);
  if(!Number.isFinite(at)||!Number.isFinite(now)||at>now+5*60*1000||(Number.isFinite(published)&&at<published))
    throw refusal('forge_observation_invalid_state');
  if(!Array.isArray(value.checks)||value.checks.length>100||!reasons[value.state].has(value.reason??null))
    throw refusal('forge_observation_invalid_state');
  const checks=value.checks.map(check=>{
    if(!fieldsOnly(check,checkFields)||!['check_run','status'].includes(check.kind)||!['passed','failed','pending','skipped'].includes(check.state))
      throw refusal('forge_observation_invalid_state');
    const name=boundedText(check.name,200),conclusion=boundedText(check.conclusion,40);
    const url=check.url===null?null:boundedText(check.url,400);
    if(name===undefined||conclusion===undefined||url===undefined||(url!==null&&!/^https:\/\/github\.com\/[^\s?#]+$/.test(url)))
      throw refusal('forge_observation_invalid_state');
    return {name,kind:check.kind,conclusion,url,state:check.state};
  });
  const has=s=>checks.some(check=>check.state===s);
  if((value.state==='passed'&&(!has('passed')||has('failed')||has('pending')))||
    (value.state==='failed'&&!has('failed')) || (value.state==='pending'&&has('failed')) ||
    (value.state==='none'&&(has('passed')||has('failed')||has('pending'))))
    throw refusal('forge_observation_invalid_state');
  const canonical={contract_version:version,request_id:binding.request_id,patch_sha256:binding.patch_sha256,head_sha:binding.head_sha,
    repo:binding.repo,pr_url:binding.pr_url,branch:binding.branch??null,generation:binding.generation??null,state:value.state,reason:value.reason??null,observed_at:new Date(at).toISOString(),checks};
  return {...canonical,observation_digest:createHash('sha256').update(JSON.stringify(canonical)).digest('hex')};
}
