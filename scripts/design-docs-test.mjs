// It reads every source file the design documents cite.
'dalan-test: reads sources found at run time';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parityRowProblems } from '../qualification/route-records.mjs';

const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const design = resolve(root, 'docs/design');
const required = ['identities.md', 'authority-matrix.md', 'failure-table.md', 'reuse-ledger.md'];
const errors = [];
const documents = new Map();
const fail = message => errors.push(message);
const insideRoot = path => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};
let names = [];
try { names = readdirSync(design).filter(name => name.endsWith('.md')).sort(); }
catch (error) { fail('Cannot read docs/design: ' + error.message); }
for (const name of names) {
  try {
    const path = realpathSync(resolve(design, name));
    if (!insideRoot(path)) throw new Error('document escapes repository root');
    documents.set(name, readFileSync(path, 'utf8'));
  } catch (error) { fail(name + ': ' + error.message); }
}
for (const name of required) {
  if (!documents.has(name)) fail('Missing required document: ' + name);
}
// BEGIN companion contract assertions: also runnable against the single scoped document.
const companion = documents.get('check-companion-inputs.md') ?? '';
if (!/^Read the companion definition only from the owner-authorized check definition pinned to the job's base commit or a sealed owner offer bound to that base and check ID\./m.test(companion) ||
    !/^Admission and preparation resolve that same immutable definition and pin; neither reads the worker's tree, patch, or a dirty checkout\./m.test(companion)) {
  fail('check-companion-inputs.md: admission and preparation must share the authorized pinned definition, never the worker checkout');
}
if (!/^\- If present, the field is exactly one object, not a list\. Its \x60name\x60 must match \x60\^\[a-z\]\[a-z0-9_\]\{0,31\}\$\x60 as written, without normalization\./m.test(companion) ||
    !/^Mount that single tree read-only at \x60\/companions\/<name>\x60 and set the fixed variable \x60DALAN_COMPANION_PATH=\/companions\/<name>\x60\./m.test(companion)) {
  fail('check-companion-inputs.md: require one canonical companion name, mount and fixed environment variable');
}
if (!/^The store key is SHA-256 over the UTF-8 compact JSON encoding of this fixed-order tuple:\s*\x60\["dalan-companion-v1", repo, commit, deps_mode, lock_inputs, preparer_version, secret_filter_version, platform, runtime\]\x60\./m.test(companion) ||
    !/^\x60platform\x60 includes OS, architecture and ABI; \x60runtime\x60 records the exact runtime and package-manager versions\./m.test(companion) ||
    !/^Reuse requires an exact identity match and current authorization; otherwise report \x60dependencies_unprepared\x60, never a partial match\./m.test(companion)) {
  fail('check-companion-inputs.md: the versioned full-identity cache key and exact-match refusal are required');
}
// END companion contract assertions.

// Materialization base precedence is a frozen admission contract, not current steward configuration.
const publishHelp=readFileSync(resolve(root,'src/cli-help.mjs'),'utf8');
const publishGuide=readFileSync(resolve(root,'docs/features/publish-pr.md'),'utf8');
if(!publishGuide.includes('the frozen owner fallback')||!publishGuide.includes('does not redirect already-admitted work')||
  !publishGuide.includes('target_branch displays only the requester branch')||
  !publishHelp.includes('frozen owner fallback from admission')) {
  fail('publish-pr.md and materialize help: distinguish the frozen fallback from requester display and later owner edits');
}

