// v3:41 "No new tuning decision ships from this proposal without its oracle." and v3 P2 row A-26 (pacing needs a recorded
// improvement). This module reads the pacing and scheduling tuning constants out of source text and compares them with
// docs/design/tuning-oracles.json. It is a ship-time gate (the test suite runs it), not runtime behaviour.
import fs from 'node:fs';
import path from 'node:path';

export const manifestFile = 'docs/design/tuning-oracles.json';
export const baselineOracle = 'baseline-pre-v3';
export const refusal = 'v3:41: a new or changed tuning constant needs a named oracle in docs/design/tuning-oracles.json';

// The tuning constants that predate v3. Only these may carry the baseline oracle, and only at the value they had then.
// Never add to this table: a constant added or changed after v3 needs a named oracle instead.
export const preV3Baseline = {
  'src/store.mjs#defaultRedeliveryLimits.dispatchBoundMs': 1200000,
  'src/store.mjs#defaultRedeliveryLimits.startBoundMs': 1200000,
  'src/store.mjs#defaultRedeliveryLimits.intervalMs': 600000,
  'src/store.mjs#defaultRedeliveryLimits.maxCount': 3,
  'src/store.mjs#defaultRedeliveryLimits.silenceMs': 1200000,
  'src/store.mjs#defaultRedeliveryLimits.claimIdleWarningMs': 900000,
  'src/store.mjs#defaultRedeliveryLimits.leaseMs': 3600000,
  'src/store.mjs#defaultRedeliveryLimits.workerClaimLeaseMs': {},
  'src/store.mjs#defaultRedeliveryLimits.workerPostStartHoldMs': {},
  'src/store.mjs#defaultRedeliveryLimits.workerClaimHint': {},
  'src/store.mjs#defaultRedeliveryLimits.workerClaimMinGapMs': {},
  'src/store.mjs#defaultRedeliveryLimits.laneCapacity': 6,
  'src/store.mjs#defaultRedeliveryLimits.rewakeMs': 90000,
  'src/store.mjs#defaultRedeliveryLimits.rewakeWindowMs': 7200000,
  'src/store.mjs#defaultRedeliveryLimits.rewakeStaleMs': 1200000,
  'src/store.mjs#defaultRedeliveryLimits.breakSilenceMs': 1200000,
  'src/store.mjs#defaultRedeliveryLimits.breakProbeMs': 1800000,
  'src/store.mjs#defaultRedeliveryLimits.maxClaimsPerHour': 90,
  'src/store.mjs#defaultRedeliveryLimits.maxToolCallsPerHour': 1000,
  'src/store.mjs#defaultRedeliveryLimits.maxToolCallsPer24h': 10000,
  'src/store.mjs#defaultRedeliveryLimits.maxResponseBytesPerHour': 8000000,
  'src/store.mjs#defaultRedeliveryLimits.maxResponseBytesPer24h': 100000000,
  'src/store.mjs#learnedFloorFraction': 0.25,
  'src/pull-pacing.mjs#maxBatchPull': 8,
  'src/pull-pacing.mjs#sampleLifetimeMs': 900000,
  'src/pull-pacing.mjs#recoveryIntervalMs': 30000,
};

const numericExpression = /^[0-9_.*+\-/\s()]+$/;
// A tuning value is a number literal or arithmetic on literals, or an empty per-worker table. Anything else cannot be read
// reliably from text, so it is refused: write the constant as a plain number.
function parseValue(text, shared = {}) {
  const t = text.trim();
  if (t === '{}') return {};
  if (Object.hasOwn(shared, t)) return shared[t];
  if (numericExpression.test(t)) {
    try { const n = Function(`"use strict"; return (${t});`)(); if (Number.isFinite(n)) return n; } catch { /* fall through */ }
  }
  throw new Error(`cannot read "${t}" as a number; write a tuning constant as a plain number literal`);
}

function matchingBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  throw new Error('unbalanced braces in defaultRedeliveryLimits');
}

