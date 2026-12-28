import test from 'node:test';
import assert from 'node:assert/strict';
import { expectedWait, withExpectedWait } from './acp-bridge.mjs';

const status = (queued_ahead, free_lanes) => ({
  median_job_minutes: 10,
  by_worker: { muse: {} },
  dispatch: { by_worker: { muse: { queued_ahead, free_lanes, state: 'ready' } } },
});

test('M-329: empty queue with a free lane estimates no wait, not one median job', () => {
  assert.equal(expectedWait(status(0, 1), 'muse').minutes_estimate, 0);
  assert.match(withExpectedWait('Queued.', status(0, 1), 'muse'), /Expected wait: 0 minutes\./);
});

test('M-329: only jobs ahead count toward the wait', () => {
  assert.equal(expectedWait(status(1, 1), 'muse').minutes_estimate, 10);
  assert.equal(expectedWait(status(1, 2), 'muse').minutes_estimate, 0);
  assert.equal(expectedWait(status(2, 2), 'muse').minutes_estimate, 10);
  assert.equal(expectedWait(status(3, 2), 'muse').minutes_estimate, 10);
});


test('ACP admission can wait for more than three progress replies without changing the request', async () => {
  const { readFileSync } = await import('node:fs');
  const { sendThroughDownload } = await import('./first-download.mjs');
  const code=readFileSync(new URL('../bin/dot-acp-agent.mjs',import.meta.url),'utf8');
  assert.match(code,/preview=await sendThroughDownload\(/);
  assert.match(code,/admitted=await sendThroughDownload\(/);
  assert.match(code,/waiting\(body.facade_submit_until,false\)/);
  const body={request_id:'fixture-same-id'}, seen=[], retries=[]; let now=0;
  const result=await sendThroughDownload(async()=>{seen.push(body);if(seen.length<6)throw Object.assign(Error('still running'),{repository_download:{bytes:seen.length,files_have:0,files_total:5}});return 'admitted';},
    {now:()=>now,pause:async ms=>{now+=ms;},onRetry:error=>retries.push(error)});
  assert.equal(result,'admitted');assert.equal(seen.length,6);assert.equal(retries.length,5);
  assert.ok(seen.every(x=>x===body));
});
