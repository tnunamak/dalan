// v3 P3: for an actual terminal no-patch outcome the requester may make one linked replacement with a corrected requirement.
// The replacement is the `revises` link (a correction) aimed at a job that has already ended. `follows` is the ordinary
// follow-up and `supersedes` edits the queue; neither replaces a terminal outcome. A correction of a job that has not ended
// is v3 T6 and stays unrestricted: only a correction that arrives after the terminal outcome is a replacement.
import {closeSync,constants,fstatSync,openSync,readFileSync} from 'node:fs';
import {attemptWork} from './same-job-attempts.mjs';
import {createArtifactDownloadGuard} from './protocol-artifact-commands.mjs';
export const LINKED_REPLACEMENTS_PER_TERMINAL_JOB = 1;

// The store's terminalNoPatch definition (src/store.mjs), replicated exactly: terminalNoPatch is a Store method and the
// store imports this module, so importing it here would cycle, and this batch may not edit src/store.mjs. Keep the two
// predicates identical: cancelled other than withdrawn by a live correction ('revised'), or finished whose stored result
// outcome is not completed/partial (reports.outcome is the fallback when there is no delegated result row).
// Returns the terminal time too, so only corrections sent at or after it count as the one replacement (M-214): a T6
// correction sent while the job was still running does not use up the replacement slot.
function terminalNoPatch(db, priorId) {
  const a = db.prepare('SELECT status,cancelled_reason,cancelled_at FROM assignments WHERE request_id=?').get(priorId);
  if (a?.status === 'cancelled') return a.cancelled_reason !== 'revised' ? { at: a.cancelled_at } : null;
  if (a?.status !== 'finished') return null;
  const r = db.prepare("SELECT r.outcome,r.created_at,json_extract(dr.fields,'$.result_outcome') result_outcome FROM reports r LEFT JOIN delegated_results dr ON dr.report_id=r.receipt_id WHERE r.request_id=?").get(priorId);
  if (!r) return { at: null };
  const noPatch = r.result_outcome !== null ? !['completed', 'partial'].includes(r.result_outcome) : r.outcome !== 'completed';
  return noPatch ? { at: r.created_at } : null;
}

// A patch that Dalan holds back cannot be applied by anybody, and its advice is to ask for a correction. The check that refuses
// the download decides here too. Bytes that are missing or changed prove nothing, so such a patch stays protected.
const guardDownload = createArtifactDownloadGuard();
function heldBack({ id, path, sha256 }, requestId) {
  let bytes, fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return false;
    bytes = readFileSync(fd);
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
  try { guardDownload({ bytes, sha256, id, requestId }); return false; }
  catch (error) { return error.code === 'artifact_secret_content'; }
}

// Which sealed patch of an ended job can be applied: the one its report names. A passed check may have left an older one, which
// nobody is offered. A job whose report names none keeps all of them.
function decidablePatches(db, priorId) {
  const all = attemptWork(db, priorId).rows(db.prepare("SELECT id,claim_id,path,sha256 FROM artifacts WHERE request_id=? AND kind='patch' AND sealed=1 AND sha256 IS NOT NULL").all(priorId));
  const report = db.prepare("SELECT created_at at,json_extract(workspace_evidence,'$.patch_artifact.artifact_id') patch FROM reports WHERE request_id=?").get(priorId);
  const named = all.filter(patch => patch.id === report?.patch);
  return { patches: named.length ? named : all, endedAt: report?.at ?? null };
}

// Throws a typed refusal before anything is stored. Call it only for a new request: an exact retry of the same replacement
// returns its original receipt through the retry path.
export function assertLinkedReplacementAllowed(db, priorId, priorStatus, requestId) {
  // A sealed patch stays decidable whatever the outcome label: refuse before the no-patch gate below.
  const { patches, endedAt } = ['finished', 'cancelled'].includes(priorStatus) ? decidablePatches(db, priorId) : { patches: [] };
  if (patches.some(patch => !heldBack(patch, priorId)))
    throw new Error(`replacement_prior_has_patch: ${priorId} ended with a patch; decide that patch instead of replacing it (a replacement would make it stale). For new work: dalan submit --follows ${priorId} --brief "TEXT"`);
  // A patch that is held back is no patch for its owner: such a job gets one replacement too, also when it ended as completed.
  const terminal = terminalNoPatch(db, priorId) ?? (patches.length ? { at: endedAt } : null);
  if (!terminal) return;
  // With no recorded terminal time (finished with no report row) every existing correction counts, as before.
  // A correction may share the terminal report's millisecond without being a replacement. Only the
  // bridge's retained event order can prove it was earlier; missing historical events stay conservative.
  const existing = db.prepare(`SELECT r.request_id FROM job_revisions r JOIN assignments a ON a.request_id=r.request_id
    WHERE r.prior_id=? AND r.request_id<>? AND a.status<>'cancelled'
      AND (? IS NULL OR r.at>? OR (r.at=? AND NOT EXISTS(
        SELECT 1 FROM lifecycle_events terminal
        WHERE terminal.request_id=r.prior_id AND terminal.at=r.at
          AND terminal.type=CASE ? WHEN 'finished' THEN 'completed' ELSE 'cancelled' END
          AND terminal.source<>'backfill' AND EXISTS(
            SELECT 1 FROM lifecycle_events created WHERE created.request_id=r.request_id AND created.type='queued'
              AND created.actor='owner' AND created.reason IS NULL AND created.source<>'backfill'
              AND created.at=r.at AND created.id<terminal.id))))
    ORDER BY r.rowid LIMIT ?`).all(priorId, requestId, terminal.at, terminal.at, terminal.at, priorStatus, LINKED_REPLACEMENTS_PER_TERMINAL_JOB);
  if (existing.length >= LINKED_REPLACEMENTS_PER_TERMINAL_JOB)
    throw new Error(`replacement_already_linked: ${priorId} already has the replacement ${existing[0].request_id}; read it instead of sending another`);
}
