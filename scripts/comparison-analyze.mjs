#!/usr/bin/env node
// Analyze outcomes against a frozen comparison manifest. Exit 0 means the offline calculation ran, not that any claim was qualified.
// usage: comparison-analyze.mjs MANIFEST OUTCOMES --digest SHA256 [--out result.json]
// --out seals the comparison summary to the frozen manifest and the input receipts; release re-analyzes it.
// OUTCOMES: outcomes name separate use/acceptance receipts; safety and diagnostics are separate tallies.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {ARMS, canonicalDigest, loadManifest, manifestProblems} from './comparison-freeze.mjs';

export const INSTALLED_EVIDENCE_UNVERIFIED='installed_comparison_evidence_unverified';
export const OWNER_APPROVAL_UNVERIFIED='comparison_owner_approval_unverified';
const measure=Object.freeze({id:'accepted_and_used_by_deadline',unit:'matched_blocks',scope:'offline_reanalysis_only'});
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

const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const at = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  && new Date(Date.parse(value)).toJSON()?.replace('.000Z','Z') === value.replace('.000Z','Z') ? Date.parse(value) : NaN;

// Content/referent binding only; no authoritative exporter or independent
// issuer is configured here. Do not call this authentication of a study.
function receiptIndex(receipts=[],frozenDigest) {
  if (!Array.isArray(receipts)) throw new Error('receipts must be a list');
  const indexed=new Map(),slots=new Set();
  for (const record of receipts) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('invalid comparison receipt');
    const {receipt_id,...body}=record;
    if (!sha(receipt_id) || canonicalDigest(body)!==receipt_id || indexed.has(receipt_id))
      throw new Error('invalid or repeated comparison receipt ID');
    const common=['kind','manifest_digest','block_id','task_id','requester','arm','result_digest','observed_at'];
    const extra=body.kind==='use'?['used_at']:body.kind==='acceptance'?['accepted','acceptance_oracle']:null;
    if (!extra||Object.keys(body).length!==common.length+extra.length||
        [...common,...extra].some(key=>!Object.hasOwn(body,key))) throw new Error('invalid comparison receipt fields');
    if (body.manifest_digest!==frozenDigest) throw new Error(`unbound ${body.kind} receipt: different frozen manifest`);
    const slot=JSON.stringify([body.block_id,body.arm,body.kind]);
    if (slots.has(slot)) throw new Error('multiple receipts for one comparison observation');
    slots.add(slot);
    indexed.set(receipt_id,body);
  }
  return indexed;
}

function receiptOutcome(row,block,manifest,index,frozenDigest) {
  if (!row) return null;
  const find=(ref,kind)=>{
    if (ref==null) return null;
    const body=index.get(ref);
    const same=body?.kind===kind&&body.manifest_digest===frozenDigest&&body.block_id===block.block_id&&
      body.task_id===block.task_id&&body.arm===row.arm&&body.requester===block.requester&&
      sha(row.result_digest)&&body.result_digest===row.result_digest&&at(body.observed_at)>=Date.parse(manifest.frozen_at);
    if (!same) throw new Error(`unbound ${kind} receipt for ${block.block_id}/${row.arm}`);
    return body;
  };
  const use=find(row.use_receipt,'use'), acceptance=find(row.acceptance_receipt,'acceptance');
  const boundary=Date.parse(block.use_by);
  if(use&&(use.used_at===null ? at(use.observed_at)<boundary :
    !(at(use.used_at)>=Date.parse(manifest.frozen_at)&&at(use.used_at)<=at(use.observed_at))))
    throw new Error(`invalid use observation for ${block.block_id}/${row.arm}`);
  if (acceptance&&(typeof acceptance.accepted!=='boolean'||acceptance.acceptance_oracle!==block.acceptance_oracle))
    throw new Error(`invalid acceptance observation for ${block.block_id}/${row.arm}`);
  // A missing observation is not an observed failure, even if the other
  // observation exists. A bare row's success declarations cannot count.
  if (!use||!acceptance) return null;
  return use.used_at!==null&&at(use.used_at)<=boundary&&acceptance.accepted;
}

const median = xs => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const clusterKey = b => JSON.stringify([b.requester,b.incident_window]);

