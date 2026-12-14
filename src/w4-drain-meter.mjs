// W4-22 on the running bridge: measure the settlement drain so `dalan status` can show the bound of v3 W4.1
// "within S_i + ceil(N_i/B_i) * T_i after d, every due row gets one committed disposition" with measured numbers.
//
// Every committed drain round reports how many due rows it removed, how long it took, how old the oldest due row was
// when it started, and how late each removed row was (removal time minus its deadline). From those:
//   B  measured: the fewest removals of any round that left due rows behind (a round that could have done more but did
//      not would lower it). With no such round yet the drain never had a backlog, and B is the configured budget,
//      labelled configured, not measured.
//   T  measured: the longest time between the ends of two committed rounds, so it includes the round itself, the
//      scheduler cadence and any stall between rounds.
//   S  the cutoff lag: a row due at d is first eligible once now - clockUncertaintyMs >= d.
//   N  the bridge's settlement capacity (N_i, single tenant), and the bound S + ceil(N/B) * T.
// The check is that no removed row was later than that bound. The numbers are per process (since the bridge started).
// They are one sample, not a qualification: v3 P3-2 says such values are not promises.
export const DRAIN_METER_ROUNDS = 256; // rounds kept for the recent view; the maxima below cover every round since start

export function createDrainMeter(nowMs = Date.now) {
  let rounds = 0, removedRows = 0, firstAt = null, lastEnd = null;
  let maxGapMs = null, maxDurationMs = 0, maxOldestDueAgeMs = 0, maxLatenessMs = null, backlogRounds = 0, minBacklogRemovals = null;
  const recent = [];
  return {
    // One committed round. `end` and `start` are monotonic ticks; `latenessMs` has one entry per removed row.
    record({ start, end, removed, empty, oldestDueAgeMs = null, latenessMs = [] }) {
      rounds += 1;
      removedRows += removed;
      firstAt ??= new Date(nowMs()).toISOString();
      if (lastEnd !== null) maxGapMs = Math.max(maxGapMs ?? 0, end - lastEnd);
      lastEnd = end;
      maxDurationMs = Math.max(maxDurationMs, end - start);
      if (oldestDueAgeMs !== null) maxOldestDueAgeMs = Math.max(maxOldestDueAgeMs, oldestDueAgeMs);
      for (const ms of latenessMs) maxLatenessMs = Math.max(maxLatenessMs ?? 0, ms);
      if (!empty) {
        backlogRounds += 1;
        minBacklogRemovals = Math.min(minBacklogRemovals ?? Infinity, removed);
      }
      recent.push({ removed, empty, duration_ms: end - start, oldest_due_age_ms: oldestDueAgeMs });
      if (recent.length > DRAIN_METER_ROUNDS) recent.shift();
    },
    // The bound against capacity N with the measured B and T. Null fields mean not measured yet.
    view({ capacity, budget, clockUncertaintyMs }) {
      const B = minBacklogRemovals ?? budget;
      const T = maxGapMs;
      const bound = T === null || !(B > 0) ? null : clockUncertaintyMs + Math.ceil(capacity / B) * T;
      return {
        label: rounds ? 'first_sample' : 'no_sample', since: firstAt, rounds, removed_rows: removedRows,
        B: { value: B, source: minBacklogRemovals === null ? 'configured' : 'measured', backlog_rounds: backlogRounds },
        T_ms: T, S_ms: clockUncertaintyMs, N: capacity, bound_ms: bound,
        max_round_ms: maxDurationMs, max_oldest_due_age_ms: maxOldestDueAgeMs, max_lateness_ms: maxLatenessMs,
        bound_held: bound === null || maxLatenessMs === null ? null : maxLatenessMs <= bound,
        last_round: recent.at(-1) ?? null,
      };
    },
  };
}
