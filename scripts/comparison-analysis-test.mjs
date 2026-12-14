#!/usr/bin/env node
// Comparison freeze and analysis: refusals, exact sign test, unknown-vs-loss, safety, simple baseline, clusters, attrition.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {manifestProblems, canonicalDigest} from './comparison-freeze.mjs';
import {analyze, signTestP} from './comparison-analyze.mjs';
import {check as checkClaims} from './check-release-progress-claims.mjs';

const ORDERS = [['candidate', 'current', 'simple_local'], ['current', 'simple_local', 'candidate'], ['simple_local', 'candidate', 'current']];
const SHAPES = ['background', 'urgent_dependency', 'continuing_clarification', 'intermittent_worker', 'restarted_requester', 'background'];
function manifest(count = 6, extra = {}) {
  return {
    schema_version: 1, frozen_at: '2026-12-14T12:00:00Z', frozen_by: 'owner', sample_size: count,
    cluster_rule: 'requester', attrition_rule: 'a block with any unknown arm counts as attrition and is reported',
    max_attrition_blocks: 1, arms: ['candidate', 'current', 'simple_local'],
    thresholds: {min_favorable_discordant: 5, alpha: 0.05, sided: 'one'},
    cohorts: {'build-26': ['req-1', 'req-2'], 'review-backlog': ['req-3']},
    blocks: Array.from({length: count}, (_, i) => ({
      block_id: `b${i}`, task_id: `t${i}`, intent: 'full intent', repo: 'tnunamak/example', base_sha: 'a'.repeat(40),
      starting_context: 'clean checkout', acceptance_oracle: 'npm test', use_by: '2026-12-20T00:00:00Z', requester: `r${i}`,
      incident_window: `w${i}`, funding_authority: 'owner', effect_isolation: 'worktree only', workload_shape: SHAPES[i % 6],
      arm_order: ORDERS[i % 3], selection_reason: 'nominated', exclusions: [],
    })),
    ...extra,
  };
}
// spec: per block [candidate, current, simple_local], each true | false | null (unknown acceptance)
function outcomes(spec, over = {}) {
  const rows = [];
  spec.forEach((arms, i) => ['candidate', 'current', 'simple_local'].forEach((arm, j) => rows.push({
    block_id: `b${i}`, arm, used_before_boundary: arms[j], accepted: arms[j], urgent_wait_ms: arm === 'candidate' ? 10 : 20,
    active_coordination_ms: arm === 'candidate' ? 5 : 9, human_effort_minutes: 3, resource_bounds: 'ok', quality_notes: '',
  })));
  return {outcomes: rows, safety: {wrong_owner_or_stale_effects: 0, extra_authoritative_commitments: 0, prohibited_account_launches: 0, fabricated_verification: 0, unearned_qualification: 0}, ...over};
}
const T = true, F = false;
const win = [T, F, T];
const five = [win, win, win, win, win, [T, T, T]]; // 5 favorable, 1 tie

// Freezing: digest is stable and key-order independent; every field is required.
const m = manifest();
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
// Counterbalance: 3 blocks (one per arm first) and 6 blocks balanced; skewed ones refused. 3 blocks cannot cover five shapes, so only the balance reason is checked.
const balanced = reasons => reasons.some(r => r.includes('unbalanced'));
assert(!balanced(manifestProblems(manifest(3))));
const skew3 = manifest(3); skew3.blocks.forEach(b => { b.arm_order = ORDERS[0]; });
assert(balanced(manifestProblems(skew3)));
const skew6 = manifest(6); skew6.blocks.forEach((b, i) => { b.arm_order = ORDERS[i < 4 ? 0 : 1]; });
assert(balanced(manifestProblems(skew6)));
const lopsided = manifest(6); lopsided.blocks.forEach((b, i) => { b.arm_order = ORDERS[i < 3 ? 0 : i < 5 ? 1 : 2]; });
assert(balanced(manifestProblems(lopsided)), 'first-position counts 3,2,1 differ by 2');
const skew21 = manifest(3); skew21.blocks.forEach((b, i) => { b.arm_order = ORDERS[i < 2 ? 0 : 1]; });
assert(balanced(manifestProblems(skew21)), 'counts 2,1,0 differ by 2');
const fewShapes = manifest(); fewShapes.blocks[4].workload_shape = 'background';
assert(manifestProblems(fewShapes).some(r => r.includes('restarted_requester')));
assert(manifestProblems(manifest(6, {sample_size: 7})).some(r => r.includes('sample_size')));

// CLI: freeze, stable digest, changed manifest fails --check.
const dir = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'comparison-'));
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
fs.writeFileSync(outFile, JSON.stringify(outcomes(five)));
const cli = run('comparison-analyze.mjs', file, outFile, '--digest', digest);
assert.equal(cli.status, 0, cli.stderr);
assert.equal(JSON.parse(cli.stdout).verdict, 'progress_supported');
fs.rmSync(dir, {recursive: true});

// Exact sign test.
assert.equal(signTestP(5, 5).p, 0.03125);
assert.equal(signTestP(5, 6).p, 0.109375);
assert.equal(signTestP(0, 0).p, 1);

