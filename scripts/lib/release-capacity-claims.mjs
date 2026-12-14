// v3:201-205 "Comparison before claims of progress" and v3:86 T15 (row A-55): a claim that capacity or usefulness improved
// needs a recorded preregistered comparison. Starts, occupancy and utilization are diagnostics, never evidence of progress.
// This module checks release or status text for such claims. scripts/check-release-route-claims.mjs, which
// scripts/publish-dalan.sh runs before publication, calls it on the release notes.
import fs from 'node:fs';
import path from 'node:path';
import {canonicalDigest} from '../comparison-freeze.mjs';

export const comparisonsDir = 'qualification/comparison';
export const claimRefusal = 'v3:201: a capacity or usefulness claim needs a passed comparison under qualification/comparison/';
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
  return null;
}

// A citation is valid when it names a comparison result under qualification/comparison/ (the file that
// scripts/comparison-analyze.mjs --out writes) whose verdict is progress_supported and whose manifest_digest equals the
// canonical digest of qualification/comparison/manifest.json.
export function comparisonProblem(root, cited) {
  const m = /^qualification\/comparison\/([A-Za-z0-9][\w.-]*\.json)$/.exec(cited);
  if (!m) return `${cited} is not a .json file directly under ${comparisonsDir}/`;
  let result;
  try { result = JSON.parse(fs.readFileSync(path.join(root, comparisonsDir, m[1]), 'utf8')); } catch (error) { return `${cited} cannot be read as JSON: ${error.code ?? error.message}`; }
  if (result?.verdict !== 'progress_supported') return `${cited} has verdict ${JSON.stringify(result?.verdict)}, not progress_supported`;
  let digest;
  try { digest = canonicalDigest(JSON.parse(fs.readFileSync(path.join(root, comparisonsDir, 'manifest.json'), 'utf8'))); }
  catch (error) { return `${cited} cannot be checked: ${comparisonsDir}/manifest.json is missing or unreadable (${error.code ?? error.message})`; }
  return result.manifest_digest === digest ? null : `${cited} has a manifest_digest that does not match ${comparisonsDir}/manifest.json`;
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
      const report = message => violations.push({line: unit.line, text: sentence, message});
      if (claim?.diagnosticOnly) report(`${claimRefusal}; utilization, occupancy and starts are diagnostics, so no comparison can rest on them`);
      else if (claim) {
        const problems = cited.map(c => comparisonProblem(root, c)).filter(Boolean);
        if (cited.length === problems.length) report(claimRefusal + (problems.length ? ` (${problems.join('; ')})` : ''));
      } else if (diagnosticMention.test(sentence) && !diagnosticLabel.test(sentence)) report(diagnosticRefusal);
    }
  }
  return violations;
}
