import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

// Execute the exact function bodies with fake disks and no service/Store imports.
const body=(name,start,end)=>{
  const text=readFileSync(new URL(`./${name}.mjs`,import.meta.url),'utf8');
  const at=text.indexOf(start), stop=end===null ? text.length : text.indexOf(end,at);
  assert.ok(at>=0&&stop>at);
  return text.slice(at,stop).replace(/^export /,'');
};
function disk(events,{cross=false,failOn}={}){
  const record=(op,value)=>{
    events.push([op,value]);
    if(op===failOn?.[0]&&value===failOn[1])throw new Error('synthetic durability failure');
  };
  return {constants:{O_WRONLY:1,O_NOFOLLOW:2,O_RDONLY:0}, openSync:file=>file,
    fsyncSync:file=>record('sync',file), closeSync(){}, mkdirSync(){},
    existsSync:()=>false, lstatSync:(file,options)=>options ? undefined : {isDirectory:()=>true},
    readdirSync:()=>['0123456789abcdef'], writeFileSync:(file)=>record('write',file),
    renameSync:(from,to)=>{record('rename',to);if(cross)throw Object.assign(new Error('cross'),{code:'EXDEV'});},
    cpSync:()=>record('copy','legacy'), rmSync:file=>record('remove',file), fchmodSync(){},
    linkSync:(_from,to)=>record('link',to), unlinkSync:file=>record('unlink',file)};
}
function load(file,start,end,name,seams){
  return vm.runInNewContext(`${body(file,start,end)}\n${name}`, {path,...seams});
}
const deterministic=()=>({toString:()=> 'tmp'});

test('legacy witness adoption syncs both namespaces; EXDEV retains the original',()=>{
  const from='/home/legacy', root='/sibling/witness', to=root+'/0123456789abcdef';
  const run=(events,options)=>load('restore-witness','function adoptInHomeCheckpoints','// True when','adoptInHomeCheckpoints',{
    fs:disk(events,options), IN_HOME:'legacy', refuse:(code,message)=>Object.assign(new Error(message),{code}),
  })('/home',root);
  const log=[];run(log);
  assert.deepEqual(log,[['sync','/sibling'],['rename',to],['sync',root],['sync',from]]);
  const blocked=[];assert.throws(()=>run(blocked,{cross:true}),{code:'witness_unavailable'});
  assert.ok(!blocked.some(([op])=>op==='copy'||op==='remove'));
  const uncertain=[];assert.throws(()=>run(uncertain,{failOn:['sync',root]}),{code:'witness_unavailable'});
  assert.ok(!uncertain.some(([op])=>op==='remove'));
});

test('pre-upgrade witness and retention wait for the sealed destination namespace',()=>{
  const dir='/store', dest='/store/db.pre-v90-fixture.bak';
  const run=(log,options)=>load('pre-migration-backup','export function backupBeforeMigration',null,'backupBeforeMigration',{
    fs:{...disk(log,options),readdirSync:()=>{log.push(['retention',dir]);return [];}},
    stampOf:()=> 'fixture', recoveryConfigGeneration:()=>1, historyState:()=>({}), issuerGeneration:()=>null,
    process:{pid:42}, DatabaseSync: class{prepare(){return {get:()=>({integrity_check:'ok'})};}close(){}},
    sealFile:(_source,to)=>log.push(['seal',to]), homeIdOf:()=> 'fixture', RECOVERY_CONFIG_MANIFEST_VERSION:1,
    writeWitness:()=>log.push(['witness',dest]), discardScratch:()=>{}, KEEP:3,
  })({prepare:()=>({run(){}})},'/store/db',90,{key:{},witnessRoot:'/witness',now:0});
  const done=[];run(done);
  assert.deepEqual(done,[['seal',dest],['sync',dir],['witness',dest],['retention',dir]]);
  const failed=[];assert.throws(()=>run(failed,{failOn:['sync',dir]}),/not upgraded/);
  assert.ok(!failed.some(([op])=>op==='witness'||op==='retention'));
});

test('terminal lent manifest digests only after file and directory sync',()=>{
  const dir='/job', destination=dir+'/manifest.json';
  const run=(log,options)=>load('lent-run','  function finish(id','  // ---- reconcile','finish',{
    fs:disk(log,options), randomBytes:deterministic, row:()=>({dir,sources:'[]'}), TERMINAL:new Set(),
    recordClaimWork(){}, setState:()=>log.push(['terminal',dir]), regularDigest:()=>undefined, sha256:()=> 'synthetic',
    DEFAULT_ISOLATION:{}, RETENTION:{perRunBytes:256}, iso:()=> 'time', now:()=>0, listOutFiles:()=>[], advance:async()=>{},
    db:{prepare:()=>({run:()=>log.push(['digest',destination])})},
    log:({kind,error})=>log.push(['diagnostic',kind,error]),
  })('run','succeeded',{});
  const done=[];run(done);
  assert.deepEqual(done.slice(0,6),[['terminal',dir],['write',destination+'.tmp.tmp'],['sync',destination+'.tmp.tmp'],['rename',destination],['sync',dir],['digest',destination]]);
  const failed=[];run(failed,{failOn:['sync',dir]});
  assert.ok(failed.some(([op])=>op==='diagnostic'));
  assert.ok(!failed.some(([op])=>op==='digest'));
});

