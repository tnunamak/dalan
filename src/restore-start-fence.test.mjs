import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {test} from 'node:test';
import {Store} from './store.mjs';
const fileName='bridge.db';
const makeRoot=t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'restore-fence-')));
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

import {activateRestoredTree,activateStagedDatabase,assertBridgeDatabaseOpen,openBridgeDatabase,provisionEmptyBridgeDatabase,restoreRecoveryRequired,withBridgeDatabaseNamespace,withRestoreTreeNamespace} from './restore-start-fence.mjs';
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
  for(const failure of ['move:/fixture/.local.previous-fixture','move:/fixture/.local'])
    for(const afterMove of [false,true]) {
      const f=updateIo({failure,afterMove});
      assert.throws(()=>activateRestoredTree({destination:f.dest,aside:f.prev,staging:f.stage,io:f.io}),{code:'restore_recovery_required'});
      assert.equal([...f.nodes.keys()].filter(name=>name.endsWith('/old')).length,1);
      assert.equal([...f.nodes.keys()].filter(name=>name.endsWith('/new')).length,1);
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

function updateIo({failure,failureOccurrence=1,afterMove=false,missing=false,explicitKept=false,changeAfterSync=false}={}) {
  const H='/fixture', active=H+'/update-backup', journal=H+'/update-transaction.json';
  const K=H+'/update-backup.kept-20261219T121314-7', A=K+'/update-backup', J=K+'/update-transaction.json';
  const dest=H+'/.local', prev=H+'/.local.previous-fixture', stage=H+'/.local.restore-7';
  const nodes=new Map(),steps=[]; let index=0;
  const add=(name,kind,ino=++index)=>nodes.set(name,{kind,ino});
  add(H,'dir'); add(journal,'file'); add(dest,'dir'); add(dest+'/old','file'); add(stage,'dir');
  add(stage+'/sub','dir'); add(stage+'/sub/new','file'); add(stage+'/link','link');
  if(!missing&&!explicitKept) {add(active,'dir'); add(active+'/snapshot','dir');add(active+'/snapshot/data','file');}
  if(explicitKept){add(K,'dir');add(A,'dir');add(A+'/snapshot','dir');add(A+'/snapshot/data','file');nodes.set(J,nodes.get(journal));}
  const stat=name=>{
    const node=nodes.get(name); if(!node)throw err('ENOENT');
    return {dev:1n,ino:BigInt(node.ino),size:1n,mode:node.kind==='dir'?0o700n:0o600n,uid:BigInt(process.getuid()),
      mtimeNs:1n,ctimeNs:1n,isFile:()=>node.kind==='file',isDirectory:()=>node.kind==='dir',isSymbolicLink:()=>node.kind==='link'};
  };
  let failSeen=0;
  const log=key=>{steps.push(key);return key===failure&&++failSeen===failureOccurrence;};
  const io={
    lstatSync:stat,fstatSync:stat,openSync(name){stat(name);return name;},closeSync(){},
    fsyncSync(name){
      if(log('sync:'+name))throw err('EIO');
      if(changeAfterSync&&name===H&&nodes.has(prev))add(dest,'dir');
    },
    readdirSync(name){stat(name);return [...nodes.keys()].filter(p=>p!==name&&path.dirname(p)===name).map(p=>path.basename(p));},
    mkdirSync(name){if(log('mkdir:'+name))throw err('EIO');if(nodes.has(name))throw err('EEXIST');add(name,'dir');},
    linkSync(from,to){stat(from);if(log('link:'+to))throw err('EIO');if(nodes.has(to))throw err('EEXIST');nodes.set(to,nodes.get(from));},
    renameSync(from,to){
      stat(from); const fail=log('move:'+to);
      if(fail&&!afterMove)throw err('EIO');
      for(const [name,node] of [...nodes])if(name===from||name.startsWith(from+'/')){nodes.set(to+name.slice(from.length),node);nodes.delete(name);}
      if(fail)throw err('EIO');
    },
    unlinkSync(name){stat(name); if(log('unlink:'+name))throw err('EIO'); nodes.delete(name);},
  };
  return {io,nodes,steps,H,active,journal,K,A,J,dest,prev,stage};
}
const archiveFake=async f=>(await import('./restore-start-fence.mjs')).retainCommittedUpdateFallback(f.H,{
  io:f.io,name:()=>path.basename(f.K),verify:root=>assert.ok(f.nodes.has(root+'/snapshot/data')),
});

test('update custody archive verifies and syncs retained fallback and both namespaces before retiring journal',async()=>{
  const f=updateIo();
  assert.equal(await archiveFake(f),f.K);
  assert(!f.nodes.has(f.journal));
  assert(f.nodes.has(f.J)); assert(f.nodes.has(f.A+'/snapshot/data'));
  const retire=f.steps.indexOf('unlink:'+f.journal);
  for(const wanted of [f.J,f.A+'/snapshot/data',f.A+'/snapshot',f.A,f.K,f.H])
    assert(f.steps.slice(0,retire).includes('sync:'+wanted),wanted);
  const repeat=updateIo({explicitKept:true});
  assert.equal(await archiveFake(repeat),repeat.K);
  assert(!repeat.nodes.has(repeat.journal));
});

test('update custody archive keeps the active journal on uncertain rename, sync, or missing prior proof',async()=>{
  for(const opts of [{missing:true},{failure:'move:/fixture/update-backup.kept-20261219T121314-7/update-backup',afterMove:true},
    {failure:'sync:/fixture/update-backup.kept-20261219T121314-7'}, {failure:'sync:/fixture'}]){
    const f=updateIo(opts);
    await assert.rejects(()=>archiveFake(f),{code:'restore_recovery_required'});
    assert(f.nodes.has(f.journal));
    assert(!f.steps.includes('unlink:'+f.journal));
  }
});

test('update custody tree fsyncs files then directories before activation and holds prior on uncertain parent sync',()=>{
  for(const opts of [{},{failure:'sync:/fixture'},{failure:'sync:/fixture/.local.restore-7/sub/new'}]){
    const f=updateIo(opts);
    const run=()=>activateRestoredTree({destination:f.dest,aside:f.prev,staging:f.stage,io:f.io});
    if(opts.failure)assert.throws(run,{code:'restore_recovery_required'});else assert.equal(run(),true);
    const file=f.steps.indexOf('sync:'+f.stage+'/sub/new'),sub=f.steps.indexOf('sync:'+f.stage+'/sub'),root=f.steps.indexOf('sync:'+f.stage);
    if(opts.failure?.endsWith('/new')){assert(f.nodes.has(f.dest+'/old'));assert.equal(f.steps.some(step=>step.startsWith('move:')),false);}
    else {assert(file>=0&&file<sub&&sub<root&&root<f.steps.indexOf('move:'+f.prev)); assert(f.nodes.has(f.prev+'/old'));}
    assert(!f.steps.includes('sync:'+f.stage+'/link'),'symlink target was not opened');
  }
});

test('update custody refuses a changed published tree and preserves the prior identity',()=>{
  const f=updateIo({changeAfterSync:true});
  assert.throws(()=>activateRestoredTree({destination:f.dest,aside:f.prev,staging:f.stage,io:f.io}),
    {code:'restore_recovery_required'});
  assert(f.nodes.has(f.prev+'/old'));
});

test('update custody absence activates only after retaining the old tree and syncing the parent',()=>{
  const f=updateIo({failure:'sync:/fixture'});
  assert.throws(()=>activateRestoredTree({destination:f.dest,aside:f.prev,staging:null,io:f.io}),
    {code:'restore_recovery_required'});
  assert(f.nodes.has(f.prev+'/old'));
  assert(!f.nodes.has(f.dest));
});

function updateSourceSeam(file,start,end,symbol,deps) {
  const source=fs.readFileSync(new URL(file,import.meta.url),'utf8');
  const begin=source.indexOf(start),finish=source.indexOf(end,begin);
  assert(begin>=0&&finish>begin);
  return Function(...Object.keys(deps),source.slice(begin,finish+(symbol==='checkUpdateFence'?2:0)).replace(/^export /m,'')+'\nreturn '+symbol+';')(...Object.values(deps));
}
const cleanupUnconfirmed='update_cleanup_unconfirmed';

test('forward custody establishes typed durable intent before moving either name and resumes without rollback',()=>{
  const home='/fixture',tx={phase:'switched',snapshot:home+'/update-backup/snapshot',candidate:'/fixture-release'};
  const steps=[];
  let journal={file:home+'/update-transaction.json',tx};
  const refusal={code:'rollback_unverified',message:'rollback refused'};
  const deps={
    fs:{realpathSync:()=>tx.candidate,readFileSync:()=>'{"version":"next"}'},
    path,readJournal:()=>journal,KEPT_FORWARD:new Set([refusal.code]),restoreRecoveryRequired:()=>err('restore_recovery_required'),
    atomic(file,body){assert.equal(file,journal.file);journal={file,tx:JSON.parse(body)};steps.push('intent');},
    adoptCandidate(){assert.equal(journal.tx.phase,'forward_retaining');steps.push('adopt');return '';},
    archiveQualifiedUpdateFallback(_home,record){assert.equal(record.forward_refusal,refusal.code);steps.push('retain');throw err('EIO');},
  };
  const keep=updateSourceSeam('./service-update.mjs','function keepForward','\n// Put the old','keepForward',deps);
  assert.throws(()=>keep(home,tx,refusal),{code:'EIO'});
  assert.deepEqual(steps,['intent','adopt','retain']);
  assert.equal(journal.tx.fence_release,'next');
  const resume=updateSourceSeam('./service-update.mjs','function restoreFromJournal','\n// Run at service start','restoreFromJournal',{
    ...deps,finishForwardRetention(_home,record,reason){assert.equal(record.phase,'forward_retaining');assert.equal(reason.code,refusal.code);return {kept:'/fixture/verified'};},
  });
  assert.deepEqual(resume(home,journal.tx),{forward:{kept:'/fixture/verified'}});
});

test('forward custody holds the exact active record through all pre-retirement interruptions',async()=>{
  const model=updateIo();
  for(const failure of ['mkdir:'+model.K,'link:'+model.J,'sync:'+model.J,'sync:'+model.K,'sync:'+model.H,
    'move:'+model.A,'sync:'+model.A+'/snapshot/data','sync:'+model.A+'/snapshot','sync:'+model.A]) {
    const f=updateIo({failure,afterMove:true});
    const marker=f.nodes.get(f.journal);
    await assert.rejects(()=>archiveFake(f),{code:'restore_recovery_required'});
    assert.equal(f.nodes.get(f.journal),marker);
    assert(f.nodes.has(f.active+'/snapshot/data')||f.nodes.has(f.A+'/snapshot/data'));
  }
  const renamed=updateIo({failure:'move:'+model.A,afterMove:true});
  await assert.rejects(()=>archiveFake(renamed),{code:'restore_recovery_required'});
  const retry={...renamed,io:{...renamed.io,renameSync(){assert.fail('restart must use the retained name');}}};
  assert.equal(await archiveFake(retry),renamed.K);
});

test('forward custody distinguishes irreversible retained proof from unconfirmed journal retirement',async()=>{
  const model=updateIo();
  for(const [failure,failureOccurrence] of [['unlink:'+model.journal,1],['sync:'+model.H,3]]) {
    const f=updateIo({failure,failureOccurrence});
    await assert.rejects(()=>archiveFake(f),error=>error.code===cleanupUnconfirmed&&
      error.kept===f.K&&error.fallback_retained===true&&error.journalUnlinked===failure.startsWith('sync:'));
    assert(f.nodes.has(f.J)); assert(f.nodes.has(f.A+'/snapshot/data'));
    assert.equal(f.nodes.has(f.journal),failure.startsWith('unlink'));
  }
});

test('forward custody automatic restart does not recreate a moved fallback or hide cleanup uncertainty',()=>{
  const home='/fixture',journalFile=home+'/update-transaction.json';
  const names=new Set([journalFile]);
  const run=updateSourceSeam('./service-update.mjs','export function recoverService','\n// What the owner','recoverService',{
    path,fs:{existsSync:name=>names.has(name)},present:name=>names.has(name),resolveHome:value=>value,
    acquireUpdateLock:()=>()=>{},readJournal:()=>({tx:{phase:'forward_retaining'}}),
    beginAutomaticRecovery(){assert.fail('must not manufacture the active fallback directory');},removeStaleSavedReads:()=>{},
    restoreFromJournal(){names.delete(journalFile);throw Object.assign(err(cleanupUnconfirmed),{kept:home+'/verified',journalUnlinked:true});},
    UPDATE_CLEANUP_UNCONFIRMED:cleanupUnconfirmed,uncoveredDataCode:'restore_managed_data_uncovered',
  });
  const result=run({home,automatic:true});
  assert.equal(result.code,cleanupUnconfirmed);
  assert.equal(result.fallback_retained,true);
  assert.equal(result.kept,home+'/verified');
});

test('forward custody preserves typed recovery holds across the update result boundary',()=>{
  const failed=updateSourceSeam('./service-update.mjs','function failedUpdate','\nexport async function updateService','failedUpdate',{
    UPDATE_CLEANUP_UNCONFIRMED:cleanupUnconfirmed,uncoveredDataCode:'restore_managed_data_uncovered',
    UPDATE_FAILURES:new Set(),NOT_STARTED:new Set(),KEPT_FORWARD:new Set(),
  });
  const held=Object.assign(err('restore_recovery_required'),{rollback_receipt:{store:{database_restored:null}}});
  assert.deepEqual(failed(held,'rollback'),{outcome:held.code,code:held.code,phase:'rollback',
    message:held.message,rollback_receipt:held.rollback_receipt});
});

test('forward custody fences the candidate and treats missing forward release as unreadable',()=>{
  let journal={phase:'forward_retaining',fence_release:'next'};
  const check=updateSourceSeam('./update-fence.mjs','const PHASES','\n}', 'checkUpdateFence',
    {path,fs:{readFileSync:()=>JSON.stringify(journal)}});
  assert.doesNotThrow(()=>check({home:'/fixture',version:'next'}));
  assert.throws(()=>check({home:'/fixture',version:'old'}),/update_fence_mismatch/);
  journal={phase:'forward_retaining'};
  assert.throws(()=>check({home:'/fixture',version:'old'}),/update_fence_unreadable/);
});

test('a linked, updater-owned contradictory receipt keeps the active locator',()=>{
  const home='/fixture',receipt='dot-bridge/service-install.json',candidate='/fixture-release';
  const expected={type:'file',bytes:1,mode:0o600,sha256:'fixture-a'};
  const tx={candidate,phase:'forward_retaining',snapshot:home+'/update-backup/snapshot',fence_release:'next',
    config_postimages:{[receipt]:expected}};
  let current=expected,archives=0;
  const finish=updateSourceSeam('./service-update.mjs','export function adoptCandidate','\n// Put the old',
    'finishForwardRetention',{
      path,fs:{realpathSync:()=>candidate,readFileSync:()=>'{"version":"next"}',lstatSync:()=>({nlink:2})},
      verifiedConfigLeaf:(root,rel)=>root===home+'/.config'&&rel===receipt?current:null,
      readReceipt:()=>({file:home+'/.config/'+receipt,value:{repo:'/different-release',version:'previous'}}),
      matchesConfigPostimage:(a,b)=>!!a&&!!b&&a.bytes===b.bytes&&a.mode===b.mode&&a.sha256===b.sha256,
      canonical:JSON.stringify,recordManifest:()=>assert.fail('no manifest writes'),recordConfigPostimage:()=>assert.fail('no journal writes'),
      atomic:()=>assert.fail('no receipt writes'),present:()=>false,restoreRecoveryRequired,
      archiveQualifiedUpdateFallback:()=>{archives++;return '/fixture/kept';}
    });
  const refusal={message:'Rollback refused.'};
  assert.throws(()=>finish(home,tx,refusal),error=>error.code==='restore_recovery_required'&&/disagree/.test(error.message));
  assert.equal(archives,0);
  assert.equal(refusal.message,'Rollback refused.');
  current={...expected,sha256:'fixture-owner-edit'};
  const forward=finish(home,tx,{message:'Rollback refused.'});
  assert.match(forward.message,/did not confirm updating service-install\.json/);
  assert.match(forward.message,/pending update was closed/);
  assert.equal(archives,1);
});

test('rollback cleanup retires only the exact confirmed journal and syncs its directory',async()=>{
  const {retainUpdateFallback}=await import('./restore-start-fence.mjs');
  for(const fault of [false,true]) {
    const f=updateIo({explicitKept:true}), fallback=f.K+'/changed-config.replaced';
    f.nodes.set(fallback,{kind:'dir',ino:123});
    const tx={phase:'switched',rollback_retention:{aside:'.config.previous-inert',identity:['1','123'],selective:null}};
    const notices=[];
    const io={...f.io,constants:fs.constants,fsyncSync(name){
      f.io.fsyncSync(name);
      if(fault&&name===f.H&&!f.nodes.has(f.journal))throw err('EIO');
    }};
    const restoreRecoveryRequiredFixture=cause=>Object.assign(new Error('held',{cause}),{code:'restore_recovery_required'});
    const deps={
      fs:io,path,canonical:JSON.stringify,rollbackConfigIdentity:name=>{const s=io.lstatSync(name);return [String(s.dev),String(s.ino)];},
      present:name=>f.nodes.has(name),rollbackRetentionHold:cause=>restoreRecoveryRequiredFixture(cause),
      archiveQualifiedUpdateFallback:(_home,_tx,retainExtra,{retireJournal}={})=>retainUpdateFallback(f.H,
        {io,retainExtra,retireJournal,name:()=>path.basename(f.K),verify:root=>assert.ok(f.nodes.has(root+'/snapshot/data'))})
    };
    const finish=updateSourceSeam('./service-update.mjs','function finishRollbackConfigRetention','\nexport function adoptCandidate',
      'finishRollbackConfigRetention',deps);
    const recover=updateSourceSeam('./service-update.mjs','function restoreFromJournal','\n// Run at service start','restoreFromJournal',{
      finishRollbackConfigRetention:finish,discardJournal:()=>io.unlinkSync(f.journal),console:{error:message=>notices.push(message)}
    });
    if(fault)assert.throws(()=>recover(f.H,tx),error=>error.code==='restore_recovery_required'&&error.cause?.code===cleanupUnconfirmed);
    else assert.equal(recover(f.H,tx),null);
    const unlink=f.steps.indexOf('unlink:'+f.journal);
    assert.ok(unlink>=0);
    assert.equal(f.steps[unlink+1],'sync:'+f.H);
    assert(f.nodes.has(f.J));
    assert(f.nodes.has(fallback));
    assert.equal(notices.length,fault?0:1);
    if(!fault)assert.match(notices[0],/were kept/);
  }
});
