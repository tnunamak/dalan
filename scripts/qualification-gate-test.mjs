#!/usr/bin/env node
// Qualification declarations must match fresh passing observations, not just evidence file names.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createWorkerInstructionRelease} from '../src/worker-release-instructions.mjs';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {CAPABILITY_NAMES,ADAPTER_CAPABILITY_NAMES,ADAPTER_QUALIFICATIONS} from '../src/execution.mjs';
import {ROUTE_IDS,loadRouteRecords,stateProblems,capabilityProblems} from '../qualification/route-records.mjs';
import {cancellationProblems,caseId,expectedCancellation} from '../qualification/cancellation-cases.mjs';
import {checkCitations} from '../qualification/citations.mjs';

const root=new URL('..',import.meta.url);
const ajv=new Ajv({allErrors:true});addFormats(ajv);
const validate=ajv.compile(JSON.parse(fs.readFileSync(new URL('contracts/adapter-qualification.schema.json',root),'utf8')));
const names=[...CAPABILITY_NAMES,...ADAPTER_CAPABILITY_NAMES].sort();
function gate(record,observations,witness) {
  assert(validate(record),JSON.stringify(validate.errors));
  assert.deepEqual(record.capabilities.map(c=>c.name).sort(),names,'capability vocabulary must be exact and unique');
  const declared=record.capabilities.filter(capability=>capability.declared!=='unknown');
  assert.equal(record.qualification.state,declared.length?'passed_for_declared_scope':'not_run',
    'qualification state differs from capability declarations');
  if (record.capabilities.some(capability=>capability.declared!=='unknown')) {
    const {expected,status}=witness??{};
    assert(/^[a-f0-9]{64}$/.test(expected??'')&&status?.release_id===expected&&status.activation_bound===true,
      'release receipt missing or mismatched');
    const rows=(status.workers??[]).filter(row=>row.worker===record.adapter_id);
    assert.equal(rows.length,1,'runtime receipt missing or ambiguous');
    const [row]=rows;
    const times=[row.sent_at,row.acknowledged_at,row.work_observed_at].map(Date.parse);
    assert(row.identity_binding==='current'&&times.every(Number.isFinite)&&times[0]<=times[1]&&times[1]<=times[2],
      'runtime receipt missing or mismatched');
  }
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
    if (record.adapter_id==='registry-questions-v1') {
      assert.match(measured.catalogFingerprint??'',/^[a-f0-9]{64}$/,'registry probe must report its catalog fingerprint');
      assert.equal(measured.catalogFingerprint,record.pins.catalog_fingerprint,'registry catalog differs from observed fingerprint');
    }
    assert.equal(record.qualification.state,'passed_for_declared_scope');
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
// Client routes (v3 "Route records and live proof"): each selected route has one record, and no record may claim more
// than its receipts earn. Set DALAN_BRIDGE_DB to re-read every receipt's work and attempt ids from a bridge database.
const routeRecords=loadRouteRecords();
assert.deepEqual(routeRecords.map(r=>r.route.route_id).sort(),[...ROUTE_IDS].sort(),'every selected route needs exactly one record');
const bridgeDb=process.env.DALAN_BRIDGE_DB?new DatabaseSync(process.env.DALAN_BRIDGE_DB,{readOnly:true}):null;
for(const record of routeRecords) {
  assert(validate(record),JSON.stringify(validate.errors));
  assert.deepEqual(stateProblems(record,{db:bridgeDb,records:routeRecords}),[]);
  // Per-revision cancellation: "observed" must name a case the cancellation test defines (it runs them all).
  assert.deepEqual(cancellationProblems(record),[],`${record.route.route_id} cancellation map`);
}
bridgeDb?.close();
{
  const base=routeRecords[0],cancelled=changes=>{const r=structuredClone(base);changes(r.cancellation);return r;};
  const refused=(changes,pattern)=>{const r=cancelled(changes);assert.match(cancellationProblems(r).join('\n'),pattern);};
  refused(m=>{m['2025-11-25'].explicit_cancel.case='2025-11-25/no-such-case';},/names case/);
  refused(m=>{m['2025-11-25'].explicit_cancel={state:'observed',case:caseId('2025-11-25','explicit_cancel'),reason:'x'};},/carries no reason/);
  refused(m=>{m['2025-06-18'].shared_stream_loss={state:'observed',case:caseId('2025-06-18','shared_stream_loss')};},/does not exist|cannot observe/);
  refused(m=>{m['2024-11-05'].shared_stream_loss={state:'unqualified'};},/needs a reason/);
  refused(m=>{delete m['2026-07-28'];},/exactly the advertised revisions/);
  refused(m=>{m['2023-01-01']=m['2025-11-25'];},/exactly the advertised revisions/);
  refused(m=>{delete m['2025-03-26'].resumption;},/must name exactly/);
  assert.match(cancellationProblems((()=>{const r=structuredClone(base);delete r.cancellation;return r;})()).join(),/no cancellation map/);
  assert.equal(validate(cancelled(m=>{m['2025-11-25'].explicit_cancel={state:'observed'};})),false,'schema refuses an observed entry with no case');
  assert.equal(validate(cancelled(m=>{m['2025-11-25'].explicit_cancel={state:'unqualified'};})),false,'schema refuses an unqualified entry with no reason');
  assert.equal(validate(cancelled(m=>{delete m['2025-11-25'];})),false,'schema refuses a map missing an advertised revision');
  assert.deepEqual(base.cancellation,expectedCancellation());
}
// A route record that claims a capability without a live receipt is refused, and each parity route cites real evidence.
for(const id of ['t3-child-worker-a','t3-child-worker-b','mcp-stdio','cli']) {
  // The T3 child routes were qualified by the 2026-12-17 live wave; the receipt rule is checked on their records from before it.
  const record=id.startsWith('t3-child-worker-')?JSON.parse(fs.readFileSync(new URL(`fixtures/route-records-prewave/${id}.json`,import.meta.url),'utf8')):routeRecords.find(r=>r.route.route_id===id);
  assert(record.capabilities.length>0&&record.capabilities.every(c=>c.declared==='yes'&&c.observed==='not_tested'),`${id} claims only what is declared, none observed`);
  const claimed=structuredClone(record);claimed.capabilities[0].observed='passed';
  assert(stateProblems(claimed).length>0,`${id}: a passed capability without a receipt must be refused`);
}
assert.equal(routeRecords.find(r=>r.route.route_id==='codex-lane').qualification.state,'not_run');
// A note in a record that points at a line of source carries that line's hash: an edit above it fails here and names the note.
const citationProblems=checkCitations();
assert.equal(citationProblems.length,0,`a cited line of source changed; update the citation, or run node qualification/citations.mjs --rewrite if it is still the right line:\n${citationProblems.join('\n')}`);
const protocol=records.find(r=>r.adapter_id==='protocol-v0');
const observation={adapter:'protocol-v0',name:'identified_questions',declared:'yes',status:0,script:'scripts/question-lifecycle-http-e2e.mjs'};
// Exercise the release decision on real receipt rows in a disposable store. A
// passing adapter probe is necessary, but isn't evidence for a different release.
const routes=['protocol-v0','registry-questions-v1'];
const actors=routes.map(route=>({worker:route,subject:'qualification-fixture',
  issuer:'qualification-fixture',client_id:route,connection_id:route}));
const candidateFixture=(db,activation)=>createWorkerInstructionRelease(db,{
  version:JSON.parse(fs.readFileSync(new URL('package.json',root),'utf8')).version,
  activation,tools:[{name:'identified_questions',inputSchema:{type:'object'}}],
});
const statusFor=release=>release.status(routes,{currentPrincipals:actors});
const db=new DatabaseSync(':memory:');
let witness;
try {
  const previous=candidateFixture(db,'qualification-prior');
  for (const actor of actors) {
    assert.equal(previous.sent(actor),true);
    assert.equal(previous.observed(actor,previous.metadata,{worked:true}),true);
  }
  const original=statusFor(previous);
  db.exec('BEGIN');
  try {
    const candidate=candidateFixture(db,'qualification-candidate');
    const expected=candidate.metadata.release_id;
    const gateFor=(record,observations,status)=>gate(record,observations,{expected,status});
    assert.notEqual(expected,previous.metadata.release_id);
    const recordsByRoute=routes.map(route=>records.find(record=>record.adapter_id===route));
    const byRoute=[observation,{
      adapter:'registry-questions-v1',name:'identified_questions',declared:'yes',status:0,
      script:'scripts/adapter-qualification-test.mjs',catalogFingerprint:recordsByRoute[1].pins.catalog_fingerprint,
    }];
    for (const [i,record] of recordsByRoute.entries()) {
      assert.throws(()=>gateFor(record,byRoute,undefined),/release receipt missing or mismatched/);
      assert.throws(()=>gateFor(record,byRoute,original),/release receipt missing or mismatched/);
      assert.equal(candidate.sent(actors[i]),true);
      assert.equal(candidate.observed(actors[i],previous.metadata,{worked:true}),false);
      assert.throws(()=>gateFor(record,byRoute,statusFor(candidate)),/runtime receipt missing/);
      assert.equal(candidate.observed(actors[i],candidate.metadata),true);
      assert.throws(()=>gateFor(record,byRoute,statusFor(candidate)),/runtime receipt missing/);
      assert.equal(candidate.observed(actors[i],candidate.metadata,{worked:true}),true);
      gateFor(record,byRoute,statusFor(candidate));
    }
    witness={expected,status:statusFor(candidate)};
  } finally { db.exec('ROLLBACK'); }
  assert.deepEqual(statusFor(previous),original,'rollback preserves the prior qualified release');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM worker_instruction_releases WHERE release_id=?').get(witness.expected).n,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM worker_instruction_receipts WHERE release_id=?').get(witness.expected).n,0);
} finally { db.close(); }
console.log('qualification release/runtime witness: PASS (absent, mixed, exact, disposable rollback)');
gate(protocol,[observation],witness);
assert.throws(()=>gate(protocol,[],witness),/no passing observation/);
assert.throws(()=>gate(protocol,[{...observation,status:1}],witness),/probe suite must pass/);
assert.throws(()=>gate(protocol,[{...observation,declared:'no'}],witness),/declaration differs/);
assert.throws(()=>gate(protocol,[{...observation,adapter:'mcp'}],witness),/no passing observation/);
const duplicate=structuredClone(protocol);duplicate.capabilities.push(duplicate.capabilities[0]);
assert.throws(()=>gate(duplicate,[observation],witness),/exact and unique/);
for(const change of [{observed:'failed'},{observed:'not_tested'},{evidence_refs:[]}]) {
  const changed=structuredClone(protocol);Object.assign(changed.capabilities.find(c=>c.name==='identified_questions'),change);
  assert.throws(()=>gate(changed,[observation],witness),/no passing observation|evidence must bind/);
}
const unsupported=structuredClone(protocol);unsupported.capabilities.find(c=>c.name==='identified_questions').declared='no';
assert.throws(()=>gate(unsupported,[],witness),/no passing observation/,'negative declarations also require observations');
test('an adapter with no declared capability cannot be recorded as qualified',()=>{
  const changed=structuredClone(records.find(r=>r.adapter_id==='mcp'));
  changed.qualification.state='passed_for_declared_scope';
  changed.pins.catalog_fingerprint=protocol.pins.catalog_fingerprint;
  changed.qualification.run_refs=protocol.qualification.run_refs;
  assert.throws(()=>gate(changed,[],witness),/qualification state.*declarations/);
});
test('a retained catalog fingerprint matches the tools the current server advertises',()=>{
  const observed=spawnSync(process.execPath,['scripts/pull-catalog-hash-test.mjs','protocol-v0/t3-0'],{cwd:root,encoding:'utf8',timeout:120000});
  assert.equal(observed.status,0,observed.stderr);
  assert.equal(observed.stdout.trim(),protocol.pins.catalog_fingerprint,'catalog fingerprint differs from the advertised tools');
});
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
assert.throws(()=>gate(registry,[observation],witness),/no passing observation/);
assert.throws(()=>gate(registry,[{...registryObservation,catalogFingerprint:'0'.repeat(64)}],witness),/registry catalog differs/);
for(const record of records)gate(record,[{...observation,status:result.status},registryObservation],witness);
console.log('qualification-gate-test: PASS (schema, exact vocabulary, both real question probes, missing/failed/mismatched evidence rejected)');
