#!/usr/bin/env node
// v3:41 / rows A-19 and A-26: a pacing or scheduling tuning constant may not be added or changed without a named oracle.
// The real tree must pass; each mutation below, made in a temporary copy, must be refused with the v3:41 message.
'dalan-test: reads sources found at run time';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTuningOracles, manifestFile, refusal, readSourceConstants } from './lib/tuning-oracles.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR ?? path.join(os.homedir(), '.tmp'), 'tuning-oracle-'));
const copies = ['src/store.mjs', 'src/pull-pacing.mjs', 'src/worker-silence.mjs', manifestFile];

function copyTree() {
  const dir = fs.mkdtempSync(path.join(scratch, 'tree-'));
  // The committed manifest's own named oracles must exist in the copy too.
  const oracleFiles = JSON.parse(fs.readFileSync(path.join(root, manifestFile), 'utf8')).constants
    .map(c => /^((?:scripts|docs)\/[^#\s]+)#/.exec(c.oracle ?? '')?.[1]).filter(Boolean);
  for (const f of new Set([...copies, ...oracleFiles])) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.copyFileSync(path.join(root, f), path.join(dir, f)); }
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts/pacing-comparison.mjs'), '// a recorded comparison\n');
  return dir;
}
const edit = (dir, file, fn) => { const p = path.join(dir, file); fs.writeFileSync(p, fn(fs.readFileSync(p, 'utf8'))); };
const editManifest = (dir, fn) => edit(dir, manifestFile, text => { const m = JSON.parse(text); fn(m); return JSON.stringify(m, null, 1); });
const refused = (dir, detail) => {
  const errors = checkTuningOracles(dir);
  assert.ok(errors.length, 'the gate must refuse');
  assert.ok(errors.every(e => e.startsWith(refusal)), errors.join('\n'));
  if (detail) assert.ok(errors.some(e => e.includes(detail)), `expected "${detail}" in:\n${errors.join('\n')}`);
};
const validOracle = 'scripts/pacing-comparison.mjs#paired comparison of lane utilisation on the frozen workload';

try {
  assert.deepEqual(checkTuningOracles(root), [], 'the committed manifest matches source');
  assert.equal(readSourceConstants(root).length, JSON.parse(fs.readFileSync(path.join(root, manifestFile), 'utf8')).constants.length);

  // The parser reads the real constants, including the object-literal keys, the arithmetic value and the empty tables.
  const byName = Object.fromEntries(readSourceConstants(root).map(c => [c.name, c.value]));
  assert.equal(byName['defaultRedeliveryLimits.laneCapacity'], 6);
  assert.deepEqual(byName['defaultRedeliveryLimits.workerClaimHint'], {});
  assert.equal(byName.learnedFloorFraction, 0.25);
  assert.equal(byName.maxBatchPull, 8);
  // A limits entry that names a constant shared from another module is read at that module's value.
  assert.equal(byName['defaultRedeliveryLimits.silenceMs'], 1_200_000);

  // 1. A value changed in source, manifest untouched.
  for (const [file, from, to, name] of [
    ['src/store.mjs', 'laneCapacity:6', 'laneCapacity:7', 'defaultRedeliveryLimits.laneCapacity'],
    ['src/store.mjs', 'maxClaimsPerHour:90', 'maxClaimsPerHour:91', 'defaultRedeliveryLimits.maxClaimsPerHour'],
    ['src/store.mjs', 'learnedFloorFraction=0.25', 'learnedFloorFraction=0.5', 'learnedFloorFraction'],
    ['src/pull-pacing.mjs', 'maxBatchPull = 8', 'maxBatchPull = 9', 'maxBatchPull'],
  ]) {
    const dir = copyTree();
    edit(dir, file, t => { assert.ok(t.includes(from), `${from} is in ${file}`); return t.replace(from, to); });
    refused(dir, name);
  }

  // 1b. The shared silence default changed in its own module, manifest untouched: the entry in store.mjs still reads it.
  { const dir = copyTree(); edit(dir, 'src/worker-silence.mjs', t => { assert.ok(t.includes('1_200_000')); return t.replace('1_200_000', '1_500_000'); }); refused(dir, 'defaultRedeliveryLimits.silenceMs'); }

  // 2. A constant added to source without a manifest entry.
  { const dir = copyTree(); edit(dir, 'src/store.mjs', t => t.replace('laneCapacity:6,', 'laneCapacity:6,fakeTuningMs:5000,')); refused(dir, 'defaultRedeliveryLimits.fakeTuningMs'); }
  { const dir = copyTree(); edit(dir, 'src/pull-pacing.mjs', t => t + '\nexport const fakeBackoffMs = 1000;\n'); refused(dir, 'fakeBackoffMs'); }

  // 3. Source and manifest edited together, but the oracle is still the baseline, or is missing, or names nothing real.
  const changeBoth = (dir, oracle) => {
    edit(dir, 'src/store.mjs', t => t.replace('laneCapacity:6', 'laneCapacity:7'));
    editManifest(dir, m => { const c = m.constants.find(x => x.name === 'defaultRedeliveryLimits.laneCapacity'); c.value = 7; c.oracle = oracle; });
  };
  for (const [oracle, why] of [
    ['baseline-pre-v3', 'is not an oracle for it'],
    ['', 'name an existing file'],
    [undefined, 'name an existing file'],
    ['scripts/pacing-comparison.mjs', 'name an existing file'],
    ['scripts/pacing-comparison.mjs#', 'name an existing file'],
    ['scripts/missing-comparison.mjs#measured', 'name an existing file'],
    ['../outside.mjs#measured', 'name an existing file'],
    ['src/store.mjs#measured', 'name an existing file'],
  ]) { const dir = copyTree(); changeBoth(dir, oracle); refused(dir, why); }

  // 4. A new constant with the baseline oracle is refused; with a named oracle it is accepted.
  const addBoth = (dir, oracle) => {
    edit(dir, 'src/pull-pacing.mjs', t => t + '\nconst probeDelayMs = 2000;\n');
    editManifest(dir, m => m.constants.push({ file: 'src/pull-pacing.mjs', name: 'probeDelayMs', value: 2000, oracle }));
  };
  { const dir = copyTree(); addBoth(dir, 'baseline-pre-v3'); refused(dir, 'is not an oracle for it'); }
  { const dir = copyTree(); addBoth(dir, validOracle); assert.deepEqual(checkTuningOracles(dir), []); }
  { const dir = copyTree(); changeBoth(dir, validOracle); assert.deepEqual(checkTuningOracles(dir), []); }

  // 5. The manifest value disagrees with source, or a baseline constant is changed in both places under the baseline label.
  { const dir = copyTree(); editManifest(dir, m => { m.constants.find(c => c.name === 'maxBatchPull').value = 9; }); refused(dir, 'in the manifest'); }
  { const dir = copyTree(); edit(dir, 'src/pull-pacing.mjs', t => t.replace('maxBatchPull = 8', 'maxBatchPull = 9'));
    editManifest(dir, m => { m.constants.find(c => c.name === 'maxBatchPull').value = 9; }); refused(dir, 'maxBatchPull is new or differs'); }
  // A changed baseline constant is accepted once it names a real oracle.
  { const dir = copyTree(); edit(dir, 'src/pull-pacing.mjs', t => t.replace('maxBatchPull = 8', 'maxBatchPull = 9'));
    editManifest(dir, m => { const c = m.constants.find(x => x.name === 'maxBatchPull'); c.value = 9; c.oracle = validOracle; }); assert.deepEqual(checkTuningOracles(dir), []); }

  // 6. A value the parser cannot read fails closed instead of passing unseen.
  { const dir = copyTree(); edit(dir, 'src/store.mjs', t => t.replace('laneCapacity:6', 'laneCapacity:Number(process.env.LANES)')); refused(dir, 'cannot read'); }
  { const dir = copyTree(); fs.rmSync(path.join(dir, 'src/worker-silence.mjs')); refused(dir, 'cannot read'); }
  { const dir = copyTree(); edit(dir, 'src/worker-silence.mjs', t => t.replace('=1_200_000', '=Number(process.env.SILENCE)')); refused(dir, 'cannot read'); }
  { const dir = copyTree(); edit(dir, 'src/store.mjs', t => t.replace('const defaultRedeliveryLimits=', 'const renamedLimits=')); refused(dir, 'defaultRedeliveryLimits is missing'); }
  { const dir = copyTree(); fs.rmSync(path.join(dir, manifestFile)); refused(dir, 'unreadable'); }
  console.log('tuning oracle gate: ok');
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
