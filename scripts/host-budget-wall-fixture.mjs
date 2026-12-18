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

export const STARTUP_LIMIT_MS=5000;
const GUEST_START_MS=3100;
const OUTPUT_DELAY_MS=10;

// A deterministic supervisor receipt fixture, not a native timeout test.
// Guest wall accounting starts at its own observation; the real call must still
// request the original absolute systemd cap. Neither clock runs on the host.
export async function fakeGuestWall({budgets,silent=false,guestStart=true,proveStop=true}) {
  const home=mkdtempSync(join(realpathSync(tmpdir()),'dalan-guest-wall-'));
  const dir=join(home,'work');
  mkdirSync(dir,{mode:0o700});
  const identity={receiptDir:join(home,'receipts'),checkRunId:'check_guest_wall_fixture',invocationId:'4'.repeat(32)};
  const launch=[],events=[];
  let now=0,armedAt=null,closedAt=null,closed=false,spawns=0;
  const enqueue=(at,fn)=>events.push({at,fn});
  let child;
  const frame=record=>child.stdout.write(JSON.stringify(record)+'\n');
  const finish=(result,started)=>{
    if(closed)return;
    closed=true;closedAt=now;
    if(started&&proveStop)writeHostStop({...identity,verified:true,remaining_pids:[]});
    if(!started)frame({event:'result',result:{error:'fixture_guest_start_timeout',exit:{code:125}}});
    // Even this positive summary must not pass as authority without a durable
    // matching check -> invocation -> empty stop record.
    frame({event:'stopped',stop:{result,invocation_id:identity.invocationId,verified:true,remaining_pids:[]}});
    child.emit('close',125,null);
  };
  const arm=()=>{
    assert.equal(armedAt,null,'guest wall is armed only once');
    armedAt=now;
    enqueue(now+budgets.wall_ms,()=>finish('timeout',true));
  };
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
        enqueue(STARTUP_LIMIT_MS,()=>{if(armedAt===null)finish('fixture_startup_timeout',false);});
        if(guestStart) enqueue(GUEST_START_MS,()=>{
          writeHostStart(identity);
          frame({event:'pid',pid:1234});
          frame({event:'started',phase:'check'});
          enqueue(now+OUTPUT_DELAY_MS,()=>{
            const output=silent?'':'OUT_MARKER\nERR_MARKER\n';
            frame({event:'partial',phase:'check',output:Buffer.from(output).toString('base64'),
              usage:{cpu_ms:silent?0:7,output_bytes:Buffer.byteLength(output)}});
            if(!silent)frame({event:'output_started',phase:'check'});
          });
        });
        while(!closed&&events.length) {
          events.sort((a,b)=>a.at-b.at);
          const event=events.shift();now=event.at;event.fn();
        }
        assert.equal(closed,true,'fixture must end at its separate startup or guest-wall deadline');
      } catch(error) {child.emit('error',error);}
    });
    return child;
  };
  syncBuiltinESMExports();
  try {
    const result=await runHostBudget({dir,budgets,enabled:true,...identity,
      onStarted:({phase})=>{launch.push(phase);if(silent)arm();},
      onOutputStarted:silent?undefined:arm,
      phases:[{name:'check',argv:['/runtime/node','-e','void 0']}]});
    assert.equal(spawns,1);
    return {result,launch,armedAt,closedAt};
  } finally {
    childProcess.spawn=saved;syncBuiltinESMExports();
    rmSync(home,{recursive:true,force:true});
  }
}
