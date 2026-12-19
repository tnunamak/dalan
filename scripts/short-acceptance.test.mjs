import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {CLAIM_LATENCY_LIMIT_MS,checkJourney,formatAcceptance,runToyWorker,runVariants} from './short-acceptance.mjs';

const stamp='2026-01-01T00:00:00.000Z';
const trace={requestId:'fixture_job',receipt:'report_fixture',submittedAt:stamp,claimedAt:stamp,finishedAt:stamp,
  wakeAt:stamp,submitToClaimMs:25,patchSha256:'a'.repeat(64),testExit:0,wakeCount:1};
test('the acceptance oracle rejects substituted IDs, failure, lateness and a missing or duplicate mock wake',()=>{
  const view={request_id:trace.requestId,status:'finished',report:{receipt_id:trace.receipt,result:'tested patch'}};
  assert.doesNotThrow(()=>checkJourney(trace,view,'tested patch'));
  for(const bad of [{receipt:'other'},{submitToClaimMs:180_000},{wakeCount:0},{wakeCount:2},{testExit:1},{patchSha256:null},{wakeAt:null}])
    assert.throws(()=>checkJourney({...trace,...bad},view,'tested patch'));
  assert.throws(()=>checkJourney(trace,view,'different bytes'));
});
test('the synthetic worker tests actual patch bytes and the red control really fails',async t=>{
  const home=await mkdtemp(join(tmpdir(),'dalan-acceptance-worker-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const red=await runToyWorker(home,{red:true});
  assert.equal(red.exitCode,1);
  assert.match(red.stdout,/# fail 1/);
  const green=await runToyWorker(home);
  assert.equal(green.exitCode,0);
  assert.match(green.stdout,/# pass 1/);
  assert.notEqual(green.sha256,red.sha256);
  assert.match(green.patch,/^\+.*"hello"/m);
});
test('one failure is not hidden by later successes and table cells do not add rows',async()=>{
  const result=await runVariants([
    ['bad',async mark=>{mark({requestId:'fixture_bad'});throw new Error('one\ntwo | extra');}],
    ['good',async mark=>mark({requestId:'fixture_good'})]
  ]);
  assert.equal(result.ok,false);
  assert.deepEqual(result.rows.map(r=>r.state),['FAIL','PASS']);
  const table=formatAcceptance(result);
  assert.match(table,/bad .*one two \\\| extra/);
  assert.match(table,/mock wake, not a provider turn/);
  assert.equal(table.split('\n').filter(line=>line.startsWith('|')).length,4);
});

test('the CI step timeout leaves room past the claim-latency failure threshold',async()=>{
  const workflow=await readFile(new URL('../.github/workflows/test.yml',import.meta.url),'utf8');
  const step=workflow.match(/- name: Short disposable requester acceptance\n(?:\s+#[^\n]*\n)*\s+timeout-minutes: (\d+)/);
  assert.ok(step,'acceptance step timeout not found in test.yml');
  // The step first runs this test file, then the harness: bridge startup, the
  // other variants, wake wait and teardown all sit outside the claim window,
  // so the step must outlast the threshold by a startup/teardown margin or a
  // slow claim is killed with no acceptance table instead of a FAIL row.
  assert.ok(Number(step[1])*60_000>=CLAIM_LATENCY_LIMIT_MS+120_000,
    `timeout-minutes:${step[1]} does not clear the ${CLAIM_LATENCY_LIMIT_MS} ms claim threshold plus startup/teardown`);
});
