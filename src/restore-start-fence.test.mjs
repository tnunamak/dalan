import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {test} from 'node:test';
import {Store} from './store.mjs';
const fileName='bridge.db';
const makeRoot=t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'restore-fence-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
};

test('Store does not create canonical when only retained restore data exists',t=>{
  const root=makeRoot(t),file=path.join(root,fileName);
  fs.writeFileSync(file+'.replaced-20261219T150000Z','inert prior Store');
  assert.throws(()=>new Store(file),{code:'restore_recovery_required'});
  assert(!fs.existsSync(file));
});

test('Store preserves a staged restore and blocks even with canonical present',t=>{
  const root=makeRoot(t),file=path.join(root,fileName);
  const baseline=new Store(file); baseline.db.close();
  const stage=path.join(root,'.restore-stage-Dummy9');
  fs.mkdirSync(stage);fs.writeFileSync(path.join(stage,fileName),'inert staged Store');
  assert.throws(()=>new Store(file),{code:'restore_recovery_required'});
  assert.equal(fs.readFileSync(path.join(stage,fileName),'utf8'),'inert staged Store');
});

import {activateRestoredTree,activateStagedDatabase,assertBridgeDatabaseOpen,openBridgeDatabase,provisionEmptyBridgeDatabase,withBridgeDatabaseNamespace,withRestoreTreeNamespace} from './restore-start-fence.mjs';
const err=code=>Object.assign(new Error(code),{code});
function syntheticFs(names, {fault=-1,landed=false,syncFault=null}={}) {
  const nodes=new Map(names), renames=[], syncs=[];
  const stat=(name)=>{
    if(!nodes.has(name))throw err('ENOENT');
    const kind=nodes.get(name);
    return {isFile:()=>kind!=='dir',isSymbolicLink:()=>false,nlink:1,size:kind==='proof'?0:10,mode:0o600,uid:process.getuid()};
  };
  return {nodes,renames,syncs,io:{
    lstatSync:stat,
    readdirSync(dir){stat(dir);return [...nodes.keys()].filter(name=>name!==dir&&path.dirname(name)===dir).map(name=>path.basename(name));},
    renameSync(source,target){
      const step=renames.push([source,target])-1;
      if(step===fault&&!landed)throw err('EIO');
      stat(source);nodes.set(target,nodes.get(source));nodes.delete(source);
      if(step===fault)throw err('EIO');
    },
    openSync(file,flags) {
      if(flags&fs.constants.O_CREAT){assert(!nodes.has(file));nodes.set(file,'proof');}
      else stat(file);
      return file;
    },
    fsyncSync(file){syncs.push(file);if(file===syncFault)throw err('EIO');},
    fchmodSync(){},
    closeSync(){},
  }};
}
const dir='/fake/.local/share/dalan', db=dir+'/bridge.db', aside=db+'.replaced-20261219T150000Z';
const stage=dir+'/.restore-stage-Dummy9', staged=stage+'/bridge.db';
const receipt=dir+'/.restore-complete-'+path.basename(aside);
const tails=['','-wal','-shm','-journal'];
const sourceNodes=()=>[[dir,'dir'],[stage,'dir'],[staged,'new'],...tails.map(tail=>[db+tail,'old'+tail])];

test('fake low-level restore stops at each failed move and never claims rollback or completion',()=>{
  for(let fault=0;fault<5;fault++)for(const landed of [false,true]){
    const f=syntheticFs(sourceNodes(),{fault,landed});
    assert.throws(()=>activateStagedDatabase({db,aside,staged,io:f.io}),{code:'restore_recovery_required'});
    assert.equal(f.renames.length,fault+1);
    assert.equal(f.nodes.has(receipt),false);
    assert.equal(f.nodes.has(stage),true);
    assert.equal([...f.nodes.values()].filter(v=>v==='new').length,1);
    for(const tail of tails)assert([...f.nodes.values()].includes('old'+tail));
    assert.throws(()=>assertBridgeDatabaseOpen(db,{allowPristine:true,io:f.io}),{code:'restore_recovery_required'});
  }
});
test('fake successful swap proves its retained aside only after both directory barriers',()=>{
  const f=syntheticFs(sourceNodes());
  activateStagedDatabase({db,aside,staged,io:f.io});
  assert.equal(f.nodes.get(db),'new');
  assert.deepEqual(f.syncs,[staged,dir,stage,receipt,dir]);
  f.nodes.delete(stage); // verified empty stage cleanup, modeled without filesystem mutation
  assert.equal(assertBridgeDatabaseOpen(db,{io:f.io}),true);
  f.nodes.delete(receipt);
  assert.throws(()=>assertBridgeDatabaseOpen(db,{io:f.io}),{code:'restore_recovery_required'});
  const failed=syntheticFs(sourceNodes(),{syncFault:stage});
  assert.throws(()=>activateStagedDatabase({db,aside,staged,io:failed.io}),{code:'restore_recovery_required'});
  assert(!failed.nodes.has(receipt));
});
test('canonical cannot be inferred from prior sidecars, whole-tree residues or unknown I/O',()=>{
  const parent=path.dirname(path.dirname(dir)),home=path.dirname(parent);
  for(const name of [db+'-wal',db+'.secrets',aside+'-shm',stage,
    home+'/.local.restore-123',home+'/.local.previous-05ca929b-66d2-4da3-b442-91f9351ad414']){
    const f=syntheticFs([[dir,'dir'],[home,'dir'],[name,'prior']]);
    assert.throws(()=>assertBridgeDatabaseOpen(db,{allowPristine:true,io:f.io}),{code:'restore_recovery_required'});
  }
  const clean=syntheticFs([[dir,'dir']]);
  assert.equal(assertBridgeDatabaseOpen(db,{allowPristine:true,io:clean.io}),false);
  assert.throws(()=>assertBridgeDatabaseOpen(db,{io:clean.io}),{code:'restore_recovery_required'});
  clean.io.readdirSync=()=>{throw err('EIO');};
  assert.throws(()=>assertBridgeDatabaseOpen(db,{allowPristine:true,io:clean.io}),{code:'restore_recovery_required'});
});
test('fake whole-tree activation leaves both generations after uncertain movement',()=>{
  const tree='/fake/.local', previous='/fake/.local.previous-05ca929b-66d2-4da3-b442-91f9351ad414', pending='/fake/.local.restore-123';
  for(const fault of [0,1])for(const landed of [false,true]){
    const f=syntheticFs([['/fake','dir'],[tree,'old'],[pending,'new']],{fault,landed});
    assert.throws(()=>activateRestoredTree({destination:tree,aside:previous,staging:pending,io:f.io}),{code:'restore_recovery_required'});
    assert.deepEqual([...f.nodes.values()].sort(),['dir','new','old']);
  }
});

