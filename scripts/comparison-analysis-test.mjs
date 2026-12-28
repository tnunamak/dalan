#!/usr/bin/env node
// Comparison freeze and analysis: refusals, exact sign test, unknown-vs-loss, safety, simple baseline, clusters, attrition.
import {testHome} from '../src/test-support/isolated-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {manifestProblems, canonicalDigest} from './comparison-freeze.mjs';
import {analyze, signTestP} from './comparison-analyze.mjs';

import {fixtureManifest, fixtureEvidence, fixtureArms, tied, win} from './lib/comparison-test-fixture.mjs';
const five=fixtureArms(Array(5).fill(win));

// Freezing: digest is stable and key-order independent; every field is required.
const m = fixtureManifest();
assert.deepEqual(manifestProblems(m), []);
const reversed = v => Array.isArray(v) ? v.map(reversed) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reversed(x)])) : v;
assert.equal(canonicalDigest(m), canonicalDigest(reversed(m)), 'digest must not depend on key order');
for (const key of Object.keys(m)) {
  const {[key]: _drop, ...rest} = m;
  assert(manifestProblems(rest).length, `missing ${key} must be refused`);
}
for (const key of Object.keys(m.blocks[0])) {
  const copy = structuredClone(m);
  delete copy.blocks[0][key];
  assert(manifestProblems(copy).length, `missing block field ${key} must be refused`);
}
// Exact preregistration, not merely a balanced-looking smaller study.
const short=fixtureManifest(); short.blocks.pop(); short.sample_size=11;
assert(manifestProblems(short).length);
const imbalance=fixtureManifest(); imbalance.blocks[0].arm_order=imbalance.blocks[1].arm_order;
assert(manifestProblems(imbalance).some(r=>r.includes('exactly 4')));
assert(manifestProblems({...m,cluster_rule:'requester'}).length);
assert(manifestProblems({...m,max_attrition_blocks:4}).length);
const fewShapes=fixtureManifest();
fewShapes.blocks.filter(b=>b.workload_shape==='restarted_requester').forEach(b=>{b.workload_shape='background';});
assert(manifestProblems(fewShapes).some(r=>r.includes('restarted_requester')));

// CLI: freeze, stable digest, changed manifest fails --check.
const dir = fs.mkdtempSync(path.join(testHome, 'comparison-'));
const file = path.join(dir, 'manifest.json');
fs.writeFileSync(file, JSON.stringify(m));
const run = (...args) => spawnSync('node', [new URL(`./${args[0]}`, import.meta.url).pathname, ...args.slice(1)], {encoding: 'utf8'});
const frozen = run('comparison-freeze.mjs', file);
assert.equal(frozen.status, 0, frozen.stderr);
const digest = frozen.stdout.trim();
assert.match(digest, /^[a-f0-9]{64}$/);
assert.equal(run('comparison-freeze.mjs', file).stdout.trim(), digest);
assert.equal(run('comparison-freeze.mjs', '--check', file, '--digest', digest).status, 0);
const changed = structuredClone(m); changed.blocks[0].intent = 'edited after freezing';
fs.writeFileSync(file, JSON.stringify(changed));
assert.notEqual(run('comparison-freeze.mjs', '--check', file, '--digest', digest).status, 0);
fs.writeFileSync(file, JSON.stringify(m));
const outFile = path.join(dir, 'outcomes.json');
fs.writeFileSync(outFile, JSON.stringify(fixtureEvidence(m,five)));
const cli = run('comparison-analyze.mjs', file, outFile, '--digest', digest);
assert.equal(cli.status, 0, cli.stderr);
assert.equal(JSON.parse(cli.stdout).verdict,'claim_open');
assert.equal(JSON.parse(cli.stdout).offline_arithmetic.verdict,'thresholds_met');
assert.notEqual(run('comparison-analyze.mjs',file,outFile).status,0,'analysis needs the saved freeze digest');
assert.notEqual(run('comparison-analyze.mjs',file,outFile,'--digest','f'.repeat(64)).status,0);
fs.rmSync(dir, {recursive: true});

// Exact sign test.
assert.equal(signTestP(5, 5).p, 0.03125);
assert.equal(signTestP(5, 6).p, 0.109375);
assert.equal(signTestP(0, 0).p, 1);

