import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runHostBudget } from '../src/host-budget.mjs';
import { writeHostStart, writeHostStop } from '../src/host-budget-receipts.mjs';

// Feed the real receipt parser a fixed sequence of synthetic frames. There is
// no clock here: this proves neither native timeout behavior nor when systemd
// starts counting RuntimeMaxSec.
export async function fakeWallReceipt({budgets,silent=false,guestStart=true,proveStop=true}) {
  const home=mkdtempSync(join(realpathSync(tmpdir()),'dalan-guest-wall-'));
  const dir=join(home,'work');
  mkdirSync(dir,{mode:0o700});
  const identity={receiptDir:join(home,'receipts'),checkRunId:'check_guest_wall_fixture',invocationId:'4'.repeat(32)};
  const observed=[];
  let child, spawns=0;
  const frame=record=>child.stdout.write(JSON.stringify(record)+'\n');
  const saved=childProcess.spawn;
  childProcess.spawn=(file,args)=>{
    spawns++;
    assert.equal(spawns,1);
    assert.equal(file,'/usr/bin/systemd-run');
    assert(args.includes(`--property=RuntimeMaxSec=${budgets.wall_ms}ms`),'production hard wall must not change');
    child=new EventEmitter();
    child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
    queueMicrotask(()=>{
      try {
        if(guestStart) {
          writeHostStart(identity);
          frame({event:'pid',pid:1234});
          frame({event:'started',phase:'check'});
          const output=silent?'':'OUT_MARKER\nERR_MARKER\n';
          frame({event:'partial',phase:'check',output:Buffer.from(output).toString('base64'),
            usage:{cpu_ms:silent?0:7,output_bytes:Buffer.byteLength(output)}});
          if(!silent)frame({event:'output_started',phase:'check'});
          if(proveStop)writeHostStop({...identity,verified:true,remaining_pids:[]});
        } else frame({event:'result',result:{error:'fixture_guest_start_timeout',exit:{code:125}}});
        // A positive summary alone is not a durable matching stop.
        frame({event:'stopped',stop:{result:guestStart?'timeout':'fixture_startup_timeout',
          invocation_id:identity.invocationId,verified:true,remaining_pids:[]}});
        child.emit('close',125,null);
      } catch(error) {child.emit('error',error);}
    });
    return child;
  };
  syncBuiltinESMExports();
  try {
    const result=await runHostBudget({dir,budgets,enabled:true,...identity,
      onStarted:({phase})=>observed.push('start:'+phase),
      onOutputStarted:()=>observed.push('output'),
      phases:[{name:'check',argv:['/runtime/node','-e','void 0']}]});
    assert.equal(spawns,1);
    return {result,observed};
  } finally {
    childProcess.spawn=saved;syncBuiltinESMExports();
    rmSync(home,{recursive:true,force:true});
  }
}
