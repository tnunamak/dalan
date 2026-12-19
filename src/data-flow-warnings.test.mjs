import assert from 'node:assert/strict';
import {test} from 'node:test';
import {destinationDisclosure,parseWorkers} from './workers.mjs';
const profile=destination=>parseWorkers({workers:{dot:{connections:[{issuer:'inert',subject:'dot_subject',client_id:'fixture'}],destination}},default_execution:'none'});
const job={inputs:[{github_repo:'tnunamak/dalan'}]};
test('placement disclosure warns when declared data flow does not cover the job',()=>{
  const partial=destinationDisclosure(profile({operator:'op',provider:null,data_categories:['assignment'],retention:null,training:null,terms:null}),'dot','none',job);
  assert.ok(Array.isArray(partial.data_flow_warnings),'data_flow_warnings must be surfaced');
  assert.ok(partial.data_flow_warnings.some(w=>w.includes('repository')),'warns repository category not declared');
  assert.ok(partial.data_flow_warnings.some(w=>w.includes('retention')),'warns retention undeclared');
  assert.ok(partial.data_flow_warnings.some(w=>w.includes('training')),'warns training undeclared');
  assert.ok(partial.data_flow_warnings.some(w=>w.includes('provider')),'warns provider undeclared');
  const undeclared=destinationDisclosure(profile({operator:'op',provider:'p',data_categories:null,retention:'30d',training:'no',terms:null}),'dot','none',job);
  assert.ok(undeclared.data_flow_warnings.some(w=>w.includes('data_categories')));
  const full=destinationDisclosure(profile({operator:'op',provider:'p',data_categories:['assignment','repository'],retention:'30d',training:'no',terms:null}),'dot','none',job);
  assert.deepEqual(full.data_flow_warnings,[]);
  // Warnings are advisory: they must not change the approved revision.
  const again=destinationDisclosure(profile({operator:'op',provider:'p',data_categories:['assignment','repository'],retention:'30d',training:'no',terms:null}),'dot','none',{inputs:[]});
  assert.equal(full.revision,again.revision);
});
