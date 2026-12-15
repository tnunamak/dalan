import { readEnv } from './env.mjs';
import { refusalText } from './requester-advice.mjs';
import { isSensitiveRepoPath, sensitivePolicyPaths } from './submission-policy.mjs';
import { assignmentNamedCheck, isNamedCheck, ownerCheck, ownerCheckReadScope } from './projects.mjs';
import { parseHostBudget } from './host-budget.mjs';
import { hostCheckPairAllowed } from './host-check-allowlist.mjs';
import fs from 'node:fs';

export const RESOURCE_LIMITS_UNAVAILABLE='resource_limits_unavailable: host checks are disabled; an operator must set DALAN_HOST_CHECKS=1 and each check must declare host_budget';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function hostCheckAuthorization(repo, checkId, expectedSpec = null, assignment = null) {
  const named=isNamedCheck(checkId)&&Array.isArray(assignment?.checks)&&assignment.checks.length>0;
  if (!hostCheckPairAllowed(repo, named?'named':checkId)) return { refusal: named?
    'host_check_not_allowlisted: allow (repo, named) to run requester-declared checks' :
    'host_check_not_allowlisted: owner allowlist does not permit this repository/check pair' };
  let spec;
  try { spec = ownerCheck(repo, named?'default':checkId); }
  catch (error) { return { refusal: error?.code === 'owner_check_invalid' ? error.message : 'host_check_owner_definition_unavailable: owner check configuration is invalid or unavailable' }; }
  if (!spec) return { refusal: 'host_check_owner_definition_required: this check has no current owner-configured definition' };
  if (!spec.host_budget) return { refusal: 'host_budget_missing: declare host_budget in owner configuration' };
  try { parseHostBudget(spec.host_budget); } catch { return { refusal: 'host_budget_missing: declare a valid host_budget in owner configuration' }; }
  if (named) {
    const policy=sensitivePolicyPaths();
    if (policy.error) return { refusal: refusalText('sensitive_policy_unavailable','The owner\'s sensitive-path policy is unavailable, so host checks cannot run.') };
    spec=assignmentNamedCheck(assignment,checkId,spec);
    if (!spec || isSensitiveRepoPath(spec.test_paths[0],policy.paths) ||
        assignment.scope_excluded?.some(entry=>entry.path===spec.test_paths[0]))
      return { refusal: 'invalid_named_check: a current non-sensitive named check is required' };
  }
  if (expectedSpec && !same(spec, expectedSpec)) return { refusal: 'host_check_definition_changed: owner definition changed after resolution' };
  return { spec };
}

export function isFilteredHostRead(assignment) {
  const input=assignment?.inputs?.length===1?assignment.inputs[0]:null;
  return assignment?.filtered_host_read===true&&assignment.execution_scope==='read-only'&&
    assignment.scope_paths?.length===1&&assignment.scope_paths[0]==='.'&&
    Array.isArray(assignment.scope_excluded)&&assignment.scope_excluded.length>0&&
    !assignment.paged_read_scope&&!assignment.output_paths?.length&&assignment.checks===undefined&&
    typeof input?.github_repo==='string'&&/^[a-f0-9]{40}$/.test(input.base_sha??'')&&
    (!input.head_sha||input.head_sha===input.base_sha)&&input.input_patch===undefined;
}
// A scope that leaves out part of the repository. Every host check runs on the whole checkout, so a narrowed job can run none
// unless the owner lets that repository's checks read past a build's scope (ownerWidensBuildReads).
export function narrowScope(assignment) {
  const scope=assignment?.scope_paths;
  return Array.isArray(scope)&&scope.length>0&&!scope.some(p=>p.replace(/^\.\//,'').replace(/\/$/,'')==='.');
}
// A build's scope_paths limit what it may change. Its checks read past them only when the owner's check plan for the repository
// says check_read_scope "repository" (v3 W5.1 and W5.2: the owner's plan authorizes a check's read scope, and missing or invalid
// authority never falls through). Withheld sensitive files stay out either way. A read-only job's scope stays a read limit.
export function ownerWidensBuildReads(assignment={}) {
  const repo=assignment.inputs?.length===1?assignment.inputs[0]?.github_repo:null;
  return assignment.execution_scope==='implementation'&&ownerCheckReadScope(repo)==='repository';
}
// A read scope that leaves out part of the checkout, other than the sensitive paths the bridge excluded.
export function readScopeNarrowed(assignment={}) {
  return assignment.paged_read_scope===true||(narrowScope(assignment)&&!ownerWidensBuildReads(assignment))||(assignment.filtered_host_read===true&&!isFilteredHostRead(assignment));
}
export function hostCheckRefusal(assignment={}, repo=null, checkId=null, expectedSpec=null,excludedPathsAbsent=false) {
  if(readScopeNarrowed(assignment)||(assignment.scope_excluded?.length&&!excludedPathsAbsent)) {
    return 'scope_paths_read_isolation_unavailable: this executor exposes the whole checkout; a check needs an owner-approved repository-wide read grant';
  }
  if(process.platform!=='linux') return `resource_limits_unavailable: host checks need Linux (this is ${process.platform}); they are not supported on this platform`;
  if(readEnv('DALAN_HOST_CHECKS')!=='1') return RESOURCE_LIMITS_UNAVAILABLE;
  if(sensitivePolicyPaths().error) return refusalText('sensitive_policy_unavailable','The owner\'s sensitive-path policy is unavailable, so host checks cannot run.');
  if(repo!==null&&checkId!==null) {
    const authorization=hostCheckAuthorization(repo,checkId,expectedSpec,assignment);
    if(authorization.refusal) return authorization.refusal;
  }
  return hostBudgetBackendRefusal();
}
// The platform part of hostCheckRefusal, for callers that ask before the opt-in is set.
export function hostBudgetBackendRefusal(exists=fs.existsSync) {
  if(process.platform!=='linux') return `resource_limits_unavailable: no enforced host budget backend on ${process.platform}`;
  if(!exists('/usr/bin/systemd-run')||!exists('/usr/bin/python3')||!exists('/sys/fs/cgroup/cgroup.controllers')) return 'resource_limits_unavailable: Python 3.12+, systemd user services and unified cgroups are required';
  return null;
}
