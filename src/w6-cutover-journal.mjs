// Disposable journal model: never opens a Store or invokes a supervisor.
const refused=Object.freeze({status:'refused'});
const disabled=Object.freeze({status:'disabled'});
const unknown=Object.freeze({status:'unknown'});
const str=x=>typeof x==='string'&&x.length>0;
const order={
  prepare:['idle','prepared'], 'fence-old':['prepared','fenced'],stage:['fenced','staged'],
  verify:['staged','held'],'first-commit':['held','new-history'],activate:['new-history','active'],
};
const planFields=['owner','home','lineage','expectedRelease','expectedGeneration','expectedFragment',
  'candidate','replacementFragment','approvedDigest','approved','local','supervisor','synced','shared'];
const identity=p=>JSON.stringify(planFields.map(key=>p[key]??null));
const view=s=>({status:'fixture-cutover',phase:s.phase,writers:[...s.writers],fragment:s.fragment});
export function createCutoverJournal(old){
  let state={phase:'idle',writers:[old.release],fragment:old.fragment,plan:null,steps:new Map(),committed:false};
  return {
    view:()=>structuredClone(state),
    transaction(reducer,cut){
      const next=structuredClone(state), outcome=reducer(next);
      if(cut==='before-commit')return {status:'interrupted'};
      state=next;
      return cut==='after-commit'?{status:'interrupted'}:structuredClone(outcome);
    },
  };
}

export function createCutoverFixture(old,{enabled=false,journal=createCutoverJournal(old)}={}){
  const baseline=structuredClone(old);
  const allowed=p=>p?.approved===true&&str(p.approvedDigest)&&p.local===true&&p.synced!==true&&p.shared!==true&&
    p.supervisor==='fixture-supported'&&p.owner===baseline.owner&&p.home===baseline.home&&p.lineage===baseline.lineage&&
    p.expectedRelease===baseline.release&&p.expectedGeneration===baseline.generation&&p.expectedFragment===baseline.fragment&&
    str(p.candidate)&&p.candidate!==baseline.release&&str(p.replacementFragment);
  return Object.freeze({
    status:()=>enabled?view(journal.view()):disabled,
    transition(p,step,evidence,cut){
      if(!enabled)return disabled;
      if(!allowed(p))return refused;
      const bound=identity(p);
      return journal.transaction(s=>{
        if(s.plan!==null&&s.plan!==bound)return refused;
        if(step==='rollback'){
          if(s.committed)return {status:'forward-recovery'};
          if(evidence?.noNewCommitObserved!==true||!['prepared','fenced','staged','held'].includes(s.phase))return refused;
          s.phase='rolled-back';s.writers=[baseline.release];s.fragment=baseline.fragment;
          return view(s);
        }
        if(s.steps.has(step)){
          const prior=s.steps.get(step);
          return prior.phase===s.phase?prior:{status:'fixture-historical',phase:s.phase};
        }
        if(!Object.hasOwn(order,step)||s.phase!==order[step][0])return refused;
        if(step==='prepare')s.plan=bound;
        if(step==='fence-old'){
          if(evidence?.oldWriterFenced!==true)return refused;
          s.writers=[];
        }
        if(step==='verify' && (evidence?.releaseMatches!==true||evidence?.originMatches!==true))return refused;
        if(step==='first-commit'){
          if(!['authority','result','revocation'].includes(evidence?.evidenceKind))return refused;
          s.committed=true;
        }
        if(step==='activate'){
          if(!s.committed||s.writers.length!==0)return refused;
          s.writers=[p.candidate];
          s.fragment=p.replacementFragment;
        }
        s.phase=order[step][1];
        const observed=view(s);
        s.steps.set(step,observed);
        return observed;
      },cut);
    },
  });
}

const restoreLabels=['owner','home','lineage','schema','historyDigest'];
const restoreFields=[...restoreLabels,'issuerGeneration','sequence'];
const archive=Object.freeze({status:'archive-only'});
const approvedRestoreTarget=intent=>intent?.source==='fixture-owner-intent'&&intent.approved===true&&
  restoreLabels.every(k=>str(intent[k]))&&Number.isSafeInteger(intent.issuerGeneration)&&intent.issuerGeneration>0&&
  Number.isSafeInteger(intent.sequence)&&intent.sequence>=0;

export function assessRestoreFixture(backup,witness,intent){
  // The inspected target is a separate fixture input, not evidence derived
  // from the candidate or witness. Even an exact match only permits held staging.
  if(backup?.sealed!==true||!approvedRestoreTarget(intent))return refused;
  if(!restoreFields.every(k=>backup[k]===intent[k]))return archive;
  if(backup.ownerKey!==true)return {status:'new-home-required'};
  if(witness?.source!=='external-owner-custody'||witness.authoritative!==true||
    witness.completeLatestTail!==true||witness.oldWriterFenced!==true||
    !restoreFields.every(k=>backup[k]===witness[k]))return archive;
  return {status:'fixture-held-restore',lineage:backup.lineage,sequence:backup.sequence};
}

export function restoreActionFixture(action,original){
  if(action?.currentAuthority!==true||action.possiblyRevoked===true||!original||
    !str(original.owner)||!str(original.op)||!Number.isSafeInteger(original.deadline)||
    action.owner!==original.owner||action.op!==original.op||action.deadline!==original.deadline)return refused;
  if(action.retainedRead===true)return {status:'fixture-recoverable-read'};
  if(action.clockTrusted!==true||!Number.isSafeInteger(action.deadline)||!Number.isSafeInteger(action.now)||
    action.now>=action.deadline)return refused;
  return {status:'fixture-held',deadline:action.deadline};
}

// Only the supplied immutable observation is projected. No call is made on it.
export function doctorFixture(snapshot,home){
  if(snapshot?.schema!==1||snapshot.fresh!==true||snapshot.home!==home||
    !['held','unqualified','ready'].includes(snapshot.readiness))return unknown;
  return {status:'fixture-observed',home,readiness:snapshot.readiness};
}
