#!/usr/bin/env node
// CS-04 (v3 Continuing subagents amendment): a second worker run resumes still-open work from a named
// checkpoint with no native conversation. Runs against a real bridge process through the worker tool surface.
import assert from 'node:assert/strict';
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
  console.log('checkpoint-second-run-test passed');
} finally { await adapter.close(); }
