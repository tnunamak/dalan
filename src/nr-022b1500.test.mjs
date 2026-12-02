import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { followTarget } from './follow-current.mjs';
import { formatGetSummary } from './get-summary.mjs';

test('a present but broken service version pointer is distinguished from no install', t => {
  const home = mkdtempSync(join(tmpdir(), 'dalan-current-path-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ownBin = join(home, 'local-cli.mjs');
  writeFileSync(ownBin, '');
  const args = { ownBin, env: { DALAN_HOME: home }, argv: ['--version'] };
  assert.equal(followTarget(args), null);
  mkdirSync(join(home, 'current'));
  assert.throws(() => followTarget(args), { code: 'DALAN_CURRENT_UNAVAILABLE' });
});

test('worker report lines are visually separate from the CLI action', () => {
  const out = formatGetSummary({
    status: 'finished',
    report: { outcome: 'completed', summary: 'Inspected the catalog.\nTwo entries checked.',
      result: 'The first entry was complete.\nThe second entry was complete.' },
  }, { id: 'fixture-job', cli: 'dalan' });
  assert.match(out, /Summary: Inspected the catalog\.\n  \| Two entries checked\./);
  assert.match(out, /\nWorker report:\n  \| The first entry was complete\.\n  \| The second entry was complete\.\n/);
  assert.match(out, /\nNext: dalan decide fixture-job accepted\n/);
});
