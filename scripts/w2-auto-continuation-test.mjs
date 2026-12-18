import test from 'node:test';
import assert from 'node:assert/strict';
import { assertAutoContinuationEnabled, AUTO_CONTINUATION_ENABLED, AUTO_CONTINUATION_REFUSAL } from '../src/w2-auto-continuation.mjs';

test('the release switch is on: this release turns automatic continuation on for owners who opt in', () => {
  assert.equal(AUTO_CONTINUATION_ENABLED, true);
  assert.equal(assertAutoContinuationEnabled({ kind: 'resume' }), true);
});

test('with the switch passed off, automatic continuation is refused with a typed error', () => {
  let error;
  try { assertAutoContinuationEnabled({ kind: 't3_thread', id: 'secret-thread-id' }, { enabled: false }); } catch (e) { error = e; }
  assert.ok(error, 'refused');
  assert.equal(error.code, AUTO_CONTINUATION_REFUSAL);
  const body = JSON.parse(error.message);
  assert.equal(body.error, 'auto_continuation_not_enabled');
  assert.equal(body.binding, 't3_thread');
  assert.doesNotMatch(error.message, /secret-thread-id/, 'the refusal names no binding identity');
});

test('only the release switch lifts the refusal; it reads no store', () => {
  assert.throws(() => assertAutoContinuationEnabled({ kind: 'resume' }, { enabled: false }), e => e.code === AUTO_CONTINUATION_REFUSAL);
  assert.equal(assertAutoContinuationEnabled({ kind: 'resume' }, { enabled: true }), true);
  assert.throws(() => assertAutoContinuationEnabled(null, { enabled: 'yes' }), e => e.code === AUTO_CONTINUATION_REFUSAL);
});

// M-437: the binding is the first argument, and its kind is what the one caller passes: 'resume' for a finished result,
// 'blocker' for a worker's question (src/w2-wake-service.mjs deliver).
test('the binding comes first and the refusal echoes the caller\'s resume or blocker kind', () => {
  for (const kind of ['resume', 'blocker']) {
    assert.throws(() => assertAutoContinuationEnabled({ kind }, { enabled: false }),
      e => e.code === AUTO_CONTINUATION_REFUSAL && JSON.parse(e.message).binding === kind);
  }
  assert.equal(assertAutoContinuationEnabled.length, 0, 'no unused store argument');
});
