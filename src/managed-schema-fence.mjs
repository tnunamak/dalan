// Admission hold for a managed schema transaction. This is not a custody receipt or a cutover decision.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertHeldUpdateLock } from './service-update-lock.mjs';

export const MANAGED_SCHEMA_FENCE = 'managed-schema-fence.json';
const STAGES = new Set([
  'freeze-requested','draining','frozen','capture','sealed','restore-one','restore-two',
  'rehearsal','proof-ready','old-stopping','old-stopped','candidate-selected','migration',
  'health','commit-recorded','rollback-stage','rollback-ready','rollback-selected','blocked',
]);
const NEXT = new Map([
  ['freeze-requested',['draining']],['draining',['frozen']],['frozen',['capture']],
  ['capture',['sealed']],['sealed',['restore-one']],['restore-one',['restore-two']],
  ['restore-two',['rehearsal']],['rehearsal',['proof-ready']],['proof-ready',['old-stopping']],
  ['old-stopping',['old-stopped']],['old-stopped',['candidate-selected']],
  ['candidate-selected',['migration','rollback-stage']],['migration',['health','rollback-stage']],
  ['health',['commit-recorded','rollback-stage']],['rollback-stage',['rollback-ready']],
  ['rollback-ready',['rollback-selected']],
]);
const mayAdvance=(from,to)=>(from!=='blocked'&&to==='blocked')||(NEXT.get(from)?.includes(to)??false);
const digest = /^[0-9a-f]{64}$/u;
const id = /^[0-9a-f]{32}$/u;
const fileFor = home => path.join(home, MANAGED_SCHEMA_FENCE);

export const managedSchemaHoldError = () => Object.assign(new Error(
  'A managed schema update has fenced writes. Keep the current service state and recovery copies unchanged.'
), { code:'update_in_progress',local_code:'update_in_progress' });

// Existence is sufficient to hold. Do not deserialize untrusted disk bytes on the hot path or
// treat a damaged, unreadable, symlinked, or future-version record as permission to open.
export function managedSchemaFenceActive(home) {
  try { fs.lstatSync(fileFor(home)); return true; }
  catch (error) { return error.code !== 'ENOENT'; }
}
export function assertManagedSchemaUnfenced(home) {
  if (managedSchemaFenceActive(home)) throw managedSchemaHoldError();
}

// Only the restart lifecycle calls this. Its observer is the process's monotonic
// schema hold latch, not an ordinary restart state and never a request flag.
// A hold first seen between connections re-seals them through that observer
// before this function can return success or allow the caller to mutate state.
export function reopenRestartConnections(connections,isSchemaHeld) {
  if(isSchemaHeld())throw managedSchemaHoldError();
  for(const db of connections){
    if(isSchemaHeld())throw managedSchemaHoldError();
    db.exec('PRAGMA query_only=OFF');
  }
  if(isSchemaHeld())throw managedSchemaHoldError();
}

// The current user-systemd/current-package and same-UID launchd layouts do not have an
// independently qualified custodian. Do not promote package/unit metadata, platform, PID,
// owner JSON, or an environment variable into proof that an older binary cannot write.
export function requireManagedSchemaHostBoundary() {
  throw Object.assign(new Error(
    'No independently verified host coordinator controls this managed schema update. The service was not switched.'
  ), { code:'upgrade_host_boundary_unverified' });
}

const valid = r => r?.V===1 && id.test(r.id??'') && STAGES.has(r.phase) &&
  Number.isSafeInteger(r.sequence) && r.sequence>0 && digest.test(r.oldGeneration??'') &&
  digest.test(r.candidate??'') && Object.keys(r).length===6;

// Trusted coordinator storage primitive, under the same exclusive update lock as owner writers.
// It can only persist or advance a HOLD, never qualify a host, open admission or switch a Store.
// This slice does not install a coordinator or expose publication as an operator/worker command.
export function writeManagedSchemaHoldUnderLock(home, record, updateLock) {
  assertHeldUpdateLock(home,updateLock);
  if (!valid(record)) throw new Error('Invalid managed schema hold record');
  const root=path.resolve(home), target=fileFor(root);
  if(fs.realpathSync(root)!==root)throw new Error('Schema hold publication needs a canonical home');
  const rootInfo=fs.statSync(root);
  if(!rootInfo.isDirectory()||(rootInfo.mode&0o077)!==0||
    (process.getuid && rootInfo.uid!==process.getuid()))throw new Error('Schema hold publication needs a private owned home');
  const st=fs.lstatSync(target,{throwIfNoEntry:false});
  if(st){
    let previous;
    if(!st.isFile()||st.nlink!==1||(st.mode&0o777)!==0o600||st.size>4096)throw managedSchemaHoldError();
    try {
      const fd=fs.openSync(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      try {
        const opened=fs.fstatSync(fd);
        if(opened.dev!==st.dev||opened.ino!==st.ino||!opened.isFile())throw managedSchemaHoldError();
        const bytes=Buffer.alloc(4097);
        const size=fs.readSync(fd,bytes,0,bytes.length,0);
        if(size!==st.size||size>4096)throw managedSchemaHoldError();
        previous=JSON.parse(bytes.subarray(0,size).toString('utf8'));
      } finally { fs.closeSync(fd); }
    } catch { throw managedSchemaHoldError(); }
    if(!valid(previous)||previous.id!==record.id||previous.oldGeneration!==record.oldGeneration||
      previous.candidate!==record.candidate||record.sequence!==previous.sequence+1||
      !mayAdvance(previous.phase,record.phase))throw managedSchemaHoldError();
  } else if(record.phase!=='freeze-requested'||record.sequence!==1)throw new Error('The first durable hold must request a freeze');
  const temp=path.join(root,'.'+MANAGED_SCHEMA_FENCE+'-'+randomUUID());
  let ownTemp=false;
  try {
    const fd=fs.openSync(temp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
    ownTemp=true;
    try { fs.writeFileSync(fd,JSON.stringify(record)+'\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp,target);
    ownTemp=false;
    const dir=fs.openSync(root,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { if(ownTemp)fs.rmSync(temp,{force:true}); }
}
