import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readW5Admission, recordW5AdmissionInTransaction, w5AdmissionContribution } from '../src/w5-admission-contribution.mjs';
import { Store } from '../src/store.mjs';
import { freezeRequirements } from '../src/delegated-frozen-requirements.mjs';
import { stopChild } from '../src/test-support/process.mjs';

const repo = 'fixture/repository', base_sha = 'a'.repeat(40);
const job = extra => ({ schema_version: 1, request_id: 'r1', brief: 'x', inputs: [{ github_repo: repo, base_sha }],
  execution_scope: 'implementation', expected_output: 'x', ...extra });
const config = (checks = { unit: { argv: ['node', 'unit.mjs'] } }) =>
  ({ [repo]: { checks, verification_plan: { id: 'pinned', version: 1, checks: Object.keys(checks).slice(0, 1) } } });

// Admission freezes the plan once; the contribution reads only that snapshot.
const frozenW5 = (assignment, ownerConfig) => w5AdmissionContribution(freezeRequirements(assignment, ownerConfig));

test('PlannedJobNamesScopeAndMode', () => {
  const w5 = frozenW5(job(), config());
  assert.deepEqual(w5, { check_scope: ['unit'], plan: { id: 'pinned', version: 1, provenance: 'owner_checks_json' },
    dependency_mode: 'none', qualification: 'owner_plan', evidence_class: 'attested_exit', readiness: 'known', verification: 'planned' });
  assert(Object.isFrozen(w5) && Object.isFrozen(w5.check_scope));
  assert(!('eta' in w5));
});

test('RequiredEvidenceClassFollowsPlanMinimum', () => {
  const strict = config();
  strict[repo].verification_plan.min_evidence = { unit: 'observed_cases' };
  assert.equal(frozenW5(job(), strict).evidence_class, 'observed_cases');
  const lax = config();
  lax[repo].verification_plan.min_evidence = { unit: 'attested_exit' };
  assert.equal(frozenW5(job(), lax).evidence_class, 'attested_exit');
});

test('NoFrozenPlanPromisesNothing', () => {
  const none = { check_scope: [], plan: null, dependency_mode: null, qualification: 'unqualified',
    evidence_class: null, readiness: 'known', verification: 'not_promised' };
  assert.deepEqual(w5AdmissionContribution(null), none);
  assert.deepEqual(frozenW5(job(), {}), none);
  assert.equal(w5AdmissionContribution(null, { unknown: true }).readiness, 'unknown');
});

test('SetupMakesOwnerSetupMode', () => {
  const good = config({ unit: { argv: ['node', 'unit.mjs'], setup: { argv: ['npm', 'ci'], inputs: ['package-lock.json'] } } });
  assert.equal(frozenW5(job(), good).dependency_mode, 'owner_setup');
  assert.equal(frozenW5(job(), good).readiness, 'known');
  const bad = config({ unit: { argv: ['node', 'unit.mjs'], setup: { argv: [] } } });
  assert.throws(() => freezeRequirements(job(), bad), /owner verification plan/);
});

test('ContributionDoesNotRereadTheOwnerConfig', () => {
  const owner = config();
  const frozen = freezeRequirements(job(), owner);
  owner[repo].verification_plan = { id: 'changed-later', version: 9, checks: ['unit'], min_evidence: { unit: 'observed_cases' } };
  const w5 = w5AdmissionContribution(frozen);
  assert.equal(w5.plan.id, 'pinned');
  assert.equal(w5.evidence_class, 'attested_exit');
});

test('MalformedSnapshotIsUnknownNotThrow', () => {
  for (const bad of [7, 'x', {}, { plan: null }]) {
    const w5 = w5AdmissionContribution(bad);
    assert.equal(w5.verification, 'not_promised');
    assert.equal(w5.readiness, 'unknown');
  }
});

test('AdmissionStoresW5InItsOwnTransaction', t => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-w5-store-'));
  const store = new Store(path.join(dir, 'isolated.sqlite'));
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const payload = { schema_version: 1, request_id: 'w5-read-only', brief: 'Record a fixture', inputs: [],
    execution_scope: 'read-only', expected_output: 'fixture' };
  store.submit(payload, { mode: 'none' }, null, 'fixture-owner', false, null, 'normal', null, payload, null, 'dot', 'worker');
  assert.deepEqual(readW5Admission(store.db, 'w5-read-only'), { check_scope: [], plan: null, dependency_mode: null,
    qualification: 'unqualified', evidence_class: null, readiness: 'known', verification: 'not_promised' });
  // A job admitted before the record existed is unknown, never invented.
  assert.equal(readW5Admission(store.db, 'never-admitted').readiness, 'unknown');
});

