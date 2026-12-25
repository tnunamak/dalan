// Owner-facing observation only. No request IDs, arguments or message text.
const validCode = code => typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code);
const count = n => Number.isSafeInteger(n) && n >= 0;
export const EMPTY_LOOK_WINDOW_MS = 15 * 60_000;

export function createEmptyLookTracker({ knownWorker, now = Date.now }) {
  const records = new Map();
  const prune = () => { for (const worker of records.keys()) if (!knownWorker(worker)) records.delete(worker); };
  return {
    refused(worker, { reason, free_lanes, ready_queued }) {
      prune();
      if (!knownWorker(worker) || !validCode(reason) || reason === 'ready' || reason === 'no_ready_work' ||
          !count(free_lanes) || !count(ready_queued) || ready_queued === 0) return;
      const previous = records.get(worker);
      records.set(worker, {
        observed_at: new Date(now()).toISOString(), reason, free_lanes, ready_queued,
        consecutive: Math.min(Number.MAX_SAFE_INTEGER, (previous?.consecutive ?? 0) + 1),
      });
    },
    granted(worker) { records.delete(worker); },
    snapshot(worker) {
      prune();
      const value = records.get(worker);
      return value ? { ...value } : null;
    },
  };
}

const words = {
  unstarted_claim_limit: 'unstarted jobs are at their limit',
  lanes_full: 'the worker had no available lanes',
  no_worker_slots: 'no worker execution slots were reported available',
  claim_gap: 'the interval between claims had not passed',
  paused: 'claims were paused',
  bridge_quiescing: 'the bridge was pausing for a restart',
  quiescing: 'the bridge was pausing for a restart',
  settlement_deadline: 'the batch settlement deadline passed',
};

export function emptyLookReason(offer, now = Date.now()) {
  const look = offer?.last_empty_look;
  const elapsed = look ? now - Date.parse(look.observed_at) : NaN;
  if (!look || !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= EMPTY_LOOK_WINDOW_MS ||
      !(offer.free_lanes > 0) || !((offer.ready_queued_gross ?? offer.ready_queued) > 0) ||
      !validCode(look.reason)) return null;
  return {
    elapsed,
    reason: Object.hasOwn(words, look.reason) ? words[look.reason] : look.reason,
    ready: look.ready_queued,
    consecutive: look.consecutive,
  };
}
