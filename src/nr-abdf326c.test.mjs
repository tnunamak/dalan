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
  const install = { name:'install', argv:['npm','ci'] };
  const check = { name:'check', argv:['node','check-files.mjs'] };
  for (const phases of [[install], [check,install], [install,install], [{name:'check',argv:['']}], [{name:'check',argv:['   ']}]]) {
    await assert.rejects(runHostBudget({...cfg,phases}), /invalid host phases/);
  }
  // With a supported plan, the intentionally missing working directory is the next guard: no process runs.
  const reachesWorkspace = phases => assert.rejects(runHostBudget({...cfg,phases}), {code:'ENOENT'});
  const argv = ['node','check-files.mjs',...Array.from({length:1024},(_,i)=>`source-${i}.mjs`)];
  await reachesWorkspace([{name:'check',argv}]);
  await reachesWorkspace([install,check]);
  const plan = data=>[{name:'check',argv:['node',data]}];
  const overhead = Buffer.byteLength(JSON.stringify(plan('')));
  const wide = 'é'.repeat(Math.floor((65536-overhead)/2)) + 'x'.repeat((65536-overhead)%2);
  assert.equal(Buffer.byteLength(JSON.stringify(plan(wide))),65536);
  await reachesWorkspace(plan(wide));
  await assert.rejects(runHostBudget({...cfg,phases:plan(wide+'x')}), /invalid host phases/);
});
