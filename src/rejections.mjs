// Refused submits, from the request log's submit_rejected lines, grouped by reason class. The reason class drops the
// path or value after the first ': ' and any parenthesised detail, so one rule with many paths counts as one class.
import { canonicalKindLabel, fromStoredSource } from './objectives.mjs';
export const reasonClass = reason => String(reason ?? '').replace(/\s*\(.*$/s, '').replace(/: .*$/s, '').trim() || 'unknown';
export function summarizeRejections(lines, sinceMs = 0) {
  const classes = new Map(), bySource = {};
  let refused = 0;
  for (const line of lines) {
    if (!line.includes('"submit_rejected"')) continue;
    let entry; try { entry = JSON.parse(line); } catch { continue; }
    if (entry.kind !== 'submit_rejected' || !(Date.parse(entry.at) >= sinceMs)) continue;
    refused++;
    const reasonCodes = Array.isArray(entry.reason_codes) && entry.reason_codes.length > 0 &&
      entry.reason_codes.every(code => typeof code === 'string' && /^[a-z][a-z0-9_-]{0,79}$/.test(code))
      ? [...new Set(entry.reason_codes)].sort() : null;
    const name = reasonClass(entry.reason);
    const key = reasonCodes ? JSON.stringify(['typed', ...reasonCodes]) : JSON.stringify(['legacy', name]);
    const row = classes.get(key) ?? { reason: name, count: 0, example: entry.reason, request_ids: new Set(), reasonCodes };
    row.count++; if (entry.request_id) row.request_ids.add(entry.request_id); classes.set(key, row);
    const source = canonicalKindLabel(entry.task_kind) ?? fromStoredSource(entry.source) ?? 'unknown'; bySource[source] = (bySource[source] ?? 0) + 1;
  }
  return { refused, classes: [...classes.values()].sort((a, b) => b.count - a.count).map(r => ({ reason: r.reason, count: r.count, distinct_requests: r.request_ids.size, example: r.example, ...(r.reasonCodes ? { reason_codes: r.reasonCodes } : {}) })), by_kind: bySource };
}

// Ordinary CLI text: typed classes carry their stable reason codes so different rules with
// identical prose stay distinguishable; legacy classes keep their readable prose alone.
export function formatRejections(summary, { since, accepted }) {
  // Preserve b8d7a6e:bin/dot-worker.mjs refused_fraction (3 decimals) before its percent display.
  const total = summary.refused + accepted;
  const fraction = total ? Math.round(summary.refused / total * 1000) / 1000 : null;
  const refusedFraction = fraction === null ? 'n/a' : `${Math.round(fraction * 100)}%`;
  return [`submits since ${since}: ${accepted} accepted, ${summary.refused} refused (${refusedFraction})`,
    ...summary.classes.map(c => `${String(c.count).padStart(6)}  ${c.reason}${c.reason_codes ? ` [${c.reason_codes.join(', ')}]` : ''} (${c.distinct_requests} requests) e.g. ${String(c.example).slice(0, 120)}`)].join('\n');
}
