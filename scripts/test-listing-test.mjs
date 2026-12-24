// Every test file must run in the suite: it is listed in scripts/test-segments.json (directly or by a *.ext glob),
// or it is named below with the reason it is left out.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const NOT_IN_SUITE = {
  'scripts/release/rehearse-upgrade-test.mjs': 'runs through package-contents-test.mjs',
  'scripts/acceptance/grade-run.test.mjs': 'runs through package-contents-test.mjs',
  'scripts/release/upgrade-0991-test.mjs': 'runs through package-contents-test.mjs',
  'scripts/acp-malformed-clarification-accept-test.mjs': 'runs through case 108 of acp-review-test.mjs',
  'scripts/update-probe-unsettled-scratch-test.mjs': 'runs through service-update-runtime-test.mjs',
  'scripts/service-update-probe-deadline-test.mjs': 'runs through service-update-runtime-test.mjs',
  'scripts/w4-darwin-boot-clock.test.mjs': 'runs through w4-clock.test.mjs',
  'scripts/test-performance.test.mjs': 'runs in the Performance policy PR job',
  'scripts/hosted-test-shards-test.mjs': 'runs through test-performance.test.mjs',
  'scripts/request-log-material-test.mjs': 'machine-speed scan thresholds run only on demand: npm run test:perf (the suite runs request-log-ratio-test.mjs)',
};
const isTest = file => /(-test|\.test|-e2e)\.mjs$/.test(file);
const walk = dir => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? (['node_modules', '__pycache__'].includes(entry.name) ? [] : walk(path.join(dir, entry.name))) : [path.join(dir, entry.name)]);

const listed = new Set();
for (const segment of JSON.parse(fs.readFileSync(path.join(root, 'scripts/test-segments.json'), 'utf8'))) {
  for (const word of segment.split(/\s+/)) {
    if (!/\.mjs$/.test(word)) continue;
    if (!word.includes('*')) { listed.add(path.normalize(word)); continue; }
    const dir = path.dirname(word), pattern = new RegExp(`^${path.basename(word).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')}$`);
    for (const name of fs.readdirSync(path.join(root, dir))) if (pattern.test(name)) listed.add(path.join(dir, name));
  }
}

const tests = ['scripts', 'packages', 'integrations', 'src'].filter(dir => fs.existsSync(path.join(root, dir))).flatMap(walk).filter(isTest);
const missing = tests.filter(file => !listed.has(file) && !(file in NOT_IN_SUITE));
assert.deepEqual(missing, [], 'test files that never run: add each to scripts/test-segments.json, or to NOT_IN_SUITE with a reason');
for (const [file, reason] of Object.entries(NOT_IN_SUITE)) {
  assert.ok(tests.includes(file), `NOT_IN_SUITE names a file that does not exist: ${file}`);
  assert.ok(reason.trim(), `NOT_IN_SUITE needs a reason for ${file}`);
}
console.log(`PASS every one of ${tests.length} test files runs in the suite`);
