// Review cohort freeze (v3 H-07): "Review-gate overload needs a joined cohort, not a blanket classification."
// The cohort is the review jobs queued in a window, each with its outcome from the patch join (first missing link,
// last decision, use state). It is frozen as a manifest with a sha256 of its canonical content, so a later change to
// the database, or an edit of the file, is detectable. Read-only.
import { createHash } from 'node:crypto';
import { joinJobs } from './patch-join.mjs';

export const MANIFEST_VERSION = 1;
// A review job is marked by assignments.review=1, or task_kind 'review' stored on the row or in the payload (the same
// sources the queue kind uses in src/store.mjs).
export const REVIEW_MARK = "SELECT 1 FROM assignments WHERE request_id=? AND (review=1 OR task_kind='review' OR json_extract(payload,'$.task_kind')='review')";
const WINDOW = "SELECT DISTINCT request_id FROM lifecycle_events WHERE type='queued' AND at>=? AND at<?";

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}
export const digestOf = body => createHash('sha256').update(canonical(body)).digest('hex');

const bump = (o, k) => { o[k] = (o[k] ?? 0) + 1; };

export function buildCohort(db, { since, until }) {
  for (const [name, v] of [['since', since], ['until', until]]) if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) throw new Error(`${name} must be an ISO 8601 time`);
  const mark = db.prepare(REVIEW_MARK);
  const ids = db.prepare(WINDOW).all(since, until).map(r => r.request_id).filter(id => mark.get(id)).sort();
  const jobs = joinJobs(db, ids).map(j => ({
    request_id: j.request_id, first_missing: j.first_missing, decision: j.decision?.decision ?? null, use_state: j.use_state ?? null
  }));
  const counts = { jobs: jobs.length, by_first_missing: {}, by_decision: {}, by_use_state: {} };
  for (const j of jobs) { bump(counts.by_first_missing, j.first_missing ?? 'none'); bump(counts.by_decision, j.decision ?? 'none'); bump(counts.by_use_state, j.use_state ?? 'none'); }
  const body = { version: MANIFEST_VERSION, since, until, review_marker: 'assignments.review=1 or task_kind=review', jobs, counts };
  return { ...body, digest: digestOf(body) };
}

// Returns the problems found; empty means the file is untouched and the database still yields the same cohort.
export function verifyCohort(db, manifest) {
  const { digest, ...body } = manifest ?? {};
  if (!digest || digestOf(body) !== digest) return ['the manifest was edited: its content does not match its digest'];
  const now = buildCohort(db, { since: body.since, until: body.until });
  return now.digest === digest ? [] : [`the database cohort for ${body.since}..${body.until} no longer matches the manifest (digest ${now.digest} now, ${digest} frozen)`];
}
