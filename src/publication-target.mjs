// What Dalan reads about the publication target before it writes, and again before each later write (v3:445, v3:471, v3:574, v3:491):
// who the publisher login is, whether the repository is as visible as it was, and whether a rule protects the `dalan/` branch namespace.
// A protected branch is the comparison target, never the destination of a push, so only the namespace Dalan writes to is judged here.
// Pure over one injected reader: `gh(args, label)` returns the trimmed text of a gh call made with the publisher login, or throws.

export const TARGET_CODES = Object.freeze(['protected_namespace', 'namespace_unavailable', 'visibility_changed', 'publisher_identity_mismatch', 'repository_identity_changed', 'publication_audience_unenforced', 'publication_dispatch_unenforced', 'publication_payload_changed']);
const exactProviderId = value => Number.isSafeInteger(value) && value > 0;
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
  // R-122: publication protection is certified from the two reads above only -- the rulesets that reach this exact
  // branch name (readable before the branch exists) and the branch endpoint's own protected flag. Classic protection
  // reads need admin read, which the publisher token (contents and pull requests only) does not have, so they are not
  // attempted: an unreadable classic pattern (say `dalan/**` on a branch that does not exist yet) is not certified
  // here and must not be reported as read; the push itself remains the backstop for that case. Failing closed on
  // the admin-gated classic reads would refuse every publication, which R-122 rules out.
  const login = api('user', '.login', 'read the publisher login');
  if (!VISIBILITIES.has(visibility)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not say whether ' + repo + ' is public or private' } };
  if (!/^[1-9]\d{0,17}$/.test(repoId ?? '') || !/^[1-9]\d{0,17}$/.test(ownerId ?? '') ||
      !exactProviderId(Number(repoId)) || !exactProviderId(Number(ownerId)) || extra.length) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not give the numeric IDs of ' + repo + ' and its owner' } };
  if (!/^\d{1,6}$/.test(rules)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not answer the branch rules for ' + branch } };
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/.test(login)) return { problem: { code: 'namespace_unavailable', detail: 'GitHub did not name the publisher login' } };
  // An absent branch has no readable classic-protection answer: record that unavailable state (null /
  // 'unavailable') instead of attesting the namespace unprotected. R-122 still certifies from the rulesets
  // read above, with the push as backstop for a classic pattern that only bites on creation.
  return { visibility, rules: Number(rules), classic_protection: branchState === 'absent' ? null : branchState === 'true',
    protection_sources: { rulesets: 'read', branch: branchState, classic: branchState === 'absent' ? 'unavailable' : 'read' }, login, repo_id: Number(repoId), owner_id: Number(ownerId) };
}

// GitHub's branch name pattern: `*` stops at a slash, `**` does not, `?` is one character that is not a slash, and
// `[...]` is one character from a set or range (`[a-z]`, `[abc]`), negated with a leading `!` (`[!x]`). A negated
// class does not match a slash either, like `?`; a slash listed in a positive class still matches itself. A `[`
// with no closing `]` is a literal, and a reversed range reads as its literal characters, so no pattern throws.
export function patternMatches(pattern, branch) {
  const text = String(pattern);
  const literal = ch => ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const member = ch => ch.replace(/[\\\]^[-]/g, '\\$&');
  let source = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '*') { source += text[i + 1] === '*' ? (i++, '.*') : '[^/]*'; continue; }
    if (ch === '?') { source += '[^/]'; continue; }
    if (ch === '[') {
      let end = i + 1;
      const negated = text[end] === '!';
      if (negated) end++;
      if (text[end] === ']') end++;
      while (end < text.length && text[end] !== ']') end++;
      if (end < text.length) {
        const body = text.slice(i + (negated ? 2 : 1), end);
        let cls = '';
        for (let k = 0; k < body.length; k++) {
          if (body[k + 1] === '-' && k + 2 < body.length) {
            cls += body[k] <= body[k + 2] ? member(body[k]) + '-' + member(body[k + 2]) : member(body[k]) + '\\-' + member(body[k + 2]);
            k += 2;
          } else cls += member(body[k]);
        }
        source += '[' + (negated ? '^' : '') + cls + (negated ? '/' : '') + ']';
        i = end;
        continue;
      }
    }
    source += literal(ch);
  }
  return new RegExp('^' + source + '$').test(branch);
}

