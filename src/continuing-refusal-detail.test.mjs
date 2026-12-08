import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolveContinuingWorker} from './workers.mjs';

const hint='Check that a worker can connect and run this request at an approved destination.';
const refusal = detail => error => {
  assert.equal(error.continuing_selection_code,'no_eligible_worker');
  assert.equal(error.continuing_selection_detail,detail);
  return true;
};

test('unavailable candidates add one anonymous hint to the existing refusal',()=>{
  assert.throws(()=>resolveContinuingWorker({unavailableCandidate:true}),refusal(hint));
  assert.throws(()=>resolveContinuingWorker({pin:'fixture-target',unavailableCandidate:true}),refusal(hint));
  assert.throws(()=>resolveContinuingWorker({unavailableCandidate:true,refusals:new Map([['visible','ordinary refusal']])}),
    refusal('visible: ordinary refusal; '+hint));
});

test('the hint neither approves a worker nor replaces the existing selection and refusal rules',()=>{
  assert.throws(()=>resolveContinuingWorker({}),refusal(undefined));
  assert.throws(()=>resolveContinuingWorker({pin:'fixture-target',unavailableCandidate:true,refusals:new Map([['fixture-target','existing reason']])}),
    refusal('existing reason'));
  assert.equal(resolveContinuingWorker({unavailableCandidate:true,candidates:[{worker:'eligible',free_lanes:1}]}),'eligible');
  assert.equal(resolveContinuingWorker({unavailableCandidate:true,boundTarget:'existing'}),'existing');
  assert.throws(()=>resolveContinuingWorker({autoAllowed:false,unavailableCandidate:true}),error=>
    error.continuing_selection_code==='worker_pin_required'&&error.continuing_selection_detail===undefined);
});
