// Owner use: what the owner did with a finished result, kept apart from what Dalan did to it.
// Six facts, none implied by another: stale, unread, fetched, verified, landed, used. "Used" is only ever an owner
// receipt: a commit on the owner's branch that holds the result, and a reference where that use can be seen.

export const REVISION_PATTERN = /^[0-9a-f]{40}$/;
// Counts read lifecycle events, which the retention job rolls up after 90 days. A longer window would call old,
// already-read jobs unread, so the window stays well inside that limit.
export const USE_COUNT_WINDOW_DAYS = 30;

export function migrateOwnerUseReceipts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS owner_use_receipts (
      request_id TEXT PRIMARY KEY REFERENCES assignments(request_id),
      revision TEXT CHECK(revision IS NULL OR length(revision)=40),
      receipt TEXT, actor TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS owner_use_receipts_no_update BEFORE UPDATE ON owner_use_receipts BEGIN SELECT RAISE(ABORT,'owner use receipts are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS owner_use_receipts_no_delete BEFORE DELETE ON owner_use_receipts BEGIN SELECT RAISE(ABORT,'owner use receipts are append-only'); END;`);
}

// Check the pair the owner supplies. Both or neither: neither is the legacy path (the fix loop, older callers), which
// records no revision and shows as "used, revision unknown".
export function checkOwnerUse({ revision, receipt }) {
  if (revision === undefined && receipt === undefined) return { revision: null, receipt: null };
  if (typeof revision !== 'string' || !REVISION_PATTERN.test(revision.toLowerCase()))
    throw new Error('integrate needs --revision: the 40-hex commit SHA on your branch that holds the result');
  if (typeof receipt !== 'string' || !receipt.trim() || receipt.length > 512 || /[\u0000-\u001f\u007f]/.test(receipt))
    throw new Error('integrate needs --receipt: a short reference to where the use can be seen (a PR URL or repo@ref)');
  return { revision: revision.toLowerCase(), receipt: receipt.trim() };
}

// The first integrated event is the use. Returns the earlier record when there is one; a second integrate with another
// revision is refused. Must run inside the caller's transaction.
export function priorUse(db, id) {
  const row = db.prepare('SELECT revision,receipt,actor,at FROM owner_use_receipts WHERE request_id=?').get(id);
  if (row) return row;
  // Older jobs recorded use as an event only. A modern receipt survives event rollup.
  const event = db.prepare("SELECT at,actor FROM lifecycle_events WHERE request_id=? AND type='integrated' ORDER BY id LIMIT 1").get(id);
  return event ? { at: event.at, actor: event.actor, revision: null, receipt: null } : null;
}

export function writeOwnerUse(db, id, { revision, receipt, actor, at }) {
  db.prepare('INSERT INTO owner_use_receipts(request_id,revision,receipt,actor,at) VALUES(?,?,?,?,?)').run(id, revision, receipt, actor, at);
}

// The block `dalan get --json` shows. Every state is {value, ...evidence}; evidence names the row it came from.
export function useStates(db, { id, status, report, events }) {
  const first = type => events.find(e => e.type === type) ?? null;
  // A job the owner deleted unread was never read: the 'deleted' consumed event only keeps it out of the inbox.
  // Only the 'deleted' consumed event is fake; a read, accept or apply before the delete is a real consumption and still counts.
  const deleted = !!db.prepare('SELECT 1 FROM job_deletions WHERE request_id=?').get(id);
  const realConsumed = events.find(e => e.type === 'consumed' && e.reason !== 'deleted') ?? null;
  const consumed = realConsumed;
  const finished = status === 'finished';
  const stale = db.prepare("SELECT at,note,via FROM decisions WHERE request_id=? AND decision='stale' ORDER BY id DESC LIMIT 1").get(id);
  const workspaceFetchedAt = db.prepare('SELECT fetched_at FROM workspaces WHERE request_id=?').get(id)?.fetched_at ?? null;
  const verification = report?.delegated_result?.verification;
  const verified = verification?.state === 'passed';
  const landingObligation = report?.delegated_result?.obligations?.find(o => o.kind === 'landing' && o.state === 'done') ?? null;
  const applied = db.prepare("SELECT at,actor FROM decisions WHERE request_id=? AND decision='applied' ORDER BY id DESC LIMIT 1").get(id);
  const use = priorUse(db, id);
  return {
    stale: { value: !!stale, ...(stale ? { evidence: { decision: 'stale', at: stale.at, via: stale.via, note: stale.note } } : {}) },
    unread: { value: finished && !consumed && !deleted, ...(finished && !consumed && !deleted ? { evidence: { finished_at: report?.created_at ?? null, consumed_event: null } } : {}) },
    fetched: { value: !!consumed || workspaceFetchedAt !== null,
      ...(consumed || workspaceFetchedAt ? { evidence: { consumed_event: consumed ? { at: consumed.at, via: consumed.reason } : null, workspace_fetched_at: workspaceFetchedAt } } : {}) },
    verified: { value: verified, ...(verified ? { evidence: {
      plan: verification.plan ?? null,
      check_run_ids: [...new Set((verification.checks ?? []).map(c => c.check_run_id).filter(Boolean))] } } : {}) },
    landed: { value: !!landingObligation || !!applied, ...(landingObligation || applied ? { evidence: {
      landing_obligation: landingObligation ? { state: landingObligation.state, updated_at: landingObligation.updated_at } : null,
      applied_decision: applied ? { at: applied.at, actor: applied.actor } : null } } : {}) },
    used: { value: !!use, ...(use ? { evidence: { revision: use.revision, receipt: use.receipt, revision_known: use.revision !== null, actor: use.actor, at: use.at } } : {}) },
  };
}

// One line for text output, for example "unread no, fetched yes, verified yes, landed no, used yes (revision unknown)".
export function formatUseStates(states) {
  if (!states) return null;
  const word = key => {
    const s = states[key];
    if (!s) return `${key} unknown`;
    return `${key} ${s.value ? 'yes' : 'no'}${key === 'used' && s.value && s.evidence?.revision_known === false ? ' (revision unknown)' : ''}`;
  };
  return `Use: ${['stale', 'unread', 'fetched', 'verified', 'landed', 'used'].map(word).join(', ')}`;
}

// CROSS JOIN keeps the reports of the window first (recent_owner_reports). Otherwise SQLite starts at every finished job there ever was.
// Finished jobs in the window, counted once per state. Not exclusive: a job is counted in every state it holds.
export function useStateCounts(db, now, days = USE_COUNT_WINDOW_DAYS) {
  const since = new Date(now - days * 86400000).toISOString();
  const row = db.prepare(`SELECT count(*) finished,
      coalesce(sum(EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id AND d.decision='stale')),0) stale,
      coalesce(sum(NOT EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='consumed')),0) unread,
      coalesce(sum(EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='consumed')
        OR EXISTS(SELECT 1 FROM workspaces w WHERE w.request_id=a.request_id AND w.fetched_at IS NOT NULL)),0) fetched,
      coalesce(sum(json_extract(dr.fields,'$.verification.state')='passed'),0) verified,
      coalesce(sum(EXISTS(SELECT 1 FROM delegated_result_obligations o WHERE o.report_id=r.receipt_id AND o.kind='landing' AND o.state='done'
          AND json_extract(dr.fields,'$.landing.state') IS NOT 'not_requested')
        OR EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id AND d.decision='applied')),0) landed,
      coalesce(sum(u.request_id IS NOT NULL OR EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='integrated')),0) used,
      coalesce(sum(u.revision IS NULL AND (u.request_id IS NOT NULL
        OR EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='integrated'))),0) used_revision_unknown
    FROM reports r CROSS JOIN assignments a ON a.request_id=r.request_id LEFT JOIN delegated_results dr ON dr.report_id=r.receipt_id
    LEFT JOIN owner_use_receipts u ON u.request_id=a.request_id
    WHERE a.status='finished' AND r.created_at>=?
      AND NOT EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='consumed' AND e.reason='deleted')`).get(since);
  // Deleted unread is its own figure: not read, not fetched, not waiting.
  const deleted = db.prepare(`SELECT count(*) n FROM job_deletions j WHERE j.deleted_at>=?
    AND EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=j.request_id AND e.type='consumed' AND e.reason='deleted')`).get(since).n;
  return { window_days: days, since, ...row, deleted };
}
