import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('the worker guide distinguishes live finish handoffs and unavailable check tools', () => {
  const guide = readFileSync(new URL('../docs/usage.md', import.meta.url), 'utf8');
  const dispatch = guide.split('\n').find(line => line.startsWith('**Dispatch gap.**'));
  assert.match(dispatch, /next_job.*already_claimed.*claim_id.*do not claim it again/);
  const check = guide.split('\n').find(line => line.startsWith('`run_check` takes'));
  assert.match(check, /unknown `check_id`.*unknown tool.*not an unknown check ID/);
});
