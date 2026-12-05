#!/usr/bin/env node
// Offline planning and evidence correlation only. Neither branch of this CLI executes a report command.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const revision = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const sha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const repository = value => typeof value === 'string' && /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(value);
const finding = value => typeof value === 'string' && /^[A-Za-z0-9][\w.-]{0,127}$/.test(value);
const path = value => typeof value === 'string' && value.length <= 512 &&
  value.split('/').every(part => part !== '.' && part !== '..' && /^[\w.-][\w .@()+,\[\]-]*$/.test(part));
const bounded = (value, limit) => typeof value === 'string' && Buffer.byteLength(value) <= limit;
const byBytes = (a,b) => a === b ? 0 : a < b ? -1 : 1;
const digest = bits => createHash('sha256').update(JSON.stringify(bits)).digest('hex');

export function planFindings(input) {
  const { repo, base_sha, findings } = input ?? {};
  if (!repository(repo) || !revision(base_sha) || !Array.isArray(findings) || findings.length > 10000)
    throw new Error('expected one repository, a full base SHA and at most 10000 findings');
  const rows = new Map(), conflicts = new Set();
  let excluded_count = 0;
  for (const row of findings) {
    if (row?.kind !== 'functional' || row.repo !== repo || row.base_sha !== base_sha ||
        !finding(row.finding_id) || !path(row.file)) {
      excluded_count++;
      continue;
    }
    if (rows.has(row.finding_id) && rows.get(row.finding_id) !== row.file) conflicts.add(row.finding_id);
    else rows.set(row.finding_id, row.file);
  }
  const eligible = [...rows].filter(([id]) => !conflicts.has(id))
    .sort(([a,fa],[b,fb]) => byBytes(fa,fb) || byBytes(a,b));
  const staged = eligible.slice(0,10);
  const groups = new Map();
  for (const [id,file] of staged) {
    if (!groups.has(file)) groups.set(file,[]);
    groups.get(file).push(id);
  }
  // Rank the frozen staged population with a separate seed; round up so even the first ten have a recheck.
  const independent_recheck = staged.map(([id,file]) => [digest(['independent-recheck',repo,base_sha,file,id]),id])
    .sort(([a,ai],[b,bi])=>byBytes(a,b)||byBytes(ai,bi)).slice(0, Math.ceil(staged.length * .05)).map(([,id])=>id);
  return {repo,base_sha,candidate_count:eligible.length,staged_count:staged.length,excluded_count,
    conflicts:[...conflicts].sort(byBytes), batches:[...groups].map(([file,finding_ids])=>({file,finding_ids})),
    independent_recheck};
}

// contract comes from the owner's nominated scope, registered selector and sealed patch, not from the report.
// Provenance labels must come from authenticated existing run records; this checks their bindings, not their origin.
export function validateFindingReceipt(contract, evidence) {
  const c = contract ?? {};
  const blank = reason => ({outcome:'open',finding_id:finding(c.finding_id) ? c.finding_id : null,reason});
  if (!repository(c.repo) || !revision(c.base_sha) || !finding(c.finding_id) || !path(c.file) ||
      !sha256(c.test_sha256) || !sha256(c.scope_sha256) || !bounded(c.selector,512) || !c.selector.trim() ||
      !bounded(c.expected_assertion,256) || !c.expected_assertion.trim() || /[\r\n]/u.test(c.expected_assertion))
    return blank('missing trusted selector, assertion or exact finding bindings');
  const baseline = evidence?.baseline, candidate = evidence?.candidate;
  const matches = (run, rev, hash) => run && run.repo === c.repo && run.revision === rev &&
    run.finding_id === c.finding_id && run.file === c.file && run.selector === c.selector &&
    run.test_sha256 === c.test_sha256 && run.scope_sha256 === c.scope_sha256 && run.artifact_sha256 === hash &&
    ['bridge_verified','worker_reported'].includes(run.source) && Number.isInteger(run.exit_code) &&
    run.exit_code >= 0 && run.exit_code <= 255 && bounded(run.output_tail,8192) && typeof run.result === 'string';
  const safeRun = run => ({repo:run.repo,revision:run.revision,finding_id:run.finding_id,file:run.file,
    selector:run.selector,test_sha256:run.test_sha256,scope_sha256:run.scope_sha256,artifact_sha256:run.artifact_sha256,
    source:run.source,exit_code:run.exit_code,result:run.result,output_tail:run.output_tail});
  if (!matches(baseline,c.base_sha,null)) return blank('missing or mismatched baseline run');
  const bound = { repo:c.repo, finding_id:c.finding_id, file:c.file, baseline:safeRun(baseline), source:baseline.source };
  if (baseline.exit_code === 0 && baseline.result === 'passed') return { outcome:'not_reproduced', ...bound };
  if (baseline.exit_code !== 1 || baseline.result !== 'assertion_failed' ||
      !baseline.output_tail.split(/\r?\n/u).includes(c.expected_assertion))
    return blank('baseline did not explicitly fail the nominated assertion');
  if (!revision(c.candidate_sha) || c.candidate_sha === c.base_sha || !sha256(c.artifact_sha256) ||
      !matches(candidate,c.candidate_sha,c.artifact_sha256) || candidate.source !== baseline.source)
    return blank('missing candidate, mismatched scope/selector/artifact or mixed provenance');
  if (candidate.exit_code !== 0 || candidate.result !== 'passed') return blank('candidate run did not pass');
  return { outcome:baseline.source === 'bridge_verified' ? 'verified_fix' : 'worker_attested_fix', ...bound,
    candidate:safeRun(candidate) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const op = process.argv[2];
    if (op !== 'plan' && op !== 'validate') throw new Error('usage: finding-pilot.mjs plan|validate < input.json');
    const input = JSON.parse(readFileSync(0,'utf8'));
    const out = op === 'plan' ? planFindings(input) : validateFindingReceipt(input.contract,input.evidence);
    console.log(JSON.stringify(out,null,2));
    if (out.outcome === 'open') process.exitCode = 2;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
