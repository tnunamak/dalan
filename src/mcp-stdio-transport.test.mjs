import assert from 'node:assert/strict';
import test from 'node:test';
import { cliError } from './mcp-stdio.mjs';

const run = { code: null, stdout: '', stderr: 'fixture failure' };

test('wait distinguishes a retryable transport deadline from a launch failure', () => {
  const errors = ['deadline', 'launch_failure'].map(termination =>
    cliError({ ...run, termination }, 'wait'));
  assert.deepEqual(errors, [
    { isError: true, value: { kind: 'deadline', retryable: true, error: 'fixture failure' } },
    { isError: true, value: { kind: 'launch_failure', retryable: false, error: 'fixture failure' } },
  ]);
});

test('submit deadline is unsafe to retry even when the child printed JSON', () => {
  assert.deepEqual(cliError({ ...run, stdout: '{"verdict":"admissible"}', termination: 'deadline' }, 'submit'),
    { isError: true, value: { kind: 'deadline', retryable: false, error: 'fixture failure' } });
});

test('ordinary CLI JSON errors still pass through', () => {
  assert.deepEqual(cliError({ code: 1, stdout: '', stderr: 'warning\n{"error":"ordinary error"}' }, 'wait'),
    { isError: true, value: { error: 'ordinary error' } });
});
