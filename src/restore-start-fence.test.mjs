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

const managedAlias=t=>{
  const root=makeRoot(t),home=path.join(root,'home'),external=path.join(root,'external-data'),
    selected=path.join(home,'.local','share','dalan'),config=path.join(home,'.config','dalan');
  fs.mkdirSync(path.dirname(selected),{recursive:true});
  fs.mkdirSync(config,{recursive:true});
  fs.mkdirSync(external,{mode:0o700});
  fs.symlinkSync(external,selected,'dir');
  const db=path.join(external,fileName);
  return {root,home,external,selected,config,db};
};

test('verified managed alias uses the home namespace and refuses retained tree state before opening',t=>{
  const f=managedAlias(t);
  fs.writeFileSync(f.db,'inert current');
  const acquire=name=>{assert.equal(name,path.join(f.home,'.bridge-restore-open.sqlite'));return ()=>{};};
  assert.equal(openBridgeDatabase(f.db,{managedHome:f.home,acquire,construct:()=>42}),42);
  for(const name of ['.local.restore-321','.config.previous-05ca929b-66d2-4da3-b442-91f9351ad414']) {
    fs.mkdirSync(path.join(f.home,name));
    assert.throws(()=>assertBridgeDatabaseOpen(f.db,{managedHome:f.home}),{code:'restore_recovery_required'});
    assert.throws(()=>openBridgeDatabase(f.db,{managedHome:f.home,acquire:()=>assert.fail('known residue must refuse before lock'),construct:()=>assert.fail('never open')}),{code:'restore_recovery_required'});
  }
  assert.equal(fs.readFileSync(f.db,'utf8'),'inert current');
});

test('in-place restore refuses external managed alias before staging or checking a copy',async t=>{
  const {restoreDatabase}=await import('./db-backup.mjs');
  const f=managedAlias(t),source=path.join(f.root,'source.db');
  fs.writeFileSync(source,'not a database: deliberately unreachable');
  fs.writeFileSync(f.db,'inert current');
  const before=fs.readdirSync(f.external);
  for(const file of [f.db,path.join(f.selected,fileName)]) for(const apply of [false,true]) {
    assert.throws(()=>restoreDatabase(file,source,{supported:1000,managedHome:f.home,apply,isRunning:()=>assert.fail('no service probe')}),{code:'restore_managed_data_uncovered'});
    assert.deepEqual(fs.readdirSync(f.external),before);
  }
  assert.equal(fs.readFileSync(f.db,'utf8'),'inert current');
});

test('managed rollback refusal preserves journal, saved copy, selection and live alias bytes',async t=>{
  const {recoverService}=await import('./service-update.mjs');
  const f=managedAlias(t),snapshot=path.join(f.home,'update-backup','snapshot'),journal=path.join(f.home,'update-transaction.json');
  fs.mkdirSync(snapshot,{recursive:true});
  fs.writeFileSync(path.join(snapshot,'untouched'),'saved copy');
  const current=path.join(f.home,'current');
  fs.symlinkSync('retained-release',current);
  const json=JSON.stringify({home:f.home,snapshot,phase:'switched',oldRepo:'prior-release',oldVersion:'1.0.0',
    oldCatalogs:{},unitFile:null, oldReceipt:{home:f.home,unit:'inert-unit',schema_version:1,platform:'darwin',install_data_path:f.external}});
  fs.writeFileSync(journal,json,{mode:0o600});
  fs.writeFileSync(f.db,'inert current');
  assert.throws(()=>recoverService({home:f.home}),{code:'restore_managed_data_uncovered'});
  const automatic=recoverService({home:f.home,automatic:true});
  assert.deepEqual([automatic.outcome,automatic.code],['held','restore_managed_data_uncovered']);
  assert.equal(fs.readFileSync(journal,'utf8'),json);
  assert.equal(fs.readFileSync(path.join(snapshot,'untouched'),'utf8'),'saved copy');
  assert.equal(fs.readlinkSync(current),'retained-release');
  assert.equal(fs.readlinkSync(f.selected),f.external);
  assert.equal(fs.readFileSync(f.db,'utf8'),'inert current');
  assert(!fs.readdirSync(f.home).some(name=>name.startsWith('update-backup.kept-')));
});

test('a healthy managed external alias still provisions, opens an existing Store and makes a database backup',async t=>{
  const {backupDatabase,inspectDatabase}=await import('./db-backup.mjs');
  const {inspectManagedServiceStartup,serviceHomeDirectoryDigest}=await import('./service-home-binding.mjs');
  const f=managedAlias(t);
  fs.writeFileSync(path.join(f.config,'service-install.json'),JSON.stringify({
    schema_version:1,home:f.home,unit:'inert-managed-fixture',install_data_path:f.external,
    install_home_sha256:serviceHomeDirectoryDigest(f.home,f.config),install_owner_sha256:'a'.repeat(64),
  }),{mode:0o600});
  const selected=inspectManagedServiceStartup(f.home,f.config,f.selected,{managedLaunch:true});
  assert.equal(selected.data,f.external);
  provisionEmptyBridgeDatabase(f.db,{managedHome:f.home});
  const store=new Store(f.db,{managedHome:f.home,existingDatabaseOnly:true});
  store.db.close();
  const out=path.join(f.root,'synthetic-backup.bak');
  const backup=backupDatabase(f.db,{managedHome:f.home,out,witnessRoot:path.join(f.root,'witness')});
  assert.equal(backup.path,out);
  assert.equal(inspectDatabase(out).encrypted,true);
  assert.equal(fs.existsSync(path.join(f.external,'.bridge-restore-open.sqlite')),false);
  assert.equal(fs.existsSync(path.join(f.home,'.bridge-restore-open.sqlite')),true);
});

