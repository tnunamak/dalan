import assert from 'node:assert/strict';
import test from 'node:test';
import * as workOrder from './work-order.mjs';

const fixture = async (requested, effective) => {
  const a = { brief:'inert review', expected_output:'inert result', execution_scope:'read-only',
    schema_version:1, inputs:[], ...requested };
  return workOrder.compileWorkOrder({ assignment:a }, {
    render:p=>p, admitExecution(){}, admitReadiness(){},
    validate:async(p,{onPolicy})=>{
      onPolicy({version:7,digest:'fixture-policy-digest'});
      return {...p,...effective};
    },
    state:()=>({}), kind:()=> 'read', now:()=>1_800_000_000_000,
  });
};

test('only verified owner preview gets the policy digest; the requester keeps the forecast and preview', async () => {
  const order = await fixture({scope_paths:['safe.md']}, {});
  // The exact base inlined the spread in the HTTP handler. This fallback captures that prior projection.
  const preview = workOrder.projectWorkOrderPreview ?? ((o,forecast)=>({admission:forecast,...o}));
  const forecast = {start:'queued',ahead:3,w5:{check_execution:'not_run'}};
  for (const audience of [undefined,'requester','unrecognized']) {
    const result = preview(order,forecast,audience);
    assert.equal(result.verdict,'admissible');
    assert.equal(result.admission.policy_digest,undefined);
    assert.equal(result.admission.start,'queued');
    assert.deepEqual(result.admission.w5,forecast.w5);
    assert.deepEqual(result.normalized_scope.scope_paths,['safe.md']);
  }
  const owner = preview(order,forecast,'owner');
  assert.equal(owner.admission.policy_digest,'fixture-policy-digest');
  assert.equal(owner.admission.start,'queued');
  assert.equal(preview(null,forecast,'requester').admission.start,'queued');
  assert.equal(order.admission.policy_digest,'fixture-policy-digest','projection never rewrites stored evidence');
});

test('compare whole scope before capping the displayed paths', async () => {
  const paths = Array.from({length:125},(_,i)=>`file-${i}.md`);
  const order = await fixture({scope_paths:paths},{scope_paths:['new.md',...paths]});
  const diff = order.admission.scope_diff;
  assert.deepEqual(diff.added,['new.md']);
  assert.deepEqual(diff.removed,[]);
  assert.equal(diff.unchanged_count,125);
  assert.equal(diff.requested.scope_paths.length,100);
  assert.equal(diff.omitted.effective,26);
});

test('repository input, root, read, scope and output are distinct roles', async () => {
  const before = {github_repo:'fixture/source',base_sha:'a'.repeat(40)};
  const after = {github_repo:'fixture/source',base_sha:'b'.repeat(40)};
  const order = await fixture({inputs:[before],scope_paths:['.','shared.md'],read_paths:['read.md']},
    {inputs:[after],scope_paths:[],output_paths:['shared.md'],read_paths:['read.md']});
  const roles = order.admission.scope_diff.by_role;
  assert.deepEqual(roles.inputs.removed,[before]);
  assert.deepEqual(roles.inputs.added,[after]);
  assert.deepEqual(roles.root_paths.removed,['.']);
  assert.deepEqual(roles.scope_paths.removed,['shared.md']);
  assert.deepEqual(roles.output_paths.added,['shared.md']);
  assert.equal(roles.read_paths.unchanged_count,1);
});
