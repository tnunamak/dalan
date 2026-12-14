import assert from 'node:assert/strict';
import test from 'node:test';
import { checkP2Receipts, runCheck, P2_IDS } from './check-w2-p2-receipts.mjs';

const deferral = { version: '0.9', approved_by: 'owner', reason: 'r', disabled_claim: 'c' };
const files = { 'scripts/a-test.mjs': "test('named one',()=>{})" };
const base = () => Object.fromEntries(P2_IDS.map(id => [id, { deferral: { ...deferral } }]));
const run = receipts => checkP2Receipts({
  receipts, segments: ['node --test scripts/a-test.mjs'], readFile: f => { if (!(f in files)) throw new Error('no'); return files[f]; }, packageVersion: '0.9.80',
});

test('release refuses a P2 with neither test receipt nor deferral', () => {
  assert.deepEqual(run(base()), []);
  const none = base(); delete none['P2-3'];
  assert.match(run(none).join('\n'), /P2-3: no test receipt and no deferral/);
  const empty = base(); empty['P2-4'] = {};
  assert.match(run(empty).join('\n'), /P2-4: no test receipt and no deferral/);
});

test('release refuses a test receipt whose file or named test is missing', () => {
  const good = base(); good['P2-1'] = { tests: [{ file: 'scripts/a-test.mjs', test: 'named one' }] };
  assert.deepEqual(run(good), []);
  const notSegment = base(); notSegment['P2-1'] = { tests: [{ file: 'scripts/b-test.mjs', test: 'named one' }] };
  assert.match(run(notSegment).join('\n'), /P2-1: scripts\/b-test.mjs is not in scripts\/test-segments.json/);
  const noName = base(); noName['P2-1'] = { tests: [{ file: 'scripts/a-test.mjs', test: 'absent' }] };
  assert.match(run(noName).join('\n'), /P2-1: test "absent" not found/);
});

test('release refuses an incomplete or out-of-series deferral', () => {
  const incomplete = base(); incomplete['P2-2'] = { deferral: { version: '0.9' } };
  assert.match(run(incomplete).join('\n'), /P2-2: deferral lacks approved_by, reason, disabled_claim/);
  const stale = base(); stale['P2-2'] = { deferral: { ...deferral, version: '0.8' } };
  assert.match(run(stale).join('\n'), /P2-2: deferral is for 0.8, release is 0.9.80/);
});

test('the repository P2 receipts pass', () => {
  assert.deepEqual(runCheck(), []);
});
