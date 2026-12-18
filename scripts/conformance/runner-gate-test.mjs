import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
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
// Use the immutable golden expire event and the adjacent command history.
const stopState = { T08: 'leased', T20: 'awaiting_input', T26: 'result_staged' };
function diverged(id) {
  const trace = JSON.parse(readFileSync(new URL(`./fixtures/traces/${id}.json`, import.meta.url), 'utf8'));
  const index = KNOWN_V3_DIVERGENCES[id].step;
  const steps = trace.steps.map((s, i) => ({
    index: i, kind: s.control ? 'control' : 'command',
    input: s.control ?? s.input, expected: s.expect, actual: structuredClone(s.expect),
    invariants: [], status: 'PASS', ...(s.control ? {} : { semanticMatch: true }),
  }));
  const step = steps[index];
  const [want] = step.expected.events;
  const fence = steps.at(-1);
  Object.assign(step, {
    status: 'FAIL', semanticMatch: false,
    actual: {
      reply: { ok: true, value: { revision: step.expected.reply.value.revision + 1 } },
      events: [{ ...want, type: 'stop_observed', state: stopState[id] },
        { ...want, id: `${want.job}:${want.seq + 1}`, seq: want.seq + 1, revision: want.revision + 1 }],
    },
  });
  // The fence op's failed reply is semantically correct; a projected
  // revision offset can make the full comparison fail without a divergence.
  Object.assign(fence, { status: 'FAIL', semanticMatch: true });
  fence.actual.reply = { ...fence.actual.reply, revision: 100 };
  return { id, status: 'FAIL', invariantViolations: 0, unsupportedSteps: 0,
    semanticDivergences: [index], firstDivergingStep: index, failedSteps: 2, totalSteps: steps.length, steps };
}
const withResult = r => ({ ...good, results: good.results.map(x => x.id === r.id ? r : x) });
const EXPIRE_DIVERGENCES = Object.keys(KNOWN_V3_DIVERGENCES).filter(id => !KNOWN_V3_DIVERGENCES[id].kind);
for (const id of EXPIRE_DIVERGENCES) assert.deepEqual(evaluateGate(withResult(diverged(id))), { exitStatus: 0, errors: [] }, id);
// T29 (M-068): the finish replay with only the display summary changed returns the first finish's reply and no event.
function summaryReplay() {
  const trace = JSON.parse(readFileSync(new URL('./fixtures/traces/T29.json', import.meta.url), 'utf8'));
  const steps = trace.steps.map((s, i) => ({ index: i, kind: 'command', input: s.input, expected: s.expect, actual: structuredClone(s.expect), invariants: [], status: 'PASS', semanticMatch: true }));
  Object.assign(steps[3], { status: 'FAIL', semanticMatch: false, actual: { reply: structuredClone(steps[2].actual.reply), events: [] } });
  return { id: 'T29', status: 'FAIL', invariantViolations: 0, unsupportedSteps: 0, semanticDivergences: [3], firstDivergingStep: 3, failedSteps: 1, totalSteps: steps.length, steps };
}
assert.deepEqual(evaluateGate(withResult(summaryReplay())), { exitStatus: 0, errors: [] }, 'T29 summary-only replay');
const replayMutations = {
  'replay answers with a conflict-free error': (r, s) => { s.actual.reply = { ok: false, code: 'TERMINAL' }; },
  'replay returns another receipt': (r, s) => { s.actual.reply.value.receipt = 'R:J:2'; },
  'replay appends an event': (r, s) => { s.actual.events = [{ id: 'J:4' }]; },
  'replay changes the outcome': (r, s) => { s.input.command.body.outcome = 'blocked'; },
  'replay changes the result': (r, s) => { s.input.command.body.policy = 'P1'; },
  'replay uses a new key': (r, s) => { s.input.command.key = 'k4'; },
  'replay at another revision': (r, s) => { s.input.command.revision = 3; },
  'replay with the same summary': (r, s) => { s.input.command.body.summary = r.steps[2].input.command.body.summary; },
  'replay expected something else': (r, s) => { s.expected.reply = { ok: true, value: {} }; },
  'another step failed': (r) => { r.steps[2].status = 'FAIL'; },
  'second divergence': (r) => { r.semanticDivergences.push(2); },
};
const replayMissed = [];
for (const [name, mutate] of Object.entries(replayMutations)) {
  const run = summaryReplay();
  mutate(run, run.steps[3]);
  const result = evaluateGate(withResult(run));
  if (result.exitStatus !== 1 || !result.errors.includes('trace or storage invariant failure')) replayMissed.push(name);
}
assert.deepEqual(replayMissed, [], 'unexpected outcomes from T29 replay negatives');
const mutations = {
  'missing stop': (_, s) => s.actual.events.shift(),
  'extra expiry': (_, s) => s.actual.events.push(s.actual.events[1]),
  'unsupported step alone': r => { r.steps.at(-1).status = 'UNSUPPORTED'; },
  'control step failure alone': r => { r.steps.find(s => s.kind === 'control').status = 'FAIL'; },
  'invariant failure alone': r => { r.invariantViolations = 1; },
  'second semantic divergence': r => { r.semanticDivergences.push(4); },
  'unexpected trace': r => { r.id = 'T01'; },
  'wrong expire step': (_, s) => { s.index += 1; },
  'wrong expire epoch': (_, s) => { s.actual.events[1].epoch += 1; },
  'wrong reply revision': (_, s) => { s.actual.reply.value.revision += 1; },
  'wrong stop version': (_, s) => { s.actual.events[0].v += 1; },
  'wrong stop source': (_, s) => { s.actual.events[0].source = 'wrong'; },
  'wrong stop job': (_, s) => { s.actual.events[0].job = 'other'; },
  'wrong stop epoch': (_, s) => { s.actual.events[0].epoch += 1; },
  'wrong stop state': (_, s) => { s.actual.events[0].state = 'queued'; },
  'wrong expired state': (_, s) => { s.actual.events[1].state = 'running'; },
  // Records are compared whole. The first four are each caught by exactly one clause (named at the end of the line):
  'stop event with an undefined-valued extra key': (_, s) => { s.actual.events[0].extra = undefined; }, // only the stop same()
  'expiry with an undefined-valued extra key': (_, s) => { s.actual.events[1].extra = undefined; }, // only the expiry same()
  'reply value with an undefined-valued extra key': (_, s) => { s.actual.reply.value.extra = undefined; }, // only the reply same()
  // The reply.ok guard is the sole catcher only when the fixture reply is itself not ok; with the real fixtures
  // (expected ok:true) any ok:false actual reply is also rejected by the whole-reply same(), so this case sets both.
  'error reply that matches an error fixture': (_, s) => { s.expected.reply.ok = false; s.actual.reply.ok = false; }, // only the reply.ok guard
  // The three type guards (want, stop, expired) are redundant: the stop is compared whole against type 'stop_observed' and the
  // expiry whole against the fixture's type, so no input passes a type guard's failure through the same() clauses.
  // The next two are therefore caught by the whole-record comparisons (and the type guards), not by a guard alone.
  'swapped event order': (_, s) => { s.actual.events.reverse(); }, // type guards plus both same() clauses
  'swapped event contents, types kept': (_, s) => { const [a, b] = s.actual.events; const { type: ta } = a; const { type: tb } = b; s.actual.events = [{ ...b, type: ta }, { ...a, type: tb }]; }, // both same() clauses (type guards pass)
  'error reply': (_, s) => { s.actual.reply.ok = false; }, // reply.ok guard plus whole-reply same()
  'wrong stop seq': (_, s) => { s.actual.events[0].seq += 1; },
  'wrong stop revision': (_, s) => { s.actual.events[0].revision += 1; },
  'expiry seq jump of +2': (_, s) => { s.actual.events[1].seq += 1; },
  'expiry revision jump of +2': (_, s) => { s.actual.events[1].revision += 1; },
  'missing expected step result': (_, s) => { delete s.expected; },
  'wrong stop id': (_, s) => { s.actual.events[0].id = 'J:99'; },
  'missing stop id': (_, s) => { delete s.actual.events[0].id; },
  'extra stop field': (_, s) => { s.actual.events[0].reason = 'extra'; },
  'wrong expiry id': (_, s) => { s.actual.events[1].id = 'J:99'; },
  'lease time on the expiry': (_, s) => { s.actual.events[1].leaseUntil = 1; },
  'extra reply field': (_, s) => { s.actual.reply.value.leaseUntil = 1; },
};
const missed = [];
for (const [name, mutate] of Object.entries(mutations)) {
  const run = diverged('T08');
  mutate(run, run.steps[3]);
  try {
    const result = evaluateGate(withResult(run));
    if (result.exitStatus !== 1 || !result.errors.includes('trace or storage invariant failure')) missed.push(name);
  } catch (error) {
    missed.push(`${name} (threw ${error.name})`);
  }
}
assert.deepEqual(missed, [], 'unexpected outcomes from single-clause negatives');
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
