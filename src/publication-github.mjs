import { encodePublicationRef } from './publication-ref.mjs';

const named=['head_namespace','head_repo','base_namespace','base_repo','base_ref'];
const oid=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);
const alias=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const decision=(state,code,extra={})=>Object.freeze({state,code,simulation_only:true,authorized_to_publish:false,...extra});

function planProblem(plan){
  if(plan?.simulation_only!==true||!alias(plan.actor)||!oid(plan.original_base)||
     plan.parent_oid!==plan.original_base||plan.commit_oid!==plan.expected_commit_oid||
     !['branch','draft'].includes(plan.operation)||!['allow_same_ref','archive_only','refuse'].includes(plan.advance_policy)||
     !Number.isSafeInteger(plan.now_ms)||!Number.isSafeInteger(plan.cutoff_ms)||plan.cutoff_ms<1)return 'fixture_binding_required';
  let identity;
  try{
    identity=encodePublicationRef([plan.owner_id,'github.com',plan.head_namespace,plan.head_repo,plan.base_namespace,
      plan.base_repo,plan.base_ref,plan.original_base,plan.work_id,plan.work_generation,plan.commit_oid]);
  }catch{return 'fixture_binding_required';}
  if(plan.ref!==identity.ref||plan.ref===plan.base_ref||plan.intent_sha256!==identity.sha256)return 'unexpected_ref_intent';
  const base=plan.observed_base;
  if(base?.namespace!==plan.base_namespace||base.repo!==plan.base_repo||base.ref!==plan.base_ref||!oid(base.oid)||
     !['same','descendant'].includes(base.continuity))return 'base_identity_or_continuity_unverified';
  if(base.oid===plan.original_base&&base.continuity!=='same')return 'base_identity_or_continuity_unverified';
  if(base.oid!==plan.original_base&&(base.continuity!=='descendant'||plan.advance_policy==='refuse'||
    (plan.advance_policy==='archive_only'&&plan.operation!=='branch')))return 'base_advance_refused';
  if(plan.operation==='draft'&&(plan.draft?.qualified!==true||plan.draft.authorized!==true||plan.draft.retired_credential_rejected!==true))
    return 'draft_not_separately_qualified';
  return null;
}

const branchMatches=(plan,seen)=>seen?.state==='present'&&seen.ref===plan.ref&&seen.oid===plan.commit_oid&&
  seen.actor===plan.actor&&seen.intent_sha256===plan.intent_sha256&&seen.namespace===plan.head_namespace&&seen.repo===plan.head_repo;

// Typed fake-forge observations and inert dispositions only. No SDK, remote, file or egress interface is present.
export function assessFixtureBranch(plan){
  const problem=planProblem(plan);
  if(problem)return decision('patch-only',problem);
  const seen=plan.observation;
  if(branchMatches(plan,seen)&&plan.attempted===true)return decision('attributed','exact_branch_readback',{oid:plan.commit_oid,ref:plan.ref});
  if(plan.attempted!==false)return decision('indeterminate','original_branch_attempt_unconfirmed');
  if(plan.now_ms>=plan.cutoff_ms)return decision('patch-only','absolute_deadline');
  if(seen?.state!=='absent')return decision('patch-only','target_not_proven_absent');
  return decision('simulate-create','compare_absent_only',{ref:plan.ref,oid:plan.commit_oid,parent_oid:plan.parent_oid,
    namespace:plan.head_namespace,repo:plan.head_repo,original_base:plan.original_base,current_base:plan.observed_base.oid});
}

export function assessFixtureDraft(plan){
  const problem=planProblem(plan);
  if(problem||plan.operation!=='draft')return decision('patch-only',problem??'draft_not_requested');
  if(!branchMatches(plan,plan.observed_branch))return decision('patch-only','branch_not_attributed');
  const seen=plan.draft_observation;
  if(plan.attempted===true&&['opened','closed','merged'].includes(seen?.state)&&
     named.every(key=>seen[key]===plan[key])&&seen.head_ref===plan.ref&&seen.head_oid===plan.commit_oid&&
     seen.actor===plan.actor&&seen.intent_sha256===plan.intent_sha256){
    return decision('attributed','exact_original_draft_readback',{observed_state:seen.state,head_oid:plan.commit_oid});
  }
  if(plan.attempted!==false)return decision('indeterminate','original_draft_attempt_unconfirmed');
  if(plan.now_ms>=plan.cutoff_ms||seen?.state!=='absent')return decision('patch-only','draft_not_proven_absent_and_live');
  return decision('simulate-draft','inert_optional_draft_intent',{head_ref:plan.ref,head_oid:plan.commit_oid,
    base_ref:plan.base_ref,original_base:plan.original_base,current_base:plan.observed_base.oid});
}
