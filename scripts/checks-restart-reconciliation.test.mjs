import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {hostChecksStep} from '../src/checks-enable.mjs';
import {unitName} from '../src/service.mjs';

test('the usual CI shard manifest selects this restart regression',()=>{
  const segments=JSON.parse(fs.readFileSync(new URL('./test-segments.json',import.meta.url),'utf8'));
  assert.ok(segments.includes('node --test scripts/checks-restart-reconciliation.test.mjs'));
});

test('explicit restart applies unchanged configured host checks and does not claim serving readiness',t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-checks-reconcile-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const unitDir=path.join(home,'units');fs.mkdirSync(unitDir);
  const name=unitName(home)+'.service';
  fs.writeFileSync(path.join(unitDir,name),'[Service]\n');
  const calls=[];
  const run=(cmd,args)=>{calls.push([cmd,...args]);return {status:0};};
  const opts={platform:'linux',home,unitDir,env:{PATH:''},prerequisites:()=>null,run};
  const configured=hostChecksStep(opts);
  assert.equal(configured.state,'enabled');assert.equal(calls.length,0);
  assert.equal(hostChecksStep(opts).wrote,null);
  const replay=hostChecksStep({...opts,restart:true});
  assert.deepEqual(calls,[['systemctl','--user','daemon-reload'],['systemctl','--user','restart',name]]);
  assert.equal(replay.wrote,null);
  assert.equal(replay.restarted,true);
  assert.equal(replay.serving_verified,false);
  const failed=hostChecksStep({...opts,restart:true,run:()=>({status:1})});
  assert.equal(failed.restarted,false);
  assert.equal(failed.restart,configured.restart);
});