test('SubmitReplyCarriesW5', async () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-w5-'));
  const env = { ...process.env, HOME: home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1',
    DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '0' };
  const socket = path.join(home, '.local/share/dalan/admin.sock');
  const root = path.resolve(new URL('..', import.meta.url).pathname);
  const service = spawn(process.execPath, ['src/server.mjs'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  service.stdout.on('data', b => output += b); service.stderr.on('data', b => errors += b);
  try {
    for (let i = 0; i < 400 && !output.includes('admin socket') && service.exitCode === null; i++) await new Promise(r => setTimeout(r, 25));
    assert(output.includes('admin socket'), errors);
    const id = `req_${randomUUID()}`;
    const body = JSON.stringify({ assignment: { schema_version: 1, request_id: id, brief: 'w5 reply', inputs: [], expected_output: 'one result', execution_scope: 'read-only' },
      owner_token: 'fixture-w5-owner', delivery: 'none', execution: 'none', consumer: 'owner-digest' });
    const reply = await new Promise((resolve, reject) => {
      const req = http.request({ socketPath: socket, path: '/submit', method: 'POST', headers: { 'content-type': 'application/json' } },
        res => { let t = ''; res.on('data', b => t += b); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(t) })); });
      req.on('error', reject); req.end(body);
    });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.admission.w5.verification, 'not_promised');
    assert.equal(reply.body.admission.w5.readiness, 'known');
  } finally { await stopChild(service, { signal: 'SIGTERM' }); fs.rmSync(home, { recursive: true, force: true }); }
});

test('ReusedRequestIdAfterPurgeOverwritesStaleW5Admission', t => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-w5-reuse-'));
  const store = new Store(path.join(dir, 'isolated.sqlite'));
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const stale = { ...w5AdmissionContribution(null), readiness: 'known' };
  const fresh = { ...w5AdmissionContribution(null), readiness: 'unknown' };
  // First admission leaves a row; purging the job does not delete it, so re-admitting
  // the same request_id must overwrite the stale contribution, not fail on UNIQUE.
  store.transaction(() => recordW5AdmissionInTransaction(store.db, 'reused-id', stale));
  store.transaction(() => recordW5AdmissionInTransaction(store.db, 'reused-id', fresh));
  assert.deepEqual(readW5Admission(store.db, 'reused-id'), fresh);
});

test('preparation uses only exact pinned observations for the frozen plan and never implies a pass', async () => {
  const { admittedW5 } = await import('../src/w5-admission-contribution.mjs');
  const { normalizeOwnerCheck } = await import('../src/projects.mjs');
  const owner = config({unit:{argv:['node','unit.mjs'],prerequisites:{binaries:['node']}}});
  const payload=job({scope_paths:['.']});
  const requirements=freezeRequirements(payload,owner);
  const definitions=new Map([['unit',normalizeOwnerCheck(owner[repo].checks.unit,'unit')]]);
  const observation={repository:repo,base_sha,execution:'host',test_result:'not_run',omitted_checks:0,
    checks:[{check_id:'unit',status:'prerequisites_observed'}]};
  const receipt=(execution,proof=observation,defs=definitions,frozen=requirements)=>admittedW5(frozen,payload,execution,proof,defs);
  const ready=receipt('host');
  assert.equal(ready.verification,'planned');
  assert.deepEqual(ready.preparation,{state:'ready',reason:'pinned_prerequisites_observed',test_result:'not_run',verification:'unverified'});
  assert.equal(receipt('worker').preparation.reason,'host_execution_not_selected');
  assert.equal(receipt('none').preparation.reason,'host_execution_not_selected');
  assert.equal(receipt('host',{...observation,base_sha:'b'.repeat(40)}).preparation.state,'not_preparable');
  assert.equal(receipt('host',observation,new Map()).preparation.state,'not_preparable');
  assert.equal(receipt('host',observation,new Map()).readiness,'unknown');
  const newer=config({unit:{argv:['node','replacement.mjs'],prerequisites:{binaries:['node']}}});
  assert.equal(receipt('host',observation,definitions,freezeRequirements(payload,newer)).preparation.state,'not_preparable');
  owner[repo].verification_plan.min_evidence={unit:'observed_cases'};
  assert.equal(receipt('host',observation,definitions,freezeRequirements(payload,owner)).preparation.reason,'required_evidence_unavailable');
  assert.equal(receipt('host',observation,definitions,null).verification,'not_promised');
  assert(!JSON.stringify(ready).includes('eta'));
});

test('execution omission is the profile decision once; explicit selections retain their meaning', async () => {
  const {admissionExecution}=await import('../src/execution.mjs');
  assert.deepEqual(admissionExecution({profileDefault:'worker'}),{explicit:null,effective:'worker'});
  assert.deepEqual(admissionExecution({profileDefault:'host',admitted:'none'}),{explicit:null,effective:'none'});
  assert.deepEqual(admissionExecution({profileDefault:'host',requested:'none'}),{explicit:'none',effective:'none'});
  assert.deepEqual(admissionExecution({profileDefault:'host',requested:'worker'}),{explicit:'worker',effective:'worker'});
  assert.throws(()=>admissionExecution({requested:'prefer-host',profileDefault:'worker'}),/invalid execution/);
});
