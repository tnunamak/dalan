import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HOST_BUDGET_CEILINGS, runHostBudget } from './host-budget.mjs';

test('invalid host check plans stop before any workspace or process is touched', { skip: process.platform !== 'linux' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dalan-invalid-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The nonexistent workspace ensures this fixture never launches a process on either revision.
  const cfg = { enabled: true, dir: join(root, 'not-created'), budgets: HOST_BUDGET_CEILINGS };
  const install = { name: 'install', argv: ['npm', 'ci'] };
  await assert.rejects(runHostBudget({ ...cfg, phases: [install, install] }), /invalid host phases/);
  const argv = ['node', 'check-files.mjs', ...Array.from({ length: 1024 }, (_, i) => `source-${i}.mjs`)];
  await assert.rejects(runHostBudget({ ...cfg, phases: [{ name: 'check', argv }] }), /invalid host phases/);
});
