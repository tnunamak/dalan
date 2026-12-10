import { createHash } from 'node:crypto';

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
const refuse = (code, message) => Object.assign(new Error(message), { code });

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
export function freezeRequirements(assignment, ownerConfig) {
  const supplied = Object.hasOwn(assignment, 'required_acceptance_checks');
  const acceptance = supplied ? assignment.required_acceptance_checks : [];
  if (!validIds(acceptance)) {
    throw refuse('invalid_acceptance_checks', 'required_acceptance_checks must be a list of distinct named owner check IDs.');
  }
  const inputs = (assignment.inputs ?? []).filter(candidate => candidate?.github_repo !== undefined);
  const repo = inputs.length === 1 && typeof inputs[0].github_repo === 'string' &&
    /^[a-f0-9]{40}$/.test(inputs[0].base_sha ?? '') && assignment.execution_scope === 'implementation'
    ? inputs[0].github_repo : null;
  const entry = repo === null ? null : own(ownerConfig, repo);
  const configured = own(entry, 'verification_plan');
  if (configured === undefined) {
    if (acceptance.length) throw refuse('acceptance_check_not_authorized',
      'No owner verification plan authorizes requested acceptance checks for this pinned implementation.');
    return null;
  }
  const catalog = own(entry, 'checks');
  const allowed = own(configured, 'acceptance_checks') ?? [];
  if (!record(configured) || !safeId(configured.id) || !validVersion(configured.version) ||
      !validIds(configured.checks) || !validIds(allowed) || !record(catalog) ||
      [...configured.checks, ...allowed].some(checkId => !record(own(catalog, checkId)))) {
    throw refuse('owner_verification_plan_invalid', 'The owner verification plan or one of its check definitions is invalid.');
  }
  if (acceptance.some(checkId => !allowed.includes(checkId))) {
    throw refuse('acceptance_check_not_authorized', 'A requested acceptance check is not authorized by this repository’s owner verification plan.');
  }
  const checkDigests = Object.fromEntries([...new Set([...configured.checks,...acceptance])].map(checkId =>
    [checkId,fingerprint(catalog[checkId])]));
  return {
    repo,
    plan: {id:configured.id, version:configured.version, checks:[...configured.checks]},
    acceptance:[...acceptance], checkDigests
  };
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
  return frozen ? { plan:frozen.plan, acceptance:frozen.acceptance } : null;
}

// A newer version alone does not replace the frozen plan or invalidate a
// still-authorized unchanged definition. Removed IDs/permissions or changed
// definitions do invalidate it; the verifier must not substitute new commands.
export function isCheckStillPermitted(frozen, currentOwnerConfig, checkId) {
  if (!safeId(checkId) || !own(frozen?.checkDigests,checkId)) return false;
  const entry = own(currentOwnerConfig,frozen.repo);
  const plan = own(entry,'verification_plan');
  const current = own(own(entry,'checks'),checkId);
  if (!record(current) || !record(plan) || !validIds(plan.checks)) return false;
  const allowed = own(plan,'acceptance_checks') ?? [];
  if (!validIds(allowed)) return false;
  if (frozen.plan.checks.includes(checkId) && !plan.checks.includes(checkId)) return false;
  if (frozen.acceptance.includes(checkId) && !allowed.includes(checkId)) return false;
  return fingerprint(current) === frozen.checkDigests[checkId];
}
