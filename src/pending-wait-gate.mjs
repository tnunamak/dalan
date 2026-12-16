// R-33b: the readiness check a waiting list_pending repeats each slice, kept cheap when one worker has many sessions waiting
// over a deep queue. Every waiter of a worker shares one readiness result. The full scan runs again only when the store has
// changed since it last ran (a submit, wake, claim, release or requeue writes), or when rescanMs has passed, because a lease
// can lapse or a hold can end without a write. A caller can ask for a fresh scan. A worker holds at most maxWaiters waits at
// once; enter() refuses the next one, and the caller answers it at once.
export function pendingWaitGate({ scan, stamp, now = Date.now, rescanMs = 5000, maxWaiters = 4 }) {
  const seen = new Map(), waiters = new Map();
  return {
    ready(worker, fresh = false) {
      const at = now(), last = seen.get(worker);
      if (!fresh && last && last.stamp === stamp() && at - last.at < rescanMs) return last.ready;
      const ready = Boolean(scan(worker));
      // Taken after the scan, so a scan that writes does not force the next slice to scan again.
      seen.set(worker, { stamp: stamp(), at, ready });
      return ready;
    },
    enter(worker) {
      const held = waiters.get(worker) ?? 0;
      if (held >= maxWaiters) return false;
      waiters.set(worker, held + 1);
      return true;
    },
    leave(worker) {
      const held = (waiters.get(worker) ?? 1) - 1;
      if (held > 0) waiters.set(worker, held); else waiters.delete(worker);
    },
    waiting: worker => waiters.get(worker) ?? 0,
  };
}
