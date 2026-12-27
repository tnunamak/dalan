#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as limits from '../src/limits.mjs';
import { loadMainThreadIds, t3ReadToolsOff } from '../src/limits.mjs';
import { questionDeliveryRefusal } from '../src/question-delivery-scope.mjs';
import { loadCapacity } from '../src/projects.mjs';
import { loadRedeliveryLimits } from '../src/store.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-bridge-limits-'));
const file = path.join(dir, 'limits.json');
const write = (value, mode = 0o600) => { fs.writeFileSync(file, JSON.stringify(value), { mode }); fs.chmodSync(file, mode); };
try {
  assert.deepEqual(loadMainThreadIds(file), [], 'missing file defaults to []');
  assert.equal(t3ReadToolsOff(file), false, 'missing file: read tools on');
  write({ t3_read_tools: 'off' }); assert.equal(t3ReadToolsOff(file), true);
  write({ t3_read_tools: 'on' }); assert.equal(t3ReadToolsOff(file), false);
  write({}); assert.equal(t3ReadToolsOff(file), false, 'missing key: read tools on');
  for (const bad of [false, 'OFF', 0]) { write({ t3_read_tools: bad }); assert.throws(() => t3ReadToolsOff(file), /invalid t3_read_tools/, JSON.stringify(bad)); }
  write({ max_claimed_outer_assignments: 1 });
  assert.deepEqual(loadMainThreadIds(file), [], 'missing key defaults to []');
  write({ main_thread_ids: ['00000000-0000-4000-8000-000000000001'] });
  assert.deepEqual(loadMainThreadIds(file), ['00000000-0000-4000-8000-000000000001']);
  write({ main_thread_ids: ['mcp:00000000-0000-4000-8000-000000000001'] });
  assert.deepEqual(loadMainThreadIds(file), ['mcp:00000000-0000-4000-8000-000000000001'], 'mcp: form accepted');
  for (const bad of ['x', [''], [1], [null], {}, ['short'], ['has space 12345'], ['mcp:'], ['a/b/c/d/e/f/g']]) { write({ main_thread_ids: bad }); assert.throws(() => loadMainThreadIds(file), /invalid main_thread_ids/, JSON.stringify(bad)); }
  write({ main_thread_ids: [] }, 0o644);
  assert.throws(() => loadMainThreadIds(file), /mode 0600/);
  // Every key is independently optional.
  write({ main_thread_ids: ['00000000-0000-4000-8000-000000000001'] });
  assert.equal(loadCapacity(file), 1, 'only main_thread_ids: capacity defaults');
  assert.deepEqual(loadRedeliveryLimits(file), { maxFencedClaimDropsPerJob: 3, dispatchBoundMs: 1200000, startBoundMs: 1200000, ownerThreadId: null, workerNotesThreadId: null, intervalMs: 600000, maxCount: 3, silenceMs: 1200000, claimIdleWarningMs: 900000, leaseMs: 3600000, recentClaimWorkMs: 900000, maxUnstartedClaims: 0, workerClaimLeaseMs: {}, workerPostStartHoldMs: {}, workerStartWindowMs: {}, workerClaimHint: {}, workerClaimMinGapMs: {}, laneCapacity: 6, rewakeMs: 90000, rewakeWindowMs: 7200000, rewakeStaleMs: 1200000, breakSilenceMs: 1200000, breakProbeMs: 1800000, maxClaimsPerHour: 90, carryJobs: true, takeWaitingJobs: false, claimSilenceMs: 1800000, handbackCap: 5, claimSilenceDefault: true, maxToolCallsPerHour: 1000, maxToolCallsPer24h: 10000, maxResponseBytesPer24h: 100000000, maxResponseBytesPerHour: 8000000 }, 'only main_thread_ids: redelivery defaults');
  // Queue re-wake keys, validated; the legacy re-announce keys of the live file still load.
  write({ queue_rewake_ms: 30000, queue_rewake_window_ms: 600000 });
  assert.deepEqual([loadRedeliveryLimits(file).rewakeMs, loadRedeliveryLimits(file).rewakeWindowMs], [30000, 600000], 'lower re-wake bounds accepted');
  write({ queue_rewake_ms: 3600000, queue_rewake_window_ms: 86400000 });
  assert.deepEqual([loadRedeliveryLimits(file).rewakeMs, loadRedeliveryLimits(file).rewakeWindowMs], [3600000, 86400000], 'upper re-wake bounds accepted');
  for (const bad of [29999, 3600001, 1.5, '90000']) { write({ queue_rewake_ms: bad }); assert.throws(() => loadRedeliveryLimits(file), /invalid queue_rewake_ms/, JSON.stringify(bad)); }
  for (const bad of [599999, 86400001, 1.5, '7200000']) { write({ queue_rewake_window_ms: bad }); assert.throws(() => loadRedeliveryLimits(file), /invalid queue_rewake_window_ms/, JSON.stringify(bad)); }
  write({ queue_rewake_stale_ms: 300000 }); assert.equal(loadRedeliveryLimits(file).rewakeStaleMs, 300000, 'lower stale bound accepted');
  write({ queue_rewake_stale_ms: 86400000 }); assert.equal(loadRedeliveryLimits(file).rewakeStaleMs, 86400000, 'upper stale bound accepted');
  for (const bad of [299999, 86400001, 1.5, '1200000']) { write({ queue_rewake_stale_ms: bad }); assert.throws(() => loadRedeliveryLimits(file), /invalid queue_rewake_stale_ms/, JSON.stringify(bad)); }
  write({ max_claimed_outer_assignments: 10, main_thread_ids: ['00000000-0000-4000-8000-000000000002'], background_max_in_flight: 10, assignment_reannounce_interval_ms: 120000, assignment_reannounce_max_count: 10 });
  assert.deepEqual(loadRedeliveryLimits(file), { maxFencedClaimDropsPerJob: 3, dispatchBoundMs: 1200000, startBoundMs: 1200000, ownerThreadId: null, workerNotesThreadId: null, intervalMs: 120000, maxCount: 10, silenceMs: 1200000, claimIdleWarningMs: 900000, leaseMs: 3600000, recentClaimWorkMs: 900000, maxUnstartedClaims: 0, workerClaimLeaseMs: {}, workerPostStartHoldMs: {}, workerStartWindowMs: {}, workerClaimHint: {}, workerClaimMinGapMs: {}, laneCapacity: 6, rewakeMs: 90000, rewakeWindowMs: 7200000, rewakeStaleMs: 1200000, breakSilenceMs: 1200000, breakProbeMs: 1800000, maxClaimsPerHour: 90, carryJobs: true, takeWaitingJobs: false, claimSilenceMs: 1800000, handbackCap: 5, claimSilenceDefault: true, maxToolCallsPerHour: 1000, maxToolCallsPer24h: 10000, maxResponseBytesPer24h: 100000000, maxResponseBytesPerHour: 8000000 }, 'live-shaped file with legacy re-announce keys loads');
  // Usage-break and throttle keys: defaults above; bounds validated; each independently optional.
  write({ worker_break_silence_ms: 60000, worker_break_probe_ms: 86400000, max_claims_per_hour: 1, max_tool_calls_per_hour: 100000 });
  assert.deepEqual((({ breakSilenceMs, breakProbeMs, maxClaimsPerHour, maxToolCallsPerHour }) => [breakSilenceMs, breakProbeMs, maxClaimsPerHour, maxToolCallsPerHour])(loadRedeliveryLimits(file)), [60000, 86400000, 1, 100000], 'break/throttle bounds accepted');
  for (const [name, bad] of [['worker_break_silence_ms', 59999], ['worker_break_silence_ms', '1200000'], ['worker_break_probe_ms', 86400001], ['worker_break_probe_ms', 1.5], ['max_claims_per_hour', 0], ['max_claims_per_hour', 1001], ['max_tool_calls_per_hour', 0], ['max_tool_calls_per_hour', 100001]]) { write({ [name]: bad }); assert.throws(() => loadRedeliveryLimits(file), new RegExp(`invalid ${name}`), `${name}=${JSON.stringify(bad)}`); }
  // Response-byte throttle: hourly burst ceiling default 8000000 (100000..1000000000) and rolling 24 h budget default 100000000
  // (1000000..10000000000); see docs/usage.md for the derivation.
  write({ max_response_bytes_per_hour: 100000, max_response_bytes_per_24h: 1000000 });
  assert.deepEqual([loadRedeliveryLimits(file).maxResponseBytesPerHour, loadRedeliveryLimits(file).maxResponseBytesPer24h], [100000, 1000000], 'lower response-byte bounds accepted');
  write({ max_response_bytes_per_hour: 1000000000, max_response_bytes_per_24h: 10000000000, max_tool_calls_per_hour: 330 });
  assert.deepEqual([loadRedeliveryLimits(file).maxResponseBytesPerHour, loadRedeliveryLimits(file).maxResponseBytesPer24h], [1000000000, 10000000000], 'upper response-byte bounds accepted');
  for (const bad of [99999, 1000000001, 1.5, '2500000', null, [2500000]]) { write({ max_response_bytes_per_hour: bad }); assert.throws(() => loadRedeliveryLimits(file), /invalid max_response_bytes_per_hour/, JSON.stringify(bad)); }
  for (const bad of [999999, 10000000001, 1.5, '100000000', [1]]) { write({ max_response_bytes_per_24h: bad }); assert.throws(() => loadRedeliveryLimits(file), /invalid max_response_bytes_per_24h/, JSON.stringify(bad)); }
  // An empty value is named, not taken as "not set": that would switch a limit off without a word.
  for (const key of ['question_limit', 'max_unstarted_claims', 'claim_lease_ms', 'claim_silence_ms', 'carry_jobs', 'max_claimed_outer_assignments', 'requester_allowance']) {
    write({ [key]: null });
    assert.throws(() => loadRedeliveryLimits(file), new RegExp(`invalid ${key}: it is empty \\(null\\).*remove it from limits.json`), key);
  }
  write({ requester_allowance: { max_live: null } }); assert.throws(() => loadRedeliveryLimits(file), /invalid requester_allowance\.max_live: it is empty/);
  write({ same_job_attempts: { enabled: true, cap: null } }); assert.throws(() => loadRedeliveryLimits(file), /invalid same_job_attempts\.cap: it is empty/);
  // Where "none" is a choice of its own, an empty value still says so.
  write({ max_claim_expiries_per_job: null, owner_thread_id: null, detached_question_route: null });
  assert.deepEqual([loadRedeliveryLimits(file).maxClaimExpiriesPerJob, loadRedeliveryLimits(file).ownerThreadId], [undefined, null]);
  // Rolling 24 h tool-call budget (default 10000, 10..10000000) next to the hourly ceiling (default 1000).
  write({ max_tool_calls_per_24h: 10 }); assert.equal(loadRedeliveryLimits(file).maxToolCallsPer24h, 10, 'lower 24 h call bound accepted');
  write({ max_tool_calls_per_24h: 10000000 }); assert.equal(loadRedeliveryLimits(file).maxToolCallsPer24h, 10000000, 'upper 24 h call bound accepted');
  for (const bad of [9, 10000001, 1.5, '10000', [1]]) { write({ max_tool_calls_per_24h: bad }); assert.throws(() => loadRedeliveryLimits(file), /invalid max_tool_calls_per_24h/, JSON.stringify(bad)); }
  write({ worker_lane_capacity: 3, max_claimed_outer_assignments: 10 });
  assert.equal(loadRedeliveryLimits(file).laneCapacity, 3, 'worker_lane_capacity is independent of the claim cap'); assert.equal(loadCapacity(file), 10);
  for (const bad of [0, 11, 1.5, '6', [6]]) { write({ worker_lane_capacity: bad }); assert.throws(() => loadRedeliveryLimits(file), /invalid worker_lane_capacity/, JSON.stringify(bad)); }
  write({ worker_claim_lease_ms: { muse: 900000 } });
  assert.deepEqual(loadRedeliveryLimits(file).workerClaimLeaseMs, { muse: 900000 });
  for (const bad of [null, [], 900000, 'muse', { muse: 59999 }, { muse: 604800001 }, { muse: 1.5 }, { muse: '900000' }, { 'bad worker': 900000 }]) {
    write({ worker_claim_lease_ms: bad });
    assert.throws(() => loadRedeliveryLimits(file), /invalid worker_claim_lease_ms/);
  }
  write({ worker_claim_min_gap_ms: { muse: 20000 } });
  assert.deepEqual(loadRedeliveryLimits(file).workerClaimMinGapMs, { muse: 20000 });
  for (const bad of [null, [], 20000, 'muse', { muse: 999 }, { muse: 600001 }, { muse: 1.5 }, { muse: '20000' }, { 'bad worker': 20000 }]) {
    write({ worker_claim_min_gap_ms: bad });
    assert.throws(() => loadRedeliveryLimits(file), /invalid worker_claim_min_gap_ms/);
  }
  write({ worker_post_start_hold_ms: { muse: 120000 } });
  assert.deepEqual(loadRedeliveryLimits(file).workerPostStartHoldMs, { muse: 120000 });
  assert.deepEqual(loadRedeliveryLimits(file).workerPostStartHoldMs.dot, undefined, 'other workers keep the whole lease');
  for (const bad of [null, [], 120000, 'muse', { muse: -1 }, { muse: 604800001 }, { muse: 1.5 }, { muse: '120000' }, { 'bad worker': 120000 }]) {
    write({ worker_post_start_hold_ms: bad });
    assert.throws(() => loadRedeliveryLimits(file), /invalid worker_post_start_hold_ms/);
  }
  write({ worker_start_window_ms: { muse: 120000 } });
  assert.deepEqual(loadRedeliveryLimits(file).workerStartWindowMs, { muse: 120000 });
  assert.deepEqual(loadRedeliveryLimits(file).workerStartWindowMs.dot, undefined, 'other workers have no start window');
  for (const bad of [null, [], 120000, 'muse', { muse: -1 }, { muse: 604800001 }, { muse: 1.5 }, { muse: '120000' }, { 'bad worker': 120000 }]) {
    write({ worker_start_window_ms: bad });
    assert.throws(() => loadRedeliveryLimits(file), /invalid worker_start_window_ms/);
  }
  write({ worker_max_unstarted_claims: { muse: 2, dot: 0 } });
  assert.deepEqual(loadRedeliveryLimits(file).workerMaxUnstartedClaims, { muse: 2, dot: 0 });
  for (const bad of [null, [], 2, { muse: 9 }, { muse: -1 }, { muse: 1.5 }, { muse: '2' }, { 'Bad Name': 1 }]) {
    write({ worker_max_unstarted_claims: bad });
    assert.throws(() => loadRedeliveryLimits(file), /invalid worker_max_unstarted_claims/, JSON.stringify(bad));
  }
  write({ worker_longest_stated_minutes: { muse: 5 } });
  assert.deepEqual(loadRedeliveryLimits(file).workerLongestStatedMinutes, { muse: 5 });
  for (const bad of [null, [], 5, { muse: 0 }, { muse: 1441 }, { muse: 1.5 }, { muse: '5' }, { 'Bad Name': 5 }]) {
    write({ worker_longest_stated_minutes: bad });
    assert.throws(() => loadRedeliveryLimits(file), /invalid worker_longest_stated_minutes/, JSON.stringify(bad));
  }
  write({ worker_claim_hint: { muse: 3 } });
  assert.deepEqual(loadRedeliveryLimits(file).workerClaimHint, { muse: 3 });
  for (const bad of [null, [], 3, 'muse', { muse: 0 }, { muse: 11 }, { muse: 1.5 }, { muse: '3' }, { 'bad worker': 3 }]) {
    write({ worker_claim_hint: bad });
    assert.throws(() => loadRedeliveryLimits(file), /invalid worker_claim_hint/);
  }
  write({ claim_lease_ms: 600000, stale_claim_ms: 120000 });
  assert.equal(loadRedeliveryLimits(file).leaseMs, 600000, 'claim_lease_ms wins over the legacy alias');
  write({ stale_claim_ms: 120000 });
  assert.equal(loadRedeliveryLimits(file).leaseMs, 120000, 'legacy stale_claim_ms alias sets the lease');
  for (const bad of [59999, 604800001, 1.5, '3600000']) {
    write({ claim_lease_ms: bad });
    assert.throws(() => loadRedeliveryLimits(file), /invalid claim_lease_ms/, JSON.stringify(bad));
    write({ stale_claim_ms: bad });
    assert.throws(() => loadRedeliveryLimits(file), /invalid (?:claim_lease_ms|stale_claim_ms)/, `legacy alias: ${JSON.stringify(bad)}`);
  }
  write({ claim_lease_ms: 604800000 });
  assert.equal(loadRedeliveryLimits(file).leaseMs, 604800000, 'upper lease bound accepted');
  write({ max_claimed_outer_assignments: 6 });
  assert.equal(loadCapacity(file), 6);
  assert.deepEqual(loadMainThreadIds(file), [], 'only capacity: main_thread_ids defaults');
  write({});
  assert.equal(loadCapacity(file), 1);
  write({ max_claimed_outer_assignments: 0 });
  assert.throws(() => loadCapacity(file), /invalid max_claimed_outer_assignments/);

  // Installed detached delivery is unavailable, regardless of the requested
  // value; independently loaded existing options still work as before.
  const disabled=limits.detachedQuestionRouteStatus;
  for(const [value,reason] of [[undefined,'route_disabled'],[false,'route_disabled'],[true,'stored_enable_ignored'],['on','invalid_setting_ignored'],[null,'invalid_setting_ignored']]) {
    write({detached_question_route:value,t3_read_tools:'off',max_claimed_outer_assignments:2,main_thread_ids:[]});
    assert.deepEqual(disabled(file),{setting:'detached_question_route',enabled:false,available:false,route_state:'off',reason});
    assert.equal(t3ReadToolsOff(file),true);
    assert.equal(loadCapacity(file),2);
    assert.equal(loadRedeliveryLimits(file).laneCapacity,6);
    assert.deepEqual(loadMainThreadIds(file),[]);
  }
  fs.writeFileSync(file, '{');
  assert.equal(disabled(file).reason,'limits_policy_unreadable');
  const tryChange=limits.detachedQuestionRouteChange;
  assert.equal(tryChange(true).status,409);
  assert.equal(tryChange(true).body.code,'detached_question_route_unavailable');
  assert.equal(tryChange(true).body.enabled,false);
  assert.equal(tryChange(null).status,400);
  assert.equal(tryChange(null).body.code,'detached_question_route_invalid');
  assert.deepEqual([tryChange(false).status,tryChange(false).body.persisted],[200,false]);

  for(const purpose of ['human_decision','authentication','tool_permission']) {
    const item={kind:'blocker',request_id:'fixture-question-owner',body:JSON.stringify({question_id:'fixture-question',purpose})};
    assert.equal(questionDeliveryRefusal({},item),'inbox_only:human_question');
    // Historic queued envelopes may omit purpose; the exact row still controls.
    item.body=JSON.stringify({question_id:'fixture-question'});
    assert.equal(questionDeliveryRefusal({questionPurpose:()=>purpose},item),'inbox_only:human_question');
    assert.equal(questionDeliveryRefusal({questionPurpose:()=>null},item),'inbox_only:question_scope_unavailable');
    assert.equal(questionDeliveryRefusal({questionPurpose:()=> 'clarification'},item),null);
  }

  // M-208: limits loaders refuse symlinks, non-regular files and other owners, and wrap parse errors.
  const typed = error => error.name === 'LimitsPolicyError' && error.code === 'LIMITS_POLICY_INVALID' && !(error instanceof SyntaxError);
  write({ main_thread_ids: [], t3_read_tools: 'off', max_claimed_outer_assignments: 2 });
  const target = path.join(dir, 'target.json'); fs.renameSync(file, target); fs.symlinkSync(target, file);
  for (const load of [loadMainThreadIds, t3ReadToolsOff, loadCapacity]) assert.throws(() => load(file), error => typed(error) && /owner-owned mode-0600 regular file/.test(error.message), 'symlinked limits policy refused');
  fs.unlinkSync(file); fs.renameSync(target, file);
  const subdir = path.join(dir, 'limits-dir'); fs.mkdirSync(subdir);
  for (const load of [loadMainThreadIds, t3ReadToolsOff, loadCapacity]) assert.throws(() => load(subdir), error => typed(error) && /owner-owned mode-0600 regular file/.test(error.message), 'directory limits policy refused');
  if (typeof process.getuid === 'function') {
    for (const load of [loadMainThreadIds, t3ReadToolsOff, loadCapacity]) assert.throws(() => load(file, process.getuid() + 1), error => typed(error) && /owner-owned mode-0600 regular file/.test(error.message), 'other-owner limits policy refused');
  }
  for (const raw of ['{', 'null', '[]', '"x"']) {
    fs.writeFileSync(file, raw, { mode: 0o600 }); fs.chmodSync(file, 0o600);
    for (const load of [loadMainThreadIds, t3ReadToolsOff, loadCapacity]) assert.throws(() => load(file), error => typed(error) && /invalid limits policy JSON/.test(error.message), `typed parse error for ${raw}`);
  }
  console.log('PASS main_thread_ids validation');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
