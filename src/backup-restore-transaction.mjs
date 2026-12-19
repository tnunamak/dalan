// Crash-safe phase protocol for five staged stores. No live path resolver,
// startup hook or service adapter is installed here. Adapters must provide
// pinned-directory identity checks, durable CAS renames and a common storage
// lock covering this operation AND service startup.
import {BACKUP_STORES} from './backup-complete-payload.mjs';

const slots=Object.freeze(['active','staged','escrow']);
const fail=(code,detail)=>{throw Object.assign(new Error(code+': '+detail),{code});};
const key=value=>typeof value==='string'&&/^[0-9A-Za-z_-]{1,128}$/.test(value);
const terminal=new Set(['committed','rolled_back']);

function validate(row){
  if(!row||row.version!==1||!key(row.instance)||!key(row.transaction)||
     !['pending','committed','rolled_back'].includes(row.phase)||!Array.isArray(row.stores)||row.stores.length!==BACKUP_STORES.length||
     !row.stores.every((e,i)=>e?.name===BACKUP_STORES[i]&&(e.old===null||key(e.old))&&key(e.next)&&e.old!==e.next))
    fail('restore_transaction_quarantined','journal binding or store identity is invalid');
  return row;
}

function fenced(adapter,instance,body){
  if(!key(instance)||typeof adapter?.withStartupLock!=='function')
    fail('restore_fence_unverified','a service-start fencing adapter is required');
  return adapter.withStartupLock(instance,fence=>{
    const check=()=>{
      const receipt=adapter.checkStopped(fence,instance);
      if(receipt?.instance!==instance||receipt.stopped!==true||receipt.exclusive!==true||receipt.startupBound!==true)
        fail('restore_fence_unverified','stopped exact installation and shared startup fence were not verified');
    };
    check();
    return body(fence,check);
  });
}

function arrangement(adapter,fence,check,entry){
  check();
  const a=adapter.inspect(fence,entry.name);
  if(!a||!slots.every(s=>a[s]===null||key(a[s])))
    fail('restore_transaction_quarantined','store identity unavailable: '+entry.name);
  const {old,next}=entry;
  if(a.active===old&&a.staged===next&&a.escrow===null)return 'old';
  if(old!==null&&a.active===null&&a.staged===next&&a.escrow===old)return 'saved';
  if(a.active===next&&a.staged===null&&a.escrow===old)return 'new';
  fail('restore_transaction_quarantined','unexpected store identity: '+entry.name);
}

function move(adapter,fence,check,entry,from,to,id){
  check();
  // Atomic no-clobber rename, exact expected source identity and fsync of both
  // parents. Any lost reply is a crash; startup recovery re-reads all slots.
  adapter.renameDurably(fence,entry.name,from,to,id);
}

function finalState(adapter,fence,check,row,where){
  for(const e of row.stores)if(arrangement(adapter,fence,check,e)!==where)
    fail('restore_transaction_quarantined','terminal journal conflicts with store: '+e.name);
}

function write(adapter,fence,check,row,phase){
  check();
  const next={...row,phase};
  // A durable, atomic journal CAS. Both success and exception may have a
  // durable outcome; the caller must not guess or release the startup gate.
  adapter.writeJournalDurably(fence,next);
  return next;
}

export function applyStagedCompleteRestore(adapter,{instance,transaction,stores}){
  return fenced(adapter,instance,(fence,check)=>{
    const row=validate({version:1,instance,transaction,stores,phase:'pending'});
    if(adapter.readJournal(fence)!==null)
      fail('restore_transaction_exists','recover the existing install transaction first');
    finalState(adapter,fence,check,row,'old');
    write(adapter,fence,check,row,'pending');
    for(const e of row.stores){
      if(e.old!==null)move(adapter,fence,check,e,'active','escrow',e.old);
      move(adapter,fence,check,e,'staged','active',e.next);
    }
    finalState(adapter,fence,check,row,'new');
    return write(adapter,fence,check,row,'committed');
  });
}

// Startup must use this entry under the same special lock, before opening the
// installation. A verified terminal receipt still needs to be durably retired
// by the future startup adapter before opening the service and allowing changes.
// This standalone slice does not clear or delete audit evidence. Pending always rolls back, including a crash after the last
// swap but before commit; committed is never guessed from file presence.
export function recoverCompleteRestoreBeforeStartup(adapter,instance){
  return fenced(adapter,instance,(fence,check)=>{
    const existing=adapter.readJournal(fence);
    if(existing===null)return null;
    const row=validate(existing);
    if(row.instance!==instance)fail('restore_transaction_quarantined','journal belongs to another installation');
    if(terminal.has(row.phase)){
      finalState(adapter,fence,check,row,row.phase==='committed'?'new':'old');
      return row;
    }
    // Refuse before any recovery move if even one store cannot be identified.
    for(const e of row.stores)arrangement(adapter,fence,check,e);
    for(const e of row.stores.slice().reverse()){
      let found=arrangement(adapter,fence,check,e);
      if(found==='new'){
        move(adapter,fence,check,e,'active','staged',e.next);
        found=arrangement(adapter,fence,check,e);
      }
      if(found==='saved') move(adapter,fence,check,e,'escrow','active',e.old);
    }
    finalState(adapter,fence,check,row,'old');
    return write(adapter,fence,check,row,'rolled_back');
  });
}
