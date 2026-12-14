#!/usr/bin/env node
// CS-04 (v3 Continuing subagents amendment): a second worker run resumes still-open work from a named
// checkpoint with no native conversation. Runs against a real bridge process through the worker tool surface.
import assert from 'node:assert/strict';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('dot-bridge.example.test');
import { DotBridgeAdapter } from './conformance/adapter-dot-bridge.mjs';
import { installedWorkerInstructions } from '../src/worker-release-instructions.mjs';
import { WORKER_INSTRUCTIONS } from '../src/worker-instructions.mjs';

// Both served instruction texts must name the tool a worker calls.
assert.match(installedWorkerInstructions,/\bcheckpoint\b/);
assert.match(installedWorkerInstructions,/recovery\.checkpoint/);
assert.match(WORKER_INSTRUCTIONS,/`checkpoint`/);
assert.match(WORKER_INSTRUCTIONS,/recovery\.checkpoint/);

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
  assert.match((await save('W1',first.claim_id,'step-1','A different summary.')).error??'',/work_checkpoint_key_conflict/);

  // Run A's lease lapses; the sweep re-queues the job.
  await adapter.control({op:'advance',to:10*60_000});
  await adapter.tick();
  assert.equal(adapter.q1('SELECT status FROM assignments WHERE request_id=?',id).status,'queued');

  const second=(await adapter.mcp('W1','claim',{request_id:id,claimant:'run-b'})).value;
  assert.ok(second?.claim_id&&second.claim_id!==first.claim_id,JSON.stringify(second));
  assert.ok(second.epoch>first.epoch);

  for(const view of [second.recovery,(await adapter.mcp('W1','get',{request_id:id})).value?.recovery]) {
    assert.equal(view?.kind,'open_work');
    assert.equal(view.checkpoint.summary,'Read the inputs; next compare them.');
    assert.equal(view.checkpoint.epoch,first.epoch);
    assert.equal(view.checkpoint.evidence,'worker_report_accepted');
    assert.equal(view.runtime_state,'not_resumed');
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
  assert.match(runA.guidance,/Save a checkpoint after each substantive step and before your run ends; the next claim of this job receives the latest one as recovery\.checkpoint\./);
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
  console.log('checkpoint-second-run-test passed');
} finally { await adapter.close(); }
