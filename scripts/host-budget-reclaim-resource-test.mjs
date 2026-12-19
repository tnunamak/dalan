#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, statfsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostReadiness } from '../src/execution.mjs';
import { runHostBudget } from '../src/host-budget.mjs';
import { skipCheck } from '../src/test-support/skipped-check.mjs';
import { RECLAIM_BYTES, RECLAIM_BUDGET, RECLAIM_NAME, RECLAIM_PATH,
  prepareReclaimDataset, reclaimReader, validateReclaimResult } from './host-budget-reclaim-fixture.mjs';

async function main() {
  // Never use a production reservation, even when this test is called by hand.
  assert.notEqual(process.env.NODE_ENV,'production');
  process.env.DALAN_HOST_CHECKS='1';
  const ready=hostReadiness();
  if(!ready.ready) return skipCheck(RECLAIM_NAME,ready.reason);
  const home=mkdtempSync(join(tmpdir(),'dalan-reclaim-'));
  try {
    const stat=statfsSync(home,{bigint:true});
    if(stat.bavail*stat.bsize<BigInt(RECLAIM_BYTES+32*1024*1024))
      return skipCheck(RECLAIM_NAME,'scratch must have at least 352 MiB available for exact fixture');
    const work=join(home,'workspace');
    mkdirSync(work,{mode:0o700});
    const dataset=join(home,'reclaim-data');
    const prep=spawnSync('/usr/bin/python3',['-c',prepareReclaimDataset,dataset,String(RECLAIM_BYTES)],
      {encoding:'utf8',timeout:30000,maxBuffer:4096});
    if(prep.status===77) return skipCheck(RECLAIM_NAME,prep.stdout.trim());
    assert.equal(prep.status,0,prep.error?.message??prep.stderr);
    // This exact generated file is read-only; copying it into the memory-charged private tmpfs would
    // test an allocation/OOM during preparation rather than disk-backed page-cache reclaim.
    const result=await runHostBudget({dir:work,budgets:RECLAIM_BUDGET,enabled:true,
      companionMount:{hostPath:dataset,sandboxPath:RECLAIM_PATH},
      phases:[{name:'check',argv:['/usr/bin/python3','-c',reclaimReader,RECLAIM_PATH,String(RECLAIM_BYTES)]}]});
    if(result.notStarted===true&&/^host budget admission failed: (service unavailable|could not launch the service manager)$/.test(result.error??''))
      return skipCheck(RECLAIM_NAME,result.error);
    const outcome=validateReclaimResult(result);
    if(outcome.status==='unsupported') return skipCheck(RECLAIM_NAME,outcome.reason);
    console.log(`PASS ${RECLAIM_NAME}: 320 MiB read, memory.events.max +${outcome.max}, zero OOM kills, stop verified`);
  } finally {rmSync(home,{recursive:true,force:true});}
}

await main();
