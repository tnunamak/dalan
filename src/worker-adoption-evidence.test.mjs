import assert from 'node:assert/strict';
import {test} from 'node:test';
import {releaseAdoptionReport} from './worker-adoption-report.mjs';
const row=(kind,at,extra={})=>({kind,at,request_id:'ordinary',result_id:'stable-result',...extra});
const day='2026-12-06',edge=day+'T00:00:00.000Z', prior='2026-12-05T23:59:59.999Z', later='2026-12-06T01:00:00.000Z';
const fixture={day,now:Date.parse(later),jobs:[{request_id:'ordinary',caller_waiting:1,owner_bound:true}],events:[],claims:[]};
test('exact result reads and explicit use are separate UTC-day counts',()=>{
  const data=[row('exact_read',edge),row('exact_read',edge),row('exact_read',later,{result_id:'future'}),
    row('exact_read',prior,{result_id:'old'}),row('delivered',edge),row('explicit_use',edge,{result_id:'other'}),
    row('explicit_use',edge,{receipt_id:'receipt'}),row('explicit_use',edge,{receipt_id:'receipt'})];
  const report=releaseAdoptionReport({...fixture,resultEvidence:data});
  assert.equal(report.results.unique_exact_reads,1);
  assert.equal(report.results.unique_explicit_uses,1);
  assert.equal(report.workers.dot.claimed_slot_hours,0);
  assert.doesNotMatch(JSON.stringify(report),/stable-result|ordinary/);
});
test('missing evidence is different from a supplied empty observation set',()=>{
  assert.equal(releaseAdoptionReport(fixture).results,undefined);
  assert.equal(releaseAdoptionReport({...fixture,resultEvidence:[]}).results.unique_exact_reads,0);
});
