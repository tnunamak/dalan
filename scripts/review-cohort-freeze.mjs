#!/usr/bin/env node
// Freeze the review cohort of a window, or verify a frozen one. Opens the database read-only.
//   node scripts/review-cohort-freeze.mjs --db PATH --since ISO --until ISO --out FILE
//   node scripts/review-cohort-freeze.mjs --db PATH --verify FILE
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { buildCohort, verifyCohort } from '../src/review-cohort.mjs';

const a = process.argv.slice(2), o = {};
for (let i = 0; i < a.length; i += 2) {
  const k = a[i]?.replace(/^--/, '');
  if (!['db', 'since', 'until', 'out', 'verify'].includes(k) || a[i + 1] === undefined) { console.error(`bad argument ${a[i]}`); process.exit(2); }
  o[k] = a[i + 1];
}
if (!o.db || !(o.verify || (o.since && o.until && o.out))) {
  console.error('usage: review-cohort-freeze.mjs --db PATH --since ISO --until ISO --out FILE | --db PATH --verify FILE');
  process.exit(2);
}
const db = new DatabaseSync(o.db, { readOnly: true });
try {
  if (o.verify) {
    const problems = verifyCohort(db, JSON.parse(readFileSync(o.verify, 'utf8')));
    if (problems.length) { for (const p of problems) console.error(p); process.exit(1); }
    console.log('cohort matches the manifest');
  } else {
    const m = buildCohort(db, { since: o.since, until: o.until });
    writeFileSync(o.out, `${JSON.stringify(m, null, 2)}\n`);
    console.log(`froze ${m.counts.jobs} review jobs, digest ${m.digest}`);
  }
} finally { db.close(); }