test('a managed alias cannot disappear behind a clean canonical path if residue lands under the namespace lock',t=>{
  const f=managedAlias(t);
  fs.writeFileSync(f.db,'inert prior data');
  let released=false;
  assert.throws(()=>openBridgeDatabase(f.db,{managedHome:f.home,acquire:()=>{
    fs.mkdirSync(path.join(f.home,'.config.restore-432'));
    return ()=>{released=true;};
  },construct:()=>assert.fail('locked preflight must refuse')}),{code:'restore_recovery_required'});
  assert.equal(released,true);
});

test('an external link recorded in the saved tree is not a local snapshot of the data',async t=>{
  const {recoverService}=await import('./service-update.mjs');
  const root=makeRoot(t),home=path.join(root,'home'),live=path.join(home,'.local','share','dalan'),
    snapshot=path.join(home,'update-backup','snapshot'),saved=path.join(snapshot,'.local','share','dalan'),
    external=path.join(root,'saved-alias-target'),journal=path.join(home,'update-transaction.json');
  for(const dir of [live,path.dirname(saved),external])fs.mkdirSync(dir,{recursive:true});
  fs.symlinkSync(external,saved,'dir');
  fs.writeFileSync(path.join(live,'bridge.db'),'live fixture');
  fs.writeFileSync(path.join(external,'bridge.db'),'external fixture');
  const tx={home,snapshot,phase:'switched',oldRepo:'prior-release',oldVersion:'1.0.0',
    oldCatalogs:{},unitFile:null,oldReceipt:{home,unit:'fixture-unit',schema_version:1,platform:'darwin',install_data_path:live}};
  fs.writeFileSync(journal,JSON.stringify(tx),{mode:0o600});
  assert.throws(()=>recoverService({home}),{code:'restore_managed_data_uncovered'});
  assert.equal(fs.readlinkSync(saved),external);
  assert.deepEqual(JSON.parse(fs.readFileSync(journal,'utf8')),tx);
});

test('restore writer fence trusts only typed SQLite errors and holds the private stage on failure',()=>{
  const source=fs.readFileSync(new URL('./db-backup.mjs',import.meta.url),'utf8');
  const start=source.indexOf('function takeFence('),end=source.indexOf('// The copy as a plain file',start);
  assert(start>=0&&end>start);
  const compile=new Function('acquireSubscriptionStorage','present','withBridgeDatabaseNamespace','assertManagedRestoreCoverage',
    'openExistingBridgeDatabase','restoreRecoveryRequired','fail',source.slice(start,end)+
    '\nreturn {takeFence, takeFenceOrHoldStage:typeof takeFenceOrHoldStage==="function"?takeFenceOrHoldStage:null};');
  const fixture=(phase,error)=>{
    const calls=[];
    const failIf=point=>{calls.push(point);if(phase===point)throw error;};
    const api=compile(()=>{failIf('acquire');return {release:()=>calls.push('release')};},()=>({isFile:()=>true}),
      (_file,fn)=>fn(),()=>{},()=>{
        failIf('open');
        return {exec(sql){failIf(sql.startsWith('PRAGMA')?'pragma':sql==='BEGIN IMMEDIATE'?'begin':'rollback');},
          close:()=>calls.push('close')};
      },()=>Object.assign(new Error('fixture recovery hold'),{code:'restore_recovery_required'}),
      (code,message)=>Object.assign(new Error(message),{code}));
    return {...api,calls};
  };
  const typed=errcode=>Object.assign(new Error('opaque fixture detail'),{errcode});
  const codes=[
    ['open',typed(14),'restore_fence_unavailable'],
    ['pragma',typed(13),'restore_fence_unavailable'],
    ['begin',typed(6),'restore_fence_busy'],
    ['begin',typed(261),'restore_fence_busy'], // SQLITE_BUSY extended result
    ['begin',typed(262),'restore_fence_busy'], // SQLITE_LOCKED extended result
    ['begin',new Error('opaque fixture locked prose'),'restore_fence_unavailable'],
    ['acquire',new Error('opaque fixture detail'),'restore_fence_unavailable'],
  ];
  for(const [phase,error,code] of codes) {
    const f=fixture(phase,error);
    assert.throws(()=>f.takeFence('/fixture/bridge.db',10),e=>e.code===code&&!e.message.includes('opaque fixture'));
    const hold=fixture(phase,error);
    let retained=false;
    assert.equal(typeof hold.takeFenceOrHoldStage,'function');
    // A clear busy answer changed nothing, so its staged copy is discarded; only an unrecognised failure keeps the stage.
    const keeps=code==='restore_fence_unavailable';
    assert.throws(()=>hold.takeFenceOrHoldStage(()=>hold.takeFence('/fixture/bridge.db',10),()=>{retained=true;}),
      e=>e.code===code&&/staged copy was retained/.test(e.message)===keeps);
    assert.equal(retained,keeps);
    assert.equal(hold.calls.filter(value=>value==='release').length,phase==='acquire'?0:1);
    assert.equal(hold.calls.filter(value=>value==='close').length,['begin','pragma'].includes(phase)?1:0);
  }
  const good=fixture(null,null);
  const fence=good.takeFenceOrHoldStage(()=>good.takeFence('/fixture/bridge.db',10),()=>assert.fail('valid fence must not retain stage'));
  assert.deepEqual(good.calls,['acquire','open','pragma','begin']);
  fence.release();
  assert.deepEqual(good.calls.slice(-3),['rollback','close','release']);
  assert.match(source,/takeFenceOrHoldStage\(\(\)=>takeFence\(dbFile, fenceWaitMs, managedHome\),\(\)=>\{keepStage=true;\}\)/);
});
