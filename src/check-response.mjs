// Scheduling affects only how long callers wait, never the check's execution timeout.
export const CHECK_RESPONSE_MS = 20000;
export async function checkResponse(work, running, {
  responseMs = CHECK_RESPONSE_MS,
  schedule = setTimeout,
  cancel = clearTimeout,
} = {}) {
  if (!Number.isFinite(responseMs) || responseMs < 0) {
    // Observe rejected work even when the response budget is invalid.
    Promise.resolve(work).catch(() => {});
    throw new TypeError('responseMs must be a non-negative finite number');
  }
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise(resolve => { timer = schedule(() => resolve(running), responseMs); }),
    ]);
  } finally {
    if (timer !== undefined) cancel(timer);
  }
}

// A refused/skipped tool call is diagnostic activity, not executed work.
export function skippedCheckActivity(tool,result) {
  if (tool!=='run_check') return null;
  if (result?.status==='capability_not_available') return 'capability_not_available';
  return result?.skipped===true ? 'check_skipped' : null;
}
