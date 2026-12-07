// D10: who may publish a worker's result. The owner's install file (materialize.json) can narrow publication, but the
// authority itself is the work's relationship: its current publish grant, read from the bridge at each effect. A missing,
// ended or non-covering grant means no push and no draft PR. The patch and its evidence are kept either way.
export const publishEntry = /^(?:org:[A-Za-z0-9][A-Za-z0-9_.-]*|repo:[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)$/;

export function parsePublishGrant(value) {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 64 || !value.every(entry => typeof entry === 'string' && publishEntry.test(entry))) {
    throw new Error('invalid grant: expected up to 64 org: or repo: entries, or null to withdraw');
  }
  return value.length ? [...new Set(value)] : null;
}

// authority is the bridge's current answer for the job: {relationship_id, ended, publish_grant} or null.
export function workGrantProblem(authority, repo) {
  if (['attachment_standing_publication_forbidden','attachment_lineage_unverified'].includes(authority?.publish_restriction)) return authority.publish_restriction;
  if (!authority?.relationship_id) return 'no_work_grant';
  if (authority.ended) return 'relationship_ended';
  const [org] = String(repo).toLowerCase().split('/');
  const covered = Array.isArray(authority.publish_grant) &&
    authority.publish_grant.some(entry => ['org:' + org, 'repo:' + String(repo).toLowerCase()].includes(entry.toLowerCase()));
  return covered ? null : 'no_work_grant';
}
