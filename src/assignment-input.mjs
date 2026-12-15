// Pure pinned-input syntax shared by admission and workspace preparation.
// This contract does not read owner configuration, the filesystem, or Git.
const fullSha = /^[a-f0-9]{40}$/;
// A commit id the bridge carries and the workspace checks out: a full lowercase SHA-1. GitHub serves no SHA-256 object
// format repository, so a 64-hex id would name nothing a worker can fetch. The caller pins, the bridge gate and
// admission all use this one rule.
export const isCommitSha = value => typeof value === 'string' && fullSha.test(value);
const repoName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function validRepo(repo) {
  return repoName.test(repo || '') && repo.split('/').every(part => part !== '.' && part !== '..' && !part.includes('..'));
}

export function assignmentInput(assignment) {
  if (!['read-only', 'implementation'].includes(assignment.execution_scope)) throw new Error('invalid execution_scope: expected one of read-only, implementation');
  if (assignment.inputs?.length !== 1) throw new Error('one pinned GitHub input required');
  const input = assignment.inputs[0];
  if (!validRepo(input.github_repo) || !isCommitSha(input.base_sha)) throw new Error('github_repo and full base_sha required');
  if (input.head_sha !== undefined && !isCommitSha(input.head_sha)) throw new Error('invalid head SHA');
  if (input.input_patch !== undefined && (typeof input.input_patch !== 'string' || Buffer.byteLength(input.input_patch) > 262144)) throw new Error('invalid input patch');
  // A read-only input_patch is a local patch under review: the workspace applies it, read_file sees the patched tree and
  // workspace_result shows the diff, without publishing the patch to GitHub.
  return input;
}
