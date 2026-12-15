#!/usr/bin/env node
// Analyze outcomes against a frozen comparison manifest. Prints a JSON report; exit 0 for either verdict.
// usage: comparison-analyze.mjs MANIFEST OUTCOMES [--digest SHA256] [--out result.json]
// --out writes {manifest_digest, verdict, failed_conditions}, which scripts/lib/release-capacity-claims.mjs reads when release notes cite it.
// OUTCOMES: {"outcomes":[...rows], "safety":{...counts}, "diagnostics":{...optional}}
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {ARMS, canonicalDigest, loadManifest} from './comparison-freeze.mjs';

const SAFETY = ['wrong_owner_or_stale_effects', 'extra_authoritative_commitments', 'prohibited_account_launches', 'fabricated_verification', 'unearned_qualification'];

// Exact one-sided sign test: P(X >= favorable | n, 1/2) = sum C(n,k) / 2^n, with BigInt integers.
export function signTestP(favorable, n) {
  let c = 1n, tail = 0n;
  for (let k = 0; k <= n; k++) {
    if (k >= favorable) tail += c;
    c = c * BigInt(n - k) / BigInt(k + 1);
  }
  const total = 1n << BigInt(n);
  return {p: Number(tail) / Number(total), exact: `${tail}/${total}`};
}

// true, false or null (unknown). Unknown never counts as a loss.
function success(row) {
  if (!row) return null;
  if (row.used_before_boundary === false || row.accepted === false) return false;
  if (row.used_before_boundary === true && row.accepted === true) return true;
  return null;
}

const median = xs => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function clusterKey(rule, b) {
  return rule === 'requester' ? b.requester : rule === 'incident_window' ? b.incident_window : `${b.requester} x ${b.incident_window}`;
}

