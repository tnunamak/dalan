import { createHash } from 'node:crypto';

/**
 * Pure, explicit owner-invoked publication planning. This is not a writer.
 *
 * API: createPublicationPlan({ selection, candidate, presentation }). The caller
 * must authenticate the owner and obtain immutable metadata before calling.
 * selection.binding pins the candidate.binding fields below; neither is inferred
 * from lifecycle observations. selection.required_checks and verified_receipts
 * are independently owner-selected evidence, not copied from worker assertions.
 * The planner checks consistency, not authenticity, freshness or remote state.
 * A coherent forgery cannot be authenticated by this data-only boundary.
 *
 * Inputs are plain JSON data (not executable objects). Only github.com, exact
 * same-repository/source-base planning and a new branch plus draft PR are
 * supported in v1. Rebase, forks, other hosts and other operations fail closed.
 * Text fields are plain text; consumers must not interpret them as HTML or shell.
 * canonical_json ends in LF; sha256 covers exactly its UTF-8 bytes, excluding the
 * digest envelope. Branch identity binds the version, full binding and PR text.
 * Evidence changes may change plan bytes but do not create another branch intent.
 */
export const PLANNER_VERSION = 'dalan-publish-plan/1';

const BINDING_KEYS = ['request_id', 'result_receipt', 'artifact_id', 'artifact_sha256',
  'source_base_sha', 'source_repository', 'target_repository', 'target_base_ref',
  'target_base_sha', 'intended_operation'];
const OBSERVATIONS = ['finished', 'accepted', 'applied', 'repository_read_admitted', 'tool_success'];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const fail = message => { throw new TypeError(message); };
const hash = text => createHash('sha256').update(text, 'utf8').digest('hex');

const MAX_JSON_TEXT_BYTES = 1024 * 1024;
const MAX_JSON_OBJECT_KEYS = 256;
const MAX_JSON_KEY_BYTES = 256;
function chargeText(budget, bytes) {
  budget.textBytes += bytes;
  if (budget.textBytes > MAX_JSON_TEXT_BYTES) fail('JSON input exceeds text byte budget');
}

// Copy only data descriptors; toJSON and accessors are never evaluated.
function jsonData(value, ancestors = new Set(), budget = { nodes: 0, textBytes: 0 }, depth = 0) {
  if (++budget.nodes > 20000 || depth > 24) fail('JSON input exceeds bounds');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length > 50000) fail('JSON string exceeds bounds');
    chargeText(budget, Buffer.byteLength(value));
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object') fail('plain JSON data required');
  if (ancestors.has(value)) fail('cyclic JSON input');
  const array = Array.isArray(value), proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) fail('plain JSON data required');
  const size = array ? Object.getOwnPropertyDescriptor(value, 'length').value : 0;
  if (array && size > 1000) fail('dense bounded JSON array required');
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== size + 1) fail('dense bounded JSON array required');
  if (!array && keys.length > MAX_JSON_OBJECT_KEYS) fail('JSON object exceeds key count');
  const fields = new Map();
  for (const key of keys) {
    if (typeof key !== 'string') fail('JSON symbol keys are unsupported');
    if (['__proto__', 'constructor', 'prototype'].includes(key)) fail('unsafe JSON key');
    if (!array) {
      if (key.length > MAX_JSON_KEY_BYTES) fail('JSON key exceeds byte limit');
      const bytes = Buffer.byteLength(key);
      if (bytes > MAX_JSON_KEY_BYTES) fail('JSON key exceeds byte limit');
      chargeText(budget, bytes);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || (!descriptor.enumerable && !(array && key === 'length'))) fail('JSON data descriptors required; no accessors');
    fields.set(key, descriptor.value);
  }
  ancestors.add(value);
  let result;
  if (array) {
    result = [];
    for (let n = 0; n < size; n++) {
      const key = String(n);
      if (!fields.has(key)) fail('dense JSON array required');
      result.push(jsonData(fields.get(key), ancestors, budget, depth + 1));
    }
  } else {
    result = {};
    for (const key of keys.sort(compare)) {
      result[key] = jsonData(fields.get(key), ancestors, budget, depth + 1);
    }
  }
  ancestors.delete(value);
  return result;
}

