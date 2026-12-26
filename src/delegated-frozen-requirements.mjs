import { createHash } from 'node:crypto';
import { normalizeOwnerCheck, isNamedCheck } from './projects.mjs';
import { DEFAULT_MIN_EVIDENCE } from './delegated-result-fields.mjs';
import { normalizeAreaCoverage } from './area-coverage.mjs';
import { BASE_ADVANCE, DEFAULT_BASE_ADVANCE, plainBranchName as validPrBase } from './publication-binding.mjs';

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
// The one exception is the owner's auto_draft setting, frozen as its own field (ownerSettingDraftTarget).
// The intent is frozen with the job whether or not an owner verification plan exists (W3-09): see freezePublication.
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

// What publication needs from the job, frozen once at admission and never changed (v3 W3-09, W3-11, W3-37). It is its own record
// because a job without an owner verification plan has no frozen_requirements row, and publication must still know what the
// requester declared, which branch the work was made on and what the owner chose for a moved base at that time.
export function migrateFrozenPublication(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS frozen_publication (
      request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
      fields TEXT NOT NULL CHECK(json_valid(fields))
    );
    CREATE TRIGGER IF NOT EXISTS frozen_publication_fixed BEFORE UPDATE ON frozen_publication
      BEGIN SELECT RAISE(ABORT,'frozen_publication_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS frozen_publication_no_direct_delete BEFORE DELETE ON frozen_publication
      WHEN EXISTS(SELECT 1 FROM assignments WHERE request_id=OLD.request_id)
      BEGIN SELECT RAISE(ABORT,'frozen_publication_immutable'); END;
  `);
}
// The branch the requester named at submit for the pinned repository (input field base_ref). Optional; a name that is not one valid
// branch name refuses at admission, so a bad value is never frozen.
export function pinnedBaseRef(assignment) {
  const inputs=(assignment.inputs??[]).filter(candidate=>candidate?.github_repo!==undefined);
  const value=inputs.length===1?inputs[0].base_ref:undefined;
  if(value===undefined) return undefined;
  if(!validPrBase(value)) throw refuse('invalid_base_ref','base_ref must be one branch name such as main (the branch the work was made on).');
  return value;
}
// M-509 (v3:577): a job that asks for a branch or a draft must carry a target someone selected: the branch the requester named
// (base_ref, frozen as pr_base), or the owner's enrolled binding for the repository (steward.json pr_base, `ownerPrBase`). Neither
// is refused here, at admission, never discovered at publication; nothing infers a target from the repository's default branch.
// A job that declares patch_only, or nothing, needs no target and stays patch-only.
export const PUBLICATION_TARGET_FIX = 'CLI: dalan submit --base BRANCH; MCP: set base_ref on the repository input';
export const OWNER_BINDING_INVALID_FIX = 'owner: set pr_base in steward.json to one branch name such as main; requester, meanwhile: ' + PUBLICATION_TARGET_FIX;
export function requirePublicationTarget(assignment,{ownerPrBase}={}) {
  const publication=publicationIntent(assignment);
  if(publication!=='branch'&&publication!=='draft') return;
  if(pinnedBaseRef(assignment)!==undefined||(typeof ownerPrBase==='string'&&validPrBase(ownerPrBase))) return;
  // An owner binding that exists but is not one valid branch name is the owner's to fix: say so, rather than "this job names none".
  if(ownerPrBase!==undefined&&ownerPrBase!==null)
    throw Object.assign(refuse('publication_binding_unavailable',`publication ${publication} needs a target branch, and the owner binding pr_base in steward.json (${JSON.stringify(String(ownerPrBase).slice(0,60))}) is not one valid branch name; Dalan never targets the repository's default branch on its own, so the job was not admitted`),{fix:OWNER_BINDING_INVALID_FIX});
  throw Object.assign(refuse('publication_binding_unavailable',`publication ${publication} needs a target branch, and this job names none; Dalan never targets the repository's default branch on its own, so the job was not admitted`),{fix:PUBLICATION_TARGET_FIX});
}
// pure: {publication?, base_ref?, base_advance}. `baseAdvance` is the owner's choice for this repository at this moment
// (steward.json), or undefined when the owner chose nothing; then v3:595's displayed default applies.
// `ownerPrBase` (R-084, v3:577): a branch/draft job that named no branch was admitted on the owner's enrolled binding, so that
// binding is frozen with the job as its target; materialize and dalan_publish read it from the job, never from steward.json later.
export function freezePublication(assignment,{baseAdvance,ownerPrBase}={}) {
  const publication=publicationIntent(assignment);
  const owned=(publication==='branch'||publication==='draft')&&typeof ownerPrBase==='string'&&validPrBase(ownerPrBase)?ownerPrBase:undefined;
  const baseRef=pinnedBaseRef(assignment)??owned;
  const advance=baseAdvance??DEFAULT_BASE_ADVANCE;
  if(!BASE_ADVANCE.includes(advance)) throw refuse('invalid_base_advance','base_advance must be allow_same_ref, archive_only or refuse.');
  // M-509 (R-143): when the target came from the owner's binding, not the requester, the record also says so (owner_pr_base).
  const ownerBase=pinnedBaseRef(assignment)===undefined?owned:undefined;
  return {...(publication!==undefined?{publication}:{}),...(baseRef!==undefined?{base_ref:baseRef}:{}),...(ownerBase!==undefined?{owner_pr_base:ownerBase}:{}),base_advance:advance};
}
// The owner may let Dalan open a draft for a job that said nothing about publication (steward.json auto_draft). Returns the target
// branch, or null: then the job stays what it is today, a patch. It never refuses a job. `patch_only` and `branch` never come through.
// An explicit `draft` means the same as silence when its target (`target`, as frozen) is a branch of the setting and the setting trusts
// the worker. For any other worker it stays an ordinary requested draft, with all that such a draft needs.
// `setting` is the owner's key for this repository and job, `bar` the rule every publication must pass.
export const OWNER_SETTING='owner_setting';
// Does this effect act on the owner's setting? A draft that the requester also asked for does so only when the steward opens it and the
// setting still names its branch (`named`). Otherwise it is an ordinary requested draft, with all that such a draft needs.
export const actsOnOwnerSetting=(requirements,automatic,named=true)=>requirements?.publication_by!==undefined&&(requirements.publication_asked!==true||automatic&&named);
export const trustsWorker=(setting,worker)=>typeof worker==='string'&&setting?.trusted_workers?.includes(worker)===true;
export function ownerSettingDraftTarget(assignment,{setting,bar,worker,execution,requirements,continues=false,target:asked}={}) {
  // Without a trusted worker only the owner's check can let the result through, so a job that gets no check is not marked.
  const tested=execution==='host'&&!!requirements?.plan;
  const intent=publicationIntent(assignment), trusted=trustsWorker(setting,worker);
  if(!setting||typeof bar!=='function'||!(intent===undefined||intent==='draft'&&trusted)||continues||!(tested||trusted)||
    assignment.execution_scope!=='implementation'||/^steward-(?:fix|merge)-/.test(assignment.request_id)||
    !bringsOneGithubInput(assignment)) return null;
  const target=intent==='draft'?asked:pinnedBaseRef(assignment)??setting.branches[0];
  return setting.branches.includes(target)&&!bar(assignment.inputs[0].github_repo,'draft')?target:null;
}
// A branch or a draft is promised only when it can be kept: `bar` is the rule that publication itself applies (publicationBar in
// patch-apply.mjs), asked for this repository and effect. With no rule to ask, or a job without exactly one repository, it is refused.
// Is one GitHub repository all that this job brings? An inline diff can hold unpublished text, and a protocol job has its own inputs.
export const bringsOneGithubInput=assignment=>Array.isArray(assignment?.inputs)&&assignment.inputs.length===1&&
  typeof assignment.inputs[0]?.github_repo==='string'&&assignment.inputs[0].input_patch===undefined&&assignment.protocol===undefined;
// `continues`: the job follows, corrects or replaces another job, so it can hold that job's result.
export function requirePublicationRoute(assignment,bar=()=>({message:'this bridge has no publication route'}),{continues=false}={}) {
  const effect=publicationIntent(assignment);
  if(effect!=='branch'&&effect!=='draft') return;
  const barred=continues?{message:'the job continues an earlier job, and only a job that starts from GitHub alone can be published'}
    :!bringsOneGithubInput(assignment)?{message:'the job must bring exactly one GitHub repository, without an inline diff or other content'}
      :pinnedBaseRef(assignment)===undefined?{message:'the job must name its target branch (base_ref)'}
        :bar(assignment.inputs[0].github_repo,effect);
  if(!barred) return;
  throw Object.assign(refuse('publication_route_unqualified',
    `Publication ${effect} is not available here: ${barred.message}. This job was not admitted. No branch or draft will be created.`),
    {fix:'If a sealed patch is enough, explicitly resubmit with publication: patch_only (CLI: --publication patch_only).'});
}
export function publicationScopeDigest(assignment) {
  return fingerprint({execution_scope:assignment.execution_scope,scope_paths:assignment.scope_paths??[],
    scope_text:assignment.scope_text??null,output_paths:assignment.output_paths??[]});
}
// Owner readback exposes only an opaque binding, never the owner identifier or request digest.
export function publicationSourceWitness(frozen, assignment, execution, deliveryAdapter, relationship) {
  const source=frozen?.source, pin=assignment?.inputs?.length===1?assignment.inputs[0]:null;
  if(source?.version!==1||!pin||source.work_id!==assignment.request_id||
    source.repository?.name!==pin.github_repo||source.repository?.oid!==pin.base_sha||
    source.scope_sha256!==publicationScopeDigest(assignment)||source.execution!==execution||
    source.delivery_mode!==deliveryAdapter||source.relationship_id!==relationship||
    source.disclosure!=='not_qualified') return null;
  return {source_sha256:fingerprint({source,publication:frozen.publication??null,base_ref:frozen.base_ref??null,
    owner_pr_base:frozen.owner_pr_base??null,base_advance:frozen.base_advance,
    ...(frozen.publication_by?{publication_by:frozen.publication_by}:{}),...(frozen.publication_asked?{publication_asked:true}:{})}),
    scope_sha256:source.scope_sha256,delivery_adapter:source.delivery_mode,
    operation:frozen.publication??null,base_ref:frozen.base_ref??null,base_advance:frozen.base_advance};
}
export function recordFrozenPublication(db, requestId, frozen) {
  if (!db.isTransaction) throw new Error('frozen publication requires the admission transaction');
  db.prepare('INSERT INTO frozen_publication(request_id,fields) VALUES(?,?)').run(requestId, JSON.stringify(frozen));
}
// A draft that only the owner's setting asks for is stored in its own field. A version that does not know the field reads a job that
// declared nothing, and publishes nothing; here it becomes a draft request that says who made it (publication_by). When the requester
// asked for that same draft too (publication_asked), a person may still publish it by name.
export function readFrozenPublication(db, requestId) {
  const row = db.prepare('SELECT fields FROM frozen_publication WHERE request_id=?').get(requestId);
  if(!row) return null;
  const {owner_setting_draft:draft,...frozen}=JSON.parse(row.fields);
  return draft?{...frozen,publication:'draft',base_ref:draft.base_ref,publication_by:OWNER_SETTING,...(frozen.publication==='draft'?{publication_asked:true}:{})}:frozen;
}

/**
 * Server-only client of the trusted owner checks.json snapshot.
 * Repository data and prose cannot define or authorize a check. The owner
 * may opt in each repo with verification_plan: {id,version,checks,
 * acceptance_checks: [allowed named checks]}. Both lists name existing
 * entries under the same owner-controlled repo's checks object.
 */
function acceptanceList(assignment, guidance = () => null) {
  const provided=Object.hasOwn(assignment,'required_acceptance_checks')?assignment.required_acceptance_checks:[];
  const invalid=Array.isArray(provided)?Array.from(provided).findIndex(value=>!safeId(value)):0;
  if (invalid!==-1) {
    const field=Array.isArray(provided)?`required_acceptance_checks[${invalid}]`:'required_acceptance_checks';
    const ids=guidance();
    const known=ids?.length ? `Authorized check IDs: ${ids.join(', ')}.` : ids ? 'This repository has no authorized acceptance check IDs.' : '';
    throw Object.assign(refuse('invalid_acceptance_checks',
      `${field} must ${Array.isArray(provided)?'be a named owner check ID':'be a JSON array of named owner check IDs'}, not free text or a command. ${known || 'Ask the repository owner for verification_plan.acceptance_checks.'} If you have no authorized IDs, omit this field.`),{acceptance_check:{index:Array.isArray(provided)&&invalid<=65535?invalid:null,allowed_ids:ids}});
  }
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
function acceptanceGuidance(assignment, ownerConfig) {
  const repo=pinnedImplementationRepo(assignment);
  if(repo===null) return null;
  const entry=own(ownerConfig,repo), plan=own(entry,'verification_plan'), catalog=own(entry,'checks');
  if(!record(plan)||!safeId(plan.id)||!validVersion(plan.version)||!record(catalog)||!validIds(plan.checks)) return null;
  try { evidenceMinimums(plan); } catch { return null; }
  if (own(plan,'allow_partial')!==undefined && typeof plan.allow_partial!=='boolean') return null;
  const ids=own(plan,'acceptance_checks')??[];
  if(!validIds(ids)||[...new Set([...plan.checks,...ids])].some(id=>!normalizedDefinition(catalog,id))) return null;
  return ids.slice(0,16);
}
export function freezeRequirements(assignment, ownerConfig) {
  const acceptance=acceptanceList(assignment,()=>acceptanceGuidance(assignment,ownerConfig));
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
  const rawCoverage=own(configured,'area_coverage');
  const areaCoverage=rawCoverage===undefined?null:normalizeAreaCoverage(rawCoverage,configured.checks,
    fingerprint({id:configured.id,version:configured.version,checks:configured.checks,coverage:rawCoverage}));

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
    ...(areaCoverage?{areaCoverage}:rawCoverage!==undefined?{areaCoverageUnavailable:'invalid_plan'}:{}),
    ...(setup.length?{setup_checks:setup}:{})};
}

/** Both preview and commit use this gate; optional plan problems do not reject old jobs. */
export function evaluateFrozenAdmission(assignment,options) {
  publicationIntent(assignment);
  // A branch or a draft is an obligation only when it is committed with the owner check plan that proves the patch (v3:551).
  // Without a frozen plan nothing commits it: the work still runs, and publication later refuses check_receipt_absent.
  return frozenPlan(assignment,options);
}
// A host job whose owner plan could not be read or validated at admission freezes this marker instead of a plan: no checks, and
// the reason the job's result gives (v3:48: a plan the owner approved is never reported as absent). Readers of the plan see none.
const PLAN_UNAVAILABLE_REASONS = Object.freeze({
  owner_verification_config_unavailable:'owner_verification_config_unavailable', owner_verification_plan_invalid:'owner_plan_invalid' });
const planUnavailable = (repo,code) => ({repo,plan_unavailable:PLAN_UNAVAILABLE_REASONS[code]});
// The reason when `value` is one of the typed reasons above, else null (a stale or foreign string is not a reason any reader recognizes).
export const knownPlanUnavailable = value => Object.values(PLAN_UNAVAILABLE_REASONS).includes(value) ? value : null;
// What a receipt records when an owner plan was frozen but its record cannot be read: the plan exists, so it is never reported as absent.
export const UNREADABLE_PLAN_REASON = PLAN_UNAVAILABLE_REASONS.owner_verification_plan_invalid;
function frozenPlan(assignment,{execution,readConfig,onWarning=()=>{}}) {
  const acceptance=acceptanceList(assignment,()=>{
    if(!pinnedImplementationRepo(assignment)) return null;
    try { return acceptanceGuidance(assignment,readConfig()); } catch { return null; }
  });
  if(!acceptance.length&&(execution!=='host'||!pinnedImplementationRepo(assignment))) return null;
  if(!pinnedImplementationRepo(assignment)) return freezeRequirements(assignment,{});
  let config;
  try { config=readConfig(); }
  catch {
    if(acceptance.length) throw refuse('owner_verification_config_unavailable','The owner verification configuration could not authorize the named acceptance checks.');
    onWarning('owner_verification_config_unavailable');
    return planUnavailable(pinnedImplementationRepo(assignment),'owner_verification_config_unavailable');
  }
  try { return freezeRequirements(assignment,config); }
  catch(error) {
    if(acceptance.length||error.code!=='owner_verification_plan_invalid') throw error;
    onWarning(error.code);
    return planUnavailable(pinnedImplementationRepo(assignment),error.code);
  }
}

export function recordFrozenRequirements(db, requestId, frozen) {
  if (!db.isTransaction) throw new Error('frozen requirements require the admission transaction');
  if (frozen) db.prepare('INSERT INTO frozen_requirements(request_id,fields) VALUES(?,?)')
    .run(requestId, JSON.stringify(frozen));
}

const readFrozenRecord = (db, requestId) => {
  const row = db.prepare('SELECT fields FROM frozen_requirements WHERE request_id=?').get(requestId);
  return row ? JSON.parse(row.fields) : null;
};
// The frozen plan, or null when none was frozen, including a plan_unavailable marker: it holds no checks to run or permit.
export function readFrozenRequirements(db, requestId) {
  const frozen = readFrozenRecord(db, requestId);
  return frozen && Object.hasOwn(frozen, 'plan_unavailable') ? null : frozen;
}
// The typed reason a host job's owner plan could not be frozen at admission, or null. A marker whose reason is not a known typed
// reason still proves a plan was frozen unavailable, so it reads as the generic unreadable reason, never as no plan.
export function readFrozenPlanUnavailable(db, requestId) {
  const frozen=readFrozenRecord(db, requestId);
  if(!frozen||!Object.hasOwn(frozen,'plan_unavailable')) return null;
  return knownPlanUnavailable(frozen.plan_unavailable)??UNREADABLE_PLAN_REASON;
}

// What a reader of the job sees of the frozen record: the owner plan (when there is one) and what publication needs. A job admitted
// before frozen_publication existed has no such record: its intent is the one its plan froze, it has no recorded base branch and no
// base_advance, which publishes as `refuse` (v3:595, unbound legacy intent gets no automatic widening).
// `planUnavailable` is the typed reason readFrozenPlanUnavailable gives when readFrozenRequirements returned null for a marker record; a marker
// record passed as `frozen` is read the same way. Either shows as `plan_unavailable` (no plan, no acceptance), never as a plan that is absent.
export function publicFrozenRequirements(frozen, publication=null, planUnavailable=null) {
  const marker=frozen&&Object.hasOwn(frozen,'plan_unavailable');
  const unavailable=marker
    ? knownPlanUnavailable(frozen.plan_unavailable)??knownPlanUnavailable(planUnavailable)??UNREADABLE_PLAN_REASON
    : knownPlanUnavailable(planUnavailable);
  if(marker) frozen=null;
  const intent=publication ? publication.publication : frozen?.publication;
  const parts={
    ...(intent!==undefined?{publication:intent}:{}),
    ...(publication?.publication_by?{publication_by:publication.publication_by}:{}),...(publication?.publication_asked?{publication_asked:true}:{}),
    ...(publication?.base_ref!==undefined?{pr_base:publication.base_ref}:{}),
    ...(publication?.owner_pr_base!==undefined?{owner_pr_base:publication.owner_pr_base}:{}),
    ...(publication?.base_advance!==undefined?{base_advance:publication.base_advance}:{}),
  };
  if(!frozen&&!publication&&!unavailable) return null;
  return {...(frozen?{plan:frozen.plan,acceptance:frozen.acceptance}:{}),...(!frozen&&unavailable?{plan_unavailable:unavailable}:{}),...parts};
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
