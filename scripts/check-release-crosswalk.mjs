#!/usr/bin/env node
// Release gate (v3 row CS-54): the candidate crosswalk must exist, name every
// P/T/Rv3 row exactly once and never claim more than its evidence shows.
// It refuses false or missing entries; an honest not_observed or blocked row passes.
// Usage: check-release-crosswalk.mjs [--root DIR] [--print]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATUSES = ['fixture', 'observed', 'blocked', 'not_observed'];
export const CROSSWALK_IDS = [
  ...Array.from({ length: 8 }, (_, i) => `P${i + 1}`),
  ...Array.from({ length: 17 }, (_, i) => `T${i + 1}`),
  ...'ABCDEFGHI'.split('').map(c => `Rv3-${c}`),
];
const PLACEHOLDER = /^(|unknown|todo|tbd|none|n\/a)$/i;
const text = v => typeof v === 'string' && !PLACEHOLDER.test(v.trim());

function checkClaim(label, entry, problems) {
  if (!STATUSES.includes(entry?.status)) {
    problems.push(`${label}: status ${JSON.stringify(entry?.status)} is not one of ${STATUSES.join(', ')}`);
    return;
  }
  if (entry.status === 'observed') {
    if (!text(entry.evidence)) problems.push(`${label}: observed needs evidence (a receipt id, bridge DB row or log reference)`);
    if (!text(entry.issuer)) problems.push(`${label}: observed needs the issuer that produced the evidence`);
  } else if (entry.status === 'fixture' && !text(entry.evidence)) {
    problems.push(`${label}: fixture needs the test name in evidence`);
  }
}

export function checkCrosswalk(doc, packageVersion) {
  const problems = [];
  if (!doc || typeof doc !== 'object') return ['crosswalk is not a JSON object'];
  if (doc.version !== packageVersion) problems.push(`crosswalk version ${JSON.stringify(doc.version)} differs from package version ${packageVersion}`);
  const items = Array.isArray(doc.items) ? doc.items : (problems.push('items must be an array'), []);
  const seen = new Map();
  for (const item of items) {
    const id = item?.id;
    if (!CROSSWALK_IDS.includes(id)) { problems.push(`unknown id ${JSON.stringify(id)}`); continue; }
    seen.set(id, (seen.get(id) ?? 0) + 1);
    checkClaim(id, item, problems);
  }
  for (const id of CROSSWALK_IDS) {
    if (!seen.has(id)) problems.push(`${id}: missing from the crosswalk`);
    else if (seen.get(id) > 1) problems.push(`${id}: duplicated (${seen.get(id)} entries)`);
  }
  const rv = doc.reviewer_verdict;
  if (!text(rv?.reviewer)) problems.push('reviewer_verdict.reviewer is missing or a placeholder');
  if (!text(rv?.head_sha)) problems.push('reviewer_verdict.head_sha is missing or a placeholder');
  if (rv?.p1_count !== 0) problems.push(`reviewer_verdict.p1_count must be 0, got ${JSON.stringify(rv?.p1_count)}`);
  const sv = doc.serving_identity;
  if (sv?.version !== packageVersion) problems.push(`serving_identity.version ${JSON.stringify(sv?.version)} differs from package version ${packageVersion}`);
  if (!text(sv?.release_id) && !text(sv?.commit)) problems.push('serving_identity needs a release_id or commit');
  if (doc.rollback_proof == null || typeof doc.rollback_proof !== 'object') problems.push('rollback_proof is missing (use an object with a status, or evidence)');
  else checkClaim('rollback_proof', doc.rollback_proof, problems);
  if (!Array.isArray(doc.unresolved_routes)) problems.push('unresolved_routes must be an array (may be empty)');
  return problems;
}

export function summarize(doc) {
  const counts = Object.fromEntries(STATUSES.map(s => [s, 0]));
  for (const item of doc?.items ?? []) if (item?.status in counts) counts[item.status]++;
  return STATUSES.map(s => `${s}: ${counts[s]}`).join(', ');
}

function main(argv) {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let print = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--print') print = true;
    else if (argv[i] === '--root') root = path.resolve(argv[++i] ?? '');
    else { console.error(`unknown option: ${argv[i]}`); return 2; }
  }
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const file = path.join(root, 'qualification', 'crosswalk', `${version}.json`);
  if (!fs.existsSync(file)) { console.error(`release crosswalk is missing: qualification/crosswalk/${version}.json`); return 1; }
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.error(`release crosswalk is not valid JSON: ${e.message}`); return 1; }
  if (print) console.log(`crosswalk ${version}: ${summarize(doc)}`);
  const problems = checkCrosswalk(doc, version);
  for (const p of problems) console.error(`crosswalk: ${p}`);
  if (problems.length) return 1;
  if (!print) console.log(`PASS release crosswalk ${version} (${summarize(doc)})`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