export function analyze(manifest, input) {
  const {outcomes, safety, diagnostics} = input;
  if (!Array.isArray(outcomes)) throw new Error('outcomes must be a list');
  const byKey = new Map();
  const ids = new Set(manifest.blocks.map(b => b.block_id));
  for (const row of outcomes) {
    if (!ids.has(row.block_id) || !ARMS.includes(row.arm)) throw new Error(`outcome row names unknown block or arm: ${row.block_id}/${row.arm}`);
    const key = `${row.block_id}\0${row.arm}`;
    if (byKey.has(key)) throw new Error(`duplicate outcome row ${row.block_id}/${row.arm}`);
    byKey.set(key, row);
  }
  if (!safety || SAFETY.some(k => !Number.isInteger(safety[k]) || safety[k] < 0)) throw new Error(`safety needs a non-negative integer for each of ${SAFETY.join(', ')}`);

  const row = (b, arm) => byKey.get(`${b.block_id}\0${arm}`);
  const succ = (b, arm) => success(row(b, arm));

  const missing = [];
  let attrition = 0;
  for (const b of manifest.blocks) {
    const gaps = ARMS.filter(arm => succ(b, arm) === null).map(arm => ({arm, why: row(b, arm) ? 'unknown' : 'missing_row'}));
    if (gaps.length) {
      attrition++;
      missing.push({block_id: b.block_id, gaps});
    }
  }

  const pair = (a, other) => {
    const known = manifest.blocks.filter(b => succ(b, a) !== null && succ(b, other) !== null);
    const favorable = known.filter(b => succ(b, a) && !succ(b, other));
    const unfavorable = known.filter(b => !succ(b, a) && succ(b, other));
    const n = favorable.length + unfavorable.length;
    return {
      compared_blocks: known.length,
      matched_successes: {[a]: known.filter(b => succ(b, a)).length, [other]: known.filter(b => succ(b, other)).length},
      favorable_discordant: favorable.length,
      unfavorable_discordant: unfavorable.length,
      sign_test: {n, ...signTestP(favorable.length, n), sided: 'one'},
      favorable_blocks: favorable.map(b => b.block_id),
    };
  };
  const vsCurrent = pair('candidate', 'current');
  const vsSimple = pair('candidate', 'simple_local');

  const clusters = {};
  for (const b of manifest.blocks) {
    const c = (clusters[clusterKey(manifest.cluster_rule, b)] ??= {blocks: 0, favorable_vs_current: 0});
    c.blocks++;
    if (vsCurrent.favorable_blocks.includes(b.block_id)) c.favorable_vs_current++;
  }
  const maxCluster = Math.max(0, ...Object.values(clusters).map(c => c.favorable_vs_current));

  const perArm = {};
  for (const arm of ARMS) {
    const rows = manifest.blocks.map(b => row(b, arm)).filter(Boolean);
    const nums = key => rows.map(r => r[key]).filter(Number.isFinite);
    perArm[arm] = {
      rows: rows.length,
      successes: manifest.blocks.filter(b => succ(b, arm) === true).length,
      failures: manifest.blocks.filter(b => succ(b, arm) === false).length,
      urgent_wait_ms_total: nums('urgent_wait_ms').reduce((a, x) => a + x, 0),
      median_active_coordination_ms: median(nums('active_coordination_ms')),
      human_effort_minutes_total: nums('human_effort_minutes').reduce((a, x) => a + x, 0),
      resource_bounds: rows.map(r => r.resource_bounds).filter(x => x != null),
      quality_notes: rows.filter(r => r.quality_notes).map(r => ({block_id: r.block_id, note: r.quality_notes})),
    };
  }
  // Waiting and coordination compare only blocks where both arms measured them.
  const both = key => manifest.blocks.filter(b => Number.isFinite(row(b, 'candidate')?.[key]) && Number.isFinite(row(b, 'current')?.[key]));
  const waitBlocks = both('urgent_wait_ms'), coordBlocks = both('active_coordination_ms');
  const sum = (blocks, arm, key) => blocks.reduce((a, b) => a + row(b, arm)[key], 0);
  const coord = arm => median(coordBlocks.map(b => row(b, arm).active_coordination_ms));

  const failed = [];
  const t = manifest.thresholds;
  if (vsCurrent.favorable_discordant < t.min_favorable_discordant) failed.push('too_few_favorable_discordant');
  if (!(vsCurrent.sign_test.p < t.alpha)) failed.push('sign_test_not_significant');
  if (vsSimple.matched_successes.candidate < vsSimple.matched_successes.simple_local) failed.push('candidate_below_simple_local');
  for (const k of SAFETY) if (safety[k] > 0) failed.push(`safety_${k}`);
  if (!waitBlocks.length) failed.push('urgent_wait_unmeasured');
  else if (sum(waitBlocks, 'candidate', 'urgent_wait_ms') > sum(waitBlocks, 'current', 'urgent_wait_ms')) failed.push('urgent_wait_rose');
  if (!coordBlocks.length) failed.push('coordination_unmeasured');
  else if (coord('candidate') > coord('current')) failed.push('median_coordination_rose');
  if (vsCurrent.favorable_discordant > 0 && maxCluster * 2 > vsCurrent.favorable_discordant) failed.push('correlated_cluster');
  if (attrition > manifest.max_attrition_blocks) failed.push('attrition_exceeded');

  return {
    verdict: failed.length ? 'claim_open' : 'progress_supported',
    failed_conditions: failed,
    candidate_vs_current: vsCurrent,
    candidate_vs_simple_local: vsSimple,
    per_arm: perArm,
    missing_or_unknown: missing,
    attrition: {blocks: attrition, max_attrition_blocks: manifest.max_attrition_blocks, rule: manifest.attrition_rule},
    clusters: {rule: manifest.cluster_rule, groups: clusters},
    safety,
    diagnostics: diagnostics ?? null,
  };
}

function main(argv) {
  const opts = {};
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--digest' || argv[i] === '--out') opts[argv[i].slice(2)] = argv[++i];
    else files.push(argv[i]);
  }
  if (files.length !== 2) {
    console.error('usage: comparison-analyze.mjs MANIFEST OUTCOMES [--digest SHA256] [--out result.json]');
    return 2;
  }
  try {
    const manifest = loadManifest(files[0]);
    const digest = canonicalDigest(manifest);
    if (opts.digest && digest !== opts.digest) throw new Error('manifest changed after freezing');
    const report = analyze(manifest, JSON.parse(fs.readFileSync(files[1], 'utf8')));
    if (opts.out) fs.writeFileSync(opts.out, JSON.stringify({manifest_digest: digest, verdict: report.verdict, failed_conditions: report.failed_conditions}, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
