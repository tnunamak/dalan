// Display-only classification of the runner's informational notice.
// Never change its stored event or the authority of a worker question.
import {NO_WORK_YET} from './worker-signs.mjs';

// Count and list use this same exact exclusion in their read queries.
export const OWNER_ACTION_NOTE_FILTER_SQL = `p.note<>'${NO_WORK_YET.replaceAll("'", "''")}'`;
export const isOwnerActionNote = note => note !== NO_WORK_YET && /^\s*(?:BLOCKED:|QUESTION:)/im.test(note);

// A notice is about the attempt that wrote it, not all future attempts.
// A successful work observation after that notice establishes that it is
// obsolete. A heartbeat alone does not. Missing/ambiguous evidence is not
// invented; leave other notification kinds and malformed bodies unchanged.
export function currentWaitNotice(row, readCurrent) {
  if (row.kind !== 'wait' || !row.body) return true;
  let body;
  try { body = JSON.parse(row.body); } catch { return true; }
  if (body?.note !== NO_WORK_YET) return true;
  const current = readCurrent();
  if (!current || current.status !== 'claimed' || current.epoch == null) return false;
  if (body.epoch != null && body.epoch !== current.epoch) return false;
  const at = Date.parse(row.created_at);
  if (Date.parse(current.claimed_at) > at) return false;
  return !(Date.parse(current.last_successful_work_at) > at);
}
