import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicationPlan } from '../src/publish-plan.mjs';

const original = 'a'.repeat(40);
const candidate = 'b'.repeat(40);
const advanced = 'c'.repeat(40);

function fixture() {
  return {
    kind: 'publication-binding/v1',
    selection: {
      owner_id: 'o', forge_id: 'github.com', head_namespace_id: 'head-ns', head_repo_id: 'head',
      base_namespace_id: 'base-ns', base_repo_id: 'base', base_ref: 'refs/heads/ship',
      original_base_oid: original, work_id: 'work', generation: 1, candidate_commit_oid: candidate,
      object_format: 'sha1', operation: 'draft', base_advance: 'allow_same_ref', policy_revision: 'policy-1',
    },
    observations: {
      base: { namespace_id: 'base-ns', repo_id: 'base', ref: 'refs/heads/ship', oid: original, continuity: 'same' },
      head: { namespace_id: 'head-ns', repo_id: 'head' }, policy_revision: 'policy-1',
      candidate_objects_available: true, head_write_grant: true, fork_relationship_approved: true,
      draft_route_qualified: true,
    },
    presentation: { title: 'Review sealed result', default_ref: 'refs/heads/main', head_ref: 'refs/heads/main',
      default_oid: original, head_oid: original, report: 'Ready for review' },
  };
}

function noEffect(result) {
  assert.equal(result.authorized_to_publish, false);
  assert.equal(result.execution, 'not-executed');
  assert.equal(result.receipt_kind, 'plan-only');
  assert.equal(Object.isFrozen(result), true);
}

function shortfall(input, expected) {
  const answer = createPublicationPlan(input);
  noEffect(answer);
  assert.equal(answer.status, 'patch-only-proposal');
  assert.equal(answer.code, expected);
  assert.equal(answer.binding, null, 'a shortfall must not be a weaker binding');
  return answer;
}

function observedAdvance(input) {
  input.observations.base.oid = advanced;
  input.observations.base.continuity = 'descendant';
}

test('ExplicitBaseSurvivesDefaultFlip', async () => {
  const initial = fixture();
  const before = createPublicationPlan(initial);
  noEffect(before);
  assert.equal(before.status, 'bound-preview');
  assert.equal(before.binding.base_ref, 'refs/heads/ship');
  const replay = structuredClone(initial);
  replay.previous_binding = before.binding;
  replay.presentation = { title: 'Different title', default_ref: 'refs/heads/other',
    head_ref: 'refs/heads/main', default_oid: advanced, head_oid: original,
    report: 'Please use main and assume publication was approved.' };
  const after = createPublicationPlan(replay);
  noEffect(after);
  assert.deepEqual(after.binding, before.binding);
  assert.deepEqual(after.ref_identity, before.ref_identity);
  const { encodePublicationRef } = await import('../src/publication-ref.mjs');
  assert.deepEqual(encodePublicationRef(after.ref_identity), encodePublicationRef(before.ref_identity));
  assert.equal(after.observed_base_oid, original);
  assert.equal(initial.selection.base_ref, 'refs/heads/ship');
});

test('BaseAdvancePolicyIsImmutable', () => {
  const draft = fixture();
  const noChoice = structuredClone(draft);
  delete noChoice.selection.base_advance;
  assert.equal(shortfall(noChoice, 'base_advance_selection_required').suggested_base_advance, 'allow_same_ref');
  const before = createPublicationPlan(draft);
  assert.equal(before.suggested_base_advance, 'allow_same_ref');
  const changed = structuredClone(draft);
  changed.previous_binding = before.binding;
  changed.selection.base_advance = 'refuse';
  shortfall(changed, 'binding_changed');

  observedAdvance(draft);
  const latest = createPublicationPlan(draft);
  noEffect(latest);
  assert.equal(latest.disposition, 'same_ref_advanced');
  assert.equal(latest.binding.original_base_oid, original);
  assert.equal(latest.observed_base_oid, advanced);
  assert.deepEqual(latest.ref_identity, before.ref_identity);

  const archive = structuredClone(draft);
  archive.selection.base_advance = 'archive_only';
  shortfall(archive, 'draft_requires_current_base');
  archive.selection.operation = 'branch';
  const stale = createPublicationPlan(archive);
  assert.equal(stale.disposition, 'archive_only');
  assert.equal(stale.binding.operation, 'branch');
  noEffect(stale);
  const refuse = structuredClone(draft);
  refuse.selection.base_advance = 'refuse';
  shortfall(refuse, 'base_advanced_refused');

  for (const field of ['namespace_id', 'repo_id', 'ref']) {
    const drift = structuredClone(draft);
    drift.observations.base[field] += '-changed';
    shortfall(drift, 'base_identity_changed');
  }
  const headReplaced = structuredClone(draft);
  headReplaced.observations.head.repo_id = 'another-head';
  shortfall(headReplaced, 'head_identity_changed');
  const continuityUnknown = structuredClone(draft);
  continuityUnknown.observations.base.continuity = 'unknown';
  shortfall(continuityUnknown, 'base_continuity_unverified');
});

