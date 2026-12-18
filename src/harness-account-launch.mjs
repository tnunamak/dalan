// Owner-scoped provider-account routing. Worker names, OS users, HOME and
// model capabilities are not evidence of which provider account will run.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

const digest=value=>createHash('sha256').update(value).digest('hex');
const time=value=>Number.isSafeInteger(value)&&value>=0;
const id=value=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(value);
const effectID=value=>typeof value==='string'&&value.length>0&&value.length<=1024&&!/[\x00-\x1f\x7f]/.test(value);
const refusal=(code,receipt)=>({ok:false,code,...(receipt?{original_launch:receipt}:{})});
const reject=code=>{throw Object.assign(new Error(code),{code,local_code:code});};
const account=value=>value.toLowerCase();
const excludedByDefault=new Set(['default','odl']);
const policyFile='harness-account-policy.json';
const journalDir='harness-launch-receipts';

function readOwnedJSON(file) {
  let fd;
  try { fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK); }
  catch(error) { if(error.code==='ENOENT')return null; throw error; }
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.size>16384||(stat.mode&0o777)!==0o600||
      typeof process.getuid!=='function'||stat.uid!==process.getuid())reject('harness_account_state_unsafe');
    const bytes=Buffer.alloc(stat.size+1);
    let read=0;
    while(read<bytes.length){
      const n=fs.readSync(fd,bytes,read,bytes.length-read,null);
      if(!n)break;
      read+=n;
    }
    const last=fs.fstatSync(fd);
    if(read!==stat.size||last.mtimeMs!==stat.mtimeMs||last.ctimeMs!==stat.ctimeMs)reject('harness_account_state_unsafe');
    const parsed=JSON.parse(bytes.subarray(0,read).toString('utf8'));
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))reject('harness_account_state_unsafe');
    return parsed;
  } finally {fs.closeSync(fd);}
}

export function readHarnessAccountPolicy(dataDir) {
  try { return readOwnedJSON(path.join(dataDir,policyFile)); }
  catch { reject('harness_account_policy_invalid'); }
}

function policyOf(raw,now){
  if(!raw||Object.keys(raw).sort().join(',')!=='allowedAccounts,excludedAccounts,expiresAtMs,harness,revision,version'||
    raw.version!==1||!id(raw.revision)||!id(raw.harness)||!time(raw.expiresAtMs)||
    !Array.isArray(raw.allowedAccounts)||!Array.isArray(raw.excludedAccounts)||
    ![...raw.allowedAccounts,...raw.excludedAccounts].every(id))
    return refusal('harness_account_policy_invalid');
  if(!time(now)||now>=raw.expiresAtMs)return refusal('harness_account_policy_stale');
  const body={harness:raw.harness,revision:raw.revision,expiresAtMs:raw.expiresAtMs,
    allowed:[...new Set(raw.allowedAccounts.map(account))].sort(),
    excluded:[...new Set([...excludedByDefault,...raw.excludedAccounts.map(account)])].sort()};
  return {ok:true,...body,digest:digest(JSON.stringify(body))};
}

const approved=(binding)=>id(binding?.accountId)&&id(binding?.credentialGeneration);
const sameAccount=(a,b)=>account(a.accountId)===account(b.accountId)&&a.credentialGeneration===b.credentialGeneration;

// Only a trusted installed adapter can provide these observations/execute
// this binding. No CLI forms, prompts or worker metadata can call this seam.
export function pickHarnessAccount({policy,plan,candidates,now}) {
  const current=policyOf(policy,now);
  if(!current.ok)return current;
  if(plan?.harness!==current.harness||plan.policyDigest!==current.digest||!time(plan.expiresAtMs)||now>=plan.expiresAtMs||
    !effectID(plan.effectId)||!/^[a-f0-9]{64}$/.test(plan.intentDigest??'')||!id(plan.installationId)||!id(plan.capability)||!id(plan.execution)||
    !['new','resume'].includes(plan.kind)||!approved(plan.preferred)||!Array.isArray(plan.alternatives)||
    !plan.alternatives.every(approved))return refusal('harness_account_decision_stale');
  if(!Array.isArray(candidates))return refusal('harness_account_unqualified');
  // An existing conversation never moves between accounts. An explicitly
  // authorized new launch can try only the alternatives named in its plan.
  const bindings=[plan.preferred,...(plan.kind==='new'?plan.alternatives:[])];
  const available=[];
  const reasons=[];
  for(const bound of bindings){
    const name=account(bound.accountId);
    if(current.excluded.includes(name)||!current.allowed.includes(name)){
      reasons.push(current.excluded.includes(name)?'harness_account_excluded':'harness_account_not_approved');
      continue;
    }
    const matches=candidates.filter(c=>approved(c)&&sameAccount(c,bound)&&c.installationId===plan.installationId);
    const c=matches.length===1?matches[0]:null;
    if(!c||!id(c.observationId)||!time(c.observedAtMs)||!time(c.expiresAtMs)||
      c.observedAtMs>now||now>=c.expiresAtMs||!Number.isFinite(c.rank)){
      reasons.push('harness_account_unqualified');continue;
    }
    if(!Array.isArray(c.capabilities)||!c.capabilities.includes(plan.capability)){
      reasons.push('harness_account_capability_unavailable');continue;
    }
    if(!Array.isArray(c.executionModes)||!c.executionModes.includes(plan.execution)){
      reasons.push('harness_account_execution_unavailable');continue;
    }
    if(!Number.isSafeInteger(c.quotaRemaining)||c.quotaRemaining<=0){
      reasons.push('harness_account_quota_unavailable');continue;
    }
    available.push(c);
  }
  if(!available.length)return refusal(reasons.find(r=>r.includes('quota'))??reasons[0]??'harness_account_unqualified');
  const selected=available.sort((a,b)=>a.rank-b.rank)[0];
  return {ok:true,policy_digest:current.digest,harness:plan.harness,kind:plan.kind,effect_id:plan.effectId,
    intent_digest:plan.intentDigest,account_id:selected.accountId,credential_generation:selected.credentialGeneration,
    installation_id:plan.installationId,observation_id:selected.observationId,
    capability:plan.capability,execution:plan.execution,
    expires_at_ms:Math.min(current.expiresAtMs,plan.expiresAtMs,selected.expiresAtMs)};
}

