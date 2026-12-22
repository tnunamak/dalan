#!/usr/bin/env node
// CS-04 (v3 Continuing subagents amendment): a second worker run resumes still-open work from a named
// checkpoint with no native conversation. Runs against a real bridge process through the worker tool surface.
import assert from 'node:assert/strict';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('dot-bridge.example.test');
import { DotBridgeAdapter } from './conformance/adapter-dot-bridge.mjs';
import { installedWorkerInstructions } from '../src/worker-release-instructions.mjs';
import { WORKER_INSTRUCTIONS } from '../src/worker-instructions.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { LEGACY_PROFILE } from '../src/workers.mjs';

// Both served instruction texts must name the tool a worker calls.
assert.match(installedWorkerInstructions,/\bcheckpoint\b/);
assert.match(installedWorkerInstructions,/recovery\.checkpoint/);
assert.match(WORKER_INSTRUCTIONS,/^- Checkpoint in one line right after you read this brief\./m);
assert.match(WORKER_INSTRUCTIONS,/`checkpoint`/);
assert.match(WORKER_INSTRUCTIONS,/recovery\.checkpoint/);

// Wrong connection. The direct checkpoint tool makes exactly this Store call (server.mjs case 'checkpoint'). The
// bridge-process adapter below has no built-in connection, so the call is made here on a claim granted to one connection.
{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'checkpoint-connection-'));
  const granted='fixture granting connection',other='fixture other connection',subject='fixture subject';
  const store=new Store(path.join(dir,'bridge.db'),{connectionIsLive:id=>id===granted||id===other,destinationProfile:()=>LEGACY_PROFILE});
  try {
    const work='fixture_checkpoint_connection';
    store.submit({schema_version:1,request_id:work,brief:'Fixture work',inputs:[],expected_output:'One result',execution_scope:'read-only'},{mode:'none'},null,'fixture owner');
    const grant=store.claim(work,'fixture run',subject,8,null,'dot',null,store.limits.leaseMs,null,granted);
    const note='CHECKPOINT v1: '+JSON.stringify({key:'part-1',summary:'Part one is done.',artifact_ids:[]});
    const direct=connection=>store.progress(work,grant.claim_id,note,subject,false,'dot',null,undefined,connection);
    assert.throws(()=>direct(other),/connection_not_live/,'a checkpoint from another connection is refused');
    assert.throws(()=>direct(null),/connection_not_live/,'a checkpoint with no connection is refused');
    assert.equal(store.db.prepare('SELECT count(*) n FROM work_checkpoints').get().n,0);
    assert.equal(direct(granted).recorded,true,'the granting connection may checkpoint');
  } finally { store.db.close();fs.rmSync(dir,{recursive:true,force:true}); }
}

