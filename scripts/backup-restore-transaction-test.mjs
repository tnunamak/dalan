import assert from 'node:assert/strict';
import test from 'node:test';
import {BACKUP_STORES} from '../src/backup-complete-payload.mjs';
import {applyStagedCompleteRestore,recoverCompleteRestoreBeforeStartup,reserveWriterAfterCompleteRestore} from '../src/backup-restore-transaction.mjs';

const instance='fixture-instance';
const plan={instance,transaction:'fixture-txn',stores:BACKUP_STORES.map((name,i)=>({name,old:i===2?null:'old-'+i,next:'new-'+i}))};
const clone=x=>structuredClone(x);
// Durable-state fixture: each event can crash immediately before it or
// after persistence but before reply. A restart loses only the lock.
function fixture(){
  let journal=null,lock=null,events=0,crashAt=null,when=null,stopped=true,leaseInstance=instance;
  const rows=Object.fromEntries(plan.stores.map(e=>[e.name,{active:e.old,staged:e.next,escrow:null}]));
  const effect=fn=>{
    const event=++events;
    if(event===crashAt&&when==='before')throw new Error('fixture crash');
    const result=fn();
    if(event===crashAt&&when==='after')throw new Error('fixture crash');
    return result;
  };
  const access=f=>assert.equal(f,lock);
  const api={
    withStartupLock:(id,body)=>{ assert.equal(lock,null);lock={id};try{return body(lock);}finally{lock=null;} },
    checkStopped:f=>{access(f);return {instance:leaseInstance,stopped,exclusive:true,startupBound:true};},
    readJournal:f=>{access(f);return clone(journal);},
    writeJournalDurably:(f,next)=>{access(f);return effect(()=>{journal=clone(next);});},
    inspect:(f,store)=>{access(f);return clone(rows[store]);},
    renameDurably:(f,store,from,to,id)=>{access(f);return effect(()=>{ const row=rows[store];assert.equal(row[from],id);assert.equal(row[to],null);row[to]=row[from];row[from]=null; });},
  };
  return {api,rows,read:()=>journal,events:()=>events,inject:(n,side)=>{crashAt=n;when=side;},
    wrongInstance:()=>{leaseInstance='other-instance';},startService:()=>{stopped=false;},
    expectOld:()=>assert.deepEqual(Object.values(rows).map(x=>x.active),plan.stores.map(x=>x.old)),
    expectNew:()=>assert.deepEqual(Object.values(rows).map(x=>x.active),plan.stores.map(x=>x.next))};
}
test('all five stores switch only under one fenced durable transaction',()=>{
  const f=fixture();const receipt=applyStagedCompleteRestore(f.api,plan);
  assert.equal(receipt.phase,'committed');f.expectNew();
  assert.equal(recoverCompleteRestoreBeforeStartup(f.api,instance).phase,'committed');
});
test('every write/rename crash, including a lost commit reply, restores one complete set',()=>{
  const n=fixture();applyStagedCompleteRestore(n.api,plan);
  for(let i=1;i<=n.events();i++)for(const side of ['before','after']){
    const f=fixture();f.inject(i,side);assert.throws(()=>applyStagedCompleteRestore(f.api,plan),/fixture crash/);
    const receipt=recoverCompleteRestoreBeforeStartup(f.api,instance);
    if(receipt?.phase==='committed'){assert.equal(i,n.events());assert.equal(side,'after');f.expectNew();}
    else f.expectOld();
  }
});
test('rollback can itself crash or lose a reply, then startup recovers again',()=>{
  // Nine moves then journal commit: crash before commit with all five new.
  for(let i=12;i<=21;i++)for(const side of ['before','after']){
    const f=fixture();f.inject(11,'before');assert.throws(()=>applyStagedCompleteRestore(f.api,plan),/fixture crash/);
    f.inject(i,side);assert.throws(()=>recoverCompleteRestoreBeforeStartup(f.api,instance),/fixture crash/);
    assert.equal(recoverCompleteRestoreBeforeStartup(f.api,instance).phase,'rolled_back');f.expectOld();
  }
});
test('running or wrong install refuses without changing any store; bad identity stays quarantined',()=>{
  for(const block of ['startService','wrongInstance']){
    const f=fixture();f[block]();assert.throws(()=>applyStagedCompleteRestore(f.api,plan),{code:'restore_fence_unverified'});
    f.expectOld();assert.equal(f.events(),0);
  }
  const f=fixture();f.inject(3,'after');assert.throws(()=>applyStagedCompleteRestore(f.api,plan),/fixture crash/);
  f.rows.database.active='unknown-object';
  assert.throws(()=>recoverCompleteRestoreBeforeStartup(f.api,instance),{code:'restore_transaction_quarantined'});
  assert.equal(f.read().phase,'pending');
  assert.equal(f.rows.database.active,'unknown-object');
});

