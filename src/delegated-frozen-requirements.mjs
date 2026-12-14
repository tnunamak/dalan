import { createHash } from 'node:crypto';
import { normalizeOwnerCheck, isNamedCheck } from './projects.mjs';
import { DEFAULT_MIN_EVIDENCE } from './delegated-result-fields.mjs';

const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_.\/-]{1,128}$/.test(value) &&
  !['__proto__','constructor','prototype'].includes(value);
const validVersion = value => safeId(value) || (Number.isSafeInteger(value) && value >= 0);
const validIds = value => Array.isArray(value) && value.length <= 64 &&
  Array.from(value).every(safeId) && new Set(value).size === value.length;
const own = (obj, key) => obj && Object.hasOwn(obj, key) ? obj[key] : undefined;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const canonical = value => Array.isArray(value) ? value.map(canonical) : record(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key,canonical(value[key])])) : value;
const fingerprint = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export function matchesFrozenDefinition(frozen,checkId,spec) {
  const expected=own(frozen?.checkDigests,checkId);
  return typeof expected==='string'&&record(spec)&&fingerprint(spec)===expected;
}
export function verificationLaunchRefusal(frozen,checkId,execution,spec=null) {
  if(execution!=='host') return 'host_execution_not_admitted';
  if(isNamedCheck(checkId)) return 'verification_definition_changed';
  if(spec!==null&&!matchesFrozenDefinition(frozen,checkId,spec)) return 'verification_definition_changed';
  if(spec?.install_argv) return 'verification_install_unsupported';
  return null;
}
const refuse = (code, message) => Object.assign(new Error(message), { code });

// What the requester asks Dalan to do with a checked patch (v3:551). patch_only: the patch only, never pushed.
// branch: a branch, never a pull request. draft: a draft pull request. Absent means nothing was declared,
// and it stays absent in the frozen record: publication then refuses with publication_intent_not_declared.
export const PUBLICATION_INTENTS = Object.freeze(['patch_only', 'branch', 'draft']);
export function publicationIntent(assignment) {
  if (!Object.hasOwn(assignment, 'publication')) return undefined;
  if (!PUBLICATION_INTENTS.includes(assignment.publication))
    throw refuse('invalid_publication', 'publication must be patch_only, branch or draft.');
  return assignment.publication;
}

function evidenceMinimums(plan) {
  if (!Object.hasOwn(plan,'min_evidence')) return {};
  const map = plan.min_evidence;
  if (!record(map) || Object.entries(map).some(([id,value]) =>
    !plan.checks.includes(id) || !['attested_exit','observed_cases'].includes(value))) {
    throw refuse('owner_verification_min_evidence_invalid',
      'The owner verification plan min_evidence must map required check IDs to attested_exit or observed_cases.');
  }
  return Object.fromEntries(Object.entries(map));
}

