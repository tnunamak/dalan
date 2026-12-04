// Pure, opt-in planning. The serial runner does not import this module.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export function planTestShards(entries, laneCount = 4) {
  assert(Number.isInteger(laneCount) && laneCount >= 1 && laneCount <= 4, 'lane count must be 1–4');
  const ordinals = new Set();
  const ranked = [];
  const exclusive = [];
  for (const entry of entries) {
    const { ordinal, command, measuredMs, serial = false } = entry;
    assert(Number.isInteger(ordinal) && ordinal >= 1 && ordinal <= entries.length, 'ordinal outside manifest');
    assert(!ordinals.has(ordinal), 'duplicate manifest ordinal');
    assert(typeof command === 'string' && command.trim(), 'empty segment command');
    assert(typeof serial === 'boolean', 'invalid serial marker');
    assert(measuredMs === undefined || (Number.isFinite(measuredMs) && measuredMs >= 0), 'invalid segment duration');
    ordinals.add(ordinal);
    const segment = { ordinal, command, measuredMs: measuredMs ?? null };
    // Unmeasured segments get no estimated speedup and stay in the serial phase.
    (serial || measuredMs === undefined ? exclusive : ranked).push(segment);
  }
  ranked.sort((a,b) => b.measuredMs - a.measuredMs || a.ordinal - b.ordinal);
  const lanes = Array.from({ length: laneCount }, (_, index) => ({ lane: index + 1, estimatedMs: 0, entries: [] }));
  for (const entry of ranked) {
    const lane = lanes.reduce((best,next) => next.estimatedMs < best.estimatedMs ? next : best);
    lane.entries.push(entry);
    lane.estimatedMs += entry.measuredMs;
  }
  exclusive.sort((a,b) => a.ordinal - b.ordinal);
  return { lanes, exclusive };
}

export function assertPlanCoverage(entries, plan) {
  const expected = new Map(entries.map(entry => [entry.ordinal, entry]));
  assert.equal(expected.size, entries.length, 'duplicate manifest ordinal');
  const seen = new Set();
  const check = (entry, exclusive) => {
    assert(expected.has(entry.ordinal), 'unexpected planned ordinal');
    assert(!seen.has(entry.ordinal), 'duplicate planned ordinal');
    const canonical = expected.get(entry.ordinal);
    assert.equal(entry.command, canonical.command, 'command does not match manifest ordinal');
    assert.equal(exclusive, canonical.serial === true || canonical.measuredMs === undefined, 'phase does not match manifest ordinal');
    assert.equal(entry.measuredMs, canonical.measuredMs ?? null, 'duration does not match manifest ordinal');
    seen.add(entry.ordinal);
  };
  for (const lane of plan.lanes) for (const entry of lane.entries) check(entry, false);
  for (const entry of plan.exclusive) check(entry, true);
  assert.equal(seen.size, expected.size, 'missing planned ordinal');
  for (const lane of plan.lanes) {
    const expectedMs = lane.entries.reduce((sum, entry) => sum + entry.measuredMs, 0);
    assert.equal(lane.estimatedMs, expectedMs, 'lane estimate does not match entry durations');
  }
}

// This is qualification planning, not permission to skip any release test.
// A reviewed category explicitly vouches that a path is a standalone fixture,
// not a test shared as a helper or picked up by a glob or another runner.
const directTest = /^node[ \t]+(?:--test[ \t]+)?(scripts\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.mjs)$/;
const safePath = /^scripts\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.mjs$/;

export function planAffectedOrdinals({manifest, manifestSha256, changes, reviewedFixtures}) {
  assert(typeof manifest === 'string', 'raw segment manifest is required');
  const segments = JSON.parse(manifest);
  assert(Array.isArray(segments) && segments.length > 0 &&
    segments.every(command => typeof command === 'string' && command.trim()), 'invalid segment manifest');
  const full = reason => ({selection:'full',reason,ordinals:segments.map((_,i)=>i+1)});
  if (createHash('sha256').update(manifest).digest('hex') !== manifestSha256) return full('manifest-mismatch');
  if (!Array.isArray(changes) || changes.length === 0) return full('no-verified-changes');
  const ordinals = new Set();
  const seen = new Set();
  for (const item of changes) {
    if (!item || typeof item !== 'object' || item.status !== 'modified' || Object.keys(item).length !== 2 ||
        typeof item.path !== 'string' || !safePath.test(item.path) || seen.has(item.path) ||
        !reviewedFixtures || !Object.hasOwn(reviewedFixtures,item.path) || reviewedFixtures[item.path] !== 'standalone-test') {
      return full('unreviewed-or-unsafe-file');
    }
    seen.add(item.path);
    const matches = [];
    for (const [i,command] of segments.entries()) {
      const direct = directTest.exec(command.trim())?.[1];
      if (direct === item.path) matches.push(i+1);
      // Refuse any recognizable reference whose semantics would require shell parsing.
      else if (command.includes(item.path)) return full('unregistered-or-ambiguous-command');
    }
    if (matches.length === 0) return full('unregistered-or-ambiguous-command');
    for (const ordinal of matches) ordinals.add(ordinal);
  }
  return {selection:'affected',reason:'reviewed-standalone-tests',ordinals:[...ordinals].sort((a,b)=>a-b)};
}
