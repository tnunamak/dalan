#!/usr/bin/env node
// Qualification declarations must match fresh passing observations, not just evidence file names.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {CAPABILITY_NAMES,ADAPTER_CAPABILITY_NAMES,ADAPTER_QUALIFICATIONS} from '../src/execution.mjs';

const root=new URL('..',import.meta.url);
const ajv=new Ajv({allErrors:true});addFormats(ajv);
const validate=ajv.compile(JSON.parse(fs.readFileSync(new URL('contracts/adapter-qualification.schema.json',root),'utf8')));
const names=[...CAPABILITY_NAMES,...ADAPTER_CAPABILITY_NAMES].sort();
const liveBindingFields=['mode','release','scenario','issuer','original_work_id'];
function matchesLiveBinding(observed,expected) {
  return observed!==null&&typeof observed==='object'&&liveBindingFields.every(field=>
    typeof observed[field]==='string'&&observed[field].trim()&&observed[field]===expected[field]);
}
function gate(record,observations) {
  const live=record.qualification.evidence_level==='live_host';
  assert(validate(record),JSON.stringify(validate.errors));
  assert.deepEqual(record.capabilities.map(c=>c.name).sort(),names,'capability vocabulary must be exact and unique');
  for(const capability of record.capabilities) {
    if(capability.declared==='unknown') {
      assert.equal(capability.observed,'not_tested','unknown capabilities must not imply an observation');
      continue;
    }
    assert.equal(capability.observed,'passed',`${record.adapter_id}/${capability.name}: no passing observation`);
    if (live) {
      assert.equal(capability.live_binding.release,record.pins.worker_host_ref,
        'live observation must name the pinned worker release');
    }
    const measured=observations.find(o=>o.adapter===record.adapter_id&&o.name===capability.name&&
      (live ? matchesLiveBinding(o.live_binding,capability.live_binding) : o.live_binding===undefined));
    assert(measured,`${record.adapter_id}/${capability.name}: no passing observation`);
    assert.equal(measured.status,0,'probe suite must pass');
    assert.equal(measured.declared,capability.declared,'declaration differs from observation');
    assert(capability.evidence_refs?.includes(measured.script),'capability evidence must bind the probe');
    assert(record.qualification.run_refs.includes(measured.script),'qualification must bind the probe');
    if (record.adapter_id==='registry-questions-v1') {
      assert.match(measured.catalogFingerprint??'',/^[a-f0-9]{64}$/,'registry probe must report its catalog fingerprint');
      assert.equal(measured.catalogFingerprint,record.pins.catalog_fingerprint,'registry catalog differs from observed fingerprint');
    }
    assert.equal(record.qualification.state,'passed_for_declared_scope');
  }
  // No native session or activation is qualified by a protocol fixture.
  if (!live) {assert.equal(record.continuity,'unknown');assert.equal(record.activation,'unknown');}
}
const records=Object.keys(ADAPTER_QUALIFICATIONS).map(id=>{
  const record=JSON.parse(fs.readFileSync(new URL(`qualification/${id}.json`,root),'utf8'));
  assert.equal(record.adapter_id,id);
  const runtime=ADAPTER_QUALIFICATIONS[id].capabilities;
  assert(Object.keys(runtime).every(name=>names.includes(name)),'runtime vocabulary');
  for(const capability of record.capabilities) {
    const state=capability.declared==='yes'&&capability.observed==='passed'?'verified':capability.declared==='no'&&capability.observed==='passed'?'unsupported':'unknown';
    assert.equal(runtime[capability.name]??'unknown',state,'runtime declaration differs from committed qualification');
  }
  return record;
});
assert.deepEqual(fs.readdirSync(new URL('qualification/',root)).filter(f=>f.endsWith('.json')).sort(),records.map(r=>r.adapter_id+'.json').sort(),'every committed adapter must be registered');
const protocol=records.find(r=>r.adapter_id==='protocol-v0');
const observation={adapter:'protocol-v0',name:'identified_questions',declared:'yes',status:0,script:'scripts/question-lifecycle-http-e2e.mjs'};
gate(protocol,[observation]);
assert.throws(()=>gate(protocol,[]),/no passing observation/);
assert.throws(()=>gate(protocol,[{...observation,status:1}]),/probe suite must pass/);
assert.throws(()=>gate(protocol,[{...observation,declared:'no'}]),/declaration differs/);
assert.throws(()=>gate(protocol,[{...observation,adapter:'mcp'}]),/no passing observation/);
const live=structuredClone(protocol);
live.qualification.evidence_level='live_host';
const cap=live.capabilities.find(c=>c.name==='identified_questions');
assert.throws(()=>gate(live,[observation]),/live_binding/,'declaration cannot substitute for live evidence');
const binding={mode:'live-host-fixture-control',release:live.pins.worker_host_ref,scenario:'identified-questions',
  issuer:'fixture-bridge-observer',original_work_id:'work-bound-1'};
