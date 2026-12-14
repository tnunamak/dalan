// v3 P3: for an actual terminal no-patch outcome the requester may make one linked replacement with a corrected requirement.
// The replacement is the `revises` link (a correction) aimed at a job that has already ended. `follows` is the ordinary
// follow-up and `supersedes` edits the queue; neither replaces a terminal outcome. A correction of a job that has not ended
// is v3 T6 and stays unrestricted: only a correction that arrives after the terminal outcome is a replacement.
export const LINKED_REPLACEMENTS_PER_TERMINAL_JOB = 1;
const TERMINAL = ['finished', 'cancelled'];

// Throws a typed refusal before anything is stored. Call it only for a new request: an exact retry of the same replacement
// returns its original receipt through the retry path.
export function assertLinkedReplacementAllowed(db, priorId, priorStatus, requestId) {
  if (!TERMINAL.includes(priorStatus)) return;
  if (db.prepare("SELECT 1 FROM artifacts WHERE request_id=? AND kind='patch' AND sealed=1 AND sha256 IS NOT NULL LIMIT 1").get(priorId))
    throw new Error(`replacement_prior_has_patch: ${priorId} ended with a patch; decide that patch instead of replacing it (a replacement would make it stale)`);
  const existing = db.prepare("SELECT r.request_id FROM job_revisions r JOIN assignments a ON a.request_id=r.request_id WHERE r.prior_id=? AND r.request_id<>? AND a.status<>'cancelled' ORDER BY r.rowid LIMIT ?").all(priorId, requestId, LINKED_REPLACEMENTS_PER_TERMINAL_JOB);
  if (existing.length >= LINKED_REPLACEMENTS_PER_TERMINAL_JOB)
    throw new Error(`replacement_already_linked: ${priorId} already has the replacement ${existing[0].request_id}; read it instead of sending another`);
}
