#!/usr/bin/env node
// Build an exact qualification plan from measured serial receipts and a reviewed policy.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { observeQualificationGovernor, validateQualificationReceipts } from './test-segments.mjs';

const [baselineFile, policyFile, outputDir, ...roots] = process.argv.slice(2);
assert(baselineFile && policyFile && outputDir && roots.length >= 2 && roots.length <= 12,
  'usage: test-qualification-plan.mjs BASELINE_JSONL POLICY_JSON OUTPUT_DIR LANE_ROOT...');
const manifest = await readFile(new URL('./test-segments.json',import.meta.url),'utf8');
const segments = JSON.parse(manifest);
const manifestHash = createHash('sha256').update(manifest).digest('hex');
const baseline = (await readFile(baselineFile,'utf8')).trim().split('\n').map(JSON.parse);
const ordinals = segments.map((_,i)=>i+1);
validateQualificationReceipts(baseline,ordinals,segments,manifestHash);
assert(baseline.every(row=>row.exit_code===0 || row.exit_code===77),'baseline contains failed segments');

const policy = JSON.parse(await readFile(policyFile,'utf8'));
assert.equal(policy.manifest_sha256,manifestHash,'isolation policy does not match manifest');
const assigned = new Set();
const group = (network, selected) => {
  assert(Array.isArray(selected),'isolation policy requires ordinal arrays');
  for (const ordinal of selected) {
    assert(Number.isSafeInteger(ordinal) && ordinal >= 1 && ordinal <= segments.length,
      'isolation policy ordinal is outside the manifest');
    assert(!assigned.has(ordinal),'isolation policy repeats an ordinal');
    assigned.add(ordinal);
  }
  return {network,ordinals:[...selected],wallMs:0};
};

const host = group('host',policy.host);
const loopback = group('loopback',policy.loopback);
const isolatedCount = roots.length - Number(host.ordinals.length > 0);
assert(loopback.ordinals.length >= isolatedCount,'not enough reviewed tests for requested isolated lanes');
const balanced = Array.from({length:isolatedCount},()=>({network:'loopback',ordinals:[],wallMs:0}));
const byOrdinal = new Map(baseline.map(row=>[row.segment,row]));
loopback.ordinals.sort((a,b)=>byOrdinal.get(b).wall_ms-byOrdinal.get(a).wall_ms || a-b);
for (const ordinal of loopback.ordinals) {
  const lane = balanced.reduce((a,b)=>a.wallMs<=b.wallMs?a:b);
  lane.ordinals.push(ordinal);
  lane.wallMs += byOrdinal.get(ordinal).wall_ms;
}
if (host.ordinals.length) balanced.push(host);
const commit = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const governor = await observeQualificationGovernor();
const canonicalRoots = await Promise.all(roots.map(root=>realpath(root)));
const lanes = balanced.map(({network,ordinals},i)=>({root:canonicalRoots[i],network,ordinals}));
console.log(JSON.stringify({commit,manifest_sha256:manifestHash,output_dir:path.resolve(outputDir),governor,lanes},null,2));
