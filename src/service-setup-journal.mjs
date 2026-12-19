import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertPrivateDir, writeAtomic } from './as-files.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';

const steps = ['plan','waiting_for_route','service_ready','waiting_for_worker_signin','waiting_for_owner_confirmation','paired','smoke_submitted','waiting_for_worker','verified'];
const pause = new Set(['cancelled','partial','timed_out']);
const reasons = new Set(['route_approval_required','pairing_not_confirmed','pairing_expired','wrong_bridge_or_worker','existing_install_conflict','worker_nudge_required','worker_not_observed','smoke_inconclusive','outcome_unknown']);
const ref = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const requireRef = value => { if (!ref(value)) throw new Error('invalid setup reference'); return value; };
const fileFor = home => path.join(home, 'first-worker-setup.json');
const writes = {
  waiting_for_route:'install',
  service_ready:'begin_pairing',
  waiting_for_owner_confirmation:'approve_pairing',
  paired:'submit_smoke',
};
const retained = new Set(['setup_version','bridge','worker','state','setup_id','smoke_request_id','cursor','updated_at',
  'install_receipt','pairing_ref','claim_receipt','result_receipt','blocker','pending_write','pairing_approval_observed']);
function checkJournal(row, binding) {
  if (!row || Array.isArray(row) || typeof row!=='object' || row.setup_version!==1 ||
      !ref(row.bridge) || !ref(row.worker) || !ref(row.setup_id) || !ref(row.smoke_request_id) ||
      row.smoke_request_id!=='setup-smoke-'+row.setup_id || Object.keys(row).some(key=>!retained.has(key)))
    throw new Error('invalid setup journal');
  if (row.bridge!==binding.bridge || row.worker!==binding.worker) throw new Error('wrong_bridge_or_worker');
  const cursor=steps.indexOf(row.cursor), paused=pause.has(row.state);
  if (cursor<0 || (paused ? row.cursor==='verified' || !reasons.has(row.blocker) : row.state!==row.cursor || Object.hasOwn(row,'blocker')) ||
      typeof row.updated_at!=='string' || !Number.isFinite(Date.parse(row.updated_at)) ||
      new Date(row.updated_at).toISOString()!==row.updated_at) throw new Error('invalid setup journal');
  for (const [key, since] of [['install_receipt','service_ready'],['pairing_ref','waiting_for_worker_signin'],
    ['claim_receipt','verified'],['result_receipt','verified']]) {
    const valid = cursor>=steps.indexOf(since) ? ref(row[key]) : !Object.hasOwn(row,key);
    if (!valid) throw new Error('invalid setup journal');
  }
  if (Object.hasOwn(row,'pending_write') &&
      (!paused || !writes[row.cursor] || row.pending_write!==writes[row.cursor]))
    throw new Error('invalid setup journal');
  if (Object.hasOwn(row,'pairing_approval_observed') &&
      (row.pairing_approval_observed!==true || cursor<steps.indexOf('paired')))
    throw new Error('invalid setup journal');
  return row;
}


export function firstWorkerPlan({bridge, worker}) {
  return {setup_version:1, bridge:requireRef(bridge), worker:requireRef(worker), state:'plan'};
}

// This reducer decides neither route nor connection authority. Its receipts must
// come from the existing owner APIs. It retains scalar identifiers, never proof payloads.
export function newFirstWorkerSetup(binding, {id=randomUUID, now=()=>new Date()}={}) {
  const plan = firstWorkerPlan(binding);
  const setup_id = requireRef(id());
  return {...plan, setup_id, smoke_request_id:requireRef('setup-smoke-'+setup_id),
    cursor:'plan', updated_at:now().toISOString()};
}

export function advanceFirstWorkerSetup(current, observed, now=()=>new Date()) {
  if (observed.bridge !== current.bridge || observed.worker !== current.worker) throw new Error('wrong_bridge_or_worker');
  if (current.cursor === 'verified') return current;
  const next = observed.state;
  const changed = { ...current, updated_at:now().toISOString() };
  if (pause.has(next)) {
    if (!reasons.has(observed.reason)) throw new Error('invalid setup blocker');
    if (observed.pending_write!==undefined) {
      if (writes[current.cursor]!==observed.pending_write || observed.reason!=='outcome_unknown')
        throw new Error('invalid setup write');
      changed.pending_write=observed.pending_write;
    }
    return {...changed, state:next, blocker:observed.reason};
  }
  if (steps.indexOf(next)<0 || steps.indexOf(next)!==steps.indexOf(current.cursor)+1) throw new Error('setup step is out of order');
  if (next==='service_ready') changed.install_receipt= requireRef(observed.install_receipt);
  if (next==='waiting_for_worker_signin') changed.pairing_ref= requireRef(observed.pairing_ref);
  if (next==='paired' && (observed.pairing_ref!==current.pairing_ref || observed.confirmed!==true || observed.revoked===true))
    throw new Error('pairing_not_confirmed');
  if (['smoke_submitted','waiting_for_worker','verified'].includes(next) && observed.request_id!==current.smoke_request_id)
    throw new Error('smoke_inconclusive');
  if (next==='verified') {
    if (observed.outcome!=='completed' || observed.authoritative!==true || observed.claim_worker!==current.worker || observed.cancelled===true)
      throw new Error('smoke_inconclusive');
    changed.claim_receipt = requireRef(observed.claim_receipt);
    changed.result_receipt = requireRef(observed.result_receipt);
  }
  if (next==='paired' && current.pending_write==='approve_pairing') changed.pairing_approval_observed=true;
  delete changed.pending_write;
  delete changed.blocker;
  return {...changed,state:next,cursor:next};
}

// A caller must hold one journal lock across reading, committed-outcome
// reconciliation and mutation; the existing SQLite lock releases on process exit.
export function openFirstWorkerSetup(home, binding) {
  const plan=firstWorkerPlan(binding);
  assertPrivateDir(home);
  const release=acquirePrivateLock(path.join(home,'first-worker-setup-lock.sqlite'),'another first-worker setup is already running');
  const file=fileFor(home);
  function read() {
    let fd;
    try { fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW); }
    catch(e) { if(e.code==='ENOENT') return null; throw e; }
    try {
      const stat=fs.fstatSync(fd);
      if(!stat.isFile() || (stat.mode&0o777)!==0o600 || stat.size>8192 || (process.getuid && stat.uid!==process.getuid()))
        throw new Error('setup journal is not a private file');
      return checkJournal(JSON.parse(fs.readFileSync(fd,'utf8')),plan);
    } finally { fs.closeSync(fd); }
  }
  let current;
  try { current=read(); } catch(error) { release(); throw error; }
  const save = row => { checkJournal(row,plan); writeAtomic(file,JSON.stringify(row)+'\n'); current=row; return {...row}; };
  let open=true;
  const assertOpen=()=>{if(!open) throw new Error('setup journal is closed');};
  return {
    read:()=>{assertOpen();return current&&{...current};},
    start:options=>{assertOpen();return current?{...current}:save(newFirstWorkerSetup(plan,options));},
    advance:(observed,now)=>{assertOpen();if(!current) throw new Error('setup journal not started');return save(advanceFirstWorkerSetup(current,observed,now));},
    close:()=>{if(open){open=false;release();}},
  };
}
