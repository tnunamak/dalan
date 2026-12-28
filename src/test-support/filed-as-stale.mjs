/** What Dalan did until 0.9.142: each hour it filed the results that nobody had decided for `days` days as stale. A real database still has such rows. */
export function fileAsStale(store,days=7) {
  const now=store.nowMs(), due=store.db.prepare(`SELECT r.request_id FROM reports r JOIN assignments a USING(request_id) WHERE a.status='finished' AND r.created_at<?
    AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=r.request_id) AND NOT EXISTS(SELECT 1 FROM job_revisions v JOIN assignments n ON n.request_id=v.request_id WHERE v.prior_id=r.request_id AND n.status<>'cancelled')
    AND NOT EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=r.request_id AND (e.type='accepted' OR e.type='consumed' AND e.reason LIKE 'rejected%'))
    ORDER BY r.created_at`).all(new Date(now-days*86_400_000).toISOString()).map(row=>row.request_id);
  store.transaction(()=>{ for(const id of due) store.recordDecision(id,'stale',{actor:'system',via:'sweep'}); });
  return due;
}