test('service install receipt links or renames before syncing the receipt directory',()=>{
  const file='/config/service-install.json';
  for(const create of [true,false]){
    const run=(log,options)=>load('service','function writeServiceReceipt','function prepareHome','writeServiceReceipt',{
      fs:disk(log,options),randomBytes:deterministic,
      preparedInstallHold:()=>Object.assign(new Error('fixture typed hold'),{code:'service_install_receipt_unconfirmed'}),
    })(file,'fixture',create);
    const done=[];run(done);
    assert.deepEqual(done,[['write',file+'.tmp.tmp'],['sync',file+'.tmp.tmp'],[create?'link':'rename',file],['sync','/config'],['remove',file+'.tmp.tmp']]);
    assert.throws(()=>run([],{failOn:['sync','/config']}),create ? {code:'service_install_receipt_unconfirmed'} : /synthetic durability failure/);
  }
});

test('retry holds a bound prepared receipt without independently verified Store',()=>{
  const receipt={install_phase:'prepared',install_owner_sha256:'fixture'};
  const build=assertBridgeDatabaseOpen=>load('service','function preparedInstallHold','function prepareHome','requirePreparedInstallStore',{
    assertBridgeDatabaseOpen, process:{getuid:()=>7}, readStoredServiceOwner:()=>null,
    fs:{...disk([]),constants:{O_RDONLY:0,O_NOFOLLOW:1,O_NONBLOCK:2},
      fstatSync:()=>({isFile:()=>true,uid:7,nlink:1,mode:0o600,dev:1,ino:1,size:0}),
      lstatSync:()=>({dev:1,ino:1})},
  });
  const verify=build((file,options)=>{
    assert.equal(file,'/prepared/data/bridge.db');
    assert.equal(options.managedHome,'/prepared');
    return false;
  });
  assert.throws(()=>verify('/prepared','/prepared/data',receipt),{code:'service_install_receipt_unconfirmed'});
  assert.throws(()=>build(()=>{throw new Error('synthetic Store hold');})('/prepared','/prepared/data',receipt),{code:'service_install_receipt_unconfirmed'});
  assert.doesNotThrow(()=>build(()=>true)('/prepared','/prepared/data',receipt));
  assert.doesNotThrow(()=>verify('/prepared','/prepared/data',{install_phase:'prepared'}),'older unbound receipts retain their original path');
});

test('first pre-upgrade witness flushes recursive parents before any publication',()=>{
  const events=[], opts={kind:'pre-upgrade',state:{},copy:'fixture.bak',syncNamespace:true};
  const run=failOn=>load('restore-witness','export function writeWitness','// The newest checkpoint','writeWitness',{
    fs:{...disk(events,{failOn}), readdirSync:()=>[],readFileSync:()=> '{}',rmSync(){}}, process:{pid:4},
    listNames:()=>[], witnessKey:()=> 'synthetic', readHead:()=>null, HEAD:'head.json',
    nameOf:()=> 'generation', sign:()=> 'synthetic', writeHead:()=>events.push(['head','/sealed/w/h']),
    refuse:(code,message)=>Object.assign(new Error(message),{code}), KEEP:200,
  })('/sealed/w','h',opts);
  assert.throws(()=>run(['sync','/sealed']),{code:'witness_unavailable',checkpointPublicationUnconfirmed:false});
  assert.ok(!events.some(([op])=>op==='link'||op==='head'));
  events.length=0;
  run();
  assert.deepEqual(events.slice(0,6),[['sync','/sealed/w/h'],['sync','/sealed/w'],['sync','/sealed'],['sync','/'],['sync','/sealed/w/h/witness.key'],['sync','/sealed/w/h']]);
  // Stop after the generation link through a fault in head publication.
  const uncertain=load('restore-witness','export function writeWitness','// The newest checkpoint','writeWitness',{
    fs:{...disk(events),readFileSync:()=> '{}',rmSync(){}},process:{pid:4},listNames:()=>[],witnessKey:()=> 'synthetic',
    readHead:()=>null,HEAD:'head.json',nameOf:()=> 'generation',sign:()=> 'synthetic',KEEP:200,
    writeHead:()=>{throw new Error('synthetic head failure');},
    refuse:(code,message)=>Object.assign(new Error(message),{code}),
  });
  assert.throws(()=>uncertain('/sealed/w','h',opts),{code:'witness_unavailable',checkpointPublicationUnconfirmed:true});
});

test('pre-upgrade backup retains a possibly witness-linked sealed copy without readiness or pruning',()=>{
  const events=[];
  const run=load('pre-migration-backup','export function backupBeforeMigration',null,'backupBeforeMigration',{
    fs:{...disk(events),readdirSync:()=>assert.fail('no retention after uncertain witness')},process:{pid:42},
    stampOf:()=> 'fixture',recoveryConfigGeneration:()=>1,historyState:()=>({}),issuerGeneration:()=>null,
    DatabaseSync:class{prepare(){return {get:()=>({integrity_check:'ok'})};}close(){}},
    sealFile:()=>events.push(['sealed']),homeIdOf:()=> 'fixture',RECOVERY_CONFIG_MANIFEST_VERSION:1,
    writeWitness:(_root,_id,options)=>{
      assert.equal(options.syncNamespace,true);
      throw Object.assign(new Error('synthetic head failure'),{code:'witness_unavailable',checkpointPublicationUnconfirmed:true});
    },discardScratch:()=>events.push(['discard_scratch']),
  });
  assert.throws(()=>run({prepare:()=>({run(){}})},'/store/db',90,{key:{},witnessRoot:'/witness',now:0}),
    {code:'witness_unavailable',message:/copy was retained/});
  assert.ok(!events.some(([op])=>op==='unlink'));
  assert.ok(events.some(([op])=>op==='discard_scratch'));
});
