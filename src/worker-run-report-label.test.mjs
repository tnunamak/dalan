import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('the runner does not imply that the owner skipped verification', () => {
  const source = readFileSync(new URL('./worker-run.mjs', import.meta.url), 'utf8');
  assert.match(source, /'tests not reported by the agent'/);
  assert.doesNotMatch(source, /'not tested by Dalan'/);
});
