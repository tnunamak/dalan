import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

test('missing prepared pin never erases durable owner recovery or exposes runnable checks',async()=>{
  const home=await mkdtemp(join(tmpdir(),'owner-pin-'));
  const old=process.env.DALAN_WORKSPACE_ROOT;
  process.env.DALAN_WORKSPACE_ROOT=join(home,'workspace');
  let store;
  try {
    const {Store}=await import('./store.mjs');
    const {Workspace}=await import('./workspace.mjs');
    store=new Store(join(home,'bridge.db'));
    const ws=new Workspace(store,false,{requirePreparedMirror:true});
    const request_id='fixture_owner_missing_pin_1206', owner='synthetic-exact-owner', worker='dot';
    const assignment={request_id,schema_version:1,brief:'Inspect the inert pinned target.',
      expected_output:'Report',execution_scope:'implementation',scope_paths:['.'],
      inputs:[{github_repo:'fixture-owner/absent-checkout',base_sha:'a'.repeat(40)}]};
    store.submit(assignment,{mode:'none'},'',owner,false,null,'normal',null,assignment,null,worker,'host');
    assert.throws(()=>store.owner(request_id,'foreign-fixture-owner'),{owner_access_unavailable:true});
    assert.throws(()=>ws.availableChecksFor(assignment,worker),/pinned_source_unavailable/,
      'strict source/check paths still refuse');
    const grant=store.claim(request_id,'fixture worker');
    assert.ok(grant?.claim_id);
    const finish=store.finish(request_id,grant.claim_id,'completed','Exact synthetic receipt','Exact synthetic result.');
    store.owner(request_id,owner);
    const ownerRow=store.get(request_id);
    const projection={...ownerRow,...ws.availableChecksResponse(ownerRow.assignment,null,'host',worker)};
    assert.equal(projection.request_id,request_id);
    assert.equal(projection.status,'finished');
    assert.equal(projection.report.receipt_id,finish.receipt_id);
    assert.equal(projection.report.result,'Exact synthetic result.');
    assert.deepEqual(projection.available_checks,[]);
    assert.deepEqual(projection.available_check_runnable,{});
    assert.equal(projection.host_execution_available,false);
    assert.equal(projection.host_execution_unavailable_reason,'pinned_source_unavailable');
    assert.deepEqual(store.sealedUploads(request_id),[]);
    assert.throws(()=>store.owner(request_id,'foreign-fixture-owner'),{owner_access_unavailable:true});
    const workerView=ws.availableChecksResponse(ownerRow.assignment,null,'worker',worker);
    assert.equal(workerView.available_checks_error,'pinned_source_unavailable');
    assert.deepEqual(workerView.available_checks,[]);
  } finally {
    store?.db.close();
    if(old===undefined)delete process.env.DALAN_WORKSPACE_ROOT;else process.env.DALAN_WORKSPACE_ROOT=old;
    await rm(home,{recursive:true,force:true});
  }
});
