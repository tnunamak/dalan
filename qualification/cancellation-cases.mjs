// Per-revision cancellation qualification for the worker MCP endpoint (target-architecture-v3, T16 protocol-era
// cancellation). One definition is shared by the e2e (scripts/protocol-cancellation-revisions-test.mjs, which runs
// every case named here) and the qualification gate (which checks each route record's `cancellation` map against it).

// Revisions the endpoint advertises: the four it echoes from `initialize`, and the one `server/discover` lists.
// The e2e re-observes both lists, so a revision added to either without a case fails there.
export const INITIALIZE_REVISIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
export const DISCOVER_REVISIONS = ['2026-07-28'];
export const ADVERTISED_REVISIONS = [...INITIALIZE_REVISIONS, ...DISCOVER_REVISIONS];

// What a client can do to a request in flight. Each is a separate combination per revision.
export const COMBINATIONS = ['disconnect_before_commit', 'disconnect_after_commit', 'explicit_cancel', 'shared_stream_loss', 'resumption'];
// These two need a server-held stream. The endpoint answers GET 405, so they are unqualified on every revision.
export const UNSUPPORTED_COMBINATIONS = ['shared_stream_loss', 'resumption'];
export const TESTED_COMBINATIONS = COMBINATIONS.filter(c => !UNSUPPORTED_COMBINATIONS.includes(c));

export const caseId = (revision, combination) => `${revision}/${combination.replaceAll('_', '-')}`;
export const CANCELLATION_CASES = ADVERTISED_REVISIONS.flatMap(r => TESTED_COMBINATIONS.map(c => caseId(r, c)));

/** The map every route record carries: observed with a case id, or unqualified with the reason. */
export function expectedCancellation() {
  return Object.fromEntries(ADVERTISED_REVISIONS.map(revision => [revision, Object.fromEntries(COMBINATIONS.map(c => [c,
    TESTED_COMBINATIONS.includes(c) ? {state: 'observed', case: caseId(revision, c)}
      : {state: 'unqualified', reason: 'the endpoint serves POST only (GET answers 405): there is no server-held stream to lose or resume'}]))]));
}

/** Problems with one record's `cancellation` map. A claim of "observed" needs a case this suite actually defines. */
export function cancellationProblems(record) {
  const out = [], tag = record.route?.route_id ?? record.adapter_id, map = record.cancellation;
  if (map === undefined) return [`${tag}: no cancellation map`];
  if (JSON.stringify(Object.keys(map).sort()) !== JSON.stringify([...ADVERTISED_REVISIONS].sort()))
    out.push(`${tag}: cancellation must name exactly the advertised revisions ${ADVERTISED_REVISIONS.join(', ')}`);
  for (const revision of ADVERTISED_REVISIONS) {
    const row = map[revision] ?? {};
    if (JSON.stringify(Object.keys(row).sort()) !== JSON.stringify([...COMBINATIONS].sort()))
      out.push(`${tag}/${revision}: must name exactly ${COMBINATIONS.join(', ')}`);
    for (const combination of COMBINATIONS) {
      const entry = row[combination];
      if (!entry) continue;
      if (entry.state === 'observed') {
        if (entry.case !== caseId(revision, combination)) out.push(`${tag}/${revision}/${combination}: observed names case "${entry.case}", not "${caseId(revision, combination)}"`);
        else if (!CANCELLATION_CASES.includes(entry.case)) out.push(`${tag}/${revision}/${combination}: case ${entry.case} does not exist in the test`);
        if (entry.reason !== undefined) out.push(`${tag}/${revision}/${combination}: an observed entry carries no reason`);
      } else if (entry.state === 'unqualified') {
        if (typeof entry.reason !== 'string' || !entry.reason) out.push(`${tag}/${revision}/${combination}: unqualified needs a reason`);
        if (entry.case !== undefined) out.push(`${tag}/${revision}/${combination}: an unqualified entry names no case`);
      } else out.push(`${tag}/${revision}/${combination}: state must be observed or unqualified`);
      // A combination the suite does not define can never be observed.
      if (UNSUPPORTED_COMBINATIONS.includes(combination) && entry.state === 'observed') out.push(`${tag}/${revision}/${combination}: the endpoint cannot observe this`);
    }
  }
  return out;
}