// The first read is the baseline. A later read must match it. Returns null when the target is as it was and writable, else the cause.
export function judgeTarget(read, { baseline = null, principal, requireExistingBranch = false, requireEnforceableAudience = false }) {
  if (read.problem) return read.problem;
  if(!exactProviderId(read.repo_id)||!exactProviderId(read.owner_id))
    return {code:'namespace_unavailable',detail:'the publication destination has no exact repository and owner identity'};
  if (read.login.toLowerCase() !== String(principal).toLowerCase()) {
    return { code: 'publisher_identity_mismatch', detail: 'gh is signed in as ' + read.login + ', but the publisher attestation names ' + principal };
  }
  if (read.rules > 0) return { code: 'protected_namespace', detail: read.rules + ' branch rule' + (read.rules === 1 ? '' : 's') + ' apply to the dalan/ branch namespace' };
  if (read.classic_protection) return { code: 'protected_namespace', detail: 'classic branch protection applies to the dalan/ branch namespace' };
  // Only the recorded absent-branch state may proceed without a classic-protection answer (R-122 create-once);
  // any other missing classic answer is unavailable, never attested as unprotected.
  if (read.classic_protection !== false && read.protection_sources?.branch !== 'absent') {
    return { code: 'namespace_unavailable', detail: 'classic branch protection for the dalan/ branch namespace could not be certified' };
  }
  // A new draft reserve needs the branch itself: only a readable existing branch attested
  // unprotected (classic_protection false, branch source 'false') may proceed. The recorded
  // absent state above is for certification before branch creation, not for reserving a draft.
  if (requireExistingBranch && !(read.classic_protection === false && read.protection_sources?.branch === 'false')) {
    return { code: 'namespace_unavailable', detail: 'no readable existing non-protected dalan/ branch was recorded (the branch is recorded absent or its protection could not be read), so a draft cannot be reserved against it' };
  }
  // The repository is the one first read, by the forge's own IDs: a rename keeps them, a repository deleted and created again does not.
  if (baseline && (read.repo_id !== baseline.repo_id || read.owner_id !== baseline.owner_id)) {
    return { code: 'repository_identity_changed', detail: 'the repository or its owner is not the one first read (GitHub ID ' + baseline.repo_id + ' under owner ' + baseline.owner_id + ' became ' + read.repo_id + ' under ' + read.owner_id + ')' };
  }
  if (baseline && read.visibility !== baseline.visibility) {
    return { code: 'visibility_changed', detail: 'the repository was ' + baseline.visibility + ' when publication began and is ' + read.visibility + ' now' };
  }
  if(requireEnforceableAudience&&read.visibility!=='public') {
    return {code:'publication_audience_unenforced',detail:'the publishing route cannot enforce a private audience at the time of sending'};
  }
  return null;
}


// This proof is about a provider-enforced conditional write, not the CLI's latest observation.
// There is no such installed transport in this build. No owner grant, past receipt or config
// switch can substitute for it. The injected proof in unit tests never grants a real send.
const dispatchUnenforced = () => ({code:'publication_dispatch_unenforced',
  detail:'the transport cannot condition this write on the exact repository, owner, audience and outgoing data'});
const payloadFields = ['stage','ref','base_ref','tree','commit','parent','closure','scope','scan_rules','scan_epoch','draft_body','route'];
const nonEmpty = value=>typeof value==='string'&&value.length>0&&value.length<=1024;
const payloadComplete = value=>payloadFields.every(key=>
  key==='draft_body'&&value.stage==='branch' ? value[key]===null : nonEmpty(value[key]));
export function publicationDispatchCapability(expected, provider) {
  const binding=provider?.binding;
  if(!expected||!exactProviderId(expected.repo_id)||!exactProviderId(expected.owner_id)||
    !['branch','draft'].includes(expected.stage)||!VISIBILITIES.has(expected.visibility)||
    !payloadComplete(expected)||
    provider?.provider_enforced!==true||!binding||
    ['repo_id','owner_id','visibility',...payloadFields].some(key=>binding[key]!==expected[key]))
    return dispatchUnenforced();
  return null;
}
export async function publicationDispatchCut({expected,checkClaim,readCurrent,provider}) {
  const frozen=Object.freeze({...expected});
  await checkClaim(); // no target/scan observation made before this await can be the final observation
  const current=readCurrent();
  if(!current||!exactProviderId(current.repo_id)||!exactProviderId(current.owner_id))
    return {code:'namespace_unavailable',detail:'the exact publication destination could not be read after the ledger check'};
  if(current.repo_id!==frozen.repo_id||current.owner_id!==frozen.owner_id)
    return {code:'repository_identity_changed',detail:'the repository or owner changed after the ledger check'};
  if(current.visibility!==frozen.visibility)
    return {code:'visibility_changed',detail:'the publication audience changed after the ledger check'};
  if(payloadFields.some(key=>current[key]!==frozen[key]))
    return {code:'publication_payload_changed',detail:'the exact outgoing binding or scanner changed after the ledger check'};
  return publicationDispatchCapability(frozen,provider);
}
