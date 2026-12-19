// Crash-safe phase protocol for five staged stores. No live path resolver,
// startup hook or service adapter is installed here. Adapters must provide
// pinned-directory identity checks, durable CAS renames and a common storage
// lock covering this operation AND service startup.
import {isDeepStrictEqual} from 'node:util';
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

function applyFenced(adapter,fence,check,{instance,transaction,stores}){
  const row=validate({version:1,instance,transaction,stores,phase:'pending'});
  if(adapter.readJournal(fence)!==null||
     (typeof adapter.readStartupRetirement==='function'&&adapter.readStartupRetirement(fence)!==null))
    fail('restore_transaction_exists','recover the existing install transaction first');
  finalState(adapter,fence,check,row,'old');
  write(adapter,fence,check,row,'pending');
  for(const e of row.stores){
    if(e.old!==null)move(adapter,fence,check,e,'active','escrow',e.old);
    move(adapter,fence,check,e,'staged','active',e.next);
  }
  finalState(adapter,fence,check,row,'new');
  return write(adapter,fence,check,row,'committed');
}

export function applyStagedCompleteRestore(adapter,{instance,transaction,stores}){
  return fenced(adapter,instance,(fence,check)=>applyFenced(adapter,fence,check,{instance,transaction,stores}));
}

const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const needServiceStorage=adapter=>{
  if(['readStartupRetirement','retireJournalDurably','reserveStoppedWriter','reserveStoppedUpdate',
      'readVerifiedStaging','readStagedMember'].some(fn=>typeof adapter?.[fn]!=='function'))
    fail('restore_fence_unverified','exact service storage, retirement and writer/update fencing are required');
};

// Internal service integration boundary, not a command or an installed adapter.
// Only the service-owned backend may open the authenticated archive and issue
// the verified staging receipt. A caller supplies no paths, identities or seals.
export function applyStoppedServiceRestore(adapter,instance,transaction){
  needServiceStorage(adapter);
  return fenced(adapter,instance,(fence,check)=>{
    if(!key(transaction))fail('restore_staging_unverified','restore transaction identity is missing');
    const r=adapter.readVerifiedStaging(fence,instance,transaction);
    if(r?.version!==1||r.verified!==true||r.instance!==instance||r.transaction!==transaction||
       !digest(r.archive_sha256)||!Array.isArray(r.members)||r.members.length!==BACKUP_STORES.length)
      fail('restore_staging_unverified','no verified exact five-store archive staging receipt');
    const stores=BACKUP_STORES.map((name,i)=>{
      check();
      const member=r.members[i], actual=adapter.readStagedMember(fence,name);
      const local=adapter.inspect(fence,name);
      if(member?.name!==name||!key(member.identity)||!digest(member.sha256)||
         actual?.instance!==instance||actual.transaction!==transaction||actual.name!==name||
         actual.identity!==member.identity||actual.sha256!==member.sha256||local?.staged!==member.identity)
        fail('restore_staging_unverified','unverified staged store: '+name);
      return {name,old:local.active,next:member.identity};
    });
    return applyFenced(adapter,fence,check,{instance,transaction,stores});
  });
}

// Update and startup reserve different exclusive roles under the SAME
// installed-instance lock. Update does not recover, retire or erase an
// outstanding restore; recovery/startup must resolve it first.
export function reserveUpdateAfterCompleteRestore(adapter,instance){
  needServiceStorage(adapter);
  return fenced(adapter,instance,(fence,check)=>{
    if(adapter.readJournal(fence)!==null||adapter.readStartupRetirement(fence)!==null)
      fail('restore_transaction_exists','resolve the restore before reserving a service update');
    check();
    const r=adapter.reserveStoppedUpdate(fence,instance);
    if(r?.instance!==instance||r.role!=='update'||r.exclusive!==true||!key(r.reservation))
      fail('restore_fence_unverified','exact service-update reservation was not verified');
    return {instance,reservation:r.reservation,role:'update'};
  });
}

function recoverFenced(adapter,instance,fence,check){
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
}

// Read back the exact terminal state without retiring audit evidence or authorizing a writer.
export function recoverCompleteRestoreBeforeStartup(adapter,instance){
  return fenced(adapter,instance,(fence,check)=>recoverFenced(adapter,instance,fence,check));
}

// The unmounted startup boundary. Nothing here starts a service. The eventual installed
// adapter must share the lock with every writer and restore path, and keep a reservation
// exclusive beyond this callback. All adapter methods are synchronous durable operations.
export function reserveWriterAfterCompleteRestore(adapter,instance){
  if(typeof adapter?.retireJournalDurably!=='function'||typeof adapter?.readStartupRetirement!=='function'||
     typeof adapter?.reserveStoppedWriter!=='function')
    fail('restore_fence_unverified','startup reservation and durable journal retirement are required');
  return fenced(adapter,instance,(fence,check)=>{
    const row=recoverFenced(adapter,instance,fence,check);
    const expected=row===null?null:structuredClone(row);
    if(expected!==null){
      check();
      // CAS the exact terminal journal into durable audit retention and an
      // outstanding startup obligation as one adapter transaction. A lost
      // reply aborts this attempt; the next startup must read that obligation.
      adapter.retireJournalDurably(fence,structuredClone(expected));
    }
    check();
    const retirement=adapter.readStartupRetirement(fence);
    if(adapter.readJournal(fence)!==null||(expected!==null&&!isDeepStrictEqual(retirement,expected)))
      fail('restore_transaction_quarantined','terminal retirement was not verified');
    if(retirement!==null){
      const retained=validate(retirement);
      if(retained.instance!==instance||!terminal.has(retained.phase))
        fail('restore_transaction_quarantined','startup retirement has the wrong installation or phase');
      finalState(adapter,fence,check,retained,retained.phase==='committed'?'new':'old');
    }
    check();
    // The adapter consumes this exact outstanding obligation and binds the
    // writer atomically; audit retention survives the consumed obligation.
    const reservation=adapter.reserveStoppedWriter(fence,instance,retirement?.transaction??null);
    if(reservation?.instance!==instance||reservation.exclusive!==true||!key(reservation.reservation))
      fail('restore_fence_unverified','exact startup writer reservation was not verified');
    return {reservation:reservation.reservation,instance,recovery:retirement?.phase??null};
  });
}