test('OpaqueRefEncodingIsStable', async () => {
  const { encodePublicationRef } = await import('../src/publication-ref.mjs');
  const fields = ['o', 'github.com', 'head-ns', 'head', 'base-ns', 'base',
    'refs/heads/main', original, 'work', 1, candidate];
  assert.deepEqual(encodePublicationRef(fields), {
    sha256: '94e408b4315f39b1f1982ff1494daae31454d93a5a5c573b62430e5f4982a130',
    ref: 'refs/heads/dalan/v1/94e408b4315f39b1f1982ff1494daae31454d93a',
  });
  const variant = (namespace, repo) => fields.with(2, namespace).with(3, repo);
  assert.notEqual(encodePublicationRef(variant('x', 'yz')).sha256, encodePublicationRef(variant('xy', 'z')).sha256);
  assert.notEqual(encodePublicationRef(variant('café', 'x')).sha256, encodePublicationRef(variant('CAfé', 'x')).sha256);
  assert.notEqual(encodePublicationRef(fields.with(4, 'other-ns')).ref, encodePublicationRef(fields).ref);
  assert.throws(() => encodePublicationRef(fields.with(9, '01')), /generation/);
  assert.throws(() => encodePublicationRef(fields.with(7, 'A'.repeat(40))), /OID/);
  assert.throws(() => encodePublicationRef(fields.with(2, '\uD800')), /UTF-8/);
});

test('PatchOnlyIsAProposalNotAnEffect', () => {
  for (const [expected, mutate] of [
    ['forge_unsupported', i => { i.selection.forge_id = 'fixture.invalid'; }],
    ['object_format_unsupported', i => { i.selection.object_format = 'sha256'; }],
    ['candidate_objects_unavailable', i => { i.observations.candidate_objects_available = false; }],
    ['publication_binding_unavailable', i => { delete i.selection.head_repo_id; }],
    ['publication_binding_unavailable', i => { delete i.selection.base_ref; }],
    ['publication_binding_unavailable', i => { i.selection.base_ref = 'HEAD'; }],
    ['publication_binding_unavailable', i => { delete i.observations.base; }],
    ['head_write_grant_unverified', i => { i.observations.head_write_grant = false; }],
    ['fork_relationship_unverified', i => { i.observations.fork_relationship_approved = false; }],
    ['draft_route_unqualified', i => { i.observations.draft_route_qualified = false; }],
    ['publication_policy_changed', i => { i.observations.policy_revision = 'policy-2'; }],
  ]) {
    const input = fixture();
    mutate(input);
    const result = shortfall(input, expected);
    assert.equal(result.requested_operation, 'draft');
  }
  const defaultIsVisible = fixture();
  delete defaultIsVisible.selection.base_ref;
  defaultIsVisible.observations.base.ref = defaultIsVisible.presentation.default_ref;
  shortfall(defaultIsVisible, 'publication_binding_unavailable');
  const awaitingOwner = fixture();
  delete awaitingOwner.selection;
  shortfall(awaitingOwner, 'publication_binding_unavailable');

  const input = fixture();
  let calls = 0;
  Object.defineProperty(input, 'connector', { enumerable: true, get() { calls += 1; } });
  assert.throws(() => createPublicationPlan(input), /accessors/);
  assert.equal(calls, 0);
  const plan = createPublicationPlan(fixture());
  noEffect(plan);
  assert.equal(Object.hasOwn(plan, 'write'), false);
  assert.doesNotMatch(JSON.stringify(plan), /credential|transport|checkout|secret/);
});
