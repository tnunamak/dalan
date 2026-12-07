import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cliError } from './mcp-stdio.mjs';
import { NotifyLedger } from './notify-ledger.mjs';

test('a submit timeout with no usable reply reports unknown acceptance, not refusal', () => {
  const result = cliError({ termination: 'deadline', timeoutMs: 1000, code: null, stdout: '', stderr: 'dalan did not answer' },
    'submit', 'fixture-job');
  assert.equal(result.isError, true);
  assert.equal(result.value?.request_certainty, 'unconfirmed');
  assert.equal(result.value?.retryable, false);
  assert.equal(result.value?.request_id, 'fixture-job');
});

test('a complete typed refusal is preserved when the submit process closes after its deadline', () => {
  const result = cliError({ termination:'deadline', timeoutMs:1000, code:null, stdout:'',
    stderr: JSON.stringify({code:'fixture_refusal',request_certainty:'declined',error:'invalid fixture input'}) },
    'submit', 'fixture-job');
  assert.equal(result.isError,true);
  assert.equal(result.value?.code,'fixture_refusal');
  assert.equal(result.value?.request_certainty,'declined');
});

test('an unacknowledged local notification remains uncertain rather than being retried or marked sent', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-ack-'));
  const ledger = new NotifyLedger(join(dir, 'ledger.db'));
  t.after(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  let called = 0;
  await assert.rejects(ledger.send('worker', 'Synthetic notice', 'same', async () => { called++; }),
    /publisher returned no acceptance proof/);
  assert.equal(ledger.pending().length, 1);
  await assert.rejects(ledger.send('worker', 'Synthetic notice', 'same', async () => { called++; return true; }),
    /reconcile receiver acceptance before retry/);
  assert.equal(called, 1);
});
