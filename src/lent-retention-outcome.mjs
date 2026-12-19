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
  try {walk(dir);}
  catch(error) {
    throw Object.assign(new Error('Lent run inventory is incomplete.',{cause:error}),{
      code:error?.code,known_bytes_lower_bound:bytes,
    });
  }
  return bytes;
}

export function settleLentRetention({terminal,aged,force,now,limits,observe,purgeOutputs,dropRow}) {
  const purged=[],deferred=new Map(),sizes=new Map();
  const hold=(row,code)=>deferred.set(row.id,{id:row.id,state:'retained',code});
  let knownBytes=0,known_bytes_lower_bound=0;
  const addLowerBound=bytes=>{
    if(Number.isSafeInteger(bytes)&&bytes>=0)
      known_bytes_lower_bound=Math.min(Number.MAX_SAFE_INTEGER,known_bytes_lower_bound+bytes);
  };
  const inventory=row=>{
    if(sizes.has(row.id)||deferred.has(row.id))return;
    try {
      const bytes=observe(row);
      if(!Number.isSafeInteger(bytes)||bytes<0)throw new Error('invalid lent byte observation');
      sizes.set(row.id,bytes);
      addLowerBound(bytes);
    } catch(error) {
      addLowerBound(error?.known_bytes_lower_bound);
      hold(row,'lent_retention_inventory_unavailable');
    }
  };
  // Observe the complete scope, including already-output-purged rows, before cleanup.
  for(const row of terminal) {inventory(row);knownBytes+=sizes.get(row.id)??0;}
  for(const row of aged) inventory(row);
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
    try {dropRow(row);}
    catch {hold(row,'lent_retention_row_cleanup_unconfirmed');}
  }
  return {purged,deferred:[...deferred.values()],inventory_complete,known_bytes_lower_bound};
}
