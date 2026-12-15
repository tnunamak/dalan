import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateGate, REQUIRED_VARIANTS, KNOWN_V3_DIVERGENCES } from './runner.mjs';

const ids = Array.from({ length: 42 }, (_, i) => `T${String(i + 1).padStart(2, '0')}`);
const good = { manifestTraceCount: 42, manifestIds: ids, loadedIds: ids, selectedIds: ids, results: ids.map(id => ({ id, status: 'PASS', invariantViolations: 0 })), variants: REQUIRED_VARIANTS.map(id => ({ id, status: 'PASS' })) };
assert.deepEqual(evaluateGate(good), { exitStatus: 0, errors: [] });
function fails(input, message) {
  const result = evaluateGate(input);
  assert.ok(result.errors.includes(message), `expected ${JSON.stringify(result.errors)} to include ${message}`);
  assert.equal(result.exitStatus, 1);
}
// A known v3 divergence passes only at its own expire step, only by the extra stop observation, and only for listed traces.
const ev = (type, seq, over = {}) => ({ v: 0, source: 'urn:fixture:job-store', id: `J:${seq}`, job: 'J', seq, revision: seq, epoch: 1, type, ...(type === 'expired' ? { state: 'queued' } : {}), ...over });
const diverged = (id, step, types = ['stop_observed', 'expired'], extra = [], { revision = step + 1, expiredOver = {}, otherSteps = [], unsupportedSteps = 0 } = {}) => ({
  id, status: 'FAIL', invariantViolations: 0, unsupportedSteps, semanticDivergences: [step, ...extra],
  steps: [{ index: step, kind: 'command', status: 'FAIL', input: { command: { op: 'expire' } },
    expected: { reply: { ok: true, value: { revision: step } }, events: [ev('expired', step)] },
    actual: { reply: { ok: true, value: { revision } }, events: types.map((type, i) => ev(type, step + i, type === 'expired' ? expiredOver : {})) } }, ...otherSteps],
});
const withResult = r => ({ ...good, results: good.results.map(x => x.id === r.id ? r : x) });
for (const [id, { step }] of Object.entries(KNOWN_V3_DIVERGENCES)) assert.deepEqual(evaluateGate(withResult(diverged(id, step))), { exitStatus: 0, errors: [] }, id);
fails(withResult(diverged('T08', 3, ['expired'])), 'trace or storage invariant failure');
fails(withResult(diverged('T08', 3, ['stop_observed', 'expired', 'expired'])), 'trace or storage invariant failure');
// The fence step after the expiry must actually run: an unsupported step or a failed control step is not a known divergence.
fails(withResult(diverged('T08', 3, undefined, [], { unsupportedSteps: 1, otherSteps: [{ index: 5, kind: 'command', status: 'UNSUPPORTED' }] })), 'trace or storage invariant failure');
fails(withResult(diverged('T08', 3, undefined, [], { otherSteps: [{ index: 4, kind: 'control', status: 'FAIL' }] })), 'trace or storage invariant failure');
// The expiry itself must match the fixture apart from the extra event: same epoch, and exactly one revision later.
fails(withResult(diverged('T08', 3, undefined, [], { expiredOver: { epoch: 2 } })), 'trace or storage invariant failure');
fails(withResult(diverged('T08', 3, undefined, [], { revision: 5 })), 'trace or storage invariant failure');
fails(withResult(diverged('T08', 3, undefined, [4])), 'trace or storage invariant failure');
fails(withResult(diverged('T08', 4)), 'trace or storage invariant failure');
fails(withResult(diverged('T01', 3)), 'trace or storage invariant failure');
fails(withResult({ ...diverged('T08', 3), invariantViolations: 1 }), 'trace or storage invariant failure');
fails({ ...good, selectedIds: ids.slice(0, 1), results: good.results.slice(0, 1) }, 'incomplete trace selection: expected all 42 manifest traces');
fails({ ...good, results: [] }, 'incomplete trace results: expected one result for each of 42 manifest traces');
const wrongCorpusIds = ids.map((id, index) => index === 41 ? 'T99' : id);
fails({ ...good, manifestIds: wrongCorpusIds, loadedIds: wrongCorpusIds, selectedIds: wrongCorpusIds, results: good.results.map((r, index) => index === 41 ? { ...r, id: 'T99' } : r) }, 'fixture IDs do not match expected profile corpus');
fails({ ...good, results: ids.map(id => ({ id, status: 'PASS', invariantViolations: id === 'T01' ? 1 : 0 })) }, 'trace or storage invariant failure');
fails({ ...good, variants: null }, 'variant evidence missing');
fails({ ...good, variants: [] }, 'variant evidence incomplete or unrecognized');
fails({ ...good, variants: good.variants.slice(1) }, 'variant evidence incomplete or unrecognized');
fails({ ...good, variants: [...good.variants, { id: 'unexpected', status: 'PASS' }] }, 'variant evidence incomplete or unrecognized');
fails({ manifestTraceCount: 0, manifestIds: [], loadedIds: [], selectedIds: [], results: [], variants: REQUIRED_VARIANTS.map(id => ({ id, status: 'PASS' })) }, 'empty or unexpected conformance corpus: expected 42 traces');
for (const status of ['ERROR', 'SAFETY_VIOLATED', 'NOT_RUN', 'SKIP', 'FAIL', undefined]) {
  fails({ ...good, variants: good.variants.map((v, i) => i ? v : { ...v, status }) }, 'variant failure or non-run evidence');
}

// Import with a positional label in argv[1], not an entry path.
const runnerUrl = new URL('./runner.mjs', import.meta.url);
const imported = spawnSync(process.execPath, ['--input-type=module', '--eval',
  `await import(${JSON.stringify(runnerUrl.href)}); console.log('import only');`,
  'positional-label-not-a-file'], { encoding: 'utf8', timeout: 10_000 });
assert.equal(imported.status, 0, imported.error?.message || imported.stderr);
assert.equal(imported.stdout.trim(), 'import only');

// A symlink to the actual CLI must still execute the one-trace subset and fail the gate.
const temp = mkdtempSync(join(tmpdir(), 'dalan runner gate '));
try {
  const entry = join(temp, 'runner link.mjs');
  symlinkSync(fileURLToPath(runnerUrl), entry, 'file');
  const cli = spawnSync(process.execPath, [entry, '--traces', 'T01', '--no-diagnostic'], { encoding: 'utf8', timeout: 120_000 });
  assert.match(cli.stdout, /GATE FAILURE: incomplete trace selection: expected all 42 manifest traces/, cli.error?.message || cli.stderr);
  assert.match(cli.stdout, /variant evidence missing/);
  assert.equal(cli.status, 1, cli.stderr || cli.stdout);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
