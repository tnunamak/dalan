// v3:201-205 "Comparison before claims of progress" and v3:86 T15 (row A-55): a claim that capacity or usefulness improved
// needs a recorded preregistered comparison. Starts, occupancy and utilization are diagnostics, never evidence of progress.
// This module checks release or status text for such claims. scripts/check-release-route-claims.mjs, which
// scripts/publish-dalan.sh runs before publication, calls it on the release notes.
import fs from 'node:fs';
import path from 'node:path';
import {canonicalDigest,loadManifest} from '../comparison-freeze.mjs';
import {comparisonResult,INSTALLED_EVIDENCE_UNVERIFIED,OWNER_APPROVAL_UNVERIFIED} from '../comparison-analyze.mjs';

export const comparisonsDir = 'qualification/comparison';
export const claimRefusal = 'v3:201: installed claims need independently verified evidence for that measure and scoped owner approval; offline comparison is not release proof';
export const diagnosticRefusal = 'v3:201: starts, occupancy and utilization may appear only labelled as diagnostics, never as an improvement claim';

const direction = String.raw`(?:more|higher|greater|better|increas\w*|improv\w*|boost\w*|rais(?:e|es|ed|ing)|doubl\w*|faster|quicker|fuller)`;
const capacity = String.raw`(?:throughput|capacity|productivity|efficiency|usefulness|useful(?:\s+results?)?|jobs?\s+(?:finished|completed|done)|results?\s+(?:finished|completed|returned)|work\s+(?:finished|completed|done))`;
const diagnosticMetric = String.raw`(?:utili[sz]ation|occupancy|start\s+counts?|lane\s+(?:use|usage|occupancy))`;
const rising = String.raw`(?:rose|rise|rises|rising|grew|grow|grows|jumped|climbed|gained|gains?|up(?=\s+(?:by\s+)?\d))`;
// A claim names a direction and a measure of capacity or usefulness close together, in either order.
const claimPatterns = [
  new RegExp(String.raw`\b(${direction})\b[^.;:]{0,40}?\b(?:${capacity}|${diagnosticMetric})`, 'ig'),
  new RegExp(String.raw`\b(?:${capacity}|${diagnosticMetric}|(?:job\s+)?starts)\b[^.;:]{0,30}?\b(${direction}|${rising})\b`, 'ig'),
  new RegExp(String.raw`\b(?:jobs?|work|results?|tasks?)\b[^.;:]{0,30}?\b(faster|quicker)\b`, 'ig'),
  new RegExp(String.raw`\b(?:finish|complete|return|deliver|run)\w*\s+(more|faster)\b`, 'ig'),
];
// Explicit rate and observed safety statements also assert installed outcomes,
// even without comparative words. Implementation descriptions are not measurements.
const measuredClaim=/(?:\binstalled (?:bridge|service|route)\b[^.;:]{0,30}\b(?:is|was)\s+safe\b|\b\d[\d,.]*\s+(?:(?:completed|accepted|finished|useful)\s+)?(?:jobs?|results?|tasks?)\s*(?:\/|per\s+)(?:second|minute|hour|day|week)\b|\b(?:verified|proved|qualified)\s+(?:to be\s+|as\s+)?safe\b|\b(?:zero|0)\s+(?:wrong[ -]owner|stale effects?|unauthorized|fabricated verification|unearned qualification)\b)/i;
const capacityTerm = new RegExp(capacity, 'i');
const diagnosticTerm = new RegExp(String.raw`${diagnosticMetric}|\bstarts\b`, 'i');
const negation = /\b(?:no|not|never|nor|cannot|can't|doesn't|don't|didn't|isn't|aren't|without|neither|nothing)\b(?:\s+\w+){0,3}\s*$/i;
const diagnosticLabel = /\bdiagnostics?\b/i;
const diagnosticMention = new RegExp(String.raw`\b${diagnosticMetric}\b`, 'i');

