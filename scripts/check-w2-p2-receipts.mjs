// Release gate for v3 P3-6: each W2.4 SOUND P2 needs a test receipt or an
// owner-approved versioned deferral with the claim it disables.
// Usage: node scripts/check-w2-p2-receipts.mjs   (exit 1 with the reasons on failure)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const P2_IDS = ['P2-1','P2-2','P2-3','P2-4','P2-5','P2-6','P2-7','P2-8'];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// A deferral is valid for one major.minor release series (v3 is silent on the unit).
export const deferralSeries = version => String(version).split('.').slice(0, 2).join('.');

export function checkP2Receipts({ receipts, segments, readFile, packageVersion }) {
  const errors = [];
  const segmentFiles = new Set();
  for (const command of segments) for (const m of String(command).matchAll(/\S+\.mjs/g)) segmentFiles.add(m[0]);
  for (const id of P2_IDS) {
    const entry = receipts[id];
    if (!entry) { errors.push(`${id}: no test receipt and no deferral`); continue; }
    const tests = entry.tests ?? [];
    const deferral = entry.deferral;
    let ok = false;
    let bad = false;
    for (const { file, test } of tests) {
      if (!segmentFiles.has(file)) { errors.push(`${id}: ${file} is not in scripts/test-segments.json`); bad = true; continue; }
      let text;
      try { text = readFile(file); } catch { errors.push(`${id}: ${file} cannot be read`); bad = true; continue; }
      if (!test || !text.includes(test)) { errors.push(`${id}: test "${test}" not found in ${file}`); bad = true; continue; }
      ok = true;
    }
    if (deferral) {
      const missing = ['version', 'approved_by', 'reason', 'disabled_claim'].filter(k => !deferral[k]);
      if (missing.length) { errors.push(`${id}: deferral lacks ${missing.join(', ')}`); bad = true; }
      else if (deferral.version !== deferralSeries(packageVersion)) {
        errors.push(`${id}: deferral is for ${deferral.version}, release is ${packageVersion}`); bad = true;
      } else ok = true;
    }
    if (!ok && !bad) errors.push(`${id}: no test receipt and no deferral`);
  }
  return errors;
}

export function runCheck(dir = root) {
  const read = f => fs.readFileSync(path.join(dir, f), 'utf8');
  return checkP2Receipts({
    receipts: JSON.parse(read('docs/design/w2-p2-receipts.json')),
    segments: JSON.parse(read('scripts/test-segments.json')),
    readFile: read,
    packageVersion: JSON.parse(read('package.json')).version,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = runCheck();
  if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
  console.log(`W2 P2 receipts: ${P2_IDS.length} ids covered`);
}
