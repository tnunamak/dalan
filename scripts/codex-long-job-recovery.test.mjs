import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  buildAssignment, evaluateEvidence, operatorCommand, parentPrompt,
  parsePending, shapeTestEvidence,
} from './codex-long-job-recovery.mjs';

const baseSha = 'a'.repeat(40);

test('assignment is one original long project-check job, never sleep-filled', () => {
  const a = buildAssignment({requestId: 'codex-long-job-1', baseSha});
  assert.equal(a.inputs[0].base_sha, baseSha);
  assert.match(a.brief, /at least 1800000 ms/);
  assert.match(a.brief, /Do not sleep/);
  assert.match(a.brief, /LONG_JOB_EVIDENCE/);
  assert.throws(() => buildAssignment({requestId: 'x', baseSha: 'short'}), /40-hex/);
  const prompt = parentPrompt({assignment: a, worker: 'muse'});
  assert.match(prompt, /spawn_agent/);
  assert.match(prompt, /before the parent timeout/);
  assert.match(prompt, /codex-long-job-1/);
});

test('pending return must carry the exact prepared IDs', () => {
  assert.deepEqual(
    parsePending('{"status":"pending","request_id":"r1","subagent_id":"sg_1"}', 'r1'),
    {status: 'pending', request_id: 'r1', subagent_id: 'sg_1'});
  assert.throws(() => parsePending('{"status":"pending","request_id":"r2","subagent_id":"sg_1"}', 'r1'),
    /does not match/);
  assert.throws(() => parsePending('{"status":"finished","request_id":"r1","subagent_id":"sg_1"}', 'r1'),
    /not "pending"/);
});

test('shape test exercises the full output shape but cannot qualify', () => {
  const e = shapeTestEvidence();
  assert.equal(e.kind, 'codex-long-job-recovery');
  assert.equal(e.qualified, false);
  assert.equal(e.gates.no_synthetic_worker, false);
  for (const gate of ['pending_early', 'one_job_identity', 'worker_claim_observed',
    'substantive_duration', 'parent_responsive', 'exact_recovery',
    'host_method_recorded', 'interruption_before_recovery', 'one_submission'])
    assert.equal(e.gates[gate], true, gate);
  assert.equal(e.recovery.by_request_id.result_sha256, e.recovery.by_subagent_id.result_sha256);
  assert.equal(e.timing.measured_check_ms, 1_900_000);
  assert.notEqual(e.timing.pending_latency_ms, e.timing.worker_duration_ms);
  assert.equal(e.host_method, 'spawn_agent/followup_task');
  assert.equal(e.submissions, 1);
});

test('short, sleep-filled, or mismatched evidence fails its gate', () => {
  const mk = over => evaluateEvidence({
    mode: 'owner-host', syntheticWorker: false, baseSha: '0'.repeat(40),
    requestId: 'codex-long-job-fixture',
    pending: {status: 'pending', request_id: 'codex-long-job-fixture', subagent_id: 'sg_fixture'},
    wrapperElapsedMs: 1000, parentTimeoutMs: 300_000,
    hostMethod: 'spawn_agent/followup_task', submissions: 1, workerClaimAt: '2026-01-01T00:00:00.000Z',
    workerFinishedAt: '2026-01-01T00:32:00.000Z', workerDurationMs: 1_920_000,
    parentTicksMs: [0, 60_000], interruptions: [{kind: 'parent-restart'}],
    byRequestId: 'codex-long-job-fixture', bySubagentId: 'codex-long-job-fixture',
    byRequestReport: {receipt_id: 'r', result: 'original bytes'},
    bySubagentReport: {receipt_id: 'r', result: 'different bytes'},
    ...over,
  });
  assert.equal(mk({}).gates.exact_recovery, false);
  assert.equal(mk({workerDurationMs: 60_000}).gates.substantive_duration, false);
  assert.equal(mk({wrapperElapsedMs: 1_920_000}).gates.pending_early, false);
  assert.equal(mk({parentTicksMs: [0, 600_000]}).gates.parent_responsive, false);
  assert.equal(mk({wrapperElapsedMs: 300_000}).gates.pending_early, false);
  assert.equal(mk({interruptions: []}).gates.interruption_before_recovery, false);
  assert.equal(mk({submissions: 2}).gates.one_submission, false);
});

test('operator command is the opt-in prepare/record/recover sequence', () => {
  const cmd = operatorCommand();
  assert.match(cmd, /prepare --i-opt-in-owner-host-run/);
  assert.match(cmd, /record-pending/);
  assert.match(cmd, /record-interruption/);
  assert.match(cmd, /recover --state/);
});
