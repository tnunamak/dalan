import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {BACKUP_STORES} from '../src/backup-complete-payload.mjs';
import {applyStagedCompleteRestore,recoverCompleteRestoreBeforeStartup,reserveWriterAfterCompleteRestore,applyStoppedServiceRestore,reserveUpdateAfterCompleteRestore} from '../src/backup-restore-transaction.mjs';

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

// File-backed sandbox only: SQLite rows stand in for all five storage objects.
// The persistent mutex and atomic CAS here do not qualify real filesystem trees.
const sha=value=>createHash('sha256').update(value).digest('hex');
function disposableService(t) {
  const dir=mkdtempSync(join(tmpdir(),'restore-service-store-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const id='fixture-service', txn='fixture-staged', storage=join(dir,'stores.sqlite'), mutex=join(dir,'fence.sqlite');
  const lockInit=new DatabaseSync(mutex); lockInit.exec('CREATE TABLE fence(id TEXT PRIMARY KEY)'); lockInit.close();
  const dbInit=new DatabaseSync(storage); dbInit.exec(`
    PRAGMA synchronous=FULL;
    CREATE TABLE metadata(k TEXT PRIMARY KEY,v TEXT NOT NULL);
    CREATE TABLE objects(name TEXT,slot TEXT,identity TEXT,bytes TEXT, PRIMARY KEY(name,slot),UNIQUE(identity));
    CREATE TABLE audit(txn TEXT PRIMARY KEY,record TEXT NOT NULL);
  `);
  const members=BACKUP_STORES.map(name=>{
    const bytes='new:'+name, identity='stage-'+name;
    dbInit.prepare('INSERT INTO objects VALUES(?,?,?,?)').run(name,'active','original-'+name,'old:'+name);
    dbInit.prepare('INSERT INTO objects VALUES(?,?,?,?)').run(name,'staged',identity,bytes);
    return {name,identity,sha256:sha(bytes)};
  });
  const receipt={version:1,instance:id,transaction:txn,verified:true,archive_sha256:sha(JSON.stringify(members)),members};
  dbInit.prepare('INSERT INTO metadata VALUES(?,?)').run('staging',JSON.stringify(receipt));
  dbInit.prepare('INSERT INTO metadata VALUES(?,?)').run('installation',JSON.stringify(id)); dbInit.close();

  function open() {
    const db=new DatabaseSync(storage); db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=0');
    const get=k=>{const r=db.prepare('SELECT v FROM metadata WHERE k=?').get(k);return r?JSON.parse(r.v):null;};
    const put=(k,v)=>{if(v===null)db.prepare('DELETE FROM metadata WHERE k=?').run(k);
      else db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)').run(k,JSON.stringify(v));};
    const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}
      catch(error){db.exec('ROLLBACK');throw error;}};
    let held=null,moves=0,afterMove=()=>{};
    const under=token=>{assert.equal(token,held);assert.ok(token);};
    const reserve=(token,instance,role,expected=null)=>tx(()=>{
      under(token);
      assert.equal(get('installation'),instance); assert.equal(get('role'),null);
      assert.equal(get('journal'),null); assert.equal(get('retirement')?.transaction??null,expected);
      const proof={instance,role,exclusive:true,reservation:'reserved-'+role};
      put('role',proof); put('retirement',null); return proof;
    });
    const adapter={
      withStartupLock(instance,body){
        const lock=new DatabaseSync(mutex); lock.exec('PRAGMA busy_timeout=0');
        try{lock.exec('BEGIN EXCLUSIVE');}catch(error){lock.close();throw Object.assign(new Error('fixture service busy'),{code:'fixture_service_busy',cause:error});}
        held={instance};
        try{return body(held);}finally{held=null;try{lock.exec('ROLLBACK');}finally{lock.close();}}
      },
      checkStopped(token,instance){under(token);return {instance:get('installation'),stopped:get('role')===null,
        exclusive:true,startupBound:token.instance===instance};},
      inspect(token,name){under(token);return Object.assign({active:null,staged:null,escrow:null},
        Object.fromEntries(db.prepare('SELECT slot,identity FROM objects WHERE name=?').all(name).map(row=>[row.slot,row.identity])));},
      readVerifiedStaging(token){under(token);return get('staging');},
      readStagedMember(token,name){under(token); const stage=db.prepare("SELECT identity,bytes FROM objects WHERE name=? AND slot='staged'").get(name);
        return stage?{instance:id,transaction:txn,name,identity:stage.identity,sha256:sha(stage.bytes)}:null;},
      readJournal(token){under(token);return get('journal');},
      readStartupRetirement(token){under(token);return get('retirement');},
      writeJournalDurably(token,row){under(token);return tx(()=>{
        const prior=get('journal');
        assert.equal(prior?.phase??null,row.phase==='pending'?null:'pending');
        if(prior)assert.deepEqual({...prior,phase:row.phase},row);
        put('journal',row);
      });},
      renameDurably(token,name,from,to,expected){under(token);tx(()=>{
        const changed=db.prepare('UPDATE objects SET slot=? WHERE name=? AND slot=? AND identity=?').run(to,name,from,expected);
        assert.equal(changed.changes,1);
      });afterMove(++moves);},
      retireJournalDurably(token,row){under(token);tx(()=>{
        assert.deepEqual(get('journal'),row); assert.equal(get('retirement'),null);
        db.prepare('INSERT INTO audit VALUES(?,?)').run(row.transaction,JSON.stringify(row));
        put('retirement',row);put('journal',null);
      });},
      reserveStoppedWriter:(token,instance,txn)=>reserve(token,instance,'writer',txn),
      reserveStoppedUpdate:(token,instance)=>reserve(token,instance,'update'),
    };
    return {adapter,db,get,close:()=>db.close(),afterMove:fn=>{afterMove=fn;},
      readWriter:()=>get('role')?.role==='writer'&&!get('journal')&&!get('retirement')
        ?BACKUP_STORES.map(name=>db.prepare("SELECT bytes FROM objects WHERE name=? AND slot='active'").get(name)?.bytes):null};
  }
  return {open,id,txn};
}

