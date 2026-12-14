#!/usr/bin/env node
// Release gate: release notes may not call a client route "supported" or "qualified" unless that route's record
// holds the receipts (qualification/routes/*.json). Usage: check-release-route-claims.mjs [FILE...]
// With no files it reads the CHANGELOG.md section for the package version.
import fs from 'node:fs';
import path from 'node:path';
import {loadRouteRecords, routeClaimViolations, changelogSection, repoRoot} from '../qualification/route-records.mjs';

const read = f => fs.readFileSync(path.resolve(repoRoot, f), 'utf8');
export function checkRelease({files = [], version = JSON.parse(read('package.json')).version} = {}) {
  const records = loadRouteRecords();
  const texts = files.length ? files.map(f => ({name: f, text: read(f)})) : (() => {
    const section = changelogSection(read('CHANGELOG.md'), version);
    return section == null ? [] : [{name: `CHANGELOG.md ${version}`, text: section}];
  })();
  return texts.flatMap(({name, text}) => routeClaimViolations(text, records).map(v => ({file: name, ...v})));
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) {
  const violations = checkRelease({files: process.argv.slice(2)});
  for (const v of violations)
    console.error(`${v.file}:${v.line}: calls route ${v.route} supported or qualified without its receipts: ${v.text}`);
  if (violations.length) process.exit(1);
  console.log('release notes make no route claim without receipts');
}
