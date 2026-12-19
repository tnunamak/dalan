import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { createTaskRoute } from '../src/mcp-tasks.mjs';
import { defaultPath, ownerReceiptFile } from '../src/paths.mjs';

test('inbox and native follower recover the original terminal report after Store and route restart',async t=>{
  const home=mkdtempSync(join(tmpdir(),'readback-local-'));
  const oldHome=process.env.DALAN_HOME;
  process.env.DALAN_HOME=home;
  const file=join(home,'store.db'), now=1_800_000_000_000, owner='inert owner fixture';
  const open=()=>new Store(file,{now:()=>now});
  let store=open(), nativeSubmits=0;
  t.after(()=>{store.db.close();if(oldHome===undefined)delete process.env.DALAN_HOME;else process.env.DALAN_HOME=oldHome;rmSync(home,{recursive:true,force:true});});
  const native='req_restart_native', inbox='req_restart_inbox';
  const assignment=id=>({request_id:id,schema_version:1,brief:'Fixture readback',inputs:[],execution_scope:'read-only',expected_output:'inert report'});
  const admit=(id,ret)=>{
    const a=assignment(id);
    return store.submit(a,{mode:'none'},null,owner,false,null,'normal',null,a,null,'dot','worker','worker',null,null,null,
      null,null,null,null,null,null,null,undefined,undefined,false,undefined,null,'owner-digest','Read the fixture.',null,ret);
  };
  const authorized=id=>{store.owner(id,owner);return store.get(id);};
  const route=()=>{
    return createTaskRoute({submit:({assignment:a})=>{
      nativeSubmits++;
      const result=admit(a.request_id,{mode:'native_followed',route:'mcp-tasks'});
      const dir=defaultPath(home,'.local/share/dot-bridge/receipts');
      mkdirSync(dir,{recursive:true,mode:0o700});
      writeFileSync(ownerReceiptFile(dir,a.request_id),JSON.stringify({request_id:a.request_id,token:owner}),{mode:0o600});
      return {value:{...result,duplicate:false}};
    },readJob:async id=>({value:authorized(id)}),readQuestions:async()=>({questions:[]}),
    asResult:({value})=>({structuredContent:value})});
  };
  admit(inbox);
  const handle=await route().delegate({assignment:assignment(native)});
  // The fair service order grants one worker's jobs oldest first; the inbox job was submitted before the native one.
  for(const id of [inbox,native]) {
    const claim=store.claim(id,'fixture',id,20,null,'dot','acq-'+id,10_000);
    store.finish(id,claim.claim_id,'completed','A stable receipt','Original inert result',id,null,'dot');
  }
  const original=Object.fromEntries([native,inbox].map(id=>[id,authorized(id).report]));
  const taskId=handle.task?.taskId??handle.taskId;
  assert.ok(taskId,JSON.stringify(handle));
  // First completed reply was not saved by the reader. A fresh bridge and requester route use the old handle/capability.
  await route().request('tasks/get',{taskId});
  store.db.close();store=open();
  const recovered=await route().request('tasks/get',{taskId});
  assert.equal(recovered.result.structuredContent.report.receipt_id,original[native].receipt_id);
  assert.equal(recovered.result.structuredContent.report.result,original[native].result);
  assert.deepEqual(authorized(inbox).report,original[inbox]);
  assert.throws(()=>store.owner(inbox,'unrelated fixture'));
  assert.equal(store.returnRecordFields(native).return_record.mode,'native_followed');
  assert.equal(store.returnRecordFields(inbox).return_record.mode,'inbox_only');
  assert.equal(nativeSubmits,1);
  assert.equal(store.db.prepare("SELECT count(*) n FROM w2_effects WHERE request_id IN (?,?)").get(native,inbox).n,0);
});
