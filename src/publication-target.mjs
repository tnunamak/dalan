// What Dalan reads about the publication target before it writes, and again before each later write (v3:445, v3:471, v3:574, v3:491):
// who the publisher login is, whether the repository is as visible as it was, and whether a rule protects the `dalan/` branch namespace.
// A protected branch is the comparison target, never the destination of a push, so only the namespace Dalan writes to is judged here.
// Pure over one injected reader: `gh(args, label)` returns the trimmed text of a gh call made with the publisher login, or throws.

export const TARGET_CODES = Object.freeze(['protected_namespace', 'namespace_unavailable', 'visibility_changed', 'publisher_identity_mismatch']);
const VISIBILITIES = new Set(['public', 'private', 'internal']);

// Three small reads. jq keeps each answer to one word, so a wrapped or odd reply is rejected rather than half read.
export function readPublicationTarget(gh, { repo, branch }) {
  const api = (route, jq, label) => gh(['api', route, '--jq', jq], label);
  const visibility = api(`repos/${repo}`, '.visibility', 'read repository visibility');
  // The rules that would apply to this exact branch name, from every ruleset that reaches it. The branch need not exist yet.
  const rules = api(`repos/${repo}/rules/branches/${branch}`, 'length', 'read branch rules for the publication namespace');
  const login = api('user', '.login', 'read the publisher login');
  if (!VISIBILITIES.has(visibility)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not say whether ' + repo + ' is public or private' } };
  if (!/^\d{1,6}$/.test(rules)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not answer the branch rules for ' + branch } };
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/.test(login)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not name the publisher login' } };
  return { visibility, rules: Number(rules), login };
}

// The first read is the baseline. A later read must match it. Returns null when the target is as it was and writable, else the cause.
export function judgeTarget(read, { baseline = null, principal }) {
  if (read.problem) return read.problem;
  if (read.login.toLowerCase() !== String(principal).toLowerCase()) {
    return { code: 'publisher_identity_mismatch', detail: 'gh is signed in as ' + read.login + ', but the publisher attestation names ' + principal };
  }
  if (read.rules > 0) return { code: 'protected_namespace', detail: read.rules + ' branch rule' + (read.rules === 1 ? '' : 's') + ' apply to the dalan/ branch namespace' };
  if (baseline && read.visibility !== baseline.visibility) {
    return { code: 'visibility_changed', detail: 'the repository was ' + baseline.visibility + ' when publication began and is ' + read.visibility + ' now' };
  }
  return null;
}
