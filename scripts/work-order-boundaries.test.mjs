import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileWorkOrder, formatVerdict, reasonsFromError } from '../src/work-order.mjs';

const request = { assignment: { brief: 'Review the fixture.', expected_output: 'Findings.', execution_scope: 'read-only' } };
const deps = {
  render: assignment => assignment,
  admitExecution() {},
  validate: async assignment => assignment,
  admitReadiness: async () => null,
  preflight: async () => null,
  state: () => ({ paused: false, queued: 0 }),
  kind: () => 'review',
};

test('validation and readiness share one deadline and an abandoned check gives no verdict', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0, releaseValidation, releaseReadiness, readinessStarted = false;
  const validation = new Promise(resolve => { releaseValidation = resolve; });
  const readiness = new Promise(resolve => { releaseReadiness = resolve; });
  const compiling = compileWorkOrder(request, {
    ...deps,
    planningTimeoutMs: 100,
    monotonicNow: () => clock,
    validate: () => validation,
    admitReadiness() { readinessStarted = true; return readiness; },
    preflight() { assert.fail('preflight must not start after deadline'); },
    state() { assert.fail('the compiler must not produce a verdict'); },
  });
  const outcome = compiling.then(value => value, error => error);
  clock = 80;
  t.mock.timers.tick(80);
  releaseValidation(request.assignment);
  for (let i = 0; i < 12 && !readinessStarted; i++) await Promise.resolve();
  assert.equal(readinessStarted, true);
  clock = 100;
  t.mock.timers.tick(20);
  for (let i = 0; i < 12; i++) await Promise.resolve();
  const error = await Promise.race([outcome, Promise.resolve(null)]);
  releaseReadiness(null);
  await outcome;
  assert.equal(error?.code, 'DOT_BRIDGE_INFRASTRUCTURE');
  assert.match(error.message, /admission checks timed out/);
});

test('unknown refusal text and unsafe structured reason fields stay out of the receipt', async () => {
  const privateDetail = 'invalid adapter: fixture private prose';
  const direct = reasonsFromError(new Error(privateDetail));
  assert.doesNotMatch(JSON.stringify(direct), /fixture private prose/);
  const typed = Object.assign(new Error(privateDetail), { code: 'DOT_BRIDGE_INVALID_INPUT' });
  const order = await compileWorkOrder(request, { ...deps, validate() { throw typed; } });
  assert.equal(order.verdict, 'reject');
  assert.doesNotMatch(order.refusal.message + formatVerdict(order), /fixture private prose/);

  const reason = reasonsFromError(Object.assign(new Error('unknown scope path: src/bad.ts'), {
    candidates: { 'src/bad.ts': ['src/good.ts', 'token=fixture-private-value'] },
    suggested_scope_paths: ['src/good.ts', '../fixture-private-path'],
  }))[0];
  assert.deepEqual(reason.candidates, ['src/good.ts']);
  assert.deepEqual(reason.suggested_scope_paths, ['src/good.ts']);
});

test('unexpected readiness and preflight errors return a sanitized infrastructure failure', async () => {
  for (const [stage, error] of [
    ['admitReadiness', new TypeError('fixture private readiness detail')],
    ['preflight', new Error('fixture private preflight detail')],
  ]) {
    await assert.rejects(compileWorkOrder(request, { ...deps, [stage]() { throw error; } }), failure => {
      assert.equal(failure.code, 'DOT_BRIDGE_INFRASTRUCTURE');
      assert.doesNotMatch(failure.message, /fixture private/);
      return true;
    });
  }
});

test('preview and submit evaluate current admission state each time', async () => {
  let paused = false;
  const current = { ...deps, state: () => ({ paused, queued: 0 }) };
  assert.equal((await compileWorkOrder(request, current)).verdict, 'admissible');
  paused = true;
  assert.equal((await compileWorkOrder(request, current)).verdict, 'defer');
});
