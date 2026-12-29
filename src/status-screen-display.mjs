// Format only the display rows of the short status screen. All counts and
// classifications come from the caller; this module never examines jobs.
const DAY_MS = 24*60*60*1000;
// More free workers than this, all connected, are one count line, so the table stays short; `status --all` has each one.
const FREE_ROWS_SHOWN = 3;
export function screenWorkerRows(workers, {age, waitingDetail, oldestMs, waitingCount, cli = 'dalan'}) {
  if (!workers.length) return [];
  const active = workers.filter(w => w.claimed > 0);
  const waiting = workers.filter(w => !(w.claimed > 0) && w.queued > 0);
  const free = workers.filter(w => !(w.claimed > 0) && !(w.queued > 0));
  // A worker seen in the last day is connected and free. It keeps its row, or a quiet hour would look like a broken one.
  const seen = w => w.sinceCall !== null && w.sinceCall < DAY_MS;
  const idle = free.filter(w => !seen(w)), connected = free.filter(seen);
  const grouped = connected.length > FREE_ROWS_SHOWN;
  const shown = [...active, ...waiting, ...(grouped ? [] : connected)];
  const width = Math.max(0, ...shown.map(w => w.name.length));
  const rows = shown.map(w => `  ${w.name.padEnd(width)}  ${[
    w.sinceCall === null ? 'never connected' : `last seen ${age(w.sinceCall)} ago`, `${w.queued} waiting${waitingDetail(w.queued && waitingCount === 1 ? oldestMs : null, w.waitingTurn)}`,
    `${w.claimed} in progress`, `${w.finished} finished`].join(' · ')}`);
  if (grouped) rows.push(`  ${connected.length} free workers seen in the last day · ${connected.reduce((n,w)=>n+w.finished,0)} finished (${workers.length} in all; each one: ${cli} status --all)`);
  if (idle.length) rows.push(`  ${idle.length} worker${idle.length === 1 ? '' : 's'} not seen for a day or more · ${idle.reduce((n,w)=>n+w.finished,0)} finished (individual rows in --all)`);
  return ['', 'Workers', ...rows];
}

export function screenUnreadWorkerLines(unread, now, {age, terminalSafeLine}) {
  const byWorker = new Map();
  for (const message of unread) {
    const rows = byWorker.get(message.worker) ?? [];
    rows.push(message);
    byWorker.set(message.worker, rows);
  }
  return [...byWorker].map(([worker,rows]) => {
    const times = rows.map(m => Date.parse(m.created_at)).filter(Number.isFinite);
    const when = times.length ? `${age(now-Math.min(...times))} ago` : 'unknown time';
    if (rows.length === 1) return terminalSafeLine(`${worker} worked on, but has not read your message of ${when}: ${rows[0].preview??''}`);
    const oldest = times.length === rows.length ? `oldest ${when}` : times.length ? `oldest known ${when}` : 'oldest unknown';
    return terminalSafeLine(`${worker} worked on, but has not read ${rows.length} of your messages (${oldest}).`);
  });
}

// The full detail view preserves every message and the old per-message words.
export function fullUnreadWorkerLines(unread, now, {age, terminalSafeLine}) {
  return unread.map(m => {
    const at = Date.parse(m.created_at);
    return terminalSafeLine(`${m.worker} worked on, but has not read your message of ${Number.isFinite(at) ? `${age(now-at)} ago` : 'unknown time'}: ${m.preview??''}`);
  });
}