cap.live_binding=binding;
const witnessed={...observation,live_binding:binding};
gate(live,[witnessed]);
assert.throws(()=>gate(live,[observation]),/no passing observation/);
for (const field of liveBindingFields) {
  assert.throws(()=>gate(live,[{...witnessed,live_binding:{...binding,[field]:'another-'+field}}]),
    /no passing observation/,`wrong live ${field} cannot qualify the capability`);
}
const newRelease='fixture-release-after-pinned-worker';
assert.notEqual(newRelease,live.pins.worker_host_ref);
const inconsistentRelease=structuredClone(live);
inconsistentRelease.pins.worker_host_ref=newRelease;
assert.throws(()=>gate(inconsistentRelease,[witnessed]),/live observation must name the pinned worker release/,
  'an internally inconsistent release pin must fail before evidence lookup');

const consistentRelease=structuredClone(inconsistentRelease);
const consistentCap=consistentRelease.capabilities.find(c=>c.name==='identified_questions');
consistentCap.live_binding.release=newRelease;
const newReleaseWrongRoute={...witnessed,live_binding:{...consistentCap.live_binding,mode:'another-fixture-route'}};
assert.throws(()=>gate(consistentRelease,[witnessed,newReleaseWrongRoute]),/no passing observation/,
  'a consistent new release may not inherit old-release or different-route evidence');

assert.throws(()=>gate(protocol,[witnessed]),/no passing observation/,'local fixtures remain independent of live claims');

const polling=structuredClone(live);
const pollCap=polling.capabilities.find(c=>c.name==='identified_questions');
const pollBinding={...binding,mode:'polling'};
pollCap.live_binding=pollBinding;
const exactPoll={...observation,kind:'polling_receipt',live_binding:pollBinding,at:'2026-12-05T00:00:00Z'};
const newForeignActivation={...observation,kind:'activation_receipt',status:202,at:'2026-12-05T00:01:00Z',
  live_binding:{...pollBinding,mode:'activation',issuer:'other-requester',release:'other-release'}};
gate(polling,[newForeignActivation,exactPoll]);
assert.throws(()=>gate(polling,[newForeignActivation]),/no passing observation/,
  'newer HTTP acceptance for another route and requester cannot replace exact polling evidence');
assert.equal(polling.activation,'unknown');
assert.equal(polling.continuity,'unknown');
const localWithActivation={...protocol,activation:'host_event'};
assert.throws(()=>gate(localWithActivation,[observation,newForeignActivation]),undefined,
  'the local fixture plus an HTTP acceptance cannot claim activation');
const duplicate=structuredClone(protocol);duplicate.capabilities.push(duplicate.capabilities[0]);
assert.throws(()=>gate(duplicate,[observation]),/exact and unique/);
for(const change of [{observed:'failed'},{observed:'not_tested'},{evidence_refs:[]}]) {
  const changed=structuredClone(protocol);Object.assign(changed.capabilities.find(c=>c.name==='identified_questions'),change);
  assert.throws(()=>gate(changed,[observation]),/no passing observation|evidence must bind/);
}
const unsupported=structuredClone(protocol);unsupported.capabilities.find(c=>c.name==='identified_questions').declared='no';
assert.throws(()=>gate(unsupported,[]),/no passing observation/,'negative declarations also require observations');
function runProbe(script) {
  const result=spawnSync(process.execPath,[script],{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024});
  assert.equal(result.status,0,`${script} failed:\n${result.stdout}\n${result.stderr}`);
  return result;
}
const result=runProbe(observation.script);
const registryScript='scripts/adapter-qualification-test.mjs';
const registryRun=runProbe(registryScript);
const fingerprints=[...registryRun.stdout.matchAll(/^registry-questions-v1 catalog SHA256: ([a-f0-9]{64})$/gm)];
assert.equal(fingerprints.length,1,'registry probe must emit one catalog fingerprint');
const registryObservation={
  adapter:'registry-questions-v1',name:'identified_questions',declared:'yes',
  status:registryRun.status,script:registryScript,catalogFingerprint:fingerprints[0][1],
};
const registry=records.find(r=>r.adapter_id==='registry-questions-v1');
assert.throws(()=>gate(registry,[observation]),/no passing observation/);
assert.throws(()=>gate(registry,[{...registryObservation,catalogFingerprint:'0'.repeat(64)}]),/registry catalog differs/);
for(const record of records)gate(record,[{...observation,status:result.status},registryObservation]);
console.log('qualification-gate-test: PASS (schema, exact vocabulary, both real question probes, missing/failed/mismatched evidence rejected)');
