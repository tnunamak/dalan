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
const baselineText = await readFile(baselineFile,'utf8');
const baseline = baselineText.trim().split('\n').map(JSON.parse);
const ordinals = segments.map((_,i)=>i+1);
validateQualificationReceipts(baseline,ordinals,segments,manifestHash);
assert(baseline.every(row=>(row.exit_code===0 || row.exit_code===77) && !Object.hasOwn(row,'lane_run_id')),
  'baseline must come from a passing serial run');

const policy = JSON.parse(await readFile(policyFile,'utf8'));
assert.equal(policy.manifest_sha256,manifestHash,'isolation policy does not match manifest');
const positions = new Map(segments.map((command,index)=>[command,index+1]));
assert.equal(positions.size,segments.length,'duplicate manifest command');
const assigned = new Set();
const group = (network, selected) => {
  assert(Array.isArray(selected),'isolation policy requires command arrays');
  const ordinals = selected.map(command => {
    assert(positions.has(command),'isolation policy contains a removed or renamed command');
    assert(!assigned.has(command),'isolation policy repeats a command');
    assigned.add(command);
    return positions.get(command);
  });
  return {network,ordinals,wallMs:0};
};

const host = group('host',policy.host);
const local = group('local',policy.local);
const loopback = group('loopback',policy.loopback);
const localCount = policy.local_lanes;
const loopbackCount = roots.length - localCount - Number(host.ordinals.length > 0);
assert(Number.isSafeInteger(localCount) && localCount>=0 && localCount<=roots.length &&
  (localCount>0)===(local.ordinals.length>0) && loopbackCount>0,'invalid local/loopback lane split');
const byOrdinal = new Map(baseline.map(row=>[row.segment,row]));
function balance(group, count) {
  assert(group.ordinals.length>=count,'not enough reviewed tests for requested lanes');
  const lanes = Array.from({length:count},()=>({network:group.network,ordinals:[],wallMs:0}));
  group.ordinals.sort((a,b)=>byOrdinal.get(b).wall_ms-byOrdinal.get(a).wall_ms || (segments[a-1]<segments[b-1]?-1:segments[a-1]>segments[b-1]?1:0));
  for (const ordinal of group.ordinals) {
    const lane = lanes.reduce((a,b)=>a.wallMs<=b.wallMs?a:b);
    lane.ordinals.push(ordinal);
    lane.wallMs += byOrdinal.get(ordinal).wall_ms;
  }
  return lanes;
}
const balanced = [...balance(loopback,loopbackCount),...balance(local,localCount)];
if (host.ordinals.length) balanced.push(host);
const commit = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const governor = await observeQualificationGovernor();
const canonicalRoots = await Promise.all(roots.map(root=>realpath(root)));
const lanes = balanced.map(({network,ordinals},i)=>({root:canonicalRoots[i],network,ordinals}));
const expected = ordinals.map(i=>[byOrdinal.get(i).exit_code,byOrdinal.get(i).skipped_checks]);
const baselineHash = createHash('sha256').update(baselineText).digest('hex');
console.log(JSON.stringify({commit,manifest_sha256:manifestHash,baseline_sha256:baselineHash,expected,
  output_dir:path.resolve(outputDir),governor,lanes},null,2));
