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
  return {constants:{O_WRONLY:1,O_NOFOLLOW:2}, openSync:file=>file,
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
    })(file,'fixture',create);
    const done=[];run(done);
    assert.deepEqual(done,[['write',file+'.tmp.tmp'],['sync',file+'.tmp.tmp'],[create?'link':'rename',file],['sync','/config'],['remove',file+'.tmp.tmp']]);
    assert.throws(()=>run([],{failOn:['sync','/config']}),/synthetic durability failure/);
  }
});
