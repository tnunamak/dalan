// When may a scratch copy left by a process that is gone be removed? Shared by every scratch name that carries a process id and a start time:
// the pre-upgrade and backup copies (pre-migration-backup.mjs sweepStaleScratch) and the private login-token snapshots (as-snapshot.mjs).
//
// A copy whose name stamps a start time older than this is stale whatever process now holds its pid (a pid is reused by any long-lived process,
// which would otherwise keep a plain copy of the database forever). A stamp implausibly far in the future (clock set ahead at creation, then
// corrected) is likewise stale, or it would not become "old" until wall time passed stamp + this.
export const SCRATCH_STALE_MS = 24 * 3600e3;

// A copy whose process still runs (or is this one) and whose stamp is recent is being written now and is kept.
export function scratchRemovable(pid, stamp, now = Date.now()) {
  if (!pid) return false;
  const old = now - stamp > SCRATCH_STALE_MS || stamp - now > SCRATCH_STALE_MS;
  if (old) return true;
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}
