// Rollback is a separate authority decision; v1 history and row counts are descriptive only.
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const record=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
export function rollbackOwnerFacts(state) {
  if(state?.digest_version!==4||!Number.isSafeInteger(state.schema)||state.schema<0||
      !hex(state.fact_digest)||!record(state.fact_shape))return null;
  const shape=Object.entries(state.fact_shape).sort(([a],[b])=>a<b?-1:a>b?1:0);
  if(!shape.length||shape.some(([name,cols])=>!name||!Array.isArray(cols)||!cols.length||
      cols.some(c=>typeof c!=='string'||!c)||new Set(cols).size!==cols.length))return null;
  return {digest_version:4,schema:state.schema,fact_digest:state.fact_digest,fact_shape:Object.fromEntries(shape)};
}
function same(left,right) {
  const a=rollbackOwnerFacts(left),b=rollbackOwnerFacts(right);
  return !!a&&!!b&&JSON.stringify(a)===JSON.stringify(b);
}
export function rollbackStoreRefusal({before,live,proof,oldAbsent=false,liveClear=false,savedClear=false}) {
  if(before===null||live===null) return before===null&&live===null&&oldAbsent===true&&liveClear&&savedClear
    ?null:'rollback_unverified';
  if(!rollbackOwnerFacts(before)||!rollbackOwnerFacts(live))return 'rollback_unverified';
  if(same(before,live))return null;
  if(proof?.version===2&&same(before,proof.before)&&rollbackOwnerFacts(proof.after))
    return same(live,proof.after)?null:'rollback_past_new_commit';
  if(before.schema===live.schema&&JSON.stringify(rollbackOwnerFacts(before).fact_shape)===JSON.stringify(rollbackOwnerFacts(live).fact_shape))
    return 'rollback_past_new_commit';
  return 'rollback_unverified';
}

// Ignore only what this update itself writes: its exact generated catalog, and the install receipt the update rewrites at commit (a rollback
// restores the saved receipt). Never an arbitrary changed config leaf. Ordered entries use the already validated inventory.
export function rollbackConfigEqual(before,live,catalogPath,expectedCatalog,receiptPath=null) {
  if(!Array.isArray(before)||!Array.isArray(live))return false;
  if(JSON.stringify(before)===JSON.stringify(live))return true;
  if(!hex(expectedCatalog)||typeof catalogPath!=='string')return false;
  const current=live.find(entry=>entry.path===catalogPath);
  const catalogOk=current===undefined&&!before.some(entry=>entry.path===catalogPath)||
    current?.type==='file'&&current.mode===0o600&&current.sha256===expectedCatalog;
  const receipt=typeof receiptPath==='string'?live.find(entry=>entry.path===receiptPath):undefined;
  if(receipt&&(receipt.type!=='file'||receipt.mode!==0o600))return false;
  if(!catalogOk)return false;
  const other=entries=>entries.filter(entry=>entry.path!==catalogPath&&entry.path!==receiptPath);
  return JSON.stringify(other(before))===JSON.stringify(other(live));
}
