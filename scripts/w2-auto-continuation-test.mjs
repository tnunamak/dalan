import test from 'node:test';
import assert from 'node:assert/strict';
import { assertAutoContinuationEnabled, AUTO_CONTINUATION_ENABLED, AUTO_CONTINUATION_REFUSAL } from '../src/w2-auto-continuation.mjs';

test('the release switch is on: this release turns automatic continuation on for owners who opt in', () => {
  assert.equal(AUTO_CONTINUATION_ENABLED, true);
  assert.equal(assertAutoContinuationEnabled(null, { kind: 'resume' }), true);
});

test('with the switch passed off, automatic continuation is refused with a typed error', () => {
  let error;
  try { assertAutoContinuationEnabled(null, { kind: 't3_thread', id: 'secret-thread-id' }, { enabled: false }); } catch (e) { error = e; }
  assert.ok(error, 'refused');
  assert.equal(error.code, AUTO_CONTINUATION_REFUSAL);
  const body = JSON.parse(error.message);
  assert.equal(body.error, 'auto_continuation_not_enabled');
  assert.equal(body.binding, 't3_thread');
  assert.doesNotMatch(error.message, /secret-thread-id/, 'the refusal names no binding identity');
});

test('W2 parts being live never lift the refusal; only the release switch does', () => {
  const liveStore = { autoContinuationLive: () => true };
  assert.throws(() => assertAutoContinuationEnabled(liveStore, { kind: 'resume' }, { enabled: false }), e => e.code === AUTO_CONTINUATION_REFUSAL);
  assert.equal(assertAutoContinuationEnabled(null, { kind: 'resume' }, { enabled: true }), true);
  assert.throws(() => assertAutoContinuationEnabled(null, null, { enabled: 'yes' }), e => e.code === AUTO_CONTINUATION_REFUSAL);
});