test('only explicit first provisioning opens an empty canonical slot',t=>{
  const root=makeRoot(t), clean=path.join(root,'new-home','bridge.db');
  assert.throws(()=>assertBridgeDatabaseOpen(clean),{code:'restore_recovery_required'});
  provisionEmptyBridgeDatabase(clean);
  assert.equal(fs.statSync(clean).size,0);
  assert.equal(fs.statSync(clean).mode&0o7777,0o600);
  assert.equal(assertBridgeDatabaseOpen(clean),true);
  const homeDb=path.join(os.homedir(),'.local','share','dalan','bridge.db');
  assert.throws(()=>new Store(homeDb,{allowDefaultHomeMigration:true}),{code:'restore_recovery_required'});
  assert(!fs.existsSync(homeDb));
});

test('existing Store open uses the restore namespace and rechecks before constructing',t=>{
  const root=makeRoot(t), file=path.join(root,'bridge.db');
  fs.writeFileSync(file,'synthetic prior data');
  const names=[];
  assert.throws(()=>openBridgeDatabase(file,{
    acquire:lock=>{
      names.push(lock);
      fs.renameSync(file,file+'.replaced-20261219T150000Z');
      return ()=>names.push('released');
    },
    construct:()=>names.push('unexpected constructor'),
  }),{code:'restore_recovery_required'});
  assert.deepEqual(names,[path.join(root,'.bridge-restore-open.sqlite'),'released']);
  assert(!fs.existsSync(file));
});

test('existing open uses rw URI without creation if the last file name vanishes',async t=>{
  const root=makeRoot(t), file=path.join(root,'placeholder # ?.db');
  fs.writeFileSync(file,'synthetic prior data');
  const {DatabaseSync}=await import('node:sqlite');
  assert.throws(()=>openBridgeDatabase(file,{
    acquire:()=>()=>{},
    construct:url=>{
      assert.equal(url.searchParams?.get('mode'),'rw');
      fs.unlinkSync(file);
      return new DatabaseSync(url);
    },
  }),{code:'restore_recovery_required'});
  assert(!fs.existsSync(file));
});

test('managed tree and database use one stable outside namespace lock',t=>{
  const root=makeRoot(t);
  const dir=path.join(root,'.local','share','dot-bridge'), file=path.join(dir,'bridge.db');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(file,'synthetic prior data');
  const names=[], acquire=file=>{names.push(file);return ()=>names.push('released');};
  assert.equal(openBridgeDatabase(file,{acquire,construct:()=>42}),42);
  withRestoreTreeNamespace(path.join(root,'.local'),()=>names.push('tree'),{acquire});
  withRestoreTreeNamespace(path.join(root,'.config'),()=>names.push('tree'),{acquire});
  const expected=path.join(root,'.bridge-restore-open.sqlite');
  assert.deepEqual(names,[expected,'released',expected,'tree','released',expected,'tree','released']);
});

test('database activation shares the boundary and a held namespace refuses before constructor',t=>{
  const root=makeRoot(t),file=path.join(root,'bridge.db');
  fs.writeFileSync(file,'inert prior data');
  let held=false, opened=false;
  const acquire=()=>{
    if(held)throw new Error('namespace held in fixture');
    held=true;return ()=>{held=false;};
  };
  withBridgeDatabaseNamespace(file,()=>{
    assert.throws(()=>openBridgeDatabase(file,{acquire,construct:()=>{opened=true;}}),{code:'restore_recovery_required'});
    assert.equal(opened,false);
  },{acquire});
  assert.equal(openBridgeDatabase(file,{acquire,construct:()=>42}),42);
});

test('first provision is separate from the existing Store open',t=>{
  const root=makeRoot(t),file=path.join(root,'bridge.db');
  const acquire=()=>()=>{};
  const construct=url=>{assert.equal(url.searchParams.get('mode'),'rw');return fs.statSync(file).size;};
  assert.throws(()=>openBridgeDatabase(file,{acquire,construct}),{code:'restore_recovery_required'});
  assert.equal(fs.existsSync(file),false);
  assert.equal(openBridgeDatabase(file,{allowPristine:true,acquire,construct}),0);
  assert.equal(openBridgeDatabase(file,{acquire,construct}),0);
});
