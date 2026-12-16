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

test('R-15: an unpinned offer never selects an unevidenced worker',()=>{
  // Evidenced (poll/push) beats unevidenced even when unevidenced has more free lanes.
  assert.equal(resolveContinuingWorker({candidates:[
    {worker:'silent',free_lanes:8,evidenced_mode:'unknown'},
    {worker:'polling',free_lanes:1,evidenced_mode:'poll'}]}),'polling');
  assert.equal(resolveContinuingWorker({candidates:[
    {worker:'manual-one',free_lanes:8,evidenced_mode:'manual'},
    {worker:'subscribed',free_lanes:1,evidenced_mode:'push'}]}),'subscribed');
});

test('R-15: with no evidenced worker the offer is still admitted to the best-ranked one (the submit reply warns)',()=>{
  // Audit ruling 12-15: a fresh install's worker has not pulled yet; refusing would block onboarding.
  assert.equal(resolveContinuingWorker({candidates:[
    {worker:'silent',free_lanes:8,evidenced_mode:'unknown'},
    {worker:'quiet',free_lanes:1,evidenced_mode:'manual'}]}),'silent');
});

test('R-15: a pinned offer to an unevidenced worker behaves as before',()=>{
  assert.equal(resolveContinuingWorker({pin:'silent',candidates:[
    {worker:'silent',free_lanes:8,evidenced_mode:'unknown'},
    {worker:'polling',free_lanes:1,evidenced_mode:'poll'}]}),'silent');
});

test('R-15: a candidate with no evidenced_mode field never beats an explicitly evidenced one',()=>{
  assert.equal(resolveContinuingWorker({candidates:[
    {worker:'unlabelled',free_lanes:8},
    {worker:'polling',free_lanes:1,evidenced_mode:'poll'}]}),'polling');
  assert.equal(resolveContinuingWorker({candidates:[
    {worker:'unlabelled',free_lanes:8},
    {worker:'subscribed',free_lanes:1,evidenced_mode:'push'}]}),'subscribed');
  // With no field anywhere, the caller already checked eligibility: ranking is unchanged.
  assert.equal(resolveContinuingWorker({candidates:[
    {worker:'unlabelled',free_lanes:8},
    {worker:'other',free_lanes:1}]}),'unlabelled');
});