const adapter=new DotBridgeAdapter();
try {
  await adapter.init();await adapter.reset();
  // The default (stable) catalog is the one real workers use.
  await adapter.killServer();await adapter.startServer({DOT_BRIDGE_CATALOG_PROFILE:'stable'});
  const id=adapter.requestId('checkpoint_second_run');
  const submitted=await adapter.admin('POST','/submit',{assignment:{schema_version:1,request_id:id,brief:'Continue across runs',inputs:[],expected_output:'one answer',execution_scope:'read-only'},delivery:'none',owner_token:adapter.ownerToken('checkpoint_second_run')});
  assert.ok(submitted.value,JSON.stringify(submitted));

  const listed=(await adapter.mcp('W1','list_tools',{})).value.tools;
  const tool=listed.find(item=>item.name==='checkpoint');
  assert.ok(tool,'the registry offers checkpoint to the worker');
  assert.equal(tool.class,'write');
  const save=(subject,claim_id,key,summary,extra={})=>adapter.mcp(subject,'call_tool_write',{
    tool:'checkpoint',schema_hash:tool.schema_hash,idempotency_key:`${key}-${summary.length}-${claim_id}`,
    arguments:{request_id:id,claim_id,key,summary,...extra}});

  const first=(await adapter.mcp('W1','claim',{request_id:id,claimant:'run-a'})).value;
  assert.ok(first?.claim_id,JSON.stringify(first));
  assert.equal(first.recovery,undefined,'a first run has nothing to recover');
  const saved=await save('W1',first.claim_id,'step-1','Read the inputs; next compare them.');
  assert.ok(saved.value,JSON.stringify(saved));
  assert.equal(adapter.q1('SELECT count(*) n FROM work_checkpoints WHERE request_id=?',id).n,1);
  assert.match((await save('W1',first.claim_id,'step-1','A different summary.')).error??'',/work_checkpoint_key_conflict|tool_unavailable: tool unavailable/);
  assert.equal(adapter.q1('SELECT summary FROM work_checkpoints WHERE request_id=?',id).summary,'Read the inputs; next compare them.','a conflicting key never overwrites the saved checkpoint');

  // Run A's lease lapses; the sweep re-queues the job.
  await adapter.control({op:'advance',to:10*60_000});
  await adapter.tick();
  assert.equal(adapter.q1('SELECT status FROM assignments WHERE request_id=?',id).status,'queued');

  const second=(await adapter.mcp('W1','claim',{request_id:id,claimant:'run-b'})).value;
  assert.ok(second?.claim_id&&second.claim_id!==first.claim_id,JSON.stringify(second));
  assert.ok(second.epoch>first.epoch);

  // After a rotation a request ID alone does not name the holder, so get is status-only; the claim reply carries the recovery.
  assert.equal((await adapter.mcp('W1','get',{request_id:id})).value?.recovery,undefined);
  for(const view of [second.recovery]) {
    assert.equal(view?.kind,'open_work');
    assert.equal(view.checkpoint.summary,'Read the inputs; next compare them.');
    assert.equal(view.checkpoint.epoch,first.epoch);
    assert.equal(view.checkpoint.evidence,'worker_report_accepted');
    assert.equal(view.runtime_state,'not_resumed');
    assert.equal(view.continuity,'checkpoint_replay','a second epoch handed a checkpoint is a replay, never native_resume');
    assert.equal(view.context_availability,'checkpoint_only_no_runtime_state');
    assert.deepEqual(view.missing_context,['native_conversation','tool_state','unsaved_progress']);
  }

  // Another worker does not receive the holder's checkpoint.
  assert.equal((await adapter.mcp('W2','get',{request_id:id})).value?.recovery?.checkpoint??null,null);

  // The earlier run's grant can no longer write.
  const stale=await save('W1',first.claim_id,'step-2','Late write from run A.');
  assert.ok(stale.error,'a checkpoint with the old grant is refused');
  assert.equal(adapter.q1('SELECT count(*) n FROM work_checkpoints WHERE request_id=?',id).n,1);
  // Run B continues under its own epoch.
  assert.ok((await save('W1',second.claim_id,'step-2','Compared; ready to report.')).value);
  assert.equal(adapter.q1('SELECT max(epoch) e FROM work_checkpoints WHERE request_id=?',id).e,second.epoch);

  // The direct tool (v3:392): the same checkpoint is offered in tools/list, and the claim guidance and release text
  // say to save one before a run ends. A run that saves one and then releases mid-way hands it to the next claim.
  const listing=await fetch(`http://127.0.0.1:${adapter.port}/${adapter.secret}/mcp`,{method:'POST',
    headers:{'content-type':'application/json',authorization:`Bearer ${adapter.token('W1')}`},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}),signal:AbortSignal.timeout(5000)});
  const direct=(await listing.json()).result.tools;
  assert.ok(direct.some(item=>item.name==='checkpoint'),'checkpoint is in the direct worker tool list');
  assert.match(direct.find(item=>item.name==='release').description,/Save a checkpoint first: the next claim of this job receives it as recovery\.checkpoint/);
  const releasedId=adapter.requestId('checkpoint_released_run');
  assert.ok((await adapter.admin('POST','/submit',{assignment:{schema_version:1,request_id:releasedId,brief:'Continue after a release',inputs:[],expected_output:'one answer',execution_scope:'read-only'},delivery:'none',owner_token:adapter.ownerToken('checkpoint_released_run')})).value);
  const runA=(await adapter.mcp('W1','claim',{request_id:releasedId,claimant:'run-a'})).value;
  assert.ok(runA?.claim_id,JSON.stringify(runA));
  assert.match(runA.guidance,/Checkpoint in one line right after you read this brief\. Save a checkpoint after each substantive step and before your run ends; the next claim of this job receives the latest one as recovery\.checkpoint\./);
  const direct1=await adapter.mcp('W1','checkpoint',{request_id:releasedId,claim_id:runA.claim_id,key:'half-way',summary:'Drafted sections 1-2; next write section 3.'});
  assert.equal(direct1.value?.recorded,true,JSON.stringify(direct1));
  assert.equal(direct1.value.checkpoint.epoch,runA.epoch);
  // The run's own time cap ends it mid-way: it releases without a result.
  const gaveBack=await adapter.mcp('W1','release',{request_id:releasedId,claim_id:runA.claim_id,epoch:runA.epoch,note:'Run ending at its cap.'});
  assert.equal(gaveBack.value?.released,true,JSON.stringify(gaveBack));
  const runB=(await adapter.mcp('W1','claim',{request_id:releasedId,claimant:'run-b'})).value;
  assert.ok(runB?.claim_id&&runB.claim_id!==runA.claim_id&&runB.epoch>runA.epoch,JSON.stringify(runB));
  assert.equal(runB.recovery?.checkpoint?.summary,'Drafted sections 1-2; next write section 3.');
  assert.equal(runB.recovery.checkpoint.epoch,runA.epoch);
  assert.equal(runB.recovery.claim_epoch,runB.epoch,'the recovery view belongs to the new grant');
  assert.equal(runB.recovery.runtime_state,'not_resumed');
  // No epoch-1 authority survives the release: run A can neither checkpoint, report progress nor finish.
  assert.ok((await adapter.mcp('W1','checkpoint',{request_id:releasedId,claim_id:runA.claim_id,key:'late',summary:'Late write from run A.'})).error);
  assert.ok((await adapter.mcp('W1','progress',{request_id:releasedId,claim_id:runA.claim_id,note:'late note'})).error);
  assert.ok((await adapter.mcp('W1','finish',{request_id:releasedId,claim_id:runA.claim_id,outcome:'completed',summary:'late',result:'late'})).error);
  assert.equal(adapter.q1('SELECT count(*) n FROM work_checkpoints WHERE request_id=?',releasedId).n,1);
  assert.ok((await adapter.mcp('W1','finish',{request_id:releasedId,claim_id:runB.claim_id,outcome:'completed',summary:'done',result:'done'})).value);

  // Direct-path refusals: the direct tool reaches the same checks as the registry route, and a refused call saves nothing.
  const refusedId=adapter.requestId('checkpoint_direct_refusals');
  assert.ok((await adapter.admin('POST','/submit',{assignment:{schema_version:1,request_id:refusedId,brief:'Refusal cases',inputs:[],expected_output:'one answer',execution_scope:'read-only'},delivery:'none',owner_token:adapter.ownerToken('checkpoint_direct_refusals')})).value);
  const runN=(await adapter.mcp('W1','claim',{request_id:refusedId,claimant:'run-n'})).value;
  assert.ok(runN?.claim_id,JSON.stringify(runN));
  const refused=async(subject,args,pattern,why)=>{
    const reply=await adapter.mcp(subject,'checkpoint',{request_id:refusedId,claim_id:runN.claim_id,key:'refused',summary:'Part one is done.',...args});
    assert.match(reply.error??'',pattern,`${why}: ${JSON.stringify(reply)}`);
  };
  await refused('W1',{summary:'Signed in with password=Tr0ub4dor-fixture-77'},/work_checkpoint_withheld/,'a summary with a credential');
  await refused('W1',{summary:'x'.repeat(2049)},/invalid_work_checkpoint|summary/,'a summary over 2048 bytes');
  await refused('W1',{artifact_ids:['art_fixture_not_this_claims']},/artifact_not_bound/,'an artifact this claim did not seal');
  await refused('W2',{},/claim|assignment not found/,'another worker using this claim');
  assert.equal(adapter.q1('SELECT count(*) n FROM work_checkpoints WHERE request_id=?',refusedId).n,0);
  // The holder's get repeats the advice, since a worker may read only get before its run ends.
  const holderGet=await adapter.mcp('W1','get',{request_id:refusedId});
  assert.match(holderGet.value?.guidance??'',/Save a checkpoint after each substantive step/,JSON.stringify(holderGet).slice(0,3000));
  assert.ok((await adapter.mcp('W1','finish',{request_id:refusedId,claim_id:runN.claim_id,outcome:'completed',summary:'done',result:'done'})).value);

  // Profiles without release offer no direct checkpoint and give no advice to call one.
  for(const profile of ['legacy-v46','protocol-v0']) {
    await adapter.killServer();await adapter.startServer({DOT_BRIDGE_CATALOG_PROFILE:profile});
    const listed=await fetch(`http://127.0.0.1:${adapter.port}/${adapter.secret}/mcp`,{method:'POST',
      headers:{'content-type':'application/json',authorization:`Bearer ${adapter.token('W1')}`},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}),signal:AbortSignal.timeout(5000)});
    const names=(await listed.json()).result.tools.map(item=>item.name);
    assert.ok(!names.includes('checkpoint')&&!names.includes('release'),`${profile}: ${names}`);
    const jobId=adapter.requestId(`checkpoint_${profile}`);
    assert.ok((await adapter.admin('POST','/submit',{assignment:{schema_version:1,request_id:jobId,brief:'No direct checkpoint',inputs:[],expected_output:'one answer',execution_scope:'read-only'},delivery:'none',owner_token:adapter.ownerToken(`checkpoint_${profile}`)})).value);
    const grant=(await adapter.mcp('W1','claim',{request_id:jobId,claimant:'run-p'})).value;
    assert.ok(grant?.claim_id,`${profile}: ${JSON.stringify(grant)}`);
    assert.doesNotMatch(grant.guidance??'',/Save a checkpoint/,`${profile} claim guidance`);
    const call=await adapter.mcp('W1','checkpoint',{request_id:jobId,claim_id:grant.claim_id,key:'direct',summary:'Part one is done.'});
    assert.ok(call.error,`${profile}: a direct checkpoint call is refused`);
    assert.equal(adapter.q1('SELECT count(*) n FROM work_checkpoints WHERE request_id=?',jobId).n,0);
  }
  console.log('checkpoint-second-run-test passed');
} finally { await adapter.close(); }
