#!/usr/bin/env node
// Read-only owner report: per job, which links of request -> sealed artifact -> eligible host selector -> actual run ->
// verified candidate -> push -> use are present, with the first missing link. Opens the database read-only; never
// starts, signals or calls the service.
//   node scripts/patch-join-report.mjs --db PATH [--since ISO] [--limit N] [--request ID ...] [--json]
import { DatabaseSync } from 'node:sqlite';
import { patchJoin, LINKS, AUXILIARY_LINKS } from '../src/patch-join.mjs';

const args = process.argv.slice(2);
const opt = { ids: [], json: false };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--json') opt.json = true;
  else if (a === '--db') opt.db = args[++i];
  else if (a === '--since') opt.since = args[++i];
  else if (a === '--limit') opt.limit = Number(args[++i]);
  else if (a === '--request') opt.ids.push(args[++i]);
  else { console.error(`unknown argument ${a}`); process.exit(2); }
}
if (!opt.db || (!opt.since && !opt.ids.length)) {
  console.error('usage: node scripts/patch-join-report.mjs --db PATH (--since ISO | --request ID...) [--limit N] [--json]');
  process.exit(2);
}
const db = new DatabaseSync(opt.db, { readOnly: true });
try {
  const out = patchJoin(db, { ...(opt.ids.length ? { requestIds: opt.ids } : { since: opt.since }), ...(opt.limit ? { limit: opt.limit } : {}) });
  if (opt.json) console.log(JSON.stringify(out, null, 2));
  else {
    for (const j of out.jobs) console.log(`${j.request_id}  ${LINKS.map(l => `${l}:${j.links[l]?.state ?? '-'}`).join(' ')}  [outside the chain: ${AUXILIARY_LINKS.map(l => `${l}:${j.links[l]?.state ?? '-'}`).join(' ')}]  first_missing=${j.first_missing ?? 'none'}`);
    console.log(JSON.stringify(out.summary));
  }
} finally { db.close(); }