function shape(value, required, optional, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label}: object required`);
  for (const key of required) if (!Object.hasOwn(value, key)) fail(`${label}.${key}: required`);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) fail(`${label}: unknown field ${key}`);
  return value;
}

function matches(value, pattern, label, maximum = 256) {
  if (typeof value !== 'string' || value.length > maximum || !pattern.test(value)) fail(`${label}: invalid value`);
  return value;
}

const id = (value, label) => matches(value, /^[A-Za-z0-9][A-Za-z0-9_-]*$/, label, 128);
const commit = (value, label) => matches(value, /^[a-f0-9]{40}$/, label, 40);
const digest = (value, label) => matches(value, /^[a-f0-9]{64}$/, label, 64);

function repository(value, label) {
  shape(value, ['host', 'id', 'owner_id', 'owner', 'name'], [], label);
  if (value.host !== 'github.com') fail(`${label}.host: unsupported host; URLs are not accepted`);
  matches(value.id, /^[1-9][0-9]*$/, `${label}.id`, 32);
  matches(value.owner_id, /^[1-9][0-9]*$/, `${label}.owner_id`, 32);
  matches(value.owner, /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/, `${label}.owner`, 39);
  matches(value.name, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/, `${label}.name`, 100);
  if (value.owner.includes('--') || value.name.includes('..') || value.name.endsWith('.') || /\.git$/i.test(value.name)) fail(`${label}: traversal-like name`);
  return value;
}

function baseRef(value, label) {
  matches(value, /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/, label, 240);
  if (value.includes('..') || value.endsWith('.') || value.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) fail(`${label}: invalid ref`);
  return value;
}

function binding(value, label) {
  shape(value, BINDING_KEYS, [], label);
  for (const key of ['request_id', 'result_receipt', 'artifact_id']) id(value[key], `${label}.${key}`);
  digest(value.artifact_sha256, `${label}.artifact_sha256`);
  commit(value.source_base_sha, `${label}.source_base_sha`);
  commit(value.target_base_sha, `${label}.target_base_sha`);
  repository(value.source_repository, `${label}.source_repository`);
  repository(value.target_repository, `${label}.target_repository`);
  baseRef(value.target_base_ref, `${label}.target_base_ref`);
  if (value.intended_operation !== 'create-branch-and-draft-pr') fail(`${label}: unsupported intended operation`);
  return value;
}

function setOfIds(value, label) {
  if (!Array.isArray(value) || value.length > 128) fail(`${label}: bounded array required`);
  const result = value.map(item => id(item, label)).sort(compare);
  if (new Set(result).size !== result.length) fail(`${label}: duplicate value`);
  return result;
}

function text(value, label, maximum, multiline) {
  if (typeof value !== 'string' || value.length > maximum || (!multiline && !value.trim())) fail(`${label}: invalid text`);
  const controls = multiline ? /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/ : /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
  if (controls.test(value) || !value.isWellFormed()) fail(`${label}: unsafe text controls`);
  return value;
}

function canonical(value) {
  const sort = item => Array.isArray(item) ? item.map(sort) : item && typeof item === 'object'
    ? Object.fromEntries(Object.keys(item).sort(compare).map(key => [key, sort(item[key])])) : item;
  return JSON.stringify(sort(value)).replace(/[<>&\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`) + '\n';
}

function frozen(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); }
  return value;
}