export function analyze(manifest, input) {
  const problems=manifestProblems(manifest);
  if (problems.length) throw new Error(`manifest refused: ${problems.join('; ')}`);
  const {outcomes,safety,diagnostics,receipts}=input;
  const frozenDigest=canonicalDigest(manifest),indexed=receiptIndex(receipts,frozenDigest);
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
  const known = new Map(manifest.blocks.map(b=>[b.block_id,Object.fromEntries(
    ARMS.map(arm=>[arm,receiptOutcome(row(b,arm),b,manifest,indexed,frozenDigest)]))]));
  const succ = (b, arm) => known.get(b.block_id)[arm];

  const missing = [];
  let attrition = 0;
  for (const b of manifest.blocks) {
    const gaps = ARMS.filter(arm => succ(b, arm) === null).map(arm => ({arm, why: row(b, arm) ? 'unknown' : 'missing_row'}));
    if (gaps.length) {
      attrition++;
      missing.push({block_id: b.block_id, gaps});
    }
  }

  const included=manifest.blocks.filter(b=>ARMS.every(arm=>succ(b,arm)!==null));
  const pair = (a, other) => {
    const known = included;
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
  for (const b of included) {
    const c = (clusters[clusterKey(b)] ??= {blocks: 0, favorable_vs_current: 0});
    c.blocks++;
    if (vsCurrent.favorable_blocks.includes(b.block_id)) c.favorable_vs_current++;
  }
  const maxCluster = Math.max(0, ...Object.values(clusters).map(c => c.favorable_vs_current));

  const perArm = {};
  for (const arm of ARMS) {
    const rows = included.map(b => row(b, arm));
    const nums = key => rows.map(r => r[key]).filter(Number.isFinite);
    perArm[arm] = {
      rows: rows.length,
      successes: included.filter(b => succ(b, arm) === true).length,
      failures: included.filter(b => succ(b, arm) === false).length,
      urgent_wait_ms_total: nums('urgent_wait_ms').reduce((a, x) => a + x, 0),
      median_active_coordination_ms: median(nums('active_coordination_ms')),
      human_effort_minutes_total: nums('human_effort_minutes').reduce((a, x) => a + x, 0),
      resource_bounds: rows.map(r => r.resource_bounds).filter(x => x != null),
      quality_notes: rows.filter(r => r.quality_notes).map(r => ({block_id: r.block_id, note: r.quality_notes})),
    };
  }
  // Waiting and coordination compare only blocks where both arms measured them.
  const both = key => included.filter(b => Number.isFinite(row(b, 'candidate')?.[key]) && Number.isFinite(row(b, 'current')?.[key]));
  const waitBlocks = both('urgent_wait_ms'), coordBlocks = both('active_coordination_ms');
  const sum = (blocks, arm, key) => blocks.reduce((a, b) => a + row(b, arm)[key], 0);
  const coord = arm => median(coordBlocks.map(b => row(b, arm).active_coordination_ms));

  const t = manifest.thresholds;
  const gates={};
  const gate=(key,passed,observed,limit)=>{gates[key]={passed,observed,limit};};
  gate('too_few_favorable_discordant',vsCurrent.favorable_discordant>=t.min_favorable_discordant,
    vsCurrent.favorable_discordant,t.min_favorable_discordant);
  gate('sign_test_not_significant',vsCurrent.sign_test.p<t.alpha,vsCurrent.sign_test.p,t.alpha);
  gate('candidate_below_simple_local',vsSimple.matched_successes.candidate>=vsSimple.matched_successes.simple_local,
    vsSimple.matched_successes.candidate,vsSimple.matched_successes.simple_local);
  for (const k of SAFETY) {
    gate(`safety_${k}`,safety[k]===0,safety[k],0);
    gates[`safety_${k}`].evidence='caller_reported_tally_only';
  }
  const waitCurrent=waitBlocks.length?sum(waitBlocks,'current','urgent_wait_ms'):null;
  const waitCandidate=waitBlocks.length?sum(waitBlocks,'candidate','urgent_wait_ms'):null;
  gate(waitBlocks.length?'urgent_wait_rose':'urgent_wait_unmeasured',!!waitBlocks.length&&waitCandidate<=waitCurrent,waitCandidate,waitCurrent);
  gate(coordBlocks.length?'median_coordination_rose':'coordination_unmeasured',
    !!coordBlocks.length&&coord('candidate')<=coord('current'),coord('candidate'),coord('current'));
  gate('correlated_cluster',maxCluster*2<=vsCurrent.favorable_discordant,maxCluster,vsCurrent.favorable_discordant/2);
  gate('attrition_exceeded',attrition<=manifest.max_attrition_blocks,attrition,manifest.max_attrition_blocks);
  const arithmeticFailures=Object.entries(gates).filter(([,result])=>!result.passed).map(([key])=>key);
  // This command has no independently enrolled source for installed observations
  // or owner release approval. Even perfect arithmetic and self-issued records
  // cannot provide either. No argument in a result bundle can open these gates.
  gate(INSTALLED_EVIDENCE_UNVERIFIED,false,null,'independently_verified_installed_evidence');
  gate(OWNER_APPROVAL_UNVERIFIED,false,null,'scoped_owner_approval');
  const failed=[...arithmeticFailures,INSTALLED_EVIDENCE_UNVERIFIED,OWNER_APPROVAL_UNVERIFIED];

  return {
    verdict:'claim_open',
    measure,
    offline_arithmetic:{verdict:arithmeticFailures.length?'thresholds_not_met':'thresholds_met',failed_conditions:arithmeticFailures},
    failed_conditions: failed,
    gates,
    evidence_validation: 'receipt_binding_and_reanalysis_only',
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

export function comparisonResult(manifest,input,expectedDigest,evidenceFile) {
  const digest=canonicalDigest(manifest);
  if (digest!==expectedDigest) throw new Error('manifest changed after freezing');
  const report=analyze(manifest,input);
  const seal={manifest_digest:digest,evidence_file:evidenceFile,evidence_digest:canonicalDigest(input),
    verdict:report.verdict,measure:report.measure,offline_arithmetic:report.offline_arithmetic,failed_conditions:report.failed_conditions,gates:report.gates};
  return {report,seal};
}

function main(argv) {
  const opts = {};
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--digest' || argv[i] === '--out') opts[argv[i].slice(2)] = argv[++i];
    else files.push(argv[i]);
  }
  if (files.length !== 2 || !sha(opts.digest)) {
    console.error('usage: comparison-analyze.mjs MANIFEST OUTCOMES --digest SHA256 [--out result.json]');
    return 2;
  }
  try {
    const manifest = loadManifest(files[0]);
    const input=JSON.parse(fs.readFileSync(files[1],'utf8'));
    const {report,seal}=comparisonResult(manifest,input,opts.digest,path.basename(files[1]));
    if (opts.out) {
      const target=path.resolve(opts.out);
      const inputPaths=files.map(file=>[path.resolve(file),fs.realpathSync(file)]).flat();
      if (inputPaths.includes(target)||fs.existsSync(target)&&inputPaths.includes(fs.realpathSync(target)))
        throw new Error('result output must not overwrite the manifest or its receipt evidence');
      fs.writeFileSync(target,JSON.stringify(seal,null,2)+'\n');
    }
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
