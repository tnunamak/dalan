// Pure presentation of caller-supplied, already authorized wait results.
// This module never reads a job, starts a wait, stops a process, or marks a result read.
export const WAIT_BATCH_MAX=20;
const STATUSES=new Set(['finished','question','blocker','cancelled','worker_break','timeout']);
const urgent=['question','blocker','timeout','worker_break','cancelled','finished'];
const CODES={finished:0,question:3,blocker:3,cancelled:4,worker_break:5,timeout:124};

export function summarizeWaitResults(entries) {
  if(!Array.isArray(entries)||entries.length<1||entries.length>WAIT_BATCH_MAX) throw new Error('Wait summary requires one to twenty results.');
  const ids=new Set();
  for(const entry of entries){
    if(typeof entry?.id!=='string'||!entry.id||ids.has(entry.id))throw new Error('Wait summary requires distinct result IDs.');
    if(!STATUSES.has(entry.result?.status))throw new Error('Wait summary requires a recognized state.');
    ids.add(entry.id);
  }
  const open=entries.filter(({result})=>result.status==='timeout'||result.status==='question').map(({id})=>id);
  const status=urgent.find(state=>entries.some(({result})=>result.status===state));
  return {status,jobs:entries.map(({result})=>result),open,exitCode:CODES[status]};
}
