// Pure, opt-in planning. The serial runner does not import this module.
import assert from 'node:assert/strict';

export function planTestShards(entries, laneCount = 4) {
  assert(Number.isInteger(laneCount) && laneCount >= 1 && laneCount <= 4, 'lane count must be 1–4');
  const ordinals = new Set();
  const commands = new Set();
  const ranked = [];
  const exclusive = [];
  for (const entry of entries) {
    const { ordinal, command, measuredMs, serial = false } = entry;
    assert(Number.isInteger(ordinal) && ordinal >= 1 && ordinal <= entries.length, 'ordinal outside manifest');
    assert(!ordinals.has(ordinal), 'duplicate manifest ordinal');
    assert(typeof command === 'string' && command.trim(), 'empty segment command');
    assert(!commands.has(command),'duplicate manifest command');
    commands.add(command);
    assert(typeof serial === 'boolean', 'invalid serial marker');
    assert(measuredMs === undefined || (Number.isFinite(measuredMs) && measuredMs >= 0), 'invalid segment duration');
    ordinals.add(ordinal);
    const segment = { ordinal, command, measuredMs: measuredMs ?? null };
    // Unmeasured segments get no estimated speedup and stay in the serial phase.
    (serial || measuredMs === undefined ? exclusive : ranked).push(segment);
  }
  ranked.sort((a,b) => b.measuredMs - a.measuredMs || (a.command < b.command ? -1 : a.command > b.command ? 1 : 0));
  const lanes = Array.from({ length: laneCount }, (_, index) => ({ lane: index + 1, estimatedMs: 0, entries: [] }));
  for (const entry of ranked) {
    const lane = lanes.reduce((best,next) => next.estimatedMs < best.estimatedMs ? next : best);
    lane.entries.push(entry);
    lane.estimatedMs += entry.measuredMs;
  }
  exclusive.sort((a,b) => a.command < b.command ? -1 : a.command > b.command ? 1 : 0);
  return { lanes, exclusive };
}

export function assertPlanCoverage(entries, plan) {
  const expected = new Map(entries.map(({ordinal,command}) => [ordinal,command]));
  assert.equal(expected.size, entries.length, 'duplicate manifest ordinal');
  const seen = new Set();
  for (const entry of [...plan.lanes.flatMap(lane => lane.entries), ...plan.exclusive]) {
    assert(expected.has(entry.ordinal), 'unexpected planned ordinal');
    assert(!seen.has(entry.ordinal), 'duplicate planned ordinal');
    assert.equal(entry.command, expected.get(entry.ordinal), 'command does not match manifest ordinal');
    seen.add(entry.ordinal);
  }
  assert.equal(seen.size, expected.size, 'missing planned ordinal');
}
