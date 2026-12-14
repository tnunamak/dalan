import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { w5AdmissionContribution } from '../src/w5-admission-contribution.mjs';
import { stopChild } from '../src/test-support/process.mjs';

const repo = 'fixture/repository', base_sha = 'a'.repeat(40);
const job = extra => ({ schema_version: 1, request_id: 'r1', brief: 'x', inputs: [{ github_repo: repo, base_sha }],
  execution_scope: 'implementation', expected_output: 'x', ...extra });
const config = (checks = { unit: { argv: ['node', 'unit.mjs'] } }) =>
  ({ [repo]: { checks, verification_plan: { id: 'pinned', version: 1, checks: Object.keys(checks).slice(0, 1) } } });

test('PlannedJobNamesScopeAndMode', () => {
  const w5 = w5AdmissionContribution(job(), config());
  assert.deepEqual(w5, { check_scope: ['unit'], plan: { id: 'pinned', version: 1, provenance: 'owner_checks_json' },
    dependency_mode: 'none', qualification: 'owner_plan', evidence_class: 'attested_exit', readiness: 'known', verification: 'planned' });
  assert(Object.isFrozen(w5) && Object.isFrozen(w5.check_scope));
  assert(!('eta' in w5));
});

test('RequiredEvidenceClassFollowsPlanMinimum', () => {
  const strict = config();
  strict[repo].verification_plan.min_evidence = { unit: 'observed_cases' };
  assert.equal(w5AdmissionContribution(job(), strict).evidence_class, 'observed_cases');
  const lax = config();
  lax[repo].verification_plan.min_evidence = { unit: 'attested_exit' };
  assert.equal(w5AdmissionContribution(job(), lax).evidence_class, 'attested_exit');
});

test('ReadOnlyJobPromisesNothing', () => {
  const w5 = w5AdmissionContribution(job({ execution_scope: 'read-only', inputs: [] }), config());
  assert.deepEqual(w5, { check_scope: [], plan: null, dependency_mode: null, qualification: 'unqualified',
    evidence_class: null, readiness: 'known', verification: 'not_promised' });
  assert.equal(w5AdmissionContribution(job(), config(), 'sandbox').verification, 'not_promised');
  assert.equal(w5AdmissionContribution(job(), {}).verification, 'not_promised');
});

test('SetupMakesOwnerSetupMode', () => {
  const good = config({ unit: { argv: ['node', 'unit.mjs'], setup: { argv: ['npm', 'ci'], inputs: ['package-lock.json'] } } });
  assert.equal(w5AdmissionContribution(job(), good).dependency_mode, 'owner_setup');
  const bad = config({ unit: { argv: ['node', 'unit.mjs'], setup: { argv: [] } } });
  const w5 = w5AdmissionContribution(job(), bad);
  assert.equal(w5.dependency_mode, 'owner_setup');
  assert.equal(w5.readiness, 'unknown');
});

test('BadConfigIsUnknownNotThrow', () => {
  for (const bad of [null, 7, { [repo]: { verification_plan: { id: '!!', version: 1, checks: ['unit'] }, checks: {} } },
    { [repo]: { verification_plan: { id: 'p', version: 1, checks: ['unit'] }, checks: { unit: { argv: 'no' } } } }]) {
    const w5 = w5AdmissionContribution(job(), bad);
    assert.equal(w5.verification, 'not_promised');
    assert.equal(w5.readiness, 'unknown');
    assert.deepEqual(w5.check_scope, []);
  }
  assert.equal(w5AdmissionContribution(null, config()).readiness, 'unknown');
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
      owner_token: 'fixture-w5-owner', delivery: 'none', execution: 'none' });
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
