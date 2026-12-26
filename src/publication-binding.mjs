import { createHash } from 'node:crypto';

// The names a publication is bound to at admission and at reserve (v3 W3: base_advance, the base branch, the binding record).
// One small module with no dependencies, so the bridge store and the owner-side publish path read the same rules.

// A branch name the pull request can target: one name, no path tricks, no trailing slash or .lock.
export const validPrBase = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/.test(name) && !name.includes('..') && !name.endsWith('/') && !name.endsWith('.lock');

// A branch a person can name as a target: validPrBase plus what git refuses or reads differently (HEAD, a refs/ path, an empty
// part, a part that starts with a period, a trailing period). namedBranch in requester-defaults excludes HEAD and refs/ too.
export const plainBranchName = name => validPrBase(name) && name.toUpperCase() !== 'HEAD' && !name.startsWith('refs/') && !name.endsWith('.') &&
  name.split('/').every(part => part !== '' && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'));

// What the owner may choose per repository for a base that moved (v3:479, v3:595). Frozen with the job at admission.
export const BASE_ADVANCE = Object.freeze(['allow_same_ref', 'archive_only', 'refuse']);
// The value v3:595 offers as the default for a new job when the owner chose nothing. A job admitted before the value was frozen has
// none, and publishes as `refuse` (v3:595: unbound legacy intent gets no automatic widening).
export const DEFAULT_BASE_ADVANCE = 'allow_same_ref';
export const LEGACY_BASE_ADVANCE = 'refuse';


// The owner grant's policy revision (v3:447 "reviewed policy revision"): an id the owner chooses and bumps when the policy is
// reviewed, plus a digest Dalan computes over the effective grant. The id says which review the owner meant; the digest says what
// the grant actually held, so an edit that keeps the id still changes the revision.
export const POLICY_REVISION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const grantRevision = grant => ({
  id: grant.policy_revision,
  digest: createHash('sha256').update(JSON.stringify({
    mode: grant.mode, grant: [...new Set(grant.grant.map(entry => entry.toLowerCase()))].sort(), draft: grant.draft === true, ...(grant.audience ? { audience: grant.audience } : {}),
  })).digest('hex'),
});
export const sameRevision = (a, b) => !!a && !!b && a.id === b.id && a.digest === b.digest;

// What the local text scan that gates every outgoing byte is called (the rules themselves live in src/redaction.mjs and
// materializePatch). Recorded with each publication so a later reader can tell which rules a pass or refusal was made under (W3-29).
export const PUBLICATION_SCAN_RULES_VERSION = 'dalan-publication-text-scan-v1';

// The immutable binding of one publication (v3:454, v3:471, W3-10, W3-29, W3-38), stored beside the ref identity in the ledger at
// reserve. It is not part of the ref hash: the ref names an intent, the binding says what the intent was read against.
// `target` is the first read of the publication target under the publisher login (src/publication-target.mjs).
export function buildPublicationBinding({ repo, baseRef, baseOid, target, policyRevision, baseAdvance, qualification, publisher, outgoingDigest, scanEpoch, outgoing }) {
  if(![target?.repo_id,target?.owner_id].every(id=>Number.isSafeInteger(id)&&id>0))
    throw Object.assign(new Error('Publication needs exact safe repository and owner IDs.'),{code:'namespace_unavailable'});
  const base = { repo_id: target.repo_id, owner_id: target.owner_id, ref: baseRef, oid: baseOid };
  return {
    schema: 'dalan.publication_binding.v1',
    forge: 'github.com',
    base: { ...base },
    // Dalan publishes into the repository the work is for and nowhere else (no forks), so the head repository is the base repository.
    head: { repo_id: target.repo_id, owner_id: target.owner_id },
    repo_name_at_reserve: repo,
    policy_revision: policyRevision ?? null,
    base_advance: baseAdvance,
    qualification: { state: qualification?.state ?? 'not_run', receipt_id: qualification?.receipt_id ?? null },
    publisher: { principal: publisher.attestation.principal, credential_id: publisher.attestation.credential_id },
    audience: { visibility: target.visibility },
    ...(target.protection_sources ? { protection_sources: { ...target.protection_sources } } : {}),
    outgoing: { head_digest: outgoingDigest, ...outgoing },
    scan: { rules_version: PUBLICATION_SCAN_RULES_VERSION, epoch: scanEpoch },
  };
}
// What must still be true when the same publication is reserved again (the draft after the branch, or a run after a crash): the
// forge instance, both repositories and their owners by ID (a rename keeps them, a deleted and recreated repository does not), the
// base ref and commit, the policy revision, the base_advance mode, the publisher principal (not its credential: rotating the
// credential under the same principal is not a change of publisher, W3-10), the audience
// visibility and the qualification state and receipt (v3:593: recheck visibility/protection and qualification at every effect). Branch
// evidence is stored as provenance for the first read, not compared for branch availability: the exact ref can go from absent
// to created. judgeTarget in src/publication-target.mjs still refuses protection on every effect.
// Returns the names that differ.
export function bindingMismatch(stored, fresh) {
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  return [
    ['sealed_patch_sha256', stored.sealed_patch_sha256, stored.sealed_patch_sha256===undefined?undefined:fresh.sealed_patch_sha256],
    ['forge', stored.forge, fresh.forge], ['base', stored.base, fresh.base], ['head', stored.head, fresh.head],
    ['policy_revision', stored.policy_revision, fresh.policy_revision], ['base_advance', stored.base_advance, fresh.base_advance],
    ['publisher', stored.publisher?.principal?.toLowerCase(), fresh.publisher?.principal?.toLowerCase()],
    ['audience.visibility', stored.audience?.visibility, fresh.audience?.visibility],
    ['outgoing', stored.outgoing, fresh.outgoing], ['scan', stored.scan, fresh.scan],
    ['qualification.state', stored.qualification?.state, fresh.qualification?.state],
    ['qualification.receipt_id', stored.qualification?.receipt_id, fresh.qualification?.receipt_id],
  ].filter(([, a, b]) => !same(a, b)).map(([name]) => name);
}

// Effects are ordered by what gets sent: both selections can create a branch, only a draft also creates a pull request.
export function publicationEffectChange(before, after) {
  if (!['branch', 'draft'].includes(before) || !['branch', 'draft'].includes(after)) return 'unbound';
  if (before === after) return 'same';
  return before === 'draft' ? 'narrowing' : 'widening';
}

export const publicationEffectRefusals = Object.freeze({
  publication_effect_unbound: 'the earlier publication has no comparable effect binding; start a separate publication with --new-operation',
  publication_effect_widening: 'the earlier publication selected a branch only and cannot be widened to a draft; start a separate publication with --new-operation',
  publication_effect_superseded: 'the owner selected branch-only in a newer linked operation; this earlier draft cannot be sent, but its recorded evidence can still be read',
  publication_effect_requires_owner_link: 'changing a draft to a branch needs the owner’s explicit --branch-only selection and a new linked operation',
});

// The pull request base of a publication (W3-11, M-048, M-509): the owner's --base, else the branch the requester named, else the owner's
// binding frozen at admission. Never infer a default from current configuration or repository state.
export function publicationBase({prBase=null,frozen=null}={}) {
  const valid=value=>plainBranchName(value)?value:null;
  return prBase!==null?valid(prBase):valid(frozen?.pr_base)??valid(frozen?.owner_pr_base);
}

// Files under .github decide what runs on GitHub. A name in other letters is the same file on some computers, and a link named .github
// can stand for the whole folder.
export const changesGithubFiles = files => files.some(file => /^\.github(\/|$)|(^|\/)action\.ya?ml$/i.test(file));