const strip = line => line.replace(/[`*_]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
const sentences = text => strip(text).split(/(?<=[.!?])\s+/).filter(Boolean);

// The first improvement claim in a sentence, or null. `diagnosticOnly` is true when the measure is utilization, occupancy
// or starts, which are diagnostics and never evidence of progress.
function claimIn(sentence) {
  for (const pattern of claimPatterns) {
    for (const m of sentence.matchAll(pattern)) {
      const word = m[1] ?? m[0];
      const at = m.index + m[0].toLowerCase().indexOf(word.toLowerCase());
      if (negation.test(sentence.slice(0, at))) continue;
      return {text: m[0], diagnosticOnly: diagnosticTerm.test(m[0]) && !capacityTerm.test(m[0])};
    }
  }
  const measured=measuredClaim.exec(sentence);
  if(measured&&!negation.test(sentence.slice(0,measured.index)))return {text:measured[0],diagnosticOnly:false};
  return null;
}

// A result certifies a reproducible calculation, not a self-reported
// verdict. Require the frozen plan and the exact receipt bundle it used.
export function comparisonProblem(root, cited) {
  const m = /^qualification\/comparison\/([A-Za-z0-9][\w.-]*\.json)$/.exec(cited);
  if (!m) return `${cited} is not a .json file directly under ${comparisonsDir}/`;
  const dir=path.join(root,comparisonsDir);
  const read=name=>{
    const file=path.join(dir,name);
    if(!fs.lstatSync(file).isFile()) throw new Error('expected a local regular file');
    return JSON.parse(fs.readFileSync(file,'utf8'));
  };
  let result;
  try { result=read(m[1]); } catch (error) { return `${cited} cannot be read as JSON: ${error.code ?? error.message}`; }
  if (!['claim_open','progress_supported'].includes(result?.verdict))
    return `${cited} has no recognized comparison verdict`;
  let manifest;
  try {
    const manifestFile=path.join(dir,'manifest.json');
    if(!fs.lstatSync(manifestFile).isFile()) throw new Error('expected a local regular file');
    manifest=loadManifest(manifestFile);
  } catch (error) { return `${cited} cannot be checked: ${comparisonsDir}/manifest.json is missing, unreadable or invalid (${error.code ?? error.message})`; }
  if (result.manifest_digest!==canonicalDigest(manifest)) return `${cited} has a manifest_digest that does not match ${comparisonsDir}/manifest.json`;
  const name=result.evidence_file;
  if (typeof name!=='string'||!(/^[A-Za-z0-9][\w.-]*\.json$/).test(name)||name===m[1]||name==='manifest.json')
    return `${cited} does not name a separate comparison evidence bundle`;
  try {
    const input=read(name);
    if (canonicalDigest(input)!==result.evidence_digest) return `${cited} has an evidence digest that does not match ${name}`;
    const {report,seal}=comparisonResult(manifest,input,result.manifest_digest,name);
    if(report.offline_arithmetic.verdict!=='thresholds_met')
      return `${cited} does not pass offline reanalysis: ${report.offline_arithmetic.failed_conditions.join(', ')}`;
    if (canonicalDigest(seal)!==canonicalDigest(result)) return `${cited} gate report does not match reanalysis`;
  } catch (error) { return `${cited} cannot verify comparison receipts: ${error.code ?? error.message}`; }
  return `${cited}: ${INSTALLED_EVIDENCE_UNVERIFIED}; ${OWNER_APPROVAL_UNVERIFIED}`;
}

// Units are list items and paragraphs. A comparison cited in a unit covers the claims in that unit only.
function units(markdown) {
  const out = [];
  let current = null;
  markdown.split(/\r?\n/).forEach((line, i) => {
    if (/^\s*$/.test(line)) { current = null; return; }
    if (/^\s*(?:[-*+]|\d+[.)])\s/.test(line) || !current) { current = {line: i + 1, text: line}; out.push(current); }
    else current.text += ' ' + line.trim();
  });
  return out;
}

export function capacityClaimViolations(markdown, {root} = {}) {
  const violations = [];
  for (const unit of units(markdown)) {
    const cited = [...unit.text.matchAll(/qualification\/comparison\/[\w./-]*/g)].map(m => m[0].replace(/[.,;:)]+$/, ''));
    for (const sentence of sentences(unit.text)) {
      const claim = claimIn(sentence);
      const report = (message,code) => violations.push({line:unit.line,text:sentence,message,...(code?{code}:{})});
      if (claim?.diagnosticOnly) report(`${claimRefusal}; utilization, occupancy and starts are diagnostics, so no comparison can rest on them`);
      else if (claim) {
        const problems = cited.map(c => comparisonProblem(root, c)).filter(Boolean);
        // Every installed claim stays open in this build, even if a cited
        // bundle is internally consistent or another measure did well.
        report(claimRefusal+(problems.length?` (${problems.join('; ')})`:''),
          INSTALLED_EVIDENCE_UNVERIFIED);
      } else if (diagnosticMention.test(sentence) && !diagnosticLabel.test(sentence)) report(diagnosticRefusal);
    }
  }
  return violations;
}
