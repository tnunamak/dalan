// What Dalan reads about the publication target before it writes, and again before each later write (v3:445, v3:471, v3:574, v3:491):
// who the publisher login is, whether the repository is as visible as it was, and whether a rule protects the `dalan/` branch namespace.
// A protected branch is the comparison target, never the destination of a push, so only the namespace Dalan writes to is judged here.
// Pure over one injected reader: `gh(args, label)` returns the trimmed text of a gh call made with the publisher login, or throws.

export const TARGET_CODES = Object.freeze(['protected_namespace', 'namespace_unavailable', 'visibility_changed', 'publisher_identity_mismatch', 'repository_identity_changed']);
const VISIBILITIES = new Set(['public', 'private', 'internal']);

// Three small reads. jq keeps each answer to one word, so a wrapped or odd reply is rejected rather than half read.
export function readPublicationTarget(gh, { repo, branch }) {
  const api = (route, jq, label) => gh(['api', route, '--jq', jq], label);
  // One read answers visibility and the numeric IDs of the repository and its owner (the forge's own identity for them, W3-10).
  const identity = api(`repos/${repo}`, '.visibility + " " + (.id|tostring) + " " + (.owner.id|tostring)', 'read repository visibility and identity');
  const [visibility, repoId, ownerId, ...extra] = identity.split(/\s+/);
  // The rules that would apply to this exact branch name, from every ruleset that reaches it. The branch need not exist yet.
  let rules, branchState;
  try {
    rules = api(`repos/${repo}/rules/branches/${branch}`, 'length', 'read branch rules for the publication namespace');
  } catch {
    return { problem: { code: 'namespace_unavailable', detail: 'GitHub could not certify rules for ' + branch } };
  }
  const notFound = error => /\bHTTP 404\b|\(404\)/i.test(String(error?.message ?? error));
  try {
    branchState = api(`repos/${repo}/branches/${branch}`, 'if .protected == true then "true" elif .protected == false then "false" else "invalid" end', 'read publication branch protection status');
  } catch (error) {
    if (!notFound(error)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub could not certify branch protection for ' + branch } };
    branchState = 'absent';
  }
  if (!['true','false','absent'].includes(branchState)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub gave no readable protected field for ' + branch } };
  // Classic branch protection is separate from rulesets and the rules read above cannot see it (v3:561).
  // The branch's own protection: an object, so its length counts its keys; GitHub answers 404 when there is none. It needs admin read,
  // which the publisher token (contents and pull requests only) does not have: a 403 means "cannot read", not "protected", so it is
  // unknown and publication goes on; the push itself is then the check (an unreadable rule never refuses every publication).
  // A pattern rule (say `dalan/**`) does not show on that read for a branch that does not exist yet, so the repository's patterns are read too.
  let classic = '0', unreadable = false;
  const unknown = error => /\b403\b|resource not accessible|forbidden/i.test(String(error?.message ?? error));
  try {
    classic = api(`repos/${repo}/branches/${branch}/protection`, 'length', 'read classic branch protection for the publication namespace');
  } catch (error) {
    if (unknown(error) || !/\b404\b|branch not protected/i.test(String(error?.message ?? error))) unreadable = true;
  }
  let patterns = '';
  try {
    const [owner, name] = repo.split('/');
    patterns = gh(['api', 'graphql', '-f', 'query=query($o:String!,$n:String!){repository(owner:$o,name:$n){branchProtectionRules(first:100){pageInfo{hasNextPage} nodes{pattern}}}}', '-f', 'o=' + owner, '-f', 'n=' + name,
      '--jq', '[.data.repository.branchProtectionRules | (if .pageInfo.hasNextPage then "~" else empty end), (.nodes[].pattern)] | join(" ")'], 'read classic branch protection patterns for the repository');
  } catch (error) {
    unreadable = true;
  }
  const login = api('user', '.login', 'read the publisher login');
  if (!VISIBILITIES.has(visibility)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not say whether ' + repo + ' is public or private' } };
  if (!/^[1-9]\d{0,17}$/.test(repoId ?? '') || !/^[1-9]\d{0,17}$/.test(ownerId ?? '') || extra.length) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not give the numeric IDs of ' + repo + ' and its owner' } };
  if (!/^\d{1,6}$/.test(rules)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not answer the branch rules for ' + branch } };
  if (!/^\d{1,6}$/.test(classic)) unreadable = true;
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/.test(login)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not name the publisher login' } };
  const patternList = patterns.split(/\s+/).filter(Boolean);
  if (patternList.includes('~')) unreadable = true;
  const byPattern = patternList.some(pattern => pattern !== '~' && patternMatches(pattern, branch));
  return { visibility, rules: Number(rules), classic_protection: branchState === 'true' || Number(classic) > 0 || byPattern, classic_unreadable: unreadable,
    protection_sources: { rulesets: 'read', branch: branchState, classic: unreadable ? 'partial_or_unreadable' : 'read' }, login, repo_id: Number(repoId), owner_id: Number(ownerId) };
}

// GitHub's branch name pattern: `*` stops at a slash, `**` does not, `?` is one character that is not a slash.
export function patternMatches(pattern, branch) {
  const source = String(pattern).split(/(\*\*|\*|\?)/).map(part => part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('');
  return new RegExp('^' + source + '$').test(branch);
}

// The first read is the baseline. A later read must match it. Returns null when the target is as it was and writable, else the cause.
export function judgeTarget(read, { baseline = null, principal }) {
  if (read.problem) return read.problem;
  if (read.login.toLowerCase() !== String(principal).toLowerCase()) {
    return { code: 'publisher_identity_mismatch', detail: 'gh is signed in as ' + read.login + ', but the publisher attestation names ' + principal };
  }
  if (read.rules > 0) return { code: 'protected_namespace', detail: read.rules + ' branch rule' + (read.rules === 1 ? '' : 's') + ' apply to the dalan/ branch namespace' };
  if (read.classic_protection) return { code: 'protected_namespace', detail: 'classic branch protection applies to the dalan/ branch namespace' };
  // The repository is the one first read, by the forge's own IDs: a rename keeps them, a repository deleted and created again does not.
  if (baseline && (read.repo_id !== baseline.repo_id || read.owner_id !== baseline.owner_id)) {
    return { code: 'repository_identity_changed', detail: 'the repository or its owner is not the one first read (GitHub ID ' + baseline.repo_id + ' under owner ' + baseline.owner_id + ' became ' + read.repo_id + ' under ' + read.owner_id + ')' };
  }
  if (baseline && read.visibility !== baseline.visibility) {
    return { code: 'visibility_changed', detail: 'the repository was ' + baseline.visibility + ' when publication began and is ' + read.visibility + ' now' };
  }
  return null;
}
