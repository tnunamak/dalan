import assert from 'node:assert/strict';
import test from 'node:test';
import { encodePublicationRef } from '../src/publication-ref.mjs';
import { assessFixtureBranch, assessFixtureDraft } from '../src/publication-github.mjs';

const base='a'.repeat(40), commit='b'.repeat(40), tip='c'.repeat(40);
const ref=encodePublicationRef(['owner','github.com','head-ns','head','base-ns','base','refs/heads/ship',base,'work',1,commit]);
const draftFacts={authorized:true,qualified:true,retired_credential_rejected:true};
const names={head_namespace:'head-ns',head_repo:'head',base_namespace:'base-ns',base_repo:'base',base_ref:'refs/heads/ship'};
const fixture=(diff={})=>({simulation_only:true,owner_id:'owner',work_id:'work',work_generation:1,...names,original_base:base,parent_oid:base,commit_oid:commit,
  expected_commit_oid:commit,ref:ref.ref,intent_sha256:ref.sha256,actor:'fixture-actor',operation:'draft',
  advance_policy:'allow_same_ref',observed_base:{namespace:'base-ns',repo:'base',ref:names.base_ref,oid:tip,continuity:'descendant'},
  draft:draftFacts,attempted:false,now_ms:12,cutoff_ms:100,observation:{state:'absent'},...diff});
const exact=()=>({state:'present',ref:ref.ref,oid:commit,actor:'fixture-actor',intent_sha256:ref.sha256,
  namespace:'head-ns',repo:'head'});

test('SameNamedBaseAdvanceLabelsOriginalCommit',()=>{
  const x=fixture(), p=assessFixtureBranch(x);
  assert.equal(p.state,'simulate-create');
  assert.equal(p.original_base,base);
  assert.equal(p.current_base,tip);
  assert.equal(p.parent_oid,base);
  assert.equal(p.oid,commit);
  assert.equal(assessFixtureBranch(fixture({advance_policy:'archive_only',operation:'branch'})).state,'simulate-create');
  assert.equal(assessFixtureBranch(fixture({advance_policy:'archive_only'})).state,'patch-only');
  assert.equal(assessFixtureBranch(fixture({advance_policy:'refuse'})).state,'patch-only');
  assert.equal(assessFixtureBranch(fixture({draft:{...draftFacts,qualified:false}})).state,'patch-only');
  for(const patch of [{continuity:'replaced'},{continuity:'deleted'},{ref:'refs/heads/main'},
    {namespace:'another'},{repo:'other'},{continuity:'unknown'}]) {
    assert.equal(assessFixtureBranch({...x,observed_base:{...x.observed_base,...patch}}).state,'patch-only');
  }
});
test('ReservedRefCreateIsExactAndOnce',()=>{
  const inert=new Map([['refs/heads/ship',base]]);
  const first=assessFixtureBranch(fixture());
  assert.equal(first.state,'simulate-create');
  assert.equal(inert.has(first.ref),false);
  if(!inert.has(first.ref))inert.set(first.ref,first.oid);
  assert.equal(assessFixtureBranch(fixture({attempted:true,observation:exact()})).state,'attributed');
  assert.equal(assessFixtureBranch(fixture({attempted:true})).state,'indeterminate');
  assert.equal(inert.get('refs/heads/ship'),base);
  for(const patch of [{oid:tip},{actor:'other-actor'},{repo:'base'},{ref:ref.ref.toUpperCase()},
    {intent_sha256:ref.sha256.slice(0,40)+'f'.repeat(24)}, {state:'deleted'}]){
    assert.notEqual(assessFixtureBranch(fixture({observation:{...exact(),...patch}})).state,'simulate-create');
    assert.notEqual(assessFixtureBranch(fixture({attempted:true,observation:{...exact(),...patch}})).state,'attributed');
  }
  assert.equal(assessFixtureBranch(fixture({ref:names.base_ref})).state,'patch-only');
  assert.equal(assessFixtureBranch(fixture({simulation_only:false})).state,'patch-only');
});
test('LostDraftAckDoesNotDuplicate',()=>{
  const x=fixture({observed_branch:exact(),draft_observation:{state:'absent'}});
  assert.equal(assessFixtureDraft(x).state,'simulate-draft');
  const draft_receipt={...names,head_ref:ref.ref,head_oid:commit,actor:x.actor,intent_sha256:ref.sha256,state:'opened'};
  for(const state of ['opened','closed','merged']){
    const r=assessFixtureDraft({...x,attempted:true,draft_observation:{...draft_receipt,state}});
    assert.equal(r.state,'attributed');
    assert.equal(r.observed_state,state);
  }
  for(const observation of [{state:'absent'},{state:'404'},{state:'403'},{state:'throttled',retry_at_ms:100},
    {...draft_receipt,head_oid:tip},{...draft_receipt,intent_sha256:'f'.repeat(64)},
    {...draft_receipt,base_repo:'other'},{...draft_receipt,actor:'foreign'}]){
    const r=assessFixtureDraft({...x,attempted:true,draft_observation:observation});
    assert.notEqual(r.state,'simulate-draft');
    assert.notEqual(r.state,'attributed');
  }
  assert.equal(assessFixtureDraft({...x,draft:{...x.draft,authorized:false}}).state,'patch-only');
});
