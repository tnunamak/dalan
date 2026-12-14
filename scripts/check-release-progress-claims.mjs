#!/usr/bin/env node
// Refuse a release whose CHANGELOG section claims usefulness or capacity gains without a supporting comparison result.
// The result is qualification/comparison/result.json (written by comparison-analyze.mjs --out). It must say
// progress_supported and carry the digest of the frozen qualification/comparison/manifest.json.
// usage: check-release-progress-claims.mjs [--root DIR]
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {canonicalDigest} from './comparison-freeze.mjs';

export const CLAIM_PATTERNS = [
  /\b(more useful|faster than|better than|outperform(s|ed)?)\b/i,
  /\bimprov(es|ed|ing) (throughput|delivery|capacity|use|usefulness)\b/i,
  /\b(increase[sd]?|more|higher|greater) capacity\b/i,
];
const NEGATION = /\b(no claim of|no claims of|makes? no claim|not|no|never|without|neither|nor|isn't|doesn't|does not)\b[^.;\n]*$/i;

export function sectionFor(changelog, version) {
  const lines = changelog.split('\n');
  const start = lines.findIndex(l => l.trim() === `## ${version}` || l.startsWith(`## ${version} `) || l.startsWith(`## [${version}]`));
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

// Returns the claim sentences that are not negated.
export function claimsIn(section) {
  const found = [];
  for (const sentence of section.split(/(?<=[.!?])\s+|\n+/)) {
    for (const pattern of CLAIM_PATTERNS) {
      const match = pattern.exec(sentence);
      if (match && !NEGATION.test(sentence.slice(0, match.index))) {
        found.push(sentence.trim());
        break;
      }
    }
  }
  return found;
}

export function check(root) {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const section = sectionFor(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), version);
  if (section === null) return {ok: false, why: `CHANGELOG.md has no section for ${version}`};
  const claims = claimsIn(section);
  if (!claims.length) return {ok: true};
  const dir = path.join(root, 'qualification/comparison');
  let support = 'no qualification/comparison/result.json';
  try {
    const result = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
    const digest = canonicalDigest(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')));
    if (result.verdict !== 'progress_supported') support = `result verdict is ${result.verdict}`;
    else if (result.manifest_digest !== digest) support = 'result digest does not match the frozen manifest';
    else return {ok: true};
  } catch (error) {
    if (error.code !== 'ENOENT') support = `result or manifest unreadable: ${error.message}`;
    else if (!fs.existsSync(path.join(dir, 'manifest.json')) && fs.existsSync(path.join(dir, 'result.json'))) support = 'no frozen qualification/comparison/manifest.json';
  }
  return {ok: false, why: `release ${version} claims usefulness or capacity (${claims.map(c => JSON.stringify(c)).join('; ')}) without a supporting comparison: ${support}`};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const at = process.argv.indexOf('--root');
  const outcome = check(at >= 0 ? process.argv[at + 1] : process.cwd());
  if (!outcome.ok) {
    console.error(outcome.why);
    process.exitCode = 1;
  } else console.log('release progress claims: ok');
}
