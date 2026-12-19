// R-33c: the mark a finish handoff leaves so the worker's next list_pending does not wait a second time. A finish sets it
// only when its handoff waited for work and found none. A list call uses it up only when it would otherwise have waited, so a
// call answered at once for another reason (no free slot, a concurrent waiter, work already queued) leaves it for the next
// one. A mark lasts windowMs, and every note or take drops the marks older than that.
export function handoffSkipMarks({ windowMs, now = Date.now }) {
  const marks = new Map();
  const prune = at => { for (const [key, setAt] of marks) if (at - setAt >= windowMs) marks.delete(key); };
  return {
    note(key) { const at = now(); prune(at); marks.set(key, at); },
    take(key) { prune(now()); return marks.delete(key); },
    get size() { return marks.size; },
  };
}
