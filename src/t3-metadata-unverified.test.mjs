import assert from 'node:assert/strict';
import {test} from 'node:test';
import {inspectMetadata} from './t3.mjs';

test('a full inspect timeout cannot turn a list summary into delivery authority',async()=>{
  const calls=[];
  for(const message of ['t3code timeout after 15000ms','T3 request failed: GET /api/orchestration/threads/fixture-parent']) {
    await assert.rejects(inspectMetadata('fixture-parent',async args=>{
      calls.push(args);
      throw new Error(message);
    }),error=>error.code==='t3_thread_metadata_unverified');
  }
  assert.deepEqual(calls,Array(2).fill(['threads','inspect','--thread','fixture-parent']));
});

test('a non-transport inspect failure is not relabelled as a retryable missing history',async()=>{
  await assert.rejects(inspectMetadata('fixture-parent',async()=>{ throw new Error('permission denied'); }),
    error=>error.code===undefined&&/permission denied/.test(error.message));
});
