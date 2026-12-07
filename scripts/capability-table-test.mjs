#!/usr/bin/env node
// The full profile requires exact agreement with the declared table. The hosted CI profile can report one unavailable
// LAN control as skipped, but still requires a clean run and exact agreement on all other capabilities.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { CAPABILITY_NAMES, CAPABILITY_STATES, hostBackend } from '../src/execution.mjs';
import { skipCheck } from '../src/test-support/skipped-check.mjs';
import { gate } from './capability-gate.mjs';

// The declared table is only reported while host checks are opted in, which is how the probe suite runs.
process.env.DALAN_HOST_CHECKS = '1';
const backend = hostBackend();
assert.deepEqual(Object.keys(backend.capabilities).sort(), [...CAPABILITY_NAMES].sort(), 'the table covers the section 13 vocabulary exactly');
for (const state of Object.values(backend.capabilities)) assert(CAPABILITY_STATES.includes(state));

function checkFixture({ status, report }, profile = 'full') {
  assert(['full','github-hosted'].includes(profile), 'unknown capability fixture profile');
  if (profile !== 'github-hosted' || report.capabilities?.lan_denied !== 'unknown') {
    gate({ status, report, backend });
    return null;
  }

  const lanIds = ['5.5','5.6','5.7'];
  assert.deepEqual(report.capability_probes?.lan_denied, lanIds, 'unexpected LAN probe mapping');
  const lanProbes = report.probes.filter(probe => lanIds.includes(probe.id));
  assert.deepEqual(lanProbes.map(probe => probe.id).sort(), lanIds, 'missing or duplicate LAN probe result');
  const statuses = new Map(lanProbes.map(probe => [probe.id, probe.status]));
  assert.deepEqual(lanIds.map(id => statuses.get(id)), ['UNSUPPORTED','PASS','PASS'], 'only LAN control 5.5 may be unavailable');
  assert.match(lanProbes.find(probe => probe.id === '5.5').evidence, /^no live positive control \(.+\); denial not proven\./);

  gate({ status, report, backend:{ ...backend, capabilities:{ ...backend.capabilities, lan_denied:'unknown' } } });
  return 'lan_denied';
}

// The gate itself, on synthetic reports: each of these must be refused.
{
  const ok = { backend: backend.name, probes: [{ id: '1.1', status: 'PASS' }], summary: { pass: 1, fail: 0, unsupported: 0 }, capabilities: { ...backend.capabilities } };
  gate({ status: 0, report: ok, backend });
  assert.throws(() => gate({ status: 1, report: ok, backend }), /probe suite exited 1/, 'nonzero exit');
  const failing = { ...ok, probes: [{ id: '6.6', status: 'FAIL' }], summary: { pass: 0, fail: 1, unsupported: 0 } };
  assert.throws(() => gate({ status: 0, report: failing, backend }), /1 failed probe\(s\): 6\.6/, 'a failed probe with matching capabilities');
  assert.throws(() => gate({ status: 0, report: { ...ok, capabilities: { ...backend.capabilities, private_loopback: 'unsupported' } }, backend }), /declared table differs/);
  const lan = { ...ok, capabilities: {...ok.capabilities,lan_denied:'unknown'},
    capability_probes:{lan_denied:['5.5','5.6','5.7']}, probes:[
      {id:'5.5',status:'PASS',evidence:'fixture denial observed'},
      {id:'5.6',status:'UNSUPPORTED',evidence:'fixture has no target'},
      {id:'5.7',status:'UNSUPPORTED',evidence:'fixture not measured'},
    ] };
  assert.throws(()=>gate({status:0,report:lan,backend}), error=>{
    assert.match(error.message,/lan_denied: declared verified, measured unknown/);
    assert.match(error.message,/5\.5 PASS: fixture denial observed/);
    assert.match(error.message,/5\.6 UNSUPPORTED: fixture has no target/);
    assert.match(error.message,/5\.7 UNSUPPORTED: fixture not measured/);
    return true;
  });

  const hosted = { ...lan, probes: [
    {id:'5.5',status:'UNSUPPORTED',evidence:'no live positive control (fixture target unavailable); denial not proven. sandbox: fixture'},
    {id:'5.6',status:'PASS',evidence:'fixture control and denial observed'},
    {id:'5.7',status:'PASS',evidence:'fixture control and denial observed'},
  ], summary:{pass:2,fail:0,unsupported:1} };
  assert.throws(() => checkFixture({ status:0, report:hosted }), /declared table differs/);
  assert.equal(checkFixture({ status:0, report:hosted }, 'github-hosted'), 'lan_denied');
  assert.equal(checkFixture({ status:0, report:ok }, 'github-hosted'), null);
  assert.throws(() => checkFixture({ status:1, report:hosted }, 'github-hosted'), /exited 1/);
  assert.throws(() => checkFixture({ status:0, report:ok }, 'guess'), /unknown capability fixture profile/);
  for (const invalid of [
    lan,
    { ...hosted, capability_probes:{lan_denied:['5.5','5.6','5.9']} },
    { ...hosted, probes:hosted.probes.slice(1) },
    { ...hosted, probes:[...hosted.probes,hosted.probes[0]] },
    { ...hosted, probes:[{ ...hosted.probes[0],evidence:'nothing measured' },...hosted.probes.slice(1)] },
    { ...hosted, probes:[...hosted.probes,{id:'6.6',status:'FAIL'}] },
    { ...hosted, capabilities:{...hosted.capabilities,private_loopback:'unknown'} },
  ]) assert.throws(() => checkFixture({ status:0, report:invalid }, 'github-hosted'));
}

if (process.argv.includes('--synthetic-only')) {
  console.log('capability-table-test: synthetic controls PASS');
  process.exit(0);
}

await import('./require-host-sandbox.mjs');
const measured = spawnSync(process.execPath, ['scripts/sandbox-probe-e2e.mjs', '--json'], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 240000 });
let report;
try { report = JSON.parse(measured.stdout); } catch { throw new Error(`probe suite printed no JSON (exit ${measured.status}): ${measured.stderr.slice(-800)}`); }
for (const [capability, id] of [['native_darwin_execution', '13.1'], ['immutable_input_snapshot', '13.2']]) {
  assert.deepEqual(report.capability_probes[capability], [id], `${capability} must map to its unsupported probe`);
  assert.equal(report.probes.find(probe => probe.id === id)?.status, 'UNSUPPORTED', `${capability} must include an unsupported probe result`);
}
const unverified = checkFixture({ status:measured.status, report }, process.env.DALAN_CAPABILITY_FIXTURE_PROFILE);
if (unverified) skipCheck(unverified, 'the hosted runner lacks the LAN probe’s positive control');
console.log(`capability-table-test: PASS (${report.summary.pass} PASS, ${report.summary.fail} FAIL, ${report.summary.unsupported} UNSUPPORTED)`);
