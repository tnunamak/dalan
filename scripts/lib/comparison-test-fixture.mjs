// Synthetic, inert inputs to exercise the comparison calculation only.
// Nothing here is an actual requester, receipt, cohort or study observation.
import {ARMS,SHAPES,canonicalDigest} from '../comparison-freeze.mjs';

export function fixtureManifest() {
  return {schema_version:1,frozen_at:'2026-12-14T12:00:00Z',frozen_by:'fixture',sample_size:12,
    cluster_rule:'requester_and_incident_window',attrition_rule:'exclude_whole_block_if_any_arm_unknown',max_attrition_blocks:3,
    arms:[...ARMS],thresholds:{min_favorable_discordant:5,alpha:0.05,sided:'one'},cohorts:{build:['fixture']},
    blocks:Array.from({length:12},(_,i)=>({
      block_id:`b${i}`,task_id:`t${i}`,intent:'fixture',repo:'example/fixture',base_sha:'a'.repeat(40),
      starting_context:'fixture context',acceptance_oracle:'fixture rule',use_by:'2026-12-20T00:00:00Z',requester:`r${i}`,
      incident_window:`w${i}`,funding_authority:'fixture only',effect_isolation:'no effects',
      workload_shape:SHAPES[i%SHAPES.length],arm_order:ARMS.map((_,j)=>ARMS[(i+j)%ARMS.length]),selection_reason:'fixture',exclusions:[],
    }))};
}

export const tied=[true,true,true], win=[true,false,true];
export const fixtureArms=(front=[],fill=tied)=>Array.from({length:12},(_,i)=>front[i]??fill);

export function fixtureEvidence(manifest,spec=fixtureArms(Array(5).fill(win))) {
  const receipts=[], outcomes=[];
  const add=body=>{const receipt_id=canonicalDigest(body); receipts.push({receipt_id,...body}); return receipt_id;};
  for (const [i,b] of manifest.blocks.entries()) for (const [j,arm] of ARMS.entries()) {
    const observed=spec[i]?.[j];
    const bind={manifest_digest:canonicalDigest(manifest),block_id:b.block_id,task_id:b.task_id,requester:b.requester,arm,
      result_digest:canonicalDigest(['fixture result only',b.block_id,arm]),observed_at:'2026-12-21T00:00:00Z'};
    const evidence=observed==null?{}:{
      use_receipt:add({...bind,kind:'use',used_at:observed?'2026-12-19T00:00:00Z':null}),
      acceptance_receipt:add({...bind,kind:'acceptance',accepted:observed,acceptance_oracle:b.acceptance_oracle}),
    };
    outcomes.push({block_id:b.block_id,arm,result_digest:bind.result_digest,...evidence,
      urgent_wait_ms:arm==='candidate'?10:20,active_coordination_ms:arm==='candidate'?5:9});
  }
  return {outcomes,receipts,safety:{wrong_owner_or_stale_effects:0,extra_authoritative_commitments:0,
    prohibited_account_launches:0,fabricated_verification:0,unearned_qualification:0}};
}
