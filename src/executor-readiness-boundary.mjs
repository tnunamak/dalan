// Writer-side predicates only. Inputs must be selected from bridge-owned
// authenticated records inside the enclosing transaction, never the claim body.
const time = n => Number.isSafeInteger(n) && n >= 0;
const token = s => typeof s === 'string' && s.length > 0;
const sameFields = (a, b, keys) => !!a && !!b && keys.every(k => token(a[k]) && a[k] === b[k]);
const executorKeys = ['worker', 'connection', 'generation'];
const workspaceKeys = ['bridge', 'worker', 'root', 'request', 'claim', 'epoch', 'directoryGeneration'];

export function executorReadinessRefusal({
  enabled = false, binding, observation, failureSequence, now,
  duration, providerEnd, runEnd, leaseEnd, jobEnd, returnReserve,
} = {}) {
  if (enabled !== true) return null; // Existing behavior unless explicitly enabled.
  if (!sameFields(binding, observation, executorKeys) ||
      !time(now) || !time(failureSequence) || !time(observation.sequence) ||
      !time(observation.observedAt) || !time(observation.validThrough) ||
      observation.observedAt > now || now > observation.validThrough ||
      observation.sequence < failureSequence) return 'workspace_unavailable';
  if (observation.state === 'disk_full') return 'worker_disk_full';
  if (observation.state !== 'ready' || observation.sequence <= failureSequence) return 'workspace_unavailable';
  const ends = [providerEnd, runEnd, leaseEnd, jobEnd];
  if (observation.earlierRunEnd !== undefined) ends.push(observation.earlierRunEnd);
  if (!ends.every(time) || !time(duration) || duration === 0 || !time(returnReserve) ||
      !Number.isSafeInteger(duration + returnReserve) ||
      Math.min(...ends) - now < duration + returnReserve) return 'no_compatible_run_window';
  return null;
}

// Preparing a reclaim is not unlink authority. Recheck directory identity
// against the open root under the caller's fencing mechanism immediately
// before acting, and use separately verified exact absence before acknowledging.
export function canPrepareWorkspaceReclaim({
  enabled = false, exact, receipt, observedIdentity, allocationReleased,
  durableCustody, noPendingUse, noRetentionHold, noVerifiedReader,
} = {}) {
  return enabled === true &&
    sameFields(exact, receipt, workspaceKeys) &&
    sameFields(exact, observedIdentity, workspaceKeys) &&
    (receipt.localProof === 'verified_stop' || receipt.localProof === 'verified_non_start') &&
    allocationReleased === true && durableCustody === true && noPendingUse === true &&
    noRetentionHold === true && noVerifiedReader === true;
}
