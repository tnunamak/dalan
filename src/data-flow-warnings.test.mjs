import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import {join} from 'node:path';
import {destinationDisclosure,destinationSubmissionWarnings,loadWorkers,parseWorkers,workerDestinationWarnings,DESTINATION_DATA_CATEGORIES} from './workers.mjs';
import {formatStatusSummary} from './status-summary.mjs';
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

test('legacy workers warn without acquiring a new destination approval',()=>{
  const p=parseWorkers({workers:{dot:{connections:[{issuer:'inert',subject:'fixture',client_id:'fixture'}]}},default_execution:'none'});
  assert.equal(destinationDisclosure(p,'dot','none',job),null);
  assert.match(destinationSubmissionWarnings(null)[0],/no destination declaration/i);
  assert.deepEqual(workerDestinationWarnings(p),{dot:destinationSubmissionWarnings(null)});
  assert.match(formatStatusSummary({worker_data_flow_warnings:workerDestinationWarnings(p)},{home:'fixture'}),/Worker dot data flow: No destination declaration/);
});

test('recognized vocabulary preserves documented aliases and existing revisions',()=>{
  const configured={operator:'op',provider:'p',retention:'30d',training:'no',terms:null};
  assert.equal(DESTINATION_DATA_CATEGORIES.assignments,'assignment');
  assert.equal(DESTINATION_DATA_CATEGORIES.results,'result');
  const plural=destinationDisclosure(profile({...configured,data_categories:['assignments','results','repository']}),'dot','none',job);
  assert.deepEqual(plural.data_flow_warnings,[]);
  assert.deepEqual(plural.declaration.data_categories,['assignments','repository','results']);
  const singular=destinationDisclosure(profile({...configured,data_categories:['assignment','result','repository']}),'dot','none',job);
  assert.notEqual(plural.revision,singular.revision,'changing declared spelling still changes existing identity');
});

test('legacy bounded labels load from disk but are not coverage or a source of warning text',t=>{
  const dir=fs.mkdtempSync(join(os.tmpdir(),'data-flow-labels-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'workers.json'), label='fixture-private-label';
  fs.writeFileSync(file,JSON.stringify({workers:{dot:{
    connections:[{issuer:'inert',subject:'dot_subject',client_id:'fixture'}],
    destination:{operator:'op',provider:'p',retention:'30d',training:'no',data_categories:['assignments',label,'constructor',label]},
  }},default_execution:'none'}),{mode:0o600});
  const loaded=loadWorkers(file);
  const disclosure=destinationDisclosure(loaded,'dot','none',job);
  assert.deepEqual(disclosure.declaration.data_categories,['assignments','constructor',label]);
  assert.equal(disclosure.policy.allowed,false,'a declaration does not grant repository access');
  const warnings=destinationSubmissionWarnings(disclosure), status=workerDestinationWarnings(loaded);
  assert.ok(warnings.includes('data category not declared for this worker: repository'));
  assert.ok(!warnings.includes('data category not declared for this worker: assignment'));
  assert.equal(status.dot.length,1,'multiple labels produce a single owner warning');
  assert.match(status.dot[0],/^unknown_destination_data_category: .+/);
  assert.ok(warnings.includes(status.dot[0]));
  assert.ok(!JSON.stringify({warnings,status}).includes(label),'warning text does not echo the declaration');
  assert.match(formatStatusSummary({worker_data_flow_warnings:status},{home:'fixture'}),/Worker dot data flow: unknown_destination_data_category:/);
  const noRepo=destinationDisclosure(loaded,'dot','none',{inputs:[]});
  assert.equal(noRepo.revision,disclosure.revision,'job warnings do not change destination identity');
  for(const invalid of [[42],[' '],['x'.repeat(257)],Array.from({length:33},()=>label)]) {
    assert.throws(()=>profile({data_categories:invalid}),/at most 32 nonempty strings/);
  }
});