// 5 of 5 favorable: supported.
let r = analyze(m, outcomes(five));
assert.equal(r.candidate_vs_current.sign_test.p, 0.03125);
assert.equal(r.verdict, 'progress_supported', r.failed_conditions.join());
// 5 of 6 (one unfavorable): open on p.
r = analyze(m, outcomes([win, win, win, win, win, [F, T, T]]));
assert.equal(r.candidate_vs_current.sign_test.p, 0.109375);
assert.equal(r.verdict, 'claim_open');
assert(r.failed_conditions.includes('sign_test_not_significant'));
// Unknown acceptance is not a loss: the unknown block leaves the comparison and is listed.
r = analyze(m, outcomes([win, win, win, win, win, [null, T, T]]));
assert.equal(r.candidate_vs_current.unfavorable_discordant, 0);
assert.deepEqual(r.missing_or_unknown.map(x => x.block_id), ['b5']);
assert.equal(r.verdict, 'progress_supported');
// One safety count forces claim_open.
r = analyze(m, outcomes(five, {safety: {...outcomes([]).safety, fabricated_verification: 1}}));
assert.equal(r.verdict, 'claim_open');
assert(r.failed_conditions.includes('safety_fabricated_verification'));
// Candidate below the simple local baseline forces claim_open.
const below = analyze(m, outcomes([[T, F, T], [T, F, T], [T, F, T], [T, F, T], [F, F, T], [F, F, T]]));
assert(below.candidate_vs_simple_local.matched_successes.candidate < below.candidate_vs_simple_local.matched_successes.simple_local);
assert(below.failed_conditions.includes('candidate_below_simple_local'));
assert.equal(below.verdict, 'claim_open');
// Diagnostics are printed and never change the verdict.
const withDiag = analyze(m, outcomes(five, {diagnostics: {starts: 999, occupancy: 0.1, utilization: 0.1}}));
assert.equal(withDiag.verdict, 'progress_supported');
assert.deepEqual(withDiag.diagnostics, {starts: 999, occupancy: 0.1, utilization: 0.1});
const failDiag = analyze(m, outcomes([win, win, win, win, win, [F, T, T]], {diagnostics: {starts: 0}}));
assert.equal(failDiag.verdict, 'claim_open');
// Waiting that rises against current forces claim_open.
const slow = outcomes(five);
slow.outcomes.filter(x => x.arm === 'candidate').forEach(x => { x.urgent_wait_ms = 100; });
assert(analyze(m, slow).failed_conditions.includes('urgent_wait_rose'));
// Correlated cluster: more than half of favorable blocks in one cluster.
const clustered = manifest(); clustered.blocks.forEach((b, i) => { b.requester = i < 3 ? 'same' : `r${i}`; });
r = analyze(clustered, outcomes([win, win, win, win, win, [T, T, T]]));
assert.equal(r.verdict, 'claim_open');
assert(r.failed_conditions.includes('correlated_cluster'));
// Attrition above the manifest limit forces claim_open.
const attr = outcomes(five);
attr.outcomes = attr.outcomes.filter(x => !(['b4', 'b5'].includes(x.block_id) && x.arm === 'simple_local'));
r = analyze(m, attr);
assert.equal(r.attrition.blocks, 2);
assert(r.failed_conditions.includes('attrition_exceeded'));
assert.equal(analyze(manifest(6, {max_attrition_blocks: 2}), attr).failed_conditions.includes('attrition_exceeded'), false);

// Release claims: usefulness or capacity wording needs a matching progress_supported result.
function release(notes, result, manifestOverride = m) {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'claims-'));
  fs.mkdirSync(path.join(root, 'qualification/comparison'), {recursive: true});
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({version: '1.2.3'}));
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'), `# Changelog\n\n## 1.2.3\n\n${notes}\n\n## 1.2.2\n\n- Dalan is faster than before.\n`);
  fs.writeFileSync(path.join(root, 'qualification/comparison/manifest.json'), JSON.stringify(manifestOverride));
  if (result) fs.writeFileSync(path.join(root, 'qualification/comparison/result.json'), JSON.stringify(result));
  try { return checkClaims(root); } finally { fs.rmSync(root, {recursive: true}); }
}
const claim = '- Delegated work is faster than doing it by hand.';
const good = {verdict: 'progress_supported', manifest_digest: canonicalDigest(m)};
assert.equal(release(claim, null).ok, false, 'claim without a result fails');
assert.equal(release(claim, good).ok, true, 'claim with matching supported result passes');
assert.equal(release(claim, {...good, manifest_digest: 'f'.repeat(64)}).ok, false, 'digest mismatch fails');
assert.equal(release(claim, {...good, verdict: 'claim_open'}).ok, false, 'open result fails');
assert.equal(release('- Fixes a stale result bug.', null).ok, true, 'no claim passes');
assert.equal(release('- This release makes no claim of capacity gains and is not faster than 0.9.', null).ok, true, 'negated wording passes');
assert.equal(release('- Improves throughput for large jobs.', null).ok, false);

console.log('comparison-analysis-test: PASS (freeze, refusals, exact sign test, unknown, safety, baseline, diagnostics, cluster, attrition)');