export function migrateFrozenRequirements(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS frozen_requirements (
      request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
      fields TEXT NOT NULL CHECK(json_valid(fields))
    );
  `);
}

/**
 * Server-only client of the trusted owner checks.json snapshot.
 * Repository data and prose cannot define or authorize a check. The owner
 * may opt in each repo with verification_plan: {id,version,checks,
 * acceptance_checks: [allowed named checks]}. Both lists name existing
 * entries under the same owner-controlled repo's checks object.
 */
function acceptanceList(assignment) {
  const provided=Object.hasOwn(assignment,'required_acceptance_checks')?assignment.required_acceptance_checks:[];
  if(!Array.isArray(provided)||!Array.from(provided).every(safeId))
    throw refuse('invalid_acceptance_checks','required_acceptance_checks must be a list of named owner check IDs.');
  return [...new Set(provided)];
}
function pinnedImplementationRepo(assignment) {
  const inputs=(assignment.inputs??[]).filter(candidate=>candidate?.github_repo!==undefined);
  return inputs.length===1&&typeof inputs[0].github_repo==='string'&&
    /^[a-f0-9]{40}$/i.test(inputs[0].base_sha??'')&&assignment.execution_scope==='implementation'
    ? inputs[0].github_repo:null;
}
// The definition a launch compares with (hostCheckAuthorization), so an owner setup command is part of the frozen digest.
// first_party_build stays out of it: verification still refuses such a check as a changed definition, as before.
function normalizedDefinition(catalog, checkId) {
  try {
    const { first_party_build, ...definition } = normalizeOwnerCheck(own(catalog,checkId),checkId);
    return definition;
  }
  catch { return null; } // raw argv and config errors are never requester text
}
export function freezeRequirements(assignment, ownerConfig) {
  const acceptance=acceptanceList(assignment);
  const publication=publicationIntent(assignment);
  const repo=pinnedImplementationRepo(assignment);
  const entry=repo===null?null:own(ownerConfig,repo);
  const configured=own(entry,'verification_plan');
  if(configured==null) {
    if(acceptance.length) throw refuse('acceptance_check_not_authorized',
      'No owner verification plan authorizes requested acceptance checks for this pinned implementation.');
    return null;
  }
  const catalog=own(entry,'checks');
  const allowed=own(configured,'acceptance_checks')??[];
  if(!record(configured)||!safeId(configured.id)||!validVersion(configured.version)||
    !validIds(configured.checks)||!validIds(allowed)||!record(catalog)) {
    throw refuse('owner_verification_plan_invalid','The owner verification plan or one of its check definitions is invalid.');
  }
  const minEvidence = evidenceMinimums(configured);
  if (own(configured,'allow_partial') !== undefined && typeof configured.allow_partial !== 'boolean') {
    throw refuse('owner_verification_plan_invalid','The owner verification plan allow_partial must be a boolean.');
  }
  if (acceptance.some(checkId => !allowed.includes(checkId))) {
    throw refuse('acceptance_check_not_authorized', 'A requested acceptance check is not authorized by this repository’s owner verification plan.');
  }
  const normalized=new Map([...new Set([...configured.checks,...acceptance])].map(checkId=>
    [checkId,normalizedDefinition(catalog,checkId)]));
  if([...normalized.values()].some(check=>!check))
    throw refuse('owner_verification_plan_invalid','The owner verification plan or one of its check definitions is invalid.');
  const checkDigests=Object.fromEntries([...normalized].map(([checkId,definition])=>[checkId,fingerprint(definition)]));
  // Admission reports how each frozen check gets its dependencies, from this same read of the plan.
  // An invalid setup already refused the plan above, so every listed setup is ready.
  const setup=[...normalized].filter(([,definition])=>definition.setup).map(([checkId])=>checkId);
  return {repo,plan:{id:configured.id,version:configured.version,checks:[...configured.checks],
    ...(Object.keys(minEvidence).length ? {min_evidence:minEvidence} : {}),
    ...(own(configured,'allow_partial')===true?{allow_partial:true}:{})},
    acceptance:[...acceptance],checkDigests,
    ...(setup.length?{setup_checks:setup}:{}),
    ...(publication!==undefined?{publication}:{})};
}

/** Both preview and commit use this gate; optional plan problems do not reject old jobs. */
export function evaluateFrozenAdmission(assignment,options) {
  const publication=publicationIntent(assignment);
  const frozen=frozenPlan(assignment,options);
  // A branch or a draft is an obligation only when it is committed with the owner check plan that proves the patch (v3:551).
  // Without a frozen plan nothing can commit it, so the request is refused now rather than at publication.
  if(frozen===null&&(publication==='branch'||publication==='draft')) throw refuse('publication_not_committable',
    'A branch or draft publication needs host-run implementation work on one pinned repository whose owner check plan is on (dalan checks enable OWNER/REPO). Leave publication out or use patch_only.');
  return frozen;
}
function frozenPlan(assignment,{execution,readConfig,onWarning=()=>{}}) {
  const acceptance=acceptanceList(assignment);
  if(!acceptance.length&&(execution!=='host'||!pinnedImplementationRepo(assignment))) return null;
  if(!pinnedImplementationRepo(assignment)) return freezeRequirements(assignment,{});
  let config;
  try { config=readConfig(); }
  catch {
    if(acceptance.length) throw refuse('owner_verification_config_unavailable','The owner verification configuration could not authorize the named acceptance checks.');
    onWarning('owner_verification_config_unavailable');
    return null;
  }
  try { return freezeRequirements(assignment,config); }
  catch(error) {
    if(acceptance.length||error.code!=='owner_verification_plan_invalid') throw error;
    onWarning(error.code);
    return null;
  }
}

export function recordFrozenRequirements(db, requestId, frozen) {
  if (!db.isTransaction) throw new Error('frozen requirements require the admission transaction');
  if (frozen) db.prepare('INSERT INTO frozen_requirements(request_id,fields) VALUES(?,?)')
    .run(requestId, JSON.stringify(frozen));
}

export function readFrozenRequirements(db, requestId) {
  const row = db.prepare('SELECT fields FROM frozen_requirements WHERE request_id=?').get(requestId);
  return row ? JSON.parse(row.fields) : null;
}

export function publicFrozenRequirements(frozen) {
  return frozen ? { plan:frozen.plan, acceptance:frozen.acceptance,
    ...(frozen.publication!==undefined?{publication:frozen.publication}:{}) } : null;
}

// The receipt must name the frozen plan version. Current policy can keep
// authorizing that same exact definition after a version bump, but a new
// plan identity or a changed normalized command cannot be substituted.
export function isCheckStillPermitted(frozen,currentOwnerConfig,checkId) {
  if(!safeId(checkId)||!own(frozen?.checkDigests,checkId)) return false;
  const entry=own(currentOwnerConfig,frozen.repo);
  const plan=own(entry,'verification_plan');
  if(!record(plan)||plan.id!==frozen.plan.id||!validVersion(plan.version)||!validIds(plan.checks)) return false;
  const allowed=own(plan,'acceptance_checks')??[];
  if(!validIds(allowed)) return false;
  const planPermission=frozen.plan.checks.includes(checkId)&&plan.checks.includes(checkId);
  const acceptancePermission=frozen.acceptance.includes(checkId)&&allowed.includes(checkId);
  if(!(planPermission||acceptancePermission)) return false;
  let minima;
  try { minima = evidenceMinimums(plan); } catch { return false; }
  if ((own(minima,checkId)??DEFAULT_MIN_EVIDENCE) !==
      (own(frozen.plan.min_evidence,checkId)??DEFAULT_MIN_EVIDENCE)) return false;
  const definition=normalizedDefinition(own(entry,'checks'),checkId);
  return Boolean(definition&&fingerprint(definition)===frozen.checkDigests[checkId]);
}
