import { defaultPath } from './paths.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { validT3ThreadId } from './delivery.mjs';

// A malformed or untrusted limits policy is one typed failure, never a raw
// SyntaxError/TypeError escaping onto the request path.
export class LimitsPolicyError extends Error {
  constructor(message, options) { super(message, options); this.name = 'LimitsPolicyError'; this.code = 'LIMITS_POLICY_INVALID'; }
}
// The current (unversioned) limits.json profile. Historical migrations keep their frozen key list.
const LIMITS_V1_KEYS = new Set([
  'adaptive_lanes', 'assignment_reannounce_interval_ms', 'assignment_reannounce_max_count', 'claim_idle_warning_ms', 'claim_lease_ms',
  'dispatch_bound_ms', 'dot_break_probe_ms', 'dot_break_silence_ms', 'dot_lane_capacity', 'fair_requeue', 'held_run_retirement',
  'main_thread_ids', 'max_claim_expiries_per_job', 'max_claimed_outer_assignments', 'max_claims_per_hour', 'max_response_bytes_per_24h',
  'max_response_bytes_per_hour', 'max_tool_calls_per_24h', 'max_tool_calls_per_hour', 'max_unstarted_claims', 'owner_thread_id',
  'pause_suspected_silence_ms', 'provider_physical_ceiling', 'queue_rewake_ms', 'queue_rewake_stale_ms', 'queue_rewake_window_ms',
  'recent_claim_work_ms', 'requester_allowance', 'settlement_capacity', 'settlement_horizon_ms', 'stale_claim_ms', 'start_bound_ms',
  't3_read_tools', 'worker_break_probe_ms', 'worker_break_silence_ms', 'worker_caller_reserve', 'worker_claim_hint',
  'worker_claim_lease_ms', 'worker_claim_min_gap_ms', 'worker_claim_silence_ms', 'worker_heartbeat_ms', 'worker_lane_capacity',
  'worker_max_claims', 'worker_post_start_hold_ms', 'worker_run_cap_ms', 'worker_start_window_ms',
  'background_max_in_flight', 'dot_liveness_ladder', 'worker_handback_hold_ms',
]);
const WORKER_MAPS = [
  'worker_claim_lease_ms', 'worker_claim_silence_ms', 'worker_run_cap_ms',
  'worker_handback_hold_ms', 'adaptive_lanes', 'worker_heartbeat_ms',
  'worker_post_start_hold_ms', 'worker_start_window_ms', 'worker_claim_hint',
  'worker_max_claims', 'worker_caller_reserve', 'worker_claim_min_gap_ms',
  'provider_physical_ceiling', 'held_run_retirement',
];
export function validateLimitsWorkers(policy, workerNames) {
  if (workerNames === undefined) return; // Standalone readers have no trusted worker profile.
  const names = new Set(workerNames);
  for (const field of WORKER_MAPS) {
    if (policy[field] && Object.keys(policy[field]).some(worker => !names.has(worker))) {
      throw new LimitsPolicyError(`limits policy has an unknown worker in ${field}`);
    }
  }
}

const LIMITS_MAX_BYTES = 1024 * 1024;

// Same owner-file checks as ownerChecks/readHostCheckAllowlist: lstat first,
// then open with O_NOFOLLOW and re-verify the opened file is the same
// owner-owned mode-0600 regular file. Returns null when the file is absent.
export function readLimitsPolicy(file, ownerUid = process.getuid?.()) {
  let entry;
  try { entry = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw new LimitsPolicyError('cannot read limits policy', { cause: error }); }
  if (!entry.isFile() || entry.isSymbolicLink() || entry.uid !== ownerUid) throw new LimitsPolicyError('limits policy must be an owner-owned mode-0600 regular file');
  if ((entry.mode & 0o777) !== 0o600) throw new LimitsPolicyError('limits policy must be mode 0600');
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== ownerUid || stat.dev !== entry.dev || stat.ino !== entry.ino) throw new LimitsPolicyError('limits policy must be an owner-owned mode-0600 regular file');
    if ((stat.mode & 0o777) !== 0o600) throw new LimitsPolicyError('limits policy must be mode 0600');
    if (stat.size > LIMITS_MAX_BYTES) throw new LimitsPolicyError('limits policy exceeds the size limit');
    const bytes = Buffer.alloc(stat.size + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (count > LIMITS_MAX_BYTES) throw new LimitsPolicyError('limits policy exceeds the size limit');
    let value;
    try { value = JSON.parse(bytes.subarray(0, count).toString('utf8')); }
    catch (error) { throw new LimitsPolicyError('invalid limits policy JSON', { cause: error }); }
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new LimitsPolicyError('invalid limits policy JSON');
    if (Object.keys(value).some(key => !LIMITS_V1_KEYS.has(key))) throw new LimitsPolicyError('limits policy has an unknown field');
    return value;
  } catch (error) {
    if (error instanceof LimitsPolicyError) throw error;
    if (error.code === 'ELOOP') throw new LimitsPolicyError('limits policy must be an owner-owned mode-0600 regular file', { cause: error });
    throw new LimitsPolicyError('cannot read limits policy', { cause: error });
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

const limitsFile = () => defaultPath(os.homedir(),'.config/dot-bridge/limits.json');

// Protected T3 destinations: operator admission on submit, quiet retention at delivery.
export function loadMainThreadIds(file=limitsFile(), ownerUid) {
  const policy = readLimitsPolicy(file, ownerUid);
  if (policy === null) return [];
  const ids=policy.main_thread_ids??[];
  if(!Array.isArray(ids)||ids.some(x=>!validT3ThreadId(x))) throw new Error('invalid main_thread_ids');
  return ids;
}

// Backstop for agents that sweep T3 history: off makes the read tools answer with a short stub.
export function t3ReadToolsOff(file=limitsFile(), ownerUid) {
  const policy = readLimitsPolicy(file, ownerUid);
  if (policy === null) return false;
  const value=policy.t3_read_tools??'on';
  if(value!=='on'&&value!=='off') throw new Error('invalid t3_read_tools');
  return value==='off';
}