export function harnessAccountPolicyDigest(policy,now) {
  const checked=policyOf(policy,now);
  if(!checked.ok)reject(checked.code);
  return checked.digest;
}

// Linking an fsynced new file is create-once across process restarts/races.
// The direct stock route can recover the intent, but never replay or promote
// it to a started receipt. An intent alone is not host acceptance.
export function openHarnessLaunchJournal(dataDir) {
  const dir=path.join(dataDir,journalDir);
  const file=id=>path.join(dir,digest(id)+'.json');
  function checkedDir(create=false){
    if(create){try{fs.mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}}
    let stat;
    try { stat=fs.lstatSync(dir); }catch(e){if(e.code==='ENOENT'&&!create)return false;throw e;}
    if(!stat.isDirectory()||(stat.mode&0o777)!==0o700||typeof process.getuid!=='function'||stat.uid!==process.getuid())
      reject('harness_account_state_unsafe');
    return true;
  }
  return {
    get(effectId){
      if(!checkedDir())return null;
      if(!effectID(effectId))reject('harness_account_state_unsafe');
      const row=readOwnedJSON(file(effectId));
      if(row&&(!id(row.launch_id)||row.effect_id!==effectId||row.state!=='intent_recorded'))
        reject('harness_account_state_unsafe');
      return row;
    },
    record(choice){
      if(!effectID(choice?.effect_id)||!checkedDir(true))reject('harness_account_state_unsafe');
      const {ok:_ok,...facts}=choice;
      const receipt={...facts,launch_id:randomUUID(),state:'intent_recorded'};
      const tmp=path.join(dir,'.new-'+receipt.launch_id);
      const fd=fs.openSync(tmp,'wx',0o600);
      try {
        try { fs.writeFileSync(fd,JSON.stringify(receipt)); fs.fsyncSync(fd); }finally{fs.closeSync(fd);}
        try { fs.linkSync(tmp,file(receipt.effect_id)); }
        catch(e){if(e.code==='EEXIST')return {existing:this.get(receipt.effect_id)};throw e;}
        for(const parent of [dir,dataDir]){
          const dfd=fs.openSync(parent,'r');try{fs.fsyncSync(dfd);}finally{fs.closeSync(dfd);}
        }
        return {receipt};
      }finally{fs.unlinkSync(tmp);}
    },
  };
}

export async function launchScopedHarness({readPolicy,plan,observe,journal,launch,clock=Date.now}){
  let receipt;
  const pickCurrent=()=>{
    const policy=readPolicy(), now=clock();
    const scope=pickHarnessAccount({policy,plan,candidates:null,now});
    if(scope.code!=='harness_account_unqualified')return scope;
    return pickHarnessAccount({policy,plan,candidates:observe(),now:clock()});
  };
  try {
    const original=journal.get(plan.effectId);
    if(original)return refusal('harness_launch_original_held',original);
    const choice=pickCurrent();
    if(!choice.ok)return choice;
    const write=journal.record(choice);
    if(write.existing)return refusal('harness_launch_original_held',write.existing);
    receipt=write.receipt;
    const fresh=pickCurrent();
    if(!fresh.ok||fresh.policy_digest!==receipt.policy_digest||fresh.account_id!==receipt.account_id||
      fresh.credential_generation!==receipt.credential_generation||fresh.observation_id!==receipt.observation_id||
      clock()>=receipt.expires_at_ms)
      return refusal('harness_account_decision_stale',receipt);
  }catch(error){return refusal(error.code??'harness_account_state_unsafe',receipt);}
  try {
    const result=await launch(receipt);
    if(result?.state==='started'&&result.launch_id===receipt.launch_id&&result.account_id===receipt.account_id&&
      result.credential_generation===receipt.credential_generation)
      return {ok:true,state:'started',launch_receipt:receipt};
  }catch{ /* The committed attempt might already have reached its host. */ }
  return refusal('harness_launch_unconfirmed',receipt);
}

export function guardStockHarnessLaunch({dataDir,effectId,harness,now=Date.now()}){
  const policy=readHarnessAccountPolicy(dataDir);
  // Only scopes configured on this runtime create receipts. Without a policy,
  // preserve the legacy CLI unless the original intent already exists.
  const existing=openHarnessLaunchJournal(dataDir).get(effectId);
  if(existing)reject('harness_launch_original_held');
  if(!policy)return;
  const checked=policyOf(policy,now);
  if(!checked.ok)reject(checked.code);
  if(checked.harness!==harness)reject('harness_account_policy_invalid');
  // Stock Claude selects provider login implicitly. Until a qualified host
  // can attest the provider account, no scoped resume may spawn this CLI.
  reject('harness_account_unqualified');
}