const evaluate=(spec=five,update=()=>{})=>{
  const evidence=fixtureEvidence(m,spec);
  update(evidence);
  return analyze(m,evidence);
};
let r=evaluate();
assert.equal(r.candidate_vs_current.sign_test.p,0.03125);
assert.equal(r.verdict,'claim_open');
assert.equal(r.offline_arithmetic.verdict,'thresholds_met');
assert.deepEqual(r.failed_conditions,['installed_comparison_evidence_unverified','comparison_owner_approval_unverified']);
// With five favorable cases and one unfavorable, only significance fails.
r=evaluate(fixtureArms([...five.slice(0,5),[false,true,false]]));
assert.equal(r.candidate_vs_current.sign_test.p,0.109375);
assert.deepEqual(r.offline_arithmetic.failed_conditions,['sign_test_not_significant']);
assert.equal(r.gates.too_few_favorable_discordant.passed,true);
assert.equal(r.gates.sign_test_not_significant.passed,false);
// An unknown third arm excludes the entire block from both contrasts.
r=evaluate(fixtureArms([...five.slice(0,5),[true,false,null]]));
assert.deepEqual(r.missing_or_unknown.map(x=>x.block_id),['b5']);
assert.equal(r.candidate_vs_current.compared_blocks,11);
assert.equal(r.candidate_vs_current.favorable_discordant,5);
assert.equal(r.verdict,'claim_open');
assert.equal(r.offline_arithmetic.verdict,'thresholds_met');
// A bare declaration of use and acceptance adds no evidence.
r=evaluate(five,input=>input.outcomes.forEach(row=>{delete row.use_receipt;delete row.acceptance_receipt;row.used_before_boundary=true;row.accepted=true;}));
assert.equal(r.attrition.blocks,12);
assert.equal(r.candidate_vs_current.compared_blocks,0);
assert.equal(r.verdict,'claim_open');
assert.throws(()=>evaluate(five,input=>{input.outcomes[0].use_receipt=input.outcomes[1].use_receipt;}),/unbound use/);
assert.throws(()=>evaluate(five,input=>{input.outcomes[0].acceptance_receipt=input.outcomes[1].acceptance_receipt;}),/unbound acceptance/);
assert.throws(()=>evaluate(five,input=>{
  const {receipt_id,...body}=input.receipts[0];
  body.used_at='2026-12-18T00:00:00Z';
  input.receipts.push({...body,receipt_id:canonicalDigest(body)});
}),/multiple receipts for one comparison observation/);

assert.throws(()=>evaluate(five,input=>{input.receipts[0].used_at='2026-12-13T00:00:00Z';}),/invalid.*receipt ID/);
r=evaluate(five,input=>{
  const row=input.outcomes.find(x=>x.block_id==='b0'&&x.arm==='candidate');
  const receipt=input.receipts.find(x=>x.receipt_id===row.use_receipt);
  const {receipt_id,...body}=receipt;
  receipt.used_at=body.used_at='2026-12-20T00:00:01Z';
  receipt.receipt_id=row.use_receipt=canonicalDigest(body);
});
assert.equal(r.attrition.blocks,0,'an observed use after the boundary is a known failure');
assert.equal(r.candidate_vs_current.favorable_discordant,4);
assert.equal(r.gates.too_few_favorable_discordant.passed,false);

r=evaluate(five,input=>{input.safety.fabricated_verification=1;});
assert.deepEqual(r.offline_arithmetic.failed_conditions,['safety_fabricated_verification']);
const below=evaluate(fixtureArms([...five.slice(0,5),[false,false,true]]));
assert.deepEqual(below.offline_arithmetic.failed_conditions,['candidate_below_simple_local']);
const diag=evaluate(five,input=>{input.diagnostics={starts:999,occupancy:0.1,utilization:0.1};});
assert.equal(diag.verdict,'claim_open');
assert.equal(diag.offline_arithmetic.verdict,'thresholds_met');
assert.deepEqual(diag.diagnostics,{starts:999,occupancy:0.1,utilization:0.1});
assert.deepEqual(evaluate(five,input=>input.outcomes.filter(x=>x.arm==='candidate').forEach(x=>{x.urgent_wait_ms=100;} )).offline_arithmetic.failed_conditions,
  ['urgent_wait_rose']);
const clustered=fixtureManifest();
clustered.blocks.slice(0,3).forEach(b=>{b.requester='same';b.incident_window='same';});
r=analyze(clustered,fixtureEvidence(clustered,five));
assert.deepEqual(r.offline_arithmetic.failed_conditions,['correlated_cluster']);
const attr=count=>evaluate(five,input=>{
  input.outcomes=input.outcomes.filter(x=>!(Number(x.block_id.slice(1))>=12-count&&x.arm==='simple_local'));
});
assert.equal(attr(3).verdict,'claim_open');
assert.equal(attr(3).offline_arithmetic.verdict,'thresholds_met');
assert.deepEqual(attr(4).offline_arithmetic.failed_conditions,['attrition_exceeded']);

console.log('comparison-analysis-test: PASS (exact freeze, receipt binding, complete blocks, independent gates)');
