import { defaultPath } from './paths.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { validT3ThreadId } from './delivery.mjs';
import { resolveDetachedQuestionRoute } from './detached-question-route.mjs';

// A malformed or untrusted limits policy is one typed failure, never a raw
// SyntaxError/TypeError escaping onto the request path.
export class LimitsPolicyError extends Error {
  constructor(message, options) { super(message, options); this.name = 'LimitsPolicyError'; this.code = 'LIMITS_POLICY_INVALID'; }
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

// Owner setting detached_question_route: absent or false is off (the default).
// Turning it on is refused with a typed reason while the bridge cannot show T3
// external admission; only a caller that can show it passes t3ExternalAdmission.
export function detachedQuestionRouteSetting(file=limitsFile(), ownerUid, options={}) {
  const policy = readLimitsPolicy(file, ownerUid);
  return resolveDetachedQuestionRoute({...options,setting:policy?.detached_question_route});
}

// The raw owner value, for a caller that must report the refusal itself
// (detachedQuestionRefusal) rather than throw the typed setting error.
export function detachedQuestionRouteSettingValue(file=limitsFile(), ownerUid) {
  const policy = readLimitsPolicy(file, ownerUid);
  return policy?.detached_question_route;
}
