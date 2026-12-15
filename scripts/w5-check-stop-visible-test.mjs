import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';

// A worker that reads its job sees whether each earlier check verifiably stopped. An interrupted check
// writes no run record, so its stop proof lives only on the check row and must reach the worker from there.
const adapter=new DotBridgeAdapter();
before(async()=>{await adapter.init();await adapter.reset();});
after(()=>adapter.close());

const ok=reply=>{
  assert.equal(reply.error,undefined,JSON.stringify(reply));
  assert.ok(reply.value);
  return reply.value;
};
const host=(reason,verified=true)=>({host:{verified,reason,invocation_id:'3defa43428fc49528f797e1c89c13def',remaining_pids:[]}});
const ROWS=[
  ['check_interrupted','interrupted',1,host('durable_systemd_control_group_stopped')],
  ['check_completed','completed',1,host('systemd_control_group_stopped')],
  ['check_failed','failed',1,host('systemd_control_group_stopped')],
  ['check_cancelled','cancelled',0,host('service_stop_not_observed',false)],
  ['check_running','running',null,null],
];

test('a worker sees the stored stop proof of every check on its job, interrupted ones included',async()=>{
  const id=adapter.requestId('check-stop-visible'),token=adapter.ownerToken('ordinary');
  const assignment={schema_version:1,request_id:id,brief:'Check stop visibility fixture',inputs:[],
    execution_scope:'read-only',expected_output:'fixture result'};
  ok(await adapter.admin('POST','/submit',{assignment,delivery:'none',owner_token:token,consumer:'owner-digest'}));
  const mcp=async(name,args)=>ok(await adapter.mcp('W1',name,{request_id:id,...args}));
  const claim=await mcp('claim',{claimant:'the worker',acquisition_id:'first',lease_ms:60000});
  const db=new DatabaseSync(adapter.dbFile);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const insert=db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified,stop_evidence)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    ROWS.forEach(([checkRunId,status,verified,evidence],i)=>insert.run(checkRunId,id,claim.claim_id,'verify','0'.repeat(64),status,
      `2026-12-15T02:0${i}:00.000Z`,verified,evidence&&JSON.stringify(evidence)));
  } finally { db.close(); }
  const read=await mcp('get',{});
  const byId=new Map(read.checks.map(check=>[check.check_run_id,check]));
  for(const [checkRunId,status,verified,evidence] of ROWS) {
    const check=byId.get(checkRunId);
    assert.ok(check,`${checkRunId} listed`);
    assert.equal(check.status,status);
    assert.equal(check.stop_verified,verified===null?null:verified===1,`${checkRunId} stop_verified`);
    assert.deepEqual(check.stop_evidence,evidence,`${checkRunId} stop_evidence`);
  }
});
