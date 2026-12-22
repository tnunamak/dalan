// The owner's permission to publish, and the one rule that reads it. The bridge and the publisher both use this module; it holds no
// publisher code and reaches no credential.
import fs from 'node:fs';
import { publicationRouteQualified } from '../qualification/publication-routes.mjs';
import { POLICY_REVISION_ID, grantRevision } from './publication-binding.mjs';

const materializeName = '[A-Za-z0-9][A-Za-z0-9_.-]*';
export const materializeRepo = new RegExp('^' + materializeName + '/' + materializeName + '$');
const materializeEntry = new RegExp('^(?:org:' + materializeName + '|repo:' + materializeName + '/' + materializeName + ')$');
// Every refusal before a publication write carries the same three facts (v3:491): its cause, that nothing was written, and that
// the sealed patch is still there to apply by hand.
export const REFUSED_BEFORE_WRITE = 'refused_before_write';
export const refusedBeforeWrite = (error, refusal) => Object.assign(error, { outcome: REFUSED_BEFORE_WRITE, refusal, patch_available: true });
export const grantError = (local_code, message) => refusedBeforeWrite(Object.assign(new Error(local_code + ': ' + message), {local_code}), local_code);

// A draft pull request needs a qualified, fenced route (v3:447, v3:476). Amendment to v3:476 (Lead, 12-14): on a one-owner host the
// GitHub route is qualified and fenced when takeover is disabled: one owner service, one gh login. Dalan has no second publisher
// service and no publisher takeover, so a github.com repository qualifies here; the publish itself then refuses a draft when gh holds
// anything other than one positively identified github.com login. Other
// routes stay unqualified and an optional draft falls back to branch only.
export const DRAFT_ROUTE = 'github_one_owner_one_login';
// The route record (qualification/publication-routes/github-create-once.json) decides: a draft needs a fenced route.
export const draftRouteQualified = (repo, {recordFile} = {}) => typeof repo === 'string' && materializeRepo.test(repo) && publicationRouteQualified(repo, {recordFile}).fenced === true;

export function readMaterializeGrant(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw grantError('materialize_grant_unsafe', 'cannot safely open the owner grant file');
  }
  try {
    const state = fs.fstatSync(fd);
    if (!state.isFile() || typeof process.getuid !== 'function' || state.uid !== process.getuid() || (state.mode & 0o7777) !== 0o600) {
      throw grantError('materialize_grant_unsafe', 'the owner grant must be a regular owner-owned mode 0600 file');
    }
    let parsed;
    try {
      if (state.size > 16 * 1024) throw new Error('too large');
      parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch {
      throw grantError('materialize_grant_invalid', 'expected a small JSON grant document');
    }
    // An absent draft field is false: the grant allows the branch only until the owner says draft: true.
    if (!parsed || typeof parsed !== 'object' || Object.keys(parsed).some(key => !['mode', 'grant', 'draft', 'audience', 'policy_revision'].includes(key)) ||
        !('mode' in parsed) || !('grant' in parsed) || ('draft' in parsed && typeof parsed.draft !== 'boolean') || ('audience' in parsed && parsed.audience !== 'public') ||
        !['standing', 'per_pr'].includes(parsed.mode) || !Array.isArray(parsed.grant) ||
        !parsed.grant.every(entry => typeof entry === 'string' && materializeEntry.test(entry))) {
      throw grantError('materialize_grant_invalid', 'expected mode standing or per_pr, exact org: or repo: entries, a policy_revision, an optional draft true or false and an optional audience "public"');
    }
    // W3-06, W3-22: every grant carries the owner's policy revision (v3:447). It is also the third key every valid grant has, which a
    // release before 0.9.83 (it accepts exactly two keys) refuses, so an old process can never read this file as permission to push.
    if (!('policy_revision' in parsed) || typeof parsed.policy_revision !== 'string' || !POLICY_REVISION_ID.test(parsed.policy_revision)) {
      throw grantError('materialize_grant_invalid', 'the grant needs a "policy_revision": a short id you choose for this reviewed policy, such as "2026-12-15-1" (letters, digits, . _ -, at most 64); change it whenever you change the grant');
    }
    return { ...parsed, revision: grantRevision(parsed) };
  } finally { fs.closeSync(fd); }
}

export const grantCovers = (grant, repo) => {
  const [org] = repo.toLowerCase().split('/');
  return !!grant?.grant?.some(entry => ['org:' + org, 'repo:' + repo.toLowerCase()].includes(entry.toLowerCase()));
};
// May Dalan publish this effect ('branch' or 'draft') to this repository: is the route qualified, and does the owner's grant cover it?
// null when it may, else {code, message}. The bridge asks this when a job is handed over, and materialize asks it again before it starts
// and before each write, so a job is never admitted for a publication that this rule would refuse, and never published against it.
export function publicationBar({grant, repo, effect, recordFile, standing = false, fenced = r => draftRouteQualified(r, {recordFile})}) {
  if (typeof repo !== 'string' || !materializeRepo.test(repo)) return {code: 'route_unqualified', message: 'only one GitHub repository can be published to'};
  if (!grantCovers(grant, repo)) return {code: 'no_standing_grant', message: 'the owner\'s publication policy (materialize.json) does not cover ' + repo};
  // The bridge cannot see an approval given for one pull request, so it promises and proves only what a standing grant allows.
  if (standing && grant.mode !== 'standing') return {code: 'per_pr_unproved', message: 'the owner approves each publication by hand (mode per_pr), and Dalan cannot prove such an approval yet'};
  if (!publicationRouteQualified(repo, {recordFile}).qualified) return {code: 'route_unqualified', message: 'no publication route is qualified for ' + repo};
  // The owner says for whom the permission is. One given for a private repository must not cover it after it became public.
  if (grant.audience !== 'public') return {code: 'permission_audience_unstated',
    message: 'the owner\'s publication policy does not say that it is for a public repository (add "audience": "public" to materialize.json)'};
  if (effect !== 'draft') return null;
  if (grant.draft !== true) return {code: 'draft_not_allowed',
    message: 'this request needs a draft pull request, and the owner grant does not allow one (add "draft": true to materialize.json, or publish the branch only)'};
  if (fenced(repo) !== true) return {code: 'draft_route_unfenced',
    message: 'this request needs a draft pull request, and no publication route is qualified for drafts yet (publish the branch only)'};
  return null;
}