function topLevelEntries(body) {
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{' || body[i] === '(' || body[i] === '[') depth++;
    else if (body[i] === '}' || body[i] === ')' || body[i] === ']') depth--;
    else if (body[i] === ',' && depth === 0) { parts.push(body.slice(start, i)); start = i + 1; }
  }
  parts.push(body.slice(start));
  return parts.map(s => s.trim()).filter(Boolean);
}

// A limits entry may name a constant that src/ shares with another module, e.g. `silenceMs:DEFAULT_WORKER_SILENCE_MS`. Resolve
// each name this file imports from a sibling module to that module's plain-number export, so the value the gate compares is the
// one in force. A name that does not resolve to a plain number stays unreadable and is refused.
function importedNumbers(root, file, text) {
  const shared = {};
  for (const m of text.matchAll(/^import\s*\{([^}]*)\}\s*from\s*'(\.\/[^']+)'/gm)) {
    const target = path.join(root, path.dirname(file), m[2]);
    if (!fs.existsSync(target)) continue;
    const names = m[1].split(',').map(n => n.trim()).filter(Boolean);
    for (const n of names) {
      const def = new RegExp(`^export\\s+const\\s+${n}\\s*=\\s*([^;\\n]+);`, 'm').exec(fs.readFileSync(target, 'utf8'));
      if (def && numericExpression.test(def[1])) shared[n] = parseValue(def[1]);
    }
  }
  return shared;
}

function limitsConstants(file, text, shared) {
  const head = /\bconst\s+defaultRedeliveryLimits\s*=\s*\{/.exec(text);
  if (!head) throw new Error(`${file}: defaultRedeliveryLimits is missing or no longer an object literal`);
  const open = head.index + head[0].length - 1;
  const body = text.slice(open + 1, matchingBrace(text, open));
  return topLevelEntries(body).map(entry => {
    const m = /^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]+)$/.exec(entry);
    if (!m) throw new Error(`${file}: cannot read defaultRedeliveryLimits entry "${entry}"; write each as name:number`);
    return {file, name: `defaultRedeliveryLimits.${m[1]}`, value: parseValue(m[2], shared)};
  });
}

// Top-level `const name = <number expression>;` lines, exported or not.
function numericConstants(file, text, only) {
  const out = [];
  for (const m of text.matchAll(/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+);/gm)) {
    if (only ? !only.includes(m[1]) : !numericExpression.test(m[2])) continue;
    out.push({file, name: m[1], value: parseValue(m[2])});
  }
  return out;
}

// Every tuning constant in source: each defaultRedeliveryLimits key and learnedFloorFraction in src/store.mjs (read only),
// and every top-level numeric constant in src/pull-pacing.mjs.
export function readSourceConstants(root) {
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const store = read('src/store.mjs');
  const found = [
    ...limitsConstants('src/store.mjs', store, importedNumbers(root, 'src/store.mjs', store)),
    ...numericConstants('src/store.mjs', store, ['learnedFloorFraction']),
    ...numericConstants('src/pull-pacing.mjs', read('src/pull-pacing.mjs')),
  ];
  if (!found.some(c => c.name === 'learnedFloorFraction')) throw new Error('src/store.mjs: learnedFloorFraction is missing or not a plain number');
  return found;
}

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const key = c => `${c.file}#${c.name}`;

// An oracle names an existing script or document, then '#', then what it measures.
export function oracleNamesEvidence(root, oracle) {
  const m = /^((?:scripts|docs)\/[^#\s]+)#(\S.*)$/.exec(String(oracle ?? ''));
  if (!m || m[1].split('/').includes('..')) return false;
  const file = path.join(root, m[1]);
  return fs.existsSync(file) && fs.statSync(file).isFile();
}

export function checkTuningOracles(root) {
  const errors = [];
  const fail = detail => errors.push(`${refusal} (${detail})`);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, manifestFile), 'utf8')); }
  catch (error) { return [`${refusal} (${manifestFile} is unreadable: ${error.message})`]; }
  const entries = new Map((manifest.constants ?? []).map(e => [key(e), e]));
  let constants;
  try { constants = readSourceConstants(root); }
  catch (error) { return [`${refusal} (${error.message})`]; }
  for (const c of constants) {
    const entry = entries.get(key(c));
    if (!entry) { fail(`${key(c)} = ${JSON.stringify(c.value)} is in source but not in the manifest`); continue; }
    if (!sameValue(entry.value, c.value)) { fail(`${key(c)} is ${JSON.stringify(c.value)} in source but ${JSON.stringify(entry.value)} in the manifest`); continue; }
    const unchanged = Object.hasOwn(preV3Baseline, key(c)) && sameValue(preV3Baseline[key(c)], c.value);
    if (entry.oracle === baselineOracle) {
      if (!unchanged) fail(`${key(c)} is new or differs from its pre-v3 value, so "${baselineOracle}" is not an oracle for it`);
    } else if (!oracleNamesEvidence(root, entry.oracle)) {
      fail(`${key(c)} has oracle ${JSON.stringify(entry.oracle)}; name an existing file under scripts/ or docs/, then '#' and what it measured`);
    }
  }
  return errors;
}