test('actual staged fixture trees roll back after an interrupted rename under the test startup lock', async()=>{
  const fs=await import('node:fs'), path=await import('node:path');
  const root=fs.mkdtempSync(path.join(process.env.TMPDIR??process.cwd(),'fixture-restore-tree-'));
  const journal=path.join(root,'journal'), lockFile=path.join(root,'owner-startup.lock');
  const identity=target=>{try{const s=fs.lstatSync(target,{bigint:true});assert.ok(s.isDirectory()&&!s.isSymbolicLink());return 'inode-'+s.ino.toString();}catch(error){if(error.code==='ENOENT')return null;throw error;}};
  const flush=dir=>{const fd=fs.openSync(dir,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}};
  const slot=(store,name)=>path.join(root,store,name);
  const stores=BACKUP_STORES.map(name=>{
    fs.mkdirSync(slot(name,'active'),{recursive:true});
    fs.mkdirSync(slot(name,'staged'));
    fs.writeFileSync(path.join(slot(name,'active'),'fixture'),'old');
    fs.writeFileSync(path.join(slot(name,'staged'),'fixture'),'new');
    return {name,old:identity(slot(name,'active')),next:identity(slot(name,'staged'))};
  });
  let lock=null,moves=0,failAt=4;
  const checked=f=>assert.equal(lock,f);
  const api={
    withStartupLock:(id,fn)=>{
      const fd=fs.openSync(lockFile,'wx');
      lock={id};
      try{return fn(lock);}finally{lock=null;fs.closeSync(fd);fs.unlinkSync(lockFile);}
    },
    checkStopped:(f,id)=>{checked(f);assert.ok(fs.existsSync(lockFile));return {instance:id,stopped:true,exclusive:true,startupBound:true};},
    inspect:(f,name)=>{checked(f);return Object.fromEntries(['active','staged','escrow'].map(s=>[s,identity(slot(name,s))]));},
    renameDurably:(f,name,from,to,expected)=>{
      checked(f);assert.equal(identity(slot(name,from)),expected);assert.equal(identity(slot(name,to)),null);
      fs.renameSync(slot(name,from),slot(name,to));flush(path.join(root,name));
      if(++moves===failAt)throw new Error('fixture interruption after durable rename');
    },
    readJournal:f=>{checked(f);return fs.existsSync(journal)?JSON.parse(fs.readFileSync(journal,'utf8')):null;},
    writeJournalDurably:(f,row)=>{
      checked(f);const fd=fs.openSync(journal+'.tmp','wx',0o600);
      try{fs.writeFileSync(fd,JSON.stringify(row));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      fs.renameSync(journal+'.tmp',journal);flush(root);
    },
  };
  try{
    assert.throws(()=>applyStagedCompleteRestore(api,{...plan,stores}),/fixture interruption/);
    assert.equal(recoverCompleteRestoreBeforeStartup(api,instance).phase,'rolled_back');
    for(const {name} of stores){assert.equal(fs.readFileSync(path.join(slot(name,'active'),'fixture'),'utf8'),'old');
      assert.equal(fs.readFileSync(path.join(slot(name,'staged'),'fixture'),'utf8'),'new');}
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

function startupFixture(){
  const f=fixture(), {api,rows}=f;
  let retired=null, reserved=0, retireMode=null, attemptedUnderRestore=false;
  let retiredActive=false, pendingRetirement=null;
  const read=api.readJournal, write=api.writeJournalDurably;
  api.readJournal=fence=>{
    const row=read(fence);
    return retiredActive?null:row;
  };
  api.writeJournalDurably=(fence,next)=>{
    // Attempt startup while an active restore owns this very lock.
    if(next.phase==='pending'&&!attemptedUnderRestore){
      attemptedUnderRestore=true;
      assert.throws(()=>reserveWriterAfterCompleteRestore(api,instance));
    }
    return write(fence,next);
  };
  api.retireJournalDurably=(fence,row)=>{
    assert.deepEqual(read(fence),row);
    if(retireMode==='before') throw new Error('fixture lost retirement');
    retired=clone(row); pendingRetirement=clone(row); retiredActive=true;
    if(retireMode==='after') throw new Error('fixture lost retirement');
  };
  api.readStartupRetirement=fence=>{
    assert.equal(api.readJournal(fence),null);
    return retireMode==='mismatch'?{...pendingRetirement,instance:'wrong-install'}:clone(pendingRetirement);
  };
  api.reserveStoppedWriter=(fence,id,txn)=>{
    assert.equal(id,instance);
    assert.equal(api.readJournal(fence),null);
    assert.equal(reserved,0);
    assert.equal(txn,pendingRetirement?.transaction??null);
    pendingRetirement=null;
    reserved++;
    f.startService(); // Only a simulation: the reservation now blocks restore and further startup.
    return {instance:id,exclusive:true,reservation:'fixture-writer'};
  };
  return {...f,rows,reserved:()=>reserved,attempted:()=>attemptedUnderRestore,retireMode:mode=>{retireMode=mode;},
    retired:()=>clone(retired)};
}

test('restore and startup share one fence; the exact committed set is read back and retired before the writer binds',()=>{
  const f=startupFixture();
  assert.equal(applyStagedCompleteRestore(f.api,plan).phase,'committed');
  assert.equal(f.attempted(),true);
  assert.equal(f.reserved(),0);
  assert.deepEqual(reserveWriterAfterCompleteRestore(f.api,instance),{instance,reservation:'fixture-writer',recovery:'committed'});
  assert.equal(f.retired().instance,instance);
  f.expectNew();
  assert.throws(()=>reserveWriterAfterCompleteRestore(f.api,instance),{code:'restore_fence_unverified'});
  assert.throws(()=>applyStagedCompleteRestore(f.api,plan),{code:'restore_fence_unverified'});
});

test('ambiguous or interrupted recovery cannot authorize startup; exact retried rollback can',()=>{
  const f=startupFixture();
  f.inject(3,'after'); assert.throws(()=>applyStagedCompleteRestore(f.api,plan),/fixture crash/);
  const saved=f.rows.database.active;
  f.rows.database.active='unknown-object';
  assert.throws(()=>reserveWriterAfterCompleteRestore(f.api,instance),{code:'restore_transaction_quarantined'});
  assert.equal(f.reserved(),0); assert.equal(f.events(),3);
  f.rows.database.active=saved;
  f.inject(4,'after');
  assert.throws(()=>reserveWriterAfterCompleteRestore(f.api,instance),/fixture crash/);
  assert.equal(f.reserved(),0);
  assert.equal(reserveWriterAfterCompleteRestore(f.api,instance).recovery,'rolled_back');
  f.expectOld();
});

test('wrong instance and lost or mismatched journal retirement send no startup reservation',()=>{
  for(const mode of ['before','after','mismatch']){
    const f=startupFixture();
    applyStagedCompleteRestore(f.api,plan);
    assert.throws(()=>reserveWriterAfterCompleteRestore(f.api,'bad-install'),{code:'restore_fence_unverified'});
    f.retireMode(mode);
    assert.throws(()=>reserveWriterAfterCompleteRestore(f.api,instance),
      mode==='mismatch'?{code:'restore_transaction_quarantined'}:/fixture lost retirement/);
    assert.equal(f.reserved(),0);
    f.expectNew();
  }
});

test('a restart after a lost retirement reply must re-read old obligation and all five active stores',()=>{
  const f=startupFixture();
  applyStagedCompleteRestore(f.api,plan);
  f.retireMode('after');
  assert.throws(()=>reserveWriterAfterCompleteRestore(f.api,instance),/fixture lost retirement/);
  f.retireMode(null);
  const unchanged=f.events();
  assert.throws(()=>applyStagedCompleteRestore(f.api,plan),{code:'restore_transaction_exists'});
  assert.equal(f.events(),unchanged,'no new restore can eclipse the outstanding retirement');
  const active=f.rows.artifacts.active;
  f.rows.artifacts.active='unknown-object';
  assert.throws(()=>reserveWriterAfterCompleteRestore(f.api,instance),{code:'restore_transaction_quarantined'});
  assert.equal(f.reserved(),0);
  f.rows.artifacts.active=active;
  assert.equal(reserveWriterAfterCompleteRestore(f.api,instance).recovery,'committed');
  assert.equal(f.retired().phase,'committed','audit receipt survives the writer reservation');
  f.expectNew();
});
