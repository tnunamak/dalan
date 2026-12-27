import { defaultPath } from './paths.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { validT3ThreadId } from './delivery.mjs';

// A malformed or untrusted limits policy is one typed failure, never a raw
// SyntaxError/TypeError escaping onto the request path.
export class LimitsPolicyError extends Error {
  constructor(message, options) { super(message, options); this.name = 'LimitsPolicyError'; this.code = 'LIMITS_POLICY_INVALID'; }
}
const LIMITS_MAX_BYTES = 1024 * 1024;

// The settings of limits.json where an empty value is a stated choice: no limit, no owner thread, no detached route.
const mayBeEmpty=new Set(['max_claim_expiries_per_job','owner_thread_id','worker_notes_thread_id','detached_question_route']);
// Taken as "not set", an empty value would give the default without a word, and so could undo a limit that the owner meant to set.
export function refuseEmptyLimits(value) {
  const refuse=name=>{throw new LimitsPolicyError(`invalid ${name}: it is empty (null). Give it a value, or remove it from limits.json to use the default`);};
  for(const [key,setting] of Object.entries(value??{})) {
    if(mayBeEmpty.has(key)) continue;
    if(setting===null) refuse(key);
    if(typeof setting==='object'&&!Array.isArray(setting)) for(const [name,inner] of Object.entries(setting)) if(inner===null) refuse(`${key}.${name}`);
  }
}

/** Messages of one agent that reach the owner at once in 24 hours, when limits.json does not say another number. */
export const AGENT_MESSAGES_PER_DAY=6;
// A limit that somebody set stands with who set it and why, so nobody has to guess later whether it is still meant.
export function agentMessagesPerDay(setting) {
  if(setting===undefined) return {value:AGENT_MESSAGES_PER_DAY,set_by:null,why:null};
  const words=(text,max)=>typeof text==='string'&&text.trim()!==''&&text.length<=max&&!/[\x00-\x1f\x7f]/.test(text);
  if(!setting||typeof setting!=='object'||Array.isArray(setting)||Object.keys(setting).some(key=>!['value','set_by','why'].includes(key))||
    !Number.isSafeInteger(setting.value)||setting.value<1||setting.value>40||!words(setting.set_by,100)||!words(setting.why,300))
    throw new LimitsPolicyError('invalid agent_messages_per_day: write {"value": 1 to 40, "set_by": "NAME", "why": "REASON"}');
  return {value:setting.value,set_by:setting.set_by,why:setting.why};
}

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
    refuseEmptyLimits(value);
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


const detachedQuestionOff = reason => ({
  setting:'detached_question_route', enabled:false, available:false, route_state:'off', reason,
});

// The installed bridge has no verified detached parent ingress. A stored
// request to enable the route is not authority and never affects other limits.
export function detachedQuestionRouteStatus(file=limitsFile(), ownerUid) {
  let policy;
  try { policy=readLimitsPolicy(file,ownerUid); }
  catch { return detachedQuestionOff('limits_policy_unreadable'); }
  const enabled=policy?.detached_question_route;
  return detachedQuestionOff(enabled===undefined||enabled===false?'route_disabled':
    enabled===true?'stored_enable_ignored':'invalid_setting_ignored');
}

export function detachedQuestionRouteChange(enabled) {
  if(typeof enabled!=='boolean') return {status:400,body:{
    ...detachedQuestionOff('invalid_setting'),code:'detached_question_route_invalid',
    error:'detached_question_route_invalid: enabled must be true or false',
  }};
  if(enabled) return {status:409,body:{
    ...detachedQuestionOff('t3_external_admission_unavailable'),code:'detached_question_route_unavailable',
    error:'detached_question_route_unavailable: this bridge cannot verify detached parent admission; the route remains off',
  }};
  return {status:200,body:{...detachedQuestionOff('route_disabled'),persisted:false}};
}
