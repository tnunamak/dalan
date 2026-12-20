import fs from 'node:fs';
import path from 'node:path';

// Only an ENOENT for the run root proves absence. A failed nested read/stat
// makes the observed size incomplete, not zero (including an entry that raced).
export function observeLentRunBytes(dir,io=fs) {
  let root;
  try {root=io.lstatSync(dir);} catch(error) {if(error.code==='ENOENT')return 0;throw error;}
  if(!root.isDirectory())throw new Error('not a run directory');
  let bytes=0;
  const walk=d=>{
    for(const name of io.readdirSync(d)) {
      const next=path.join(d,name),seen=io.lstatSync(next);
      if(seen.isDirectory())walk(next);
      else if(seen.isFile())bytes+=seen.size;
    }
  };
  walk(dir);
  return bytes;
}

export function settleLentRetention({terminal,aged,force,now,limits,observe,purgeOutputs,dropRow}) {
  const purged=[],deferred=new Map(),sizes=new Map();
  const hold=(row,code)=>deferred.set(row.id,{id:row.id,state:'retained',code});
  let knownBytes=0;
  for(const row of terminal) {
    try {const bytes=observe(row);sizes.set(row.id,bytes);knownBytes+=bytes;}
    catch {hold(row,'lent_retention_inventory_unavailable');}
  }
  const inventory_complete=deferred.size===0;
  for(const row of terminal) {
    if(deferred.has(row.id))continue;
    const bytes=sizes.get(row.id);
    if(!(force||now-Date.parse(row.ended_at)>limits.logMs||bytes>limits.perRunBytes||knownBytes>limits.totalBytes))continue;
    try {purgeOutputs(row);purged.push(row.id);knownBytes-=bytes;}
    catch {hold(row,'lent_retention_output_cleanup_unconfirmed');}
  }
  for(const row of aged) {
    if(deferred.has(row.id))continue;
    try {if(!sizes.has(row.id))observe(row);}
    catch {hold(row,'lent_retention_inventory_unavailable');continue;}
    try {dropRow(row);}
    catch {hold(row,'lent_retention_row_cleanup_unconfirmed');}
  }
  return {purged,deferred:[...deferred.values()],inventory_complete};
}
