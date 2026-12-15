#!/usr/bin/env node
// Release gate: release notes may not call a client route "supported" or "qualified" unless that route's record
// holds the receipts (qualification/routes/*.json). Usage: check-release-route-claims.mjs [FILE...]
// With no files it reads the CHANGELOG.md section for the package version. A claim about a route that its record
// marks qualified also needs DALAN_BRIDGE_DB (read only): the receipts are re-read from it, or the claim fails.
// It also refuses a claim that capacity or usefulness improved unless the notes cite a passed comparison
// under qualification/comparison/ (v3:201, scripts/lib/release-capacity-claims.mjs).
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {capacityClaimViolations} from './lib/release-capacity-claims.mjs';
import {loadRouteRecords, routeClaimViolations, changelogSection, repoRoot} from '../qualification/route-records.mjs';

const read = f => fs.readFileSync(path.resolve(repoRoot, f), 'utf8');
export function checkRelease({files = [], version = JSON.parse(read('package.json')).version, dbFile = process.env.DALAN_BRIDGE_DB, root = repoRoot} = {}) {
  const records = loadRouteRecords();
  const texts = files.length ? files.map(f => ({name: f, text: read(f)})) : (() => {
    const section = changelogSection(read('CHANGELOG.md'), version);
    return section == null ? null : [{name: `CHANGELOG.md ${version}`, text: section}];
  })();
  // A missing section means nothing was checked: that must stop a release, not pass it.
  if (texts === null) return [{file: 'CHANGELOG.md', line: 0, route: '-', text: `no section for version ${version}; nothing was checked`}];
  // A route marked qualified is believed only after its receipts are re-read from a bridge database.
  let db = null;
  try { db = dbFile ? new DatabaseSync(dbFile, {readOnly: true}) : null; }
  catch (error) { return [{file: dbFile, line: 0, route: '-', text: `cannot open the bridge database read-only: ${error.message}`}]; }
  try {
    return texts.flatMap(({name, text}) => [
      ...routeClaimViolations(text, records, {db}).map(v => ({file: name, ...v})),
      ...capacityClaimViolations(text, {root}).map(v => ({file: name, route: '-', ...v})),
    ]);
  } finally { db?.close(); }
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) {
  const violations = checkRelease({files: process.argv.slice(2)});
  for (const v of violations)
    console.error(v.message ? `${v.file}:${v.line}: ${v.message}: ${v.text}` : v.route === '-' ? `${v.file}: ${v.text}`
      : `${v.file}:${v.line}: calls route ${v.route} supported or qualified without its receipts: ${v.text}${v.hint ? ` (${v.hint})` : ''}`);
  if (violations.length) process.exit(1);
  console.log('release notes make no route claim without receipts and no capacity claim without a passed comparison');
}
