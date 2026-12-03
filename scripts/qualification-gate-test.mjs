#!/usr/bin/env node
// Qualification declarations must match fresh passing observations, not just evidence file names.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {CAPABILITY_NAMES,ADAPTER_CAPABILITY_NAMES,ADAPTER_QUALIFICATIONS} from '../src/execution.mjs';

const root=new URL('..',import.meta.url);
const ajv=new Ajv({allErrors:true});addFormats(ajv);
const validate=ajv.compile(JSON.parse(fs.readFileSync(new URL('contracts/adapter-qualification.schema.json',root),'utf8')));
const names=[...CAPABILITY_NAMES,...ADAPTER_CAPABILITY_NAMES].sort();
const declaredCapabilities=record=>record.capabilities.filter(capability=>capability.declared!=='unknown');
function gate(record,observations,evidence) {
  assert(validate(record),JSON.stringify(validate.errors));
  assert.deepEqual(record.capabilities.map(c=>c.name).sort(),names,'capability vocabulary must be exact and unique');
  const declared=declaredCapabilities(record);
  assert.equal(record.qualification.state,declared.length?'passed_for_declared_scope':'not_run',
    'qualification state differs from capability declarations');
  for(const capability of record.capabilities) {
    if(capability.declared==='unknown') {
      assert.equal(capability.observed,'not_tested','unknown capabilities must not imply an observation');
      continue;
    }
    assert.equal(capability.observed,'passed',`${record.adapter_id}/${capability.name}: no passing observation`);
    const measured=observations.find(o=>o.adapter===record.adapter_id&&o.name===capability.name);
    assert(measured,`${record.adapter_id}/${capability.name}: no passing observation`);
    assert.equal(measured.status,0,'probe suite must pass');
    assert.equal(measured.declared,capability.declared,'declaration differs from observation');
    assert(capability.evidence_refs?.includes(measured.script),'capability evidence must bind the probe');
    assert(record.qualification.run_refs.includes(measured.script),'qualification must bind the probe');
  }
  if(declared.length) {
    assert.equal(evidence?.sourceCommit,record.pins.dalan_commit,'source commit differs from the qualification pin');
    assert.equal(evidence?.catalogFingerprint,record.pins.catalog_fingerprint,'catalog fingerprint differs from the qualification pin');
    assert(record.qualification.run_refs.includes(evidence.catalogScript),'qualification must bind the catalog probe');
  }
  // No native session or activation is qualified by a protocol fixture.
  assert.equal(record.continuity,'unknown');assert.equal(record.activation,'unknown');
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
const catalogScript='scripts/pull-catalog-hash-test.mjs';
// Reviewed probes define which claims they measure. Evidence paths in records only select from this list.
const fixtures={
  'protocol-v0':{
    catalogKey:'protocol-v0/t3-0',
    probes:[{adapter:'protocol-v0',name:'identified_questions',declared:'yes',script:'scripts/question-lifecycle-http-e2e.mjs'}],
  },
};
const observation={...fixtures['protocol-v0'].probes[0],status:0};
const evidence={
  sourceCommit:protocol.pins.dalan_commit,
  catalogFingerprint:protocol.pins.catalog_fingerprint,
  catalogScript,
};
gate(protocol,[observation],evidence);
assert.throws(()=>gate(protocol,[]),/no passing observation/);
assert.throws(()=>gate(protocol,[{...observation,status:1}]),/probe suite must pass/);
assert.throws(()=>gate(protocol,[{...observation,declared:'no'}]),/declaration differs/);
assert.throws(()=>gate(protocol,[{...observation,adapter:'mcp'}]),/no passing observation/);
const duplicate=structuredClone(protocol);duplicate.capabilities.push(duplicate.capabilities[0]);
assert.throws(()=>gate(duplicate,[observation]),/exact and unique/);
for(const change of [{observed:'failed'},{observed:'not_tested'},{evidence_refs:[]}]) {
  const changed=structuredClone(protocol);Object.assign(changed.capabilities.find(c=>c.name==='identified_questions'),change);
  assert.throws(()=>gate(changed,[observation]),/no passing observation|evidence must bind/);
}
const unsupported=structuredClone(protocol);unsupported.capabilities.find(c=>c.name==='identified_questions').declared='no';
assert.throws(()=>gate(unsupported,[]),/no passing observation/,'negative declarations also require observations');
test('F-261fc748 a passing probe must show which commit it ran',()=>{
  const changed=structuredClone(protocol);
  changed.pins.dalan_commit='0'.repeat(40);
  assert.throws(()=>gate(changed,[observation],evidence),/source commit differs/);
});

test('F-2c8cc62c untested capabilities cannot qualify an adapter',()=>{
  const changed=structuredClone(records.find(r=>r.adapter_id==='mcp'));
  changed.pins.catalog_fingerprint=protocol.pins.catalog_fingerprint;
  changed.qualification.state='passed_for_declared_scope';
  changed.qualification.run_refs=[evidence.catalogScript];
  assert.throws(()=>gate(changed,[]),/qualification state.*declarations/);
});

test('F-bb2e5726 a retained catalog hash must match the advertised tools',()=>{
  const changed=structuredClone(protocol);
  changed.pins.catalog_fingerprint='0'.repeat(64);
  assert.throws(()=>gate(changed,[observation],evidence),/catalog fingerprint differs/);
});

function run(command,args,cwd=fileURLToPath(root)) {
  const result=spawnSync(command,args,{cwd,encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024});
  if(result.error)throw result.error;
  assert.equal(result.status,0,`${command} ${args.join(' ')} failed:
${result.stdout}
${result.stderr}`);
  return result.stdout.trim();
}

function observe(record,cwd) {
  const fixture=fixtures[record.adapter_id];
  assert(fixture,`${record.adapter_id}: no registered qualification probes`);
  const observations=declaredCapabilities(record).map(capability=>{
    const probe=fixture.probes.find(candidate=>candidate.name===capability.name&&capability.evidence_refs?.includes(candidate.script));
    assert(probe,`${record.adapter_id}/${capability.name}: no registered evidence probe`);
    assert(record.qualification.run_refs.includes(probe.script),'qualification must bind the probe');
    run(process.execPath,[probe.script],cwd);
    return {...probe,status:0};
  });
  const catalogFingerprint=run(process.execPath,[catalogScript,fixture.catalogKey],cwd);
  assert.match(catalogFingerprint,/^[a-f0-9]{64}$/,'catalog probe did not report a SHA-256 fingerprint');
  return {observations,catalogFingerprint,catalogScript};
}

for(const record of records) {
  if(!declaredCapabilities(record).length) {
    gate(record,[]);
    continue;
  }
  const pin=record.pins.dalan_commit;
  assert.match(pin,/^[a-f0-9]{40}$/,'qualification requires a full source commit SHA');
  const sourceCommit=run('git',['rev-parse','--verify',pin+'^{commit}']);
  assert.equal(sourceCommit,pin,'qualification source pin does not resolve to its exact commit');
  run('git',['merge-base','--is-ancestor',sourceCommit,'HEAD']);

  const scratch=fs.mkdtempSync(join(tmpdir(),'dalan-qualification-'));
  try {
    const snapshot=join(scratch,'source'),archive=join(scratch,'source.tar');
    fs.mkdirSync(snapshot);
    run('git',['archive','--format=tar','--output='+archive,sourceCommit]);
    run('tar',['-xf',archive,'-C',snapshot]);
    fs.symlinkSync(fs.realpathSync(new URL('node_modules',root)),join(snapshot,'node_modules'),'dir');
    // Use the same fingerprint reader against both servers. All imported runtime files come from the chosen source tree.
    fs.copyFileSync(new URL(catalogScript,root),join(snapshot,catalogScript));
    const baseline=observe(record,snapshot);
    gate(record,baseline.observations,{...baseline,sourceCommit});
    assert.deepEqual(observe(record,fileURLToPath(root)),baseline,
      `${record.adapter_id}: current probe evidence differs from the pinned baseline`);
  } finally {
    fs.rmSync(scratch,{recursive:true,force:true});
  }
}
console.log('qualification-gate-test: PASS (source pins, current probes, catalog fingerprints, and declared scope)');