test('service storage: partial staged capture and wrong stopped installation write nothing',t=>{
  const f=disposableService(t), s=f.open(); t.after(s.close);
  assert.throws(()=>applyStoppedServiceRestore({},f.id,f.txn),{code:'restore_fence_unverified'});
  assert.throws(()=>applyStoppedServiceRestore(s.adapter,'other-install',f.txn),{code:'restore_fence_unverified'});
  s.db.prepare("UPDATE objects SET bytes='corrupt' WHERE name='artifacts' AND slot='staged'").run();
  assert.throws(()=>applyStoppedServiceRestore(s.adapter,f.id,f.txn),{code:'restore_staging_unverified'});
  assert.equal(s.get('journal'),null);
  assert.equal(s.db.prepare("SELECT count(*) n FROM objects WHERE slot='active' AND bytes LIKE 'old:%'").get().n,5);
  assert.equal(s.readWriter(),null);
});

test('service storage: a lost move reply stays invisible and recovery atomically exposes the complete old set',t=>{
  const f=disposableService(t);
  const s=f.open();
  s.afterMove(n=>{
    const other=f.open();
    try{
      assert.equal(other.readWriter(),null);
      assert.throws(()=>reserveUpdateAfterCompleteRestore(other.adapter,f.id),{code:'fixture_service_busy'});
      assert.throws(()=>reserveWriterAfterCompleteRestore(other.adapter,f.id),{code:'fixture_service_busy'});
    } finally {other.close();}
    if(n===4)throw new Error('fixture lost move reply');
  });
  assert.throws(()=>applyStoppedServiceRestore(s.adapter,f.id,f.txn),/fixture lost move reply/);
  s.close();
  const reboot=f.open();t.after(reboot.close);
  assert.equal(reboot.get('journal').phase,'pending');
  assert.equal(reboot.readWriter(),null);
  assert.throws(()=>reserveUpdateAfterCompleteRestore(reboot.adapter,f.id),{code:'restore_transaction_exists'});
  assert.equal(reserveWriterAfterCompleteRestore(reboot.adapter,f.id).recovery,'rolled_back');
  assert.deepEqual(reboot.readWriter(),BACKUP_STORES.map(name=>'old:'+name));
  assert.equal(reboot.get('retirement'),null);
  assert.equal(JSON.parse(reboot.db.prepare('SELECT record FROM audit WHERE txn=?').get(f.txn).record).phase,'rolled_back');
});

test('service storage: committed set and writer/update exclusion survive reopening all fixture connections',t=>{
  const f=disposableService(t);
  const s=f.open();
  assert.equal(applyStoppedServiceRestore(s.adapter,f.id,f.txn).phase,'committed'); s.close();
  const reboot=f.open();
  assert.equal(reboot.readWriter(),null);
  assert.throws(()=>reserveUpdateAfterCompleteRestore(reboot.adapter,f.id),{code:'restore_transaction_exists'});
  assert.equal(reserveWriterAfterCompleteRestore(reboot.adapter,f.id).recovery,'committed'); reboot.close();
  const next=f.open(); t.after(next.close);
  assert.deepEqual(next.readWriter(),BACKUP_STORES.map(name=>'new:'+name));
  assert.equal(JSON.parse(next.db.prepare('SELECT record FROM audit WHERE txn=?').get(f.txn).record).phase,'committed');
  assert.throws(()=>reserveUpdateAfterCompleteRestore(next.adapter,f.id),{code:'restore_fence_unverified'});
  assert.throws(()=>applyStoppedServiceRestore(next.adapter,f.id,f.txn),{code:'restore_fence_unverified'});

  const other=disposableService(t), updater=other.open();
  assert.equal(reserveUpdateAfterCompleteRestore(updater.adapter,other.id).role,'update'); updater.close();
  const blocked=other.open();t.after(blocked.close);
  assert.equal(blocked.readWriter(),null);
  assert.throws(()=>reserveWriterAfterCompleteRestore(blocked.adapter,other.id),{code:'restore_fence_unverified'});
  assert.throws(()=>applyStoppedServiceRestore(blocked.adapter,other.id,other.txn),{code:'restore_fence_unverified'});
});