// Human-readable literal text, deliberately not Markdown, HTML or shell quoting.
function literal(value) {
  return JSON.stringify(value).replace(/[<>&`$\[\]()*_#!|~@\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function evidence(candidate, selection, bound) {
  const required = setOfIds(selection.required_checks ?? [], 'selection.required_checks');
  const selectedReceipts = setOfIds(selection.verified_receipts ?? [], 'selection.verified_receipts');
  const raw = candidate.checks ?? [];
  if (!Array.isArray(raw) || raw.length > 128) fail('candidate.checks: bounded array required');
  const blockers = [], checks = [], ids = new Set(), receipts = new Set();
  const block = (code, check_id = null) => blockers.push({ code, check_id });
  if (candidate.artifact_sealed !== true) block('artifact_not_sealed');
  if (required.length === 0) block('required_check_policy_missing');
  for (const rawCheck of raw) {
    shape(rawCheck, ['check_id', 'status'], ['receipt_id', 'provenance', 'binding'], 'check');
    const check_id = id(rawCheck.check_id, 'check.check_id');
    if (ids.has(check_id)) fail('duplicate check_id');
    ids.add(check_id);
    if (!['passed', 'failed', 'skipped', 'pending'].includes(rawCheck.status)) fail('check.status: invalid status');
    const receipt_id = rawCheck.receipt_id == null ? null : id(rawCheck.receipt_id, 'check.receipt_id');
    if (receipt_id && receipts.has(receipt_id)) fail('duplicate evidence receipt');
    if (receipt_id) receipts.add(receipt_id);
    const provenance = rawCheck.provenance ?? null;
    if (provenance) {
      shape(provenance, ['kind', 'actor_id'], [], 'check.provenance');
      id(provenance.actor_id, 'check.provenance.actor_id');
      if (!['owner-verified', 'worker-attested', 'tool-reported'].includes(provenance.kind)) fail('check.provenance: invalid kind');
    }
    const checkBinding = rawCheck.binding == null ? null : binding(rawCheck.binding, 'check.binding');
    if (rawCheck.status !== 'passed') block(`check_${rawCheck.status}`, check_id);
    if (checkBinding === null || canonical(checkBinding) !== canonical(bound)) block('check_binding_mismatch', check_id);
    if (provenance?.kind !== 'owner-verified') block('check_not_owner_verified', check_id);
    if (receipt_id === null || !selectedReceipts.includes(receipt_id)) block('check_receipt_not_owner_selected', check_id);
    checks.push({ check_id, receipt_id, status: rawCheck.status, provenance, binding: checkBinding });
  }
  for (const checkId of required) if (!ids.has(checkId)) block('required_check_missing', checkId);
  for (const receipt of selectedReceipts) if (!receipts.has(receipt)) block('selected_receipt_missing', receipt);
  checks.sort((a, b) => compare(a.check_id, b.check_id));
  blockers.sort((a, b) => compare(a.check_id ?? '', b.check_id ?? '') || compare(a.code, b.code));
  return {
    status: blockers.length ? 'blocked' : 'owner-evidence-satisfied',
    independently_verified: false,
    basis: 'Owner-selected receipts and supplied provenance only; the planner does not authenticate or run checks.',
    required_checks: required, owner_selected_receipts: selectedReceipts, checks, blockers,
  };
}

const PUBLICATION_REF_KEYS = [
  'owner_id', 'forge_id', 'head_namespace_id', 'head_repo_id', 'base_namespace_id', 'base_repo_id',
  'base_ref', 'original_base_oid', 'work_id', 'generation', 'candidate_commit_oid',
];
const PUBLICATION_BINDING_KEYS = [...PUBLICATION_REF_KEYS, 'object_format', 'operation', 'base_advance', 'policy_revision'];
const PUBLICATION_ADVANCE_POLICIES = ['allow_same_ref', 'archive_only', 'refuse'];
const validPublicationId = value => typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value)
  && !/[\s\u0000-\u001f\u007f]/.test(value);
const validPublicationOid = value => typeof value === 'string' && value.length === 40 && /^[a-f0-9]{40}$/.test(value);

// This additive preview consumes already supplied, read-only observations. They
// attest to nothing here: neither a bound proposal nor a plausible observation
// is a publication grant, and no branch or draft is created. A later checked
// stage can pass ref_identity to the independent pure encoder.
function publicationBindingPreview(data) {
  shape(data, ['kind'], ['selection', 'observations', 'previous_binding', 'presentation'], 'input');
  const selected = data.selection;
  if (selected !== undefined) shape(selected, [], PUBLICATION_BINDING_KEYS, 'selection');
  const operation = ['branch', 'draft'].includes(selected?.operation) ? selected.operation : null;
  const common = {
    mode: 'dry-run', authorized_to_publish: false, execution: 'not-executed', receipt_kind: 'plan-only',
    requested_operation: operation, suggested_base_advance: operation === 'draft' ? 'allow_same_ref' : null,
  };
  const unavailable = code => frozen({ ...common, status: 'patch-only-proposal', code, binding: null });
  if (!selected || operation === null) return unavailable('publication_binding_unavailable');
  if (selected.forge_id !== 'github.com') return unavailable('forge_unsupported');
  if (selected.object_format !== 'sha1') return unavailable('object_format_unsupported');
  for (const k of ['owner_id', 'head_namespace_id', 'head_repo_id', 'base_namespace_id', 'base_repo_id', 'work_id', 'policy_revision']) {
    if (!validPublicationId(selected[k])) return unavailable('publication_binding_unavailable');
  }
  if (!validPublicationOid(selected.original_base_oid) || !validPublicationOid(selected.candidate_commit_oid)
      || !Number.isSafeInteger(selected.generation) || selected.generation < 1) return unavailable('publication_binding_unavailable');
  try { baseRef(selected.base_ref, 'selection.base_ref'); } catch { return unavailable('publication_binding_unavailable'); }
  if (data.previous_binding !== undefined && canonical(data.previous_binding) !== canonical(selected)) return unavailable('binding_changed');
  if (!PUBLICATION_ADVANCE_POLICIES.includes(selected.base_advance)) return unavailable('base_advance_selection_required');
  if (!data.observations) return unavailable('publication_binding_unavailable');

  const observed = shape(data.observations, [], [
    'base', 'head', 'policy_revision', 'candidate_objects_available', 'head_write_grant',
    'fork_relationship_approved', 'draft_route_qualified',
  ], 'observations');
  if (!observed.base || !observed.head) return unavailable('publication_binding_unavailable');
  const base = shape(observed.base, [], ['namespace_id', 'repo_id', 'ref', 'oid', 'continuity'], 'observations.base');
  const head = shape(observed.head, [], ['namespace_id', 'repo_id'], 'observations.head');
  if (base.namespace_id !== selected.base_namespace_id || base.repo_id !== selected.base_repo_id
      || base.ref !== selected.base_ref) return unavailable('base_identity_changed');
  if (head.namespace_id !== selected.head_namespace_id || head.repo_id !== selected.head_repo_id) {
    return unavailable('head_identity_changed');
  }
  if (observed.policy_revision !== selected.policy_revision) return unavailable('publication_policy_changed');
  if (observed.candidate_objects_available !== true) return unavailable('candidate_objects_unavailable');
  if (observed.head_write_grant !== true) return unavailable('head_write_grant_unverified');
  const fork = selected.head_repo_id !== selected.base_repo_id || selected.head_namespace_id !== selected.base_namespace_id;
  if (fork && observed.fork_relationship_approved !== true) return unavailable('fork_relationship_unverified');
  if (operation === 'draft' && observed.draft_route_qualified !== true) return unavailable('draft_route_unqualified');

  if (!validPublicationOid(base.oid)) return unavailable('base_continuity_unverified');
  let disposition = 'exact_base';
  if (base.oid === selected.original_base_oid) {
    if (base.continuity !== 'same') return unavailable('base_continuity_unverified');
  } else {
    if (base.continuity !== 'descendant') return unavailable('base_continuity_unverified');
    if (selected.base_advance === 'refuse') return unavailable('base_advanced_refused');
    if (selected.base_advance === 'archive_only') {
      if (operation === 'draft') return unavailable('draft_requires_current_base');
      disposition = 'archive_only';
    } else disposition = 'same_ref_advanced';
  }
  return frozen({
    ...common, status: 'bound-preview', disposition, binding: selected, observed_base_oid: base.oid,
    ref_identity: PUBLICATION_REF_KEYS.map(key => selected[key]),
  });
}

export function createPublicationPlan(input) {
  const data = jsonData(input);
  if (data?.kind === 'publication-binding/v1') return publicationBindingPreview(data);
  shape(data, ['selection', 'candidate', 'presentation'], [], 'input');
  shape(data.selection, ['binding'], ['required_checks', 'verified_receipts'], 'selection');
  shape(data.candidate, ['binding'], ['checks', 'artifact_sealed', 'observations'], 'candidate');
  shape(data.presentation, ['title', 'body'], [], 'presentation');
  const selected = binding(data.selection.binding, 'selection.binding');
  const supplied = binding(data.candidate.binding, 'candidate.binding');
  if (canonical(selected) !== canonical(supplied)) fail('selection/candidate binding mismatch');
  if (canonical(selected.source_repository) !== canonical(selected.target_repository)) fail('same repository required; no implicit fork');
  if (selected.source_base_sha !== selected.target_base_sha) fail('source/target base mismatch; no implicit rebase');
  if (data.candidate.artifact_sealed !== undefined && typeof data.candidate.artifact_sealed !== 'boolean') fail('candidate.artifact_sealed: boolean required');
  const observations = data.candidate.observations ?? {};
  shape(observations, [], OBSERVATIONS, 'candidate.observations');
  for (const value of Object.values(observations)) if (typeof value !== 'boolean') fail('observation: boolean required');
  const presentation = {
    title: text(data.presentation.title, 'presentation.title', 200, false),
    body: text(data.presentation.body, 'presentation.body', 20000, true),
  };
  const intentDigest = hash(canonical({ planner_version: PLANNER_VERSION, binding: selected, presentation }));
  // Outside dalan/: dalan/<id> is a legacy Dalan job branch, and a plan branch
  // must never be read back as a job id by the steward.
  const branchName = `dalan-plan/${intentDigest}`;
  const branchRef = `refs/heads/${branchName}`;
  if (selected.target_base_ref === branchRef) fail('proposed branch must differ from target base ref');
  const verification = evidence(data.candidate, data.selection, selected);
  const plan = {
    schema_version: 1, planner_version: PLANNER_VERSION, mode: 'dry-run', authorized_to_publish: false,
    execution: 'not-executed', receipt_kind: 'plan-only', intent_sha256: intentDigest,
    binding: selected, observations,
    branch: { name: branchName, ref: branchRef, source_base_sha: selected.source_base_sha,
      artifact_id: selected.artifact_id, artifact_sha256: selected.artifact_sha256,
      resulting_commit_sha: null, existence: 'not-checked', update_existing: false },
    pull_request: { repository: selected.target_repository, base_ref: selected.target_base_ref,
      base_sha: selected.target_base_sha, head_ref: branchRef, draft: true, content_format: 'plain-text',
      title_text: presentation.title, body_text: presentation.body },
    verification,
    limitations: [
      'This is a plan, not publication authority or an executed-write receipt.',
      'No patch bytes, resulting commit, remote ref freshness or branch availability were checked.',
      'A human must review the exact artifact and current target, obtain separate publication authority, and create any branch or draft PR independently.',
      'Acceptance, application, finish, read admission and tool success grant no publication authority.',
    ],
  };
  const canonical_json = canonical(plan);
  const explanation = [
    'DRY RUN ONLY — not authorized to publish; nothing executed.',
    `Repository: ${literal(`${selected.target_repository.host}/${selected.target_repository.owner}/${selected.target_repository.name}`)} (ID ${selected.target_repository.id}).`,
    `Proposed branch: ${literal(branchRef)}; target: ${literal(selected.target_base_ref)} at ${selected.target_base_sha}.`,
    `Artifact: ${literal(selected.artifact_id)} SHA-256 ${selected.artifact_sha256}; result: ${literal(selected.result_receipt)}.`,
    `Draft PR title (literal text): ${literal(presentation.title)}`,
    `Draft PR body (literal text): ${literal(presentation.body)}`,
    `Evidence: ${verification.status}. ${verification.basis}`,
    ...verification.blockers.map(item => `Blocker: ${item.code}${item.check_id ? ` (${literal(item.check_id)})` : ''}.`),
    ...plan.limitations,
  ].join('\n') + '\n';
  return frozen({ plan, canonical_json, sha256: hash(canonical_json), explanation });
}
