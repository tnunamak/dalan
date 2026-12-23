import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('same configured check describes immutable mode separately from host readiness',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'host-mode-evidence-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  process.env.HOME=home;
  // View-only fixture: enable the temporary policy but never call run_check or start any service.
  process.env.DALAN_HOST_CHECKS='1';
  process.env.DALAN_TEST_HIDE_BWRAP='1';
  const config=path.join(home,'.config','dot-bridge'),dir=path.join(home,'repo');
  fs.mkdirSync(config,{recursive:true});fs.mkdirSync(dir);
  const name='example-owner/mode-fixture';
  const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data),{mode:0o600});
  write(path.join(config,'host-check-allowlist.json'),{version:1,checks:[{repo:name,check_id:'named'},{repo:name,check_id:'default'}]});
  write(path.join(config,'checks.json'),{[name]:{checks:{default:{argv:['node','scripts/default.mjs'],
    host_budget:{cpu_ms:1000,wall_ms:5000,memory_bytes:134217728,processes:16,disk_write_bytes:1048576,output_bytes:4096}}}}});
  const {Workspace,endedCheckAvailability}=await import('../src/workspace.mjs');
  const {hostCheckAuthorization}=await import('../src/host-execution-policy.mjs');
  const {formatGetSummary}=await import('../src/get-summary.mjs');
  const assignment={execution_scope:'implementation',inputs:[{github_repo:name}],scope_paths:['.'],checks:['node scripts/named-fixture.mjs']};
  assert.equal(hostCheckAuthorization(name,'named/1',null,assignment).refusal,undefined);
  const ws={dependenciesUnsupported:()=>null,checkDetails:()=>({})};
  const read=mode=>Workspace.prototype.availableChecksResponse.call(ws,assignment,dir,mode);
  const none=read('none');
  assert.equal(none.host_check_availability.execution,'none');
  assert.equal(none.host_check_availability.cause,'job_execution_mode');
  assert.deepEqual(none.available_check_runnable.default,{runnable:false,reason:'host_execution_unavailable'});
  assert.match(none.host_check_availability.worker_action,/workspace_result patch/);
  assert.match(formatGetSummary({...none,status:'finished'},{id:'req_fixture',cli:'dalan'}),/not requested \(execution=none\)/);
  assert.deepEqual(endedCheckAvailability('none'),none.host_check_availability,'the advice for a job without host checks stays after it ended');
  assert.deepEqual(endedCheckAvailability('host'),{execution:'host',cause:'job_ended'});
  const host=read('host');
  assert.equal(host.host_check_availability.execution,'host');
  assert.notEqual(host.host_check_availability.cause,'job_execution_mode');
  assert.equal(host.host_execution_available,false);
  assert.match(host.host_execution_unavailable_reason,/bwrap|resource|executor/i);
  assert.equal(host.available_check_runnable['named/1'].runnable,false);
});