// Protect named core entry points from direct imports of owner configuration
// and client/orchestration adapters. This is an import-direction guard, not a
// claim that every existing transitive dependency has already been extracted.
const guardedCore = new Set([
  'src/store.mjs',
  'src/admission-accuracy.mjs',
  'src/dispatch-deadlines.mjs',
  'src/claim-command-ledger.mjs',
  'src/delegated-results-store.mjs',
  'src/worker-runs.mjs',
  'src/worker-claim-projection.mjs',
]);
const outsideCore = new Set([
  'src/projects.mjs', 'src/env.mjs', 'src/paths.mjs', 'src/workers.mjs',
  'src/default-home.mjs', 'src/requester-client-profile.mjs', 'src/setup.mjs',
  'src/destinations/index.mjs', 'src/tool-registry.mjs', 'src/host-check-allowlist.mjs',
  'src/mcp-stdio.mjs', 'src/mcp-tasks.mjs', 'src/server.mjs',
]);
// Exact existing direct edges, not exceptions for arbitrary future modules.
const legacyStoreEdges = new Set([
  'src/env.mjs', 'src/paths.mjs', 'src/workers.mjs', 'src/destinations/index.mjs',
]);
// Ratchet (v3 dependency direction is incremental): the legacy edge count may only go down.
// Lower this number when an edge is removed; never raise it.
const legacyStoreEdgeCeiling = 4;
const seenLegacyStoreEdges = new Set();
const assignmentInput = 'src/assignment-input.mjs';
function localImportSpecifiers(source) {
  // Repository ESM uses literal specifiers. Cover multiline imports, bare
  // imports, export-from declarations and literal dynamic imports.
  const edge = /(?:^[ \t]*(?:import|export)\s+(?:[^;'"]*?\s+from\s+)?|\bimport\s*\(\s*)(['"])(\.\.?\/[^'"\r\n]+)\1/gm;
  return Array.from(source.matchAll(edge), match => match[2]);
}
for (const core of guardedCore) {
  const file = resolve(root, core);
  let source;
  try { source = readFileSync(file, 'utf8'); }
  catch (error) { fail(core + ': cannot read the guarded core module: ' + error.message); continue; }
  for (const specifier of localImportSpecifiers(source)) {
    const target = relative(root, resolve(dirname(file), specifier)).split(sep).join('/');
    if (target === assignmentInput) guardedCore.add(target);
    if (core === 'src/store.mjs' && legacyStoreEdges.has(target)) seenLegacyStoreEdges.add(target);
    if (outsideCore.has(target) && !(core === 'src/store.mjs' && legacyStoreEdges.has(target))) {
      fail(core + ': core must not import ' + target);
    }
    if (core === assignmentInput) fail(core + ': pinned input validation must not import ' + target);
  }
}
// The ceiling must equal the allowlist size, so a removed edge lowers the ceiling for good and cannot be traded for a new one later.
if (legacyStoreEdges.size !== legacyStoreEdgeCeiling) {
  fail('legacyStoreEdges has ' + legacyStoreEdges.size + ' entries but the ratchet ceiling is ' + legacyStoreEdgeCeiling +
    ': the legacy store edge count may only go down; set legacyStoreEdgeCeiling to the new, lower count (v3 dependency direction; A-09)');
}
for (const edge of legacyStoreEdges) {
  if (!seenLegacyStoreEdges.has(edge)) {
    fail('src/store.mjs no longer imports ' + edge + ': remove it from legacyStoreEdges and lower legacyStoreEdgeCeiling (A-09 ratchet)');
  }
}
let citations = 0;
for (const [name, text] of documents) {
  // Every inline backtick span containing # is a path#symbol citation.
  for (const match of text.matchAll(/\x60([^\x60\r\n]*#[^\x60\r\n]*)\x60/g)) {
    citations++;
    const citation = match[1];
    const at = citation.indexOf('#');
    const path = citation.slice(0, at);
    const symbol = citation.slice(at + 1);
    const label = name + ': bad citation ' + JSON.stringify(citation);
    if (!path || !symbol || isAbsolute(path) || path.split(/[\\/]/).includes('..')) {
      fail(label + ': require repository-relative path and nonempty symbol');
      continue;
    }
    try {
      const target = realpathSync(resolve(root, path));
      if (!insideRoot(target)) throw new Error('target escapes repository root');
      if (!statSync(target).isFile()) throw new Error('target is not a file');
      if (!readFileSync(target, 'utf8').includes(symbol)) {
        fail(label + ': symbol text absent');
      }
    } catch (error) { fail(label + ': ' + error.message); }
  }
  for (const match of text.matchAll(/\x60([^\x60\r\n]+\.[a-zA-Z0-9]+:\d+(?:-\d+)?)\x60/g)) {
    fail(name + ': line-number citation ' + JSON.stringify(match[1]) + '; use path#symbol');
  }
}
const failureText = documents.get('failure-table.md') ?? '';
const failureCounts = new Map();
for (const line of failureText.split(/\r?\n/)) {
  const match = /^\s*\|\s*(F\d+)\s*\|/.exec(line);
  if (match) failureCounts.set(match[1], (failureCounts.get(match[1]) ?? 0) + 1);
}
const expectedFailures = Array.from({ length: 36 }, (_, i) => 'F' + String(i + 1).padStart(2, '0'));
for (const id of expectedFailures) {
  const count = failureCounts.get(id) ?? 0;
  if (count !== 1) fail('failure-table.md: expected exactly one row for ' + id + ', found ' + count);
}
for (const id of failureCounts.keys()) {
  if (!expectedFailures.includes(id)) fail('failure-table.md: unexpected failure row ' + id);
}
const requiredText = required.map(name => documents.get(name) ?? '').join('\n');
for (let i = 1; i <= 38; i++) {
  const id = 'R' + String(i).padStart(2, '0');
  if (!new RegExp('\\b' + id + '\\b').test(requiredText)) {
    fail('Missing requirement ' + id + ' in the four closure documents');
  }
}
// The v3 design binds its model-check counts to SHA-256 pins for the model
// and its checker. Fail when either file drifts from its pin so the checker
// is re-run and v3 updated instead of the stated counts going silently stale.
const v3 = documents.get('target-architecture-v3.md') ?? '';
const tlaPins = [...v3.matchAll(/SHA-256 `([0-9a-f]{64})` for the model and `([0-9a-f]{64})` for the checker/g)];
if (tlaPins.length !== 1) {
  fail('target-architecture-v3.md: expected exactly one SHA-256 pin pair for the model and checker, found ' + tlaPins.length);
} else {
  const [, modelPin, checkerPin] = tlaPins[0];
  for (const [label, path, pin] of [
    ['model', 'spec/tla/Commitment.tla', modelPin],
    ['checker', 'spec/tla/check-commitment.py', checkerPin],
  ]) {
    try {
      const actual = createHash('sha256').update(readFileSync(resolve(root, path))).digest('hex');
      if (actual !== pin) {
        fail('target-architecture-v3.md: ' + label + ' pin stale: ' + path + ' SHA-256 is ' + actual +
          ', v3 pins ' + pin + '; re-run spec/tla/check-commitment.py with everystate 0.4.2 and update the counts and pins in docs/design/target-architecture-v3.md');
      }
    } catch (error) {
      fail('target-architecture-v3.md: cannot hash ' + path + ' for the ' + label + ' pin: ' + error.message);
    }
  }
}

// v3: broad host behaviors claimed by old parity rows need a route record id or an "unqualified" mark.
for (const problem of parityRowProblems(documents.get('target-architecture-v2.md') ?? '')) fail('target-architecture-v2.md: ' + problem);

if (errors.length) {
  for (const error of errors) console.error(error);
  process.exitCode = 1;
} else {
  console.log('design docs: ' + citations + ' citations valid; F01-F36 each once; R01-R38 present');
}
