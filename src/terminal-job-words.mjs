// Text for existing job records only; no reads, writes, or inferred checkout state.
export function patchTargetLines(job) {
  const inputs = (job.assignment?.inputs ?? []).filter(input => typeof input.github_repo === 'string');
  const lines = inputs.length === 1
    ? [`Expected repository: ${inputs[0].github_repo}`]
    : inputs.length > 1 ? ['Repository target: not identified by this display (multiple inputs)'] : [];
  if (typeof job.target_branch === 'string' && job.target_branch) lines.push(`Recorded target branch: ${job.target_branch}`);
  else if (inputs.length === 1 && typeof inputs[0].base_ref === 'string' && inputs[0].base_ref)
    lines.push(`Recorded base ref: ${inputs[0].base_ref}`);
  return lines;
}

export const patchReviewHint = (id, cli) => `${cli} apply ${id} --dir CHECKOUT --dry-run  # then the same without --dry-run`;

export function inboxStateWords(group, item) {
  if (group === 'running') return `${item.status === 'queued' ? 'queued; ' : ''}${item.attempts_so_far} attempts so far`;
  let status = item.status;
  if (status === 'finished' && item.failure_type) status = 'finished (unsuccessful report)';
  return `${status}  ${item.updated_at ?? ''}`;
}
