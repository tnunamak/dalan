import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RECLAIM_BYTES, RECLAIM_BUDGET, prepareReclaimDataset, validateReclaimResult } from './host-budget-reclaim-fixture.mjs';

const fake=({bytes=RECLAIM_BYTES,max=1,oom_kill=0}={})=>({
  error:null, exit:{code:0}, stop:{verified:true,remaining_pids:[],oom_kill:0},
  phases:[{name:'check',exit:{code:0},output:Buffer.from(JSON.stringify({bytes,max,oom_kill})).toString('base64')}],
});
test('short, overlong, missing counters, OOM and unproved stop never qualify',()=>{
  assert.deepEqual(validateReclaimResult(fake()),{status:'proved',max:1});
  assert.equal(validateReclaimResult(fake({max:0})).status,'unsupported');
  assert.throws(()=>validateReclaimResult(fake({bytes:RECLAIM_BYTES-1})),/read in full/);
  assert.throws(()=>validateReclaimResult(fake({bytes:RECLAIM_BYTES+1})),/read in full/);
  assert.throws(()=>validateReclaimResult(fake({oom_kill:1})),/memory.events/);
  assert.throws(()=>validateReclaimResult(fake({max:null})),/must be observed/);
  for(const [stop,error] of [[{verified:false},/verified/],[{remaining_pids:[1]},/process may remain/],[{oom_kill:1},/receipt must prove/]]) {
    const result=fake();Object.assign(result.stop,stop);
    assert.throws(()=>validateReclaimResult(result),error);
  }
  const aborted=fake();aborted.error='budget exceeded: memory';
  assert.throws(()=>validateReclaimResult(aborted),/budget failure/);
  assert.equal(RECLAIM_BYTES,320*1024*1024);
  assert.deepEqual([RECLAIM_BUDGET.wall_ms,RECLAIM_BUDGET.cpu_ms,RECLAIM_BUDGET.memory_bytes],[60000,30000,128*1024*1024]);
});
test('dataset preparation writes a new non-sparse file and never replaces it',t=>{
  const dir=mkdtempSync(join(tmpdir(),'reclaim-data-fixture-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'sample'),size=2*1024*1024;
  const prep=()=>spawnSync('python3',['-c',prepareReclaimDataset,file,String(size)],{encoding:'utf8',timeout:5000});
  const first=prep();
  if(first.status===77) return t.skip(first.stdout.trim());
  assert.equal(first.status,0,first.stderr);
  const stat=statSync(file);
  assert.equal(stat.size,size);
  assert(stat.blocks*512>=size);
  assert.notEqual(prep().status,0);
  assert.equal(statSync(file).ino,stat.ino);
});
