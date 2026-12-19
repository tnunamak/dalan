import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const fakeFault=code=>Object.assign(new Error(code),{code});
const safeA='a'.repeat(64), safeB='b'.repeat(64);
const configDir='/fixture', env=path.join(configDir,'env'), operator=path.join(configDir,'operator.key');

function exercise(seed={}, {fault=null,managedInstall=null,race=false}={}){
  const entries=new Map(Object.entries(seed)), events=[], root={dir:true,mode:0o700};
  const make=(text,mode=0o600)=>({text,mode,ino:entries.size+1});
  for(const [file,value] of entries)entries.set(file,typeof value==='string'?make(value):value);
  const record=(op,name)=>{events.push([op,name]);if(fault===op)throw fakeFault('EIO');};
  const stat=node=>({isFile:()=>!node.dir,mode:node.mode,uid:7,nlink:node.links??1,dev:1,ino:node.ino,size:Buffer.byteLength(node.text??''),mtimeMs:1,ctimeMs:1});
  const fs={
    constants:{O_RDONLY:0,O_NOFOLLOW:1,O_NONBLOCK:2},
    existsSync:file=>entries.has(file),
    openSync(file,flag,mode){
      if(flag==='wx') {
        if(entries.has(file))throw fakeFault('EEXIST');
        entries.set(file,make('',mode));record('create',file);
      }
      if(!entries.has(file)&&file!==configDir)throw fakeFault('ENOENT');
      return {file,node:entries.get(file)??root,at:0};
    },
    closeSync(){},
    fstatSync:fd=>stat(fd.node),
    lstatSync:file=>{const node=entries.get(file);if(!node)throw fakeFault('ENOENT');return stat(node);},
    fchmodSync(fd,mode){record('chmod-fd',fd.file);fd.node.mode=mode;},
    chmodSync(file,mode){record('chmod-path',file);entries.get(file).mode=mode;},
    fsyncSync(fd){record(fd.file===configDir?'sync-dir':'sync-file',fd.file);},
    linkSync(from,to){
      if(race&&to===operator&&!entries.has(to)){entries.set(to,make(safeB+'\n'));throw fakeFault('EEXIST');}
      if(entries.has(to))throw fakeFault('EEXIST');
      record('link',to);entries.set(to,entries.get(from));
    },
    rmSync(file){entries.delete(file);},
    writeFileSync(fd,text,options){
      const file=typeof fd==='string'?fd:fd.file;
      if(typeof fd==='string')entries.set(file,make(text,options.mode));
      if(fault==='write') {
        entries.get(file).text=text.slice(0,5);record('write',file);
      }
      entries.get(file).text=text;record('write',file);
    },
    readFileSync(file){return entries.get(file).text;},
    readSync(fd,buffer,start,n){
      const src=Buffer.from(fd.node.text);
      const copied=src.copy(buffer,start,fd.at,fd.at+n);fd.at+=copied;return copied;
    },
  };
  let seq=0;
  const randomBytes=n=>({toString:()=>n===32?safeA:String(++seq)});
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const fileIO=readFileSync(new URL('./as-files.mjs',import.meta.url),'utf8');
  const at=source.indexOf('const envPath =');
  const stop=source.indexOf('// The path secret',at);
  assert.ok(at>=0&&stop>at);
  const atomic=fileIO.slice(fileIO.indexOf('export function writeAtomic'),fileIO.indexOf('function readPrivateJson')).replace(/^export /,'');
  const ctx={fs,Buffer,path,randomBytes,configDir,managedInstall,process:{getuid:()=>7,pid:12}};
  const run=()=>vm.runInNewContext(atomic+'\n'+source.slice(at,stop)+'\n({secret,operatorKey})',ctx);
  return {entries,events,run};
}

test('failed startup stage leaves no incomplete public credential name',()=>{
  for(const fault of ['write','sync-file']){
    const fake=exercise({}, {fault});
    assert.throws(fake.run,{code:'EIO'});
    assert.ok(!fake.entries.has(env));
    assert.ok(!fake.entries.has(operator));
  }
});

test('successful startup publishes complete credentials only after file flush',()=>{
  const fake=exercise();
  assert.equal(fake.run().operatorKey,safeA);
  for(const file of [env,operator]){
    const linked=fake.events.findIndex(([op,name])=>op==='link'&&name===file);
    assert.ok(linked>0);
    assert.ok(fake.events.slice(0,linked).some(([op,name])=>op==='sync-file'&&name.startsWith(file+'.')));
    assert.ok(fake.events.slice(linked+1).some(([op])=>op==='sync-dir'));
  }
});

test('existing malformed startup files are held without rotation or permission repair',()=>{
  for(const file of [env,operator]){
    const fake=exercise({[env]:`BRIDGE_PATH_SECRET=${safeA}\n`,[operator]:safeA+'\n',[file]:{text:'short fixture',mode:0o644,ino:1}});
    assert.throws(fake.run,{code:'startup_credential_repair_required'});
    assert.equal(fake.entries.get(file).text,'short fixture');
    assert.equal(fake.entries.get(file).mode,0o644);
    assert.ok(!fake.events.some(([op,name])=>name===file&&op.startsWith('chmod')));
  }
});

test('a winning create-only writer and a valid existing startup file keep their own bytes',()=>{
  const original=`# fixture setting\nBRIDGE_PATH_SECRET=${safeB}\n`;
  const fake=exercise({[env]:{text:original,mode:0o644,ino:1}}, {race:true});
  const result=fake.run();
  assert.equal(result.secret,safeB);
  assert.equal(result.operatorKey,safeB);
  assert.equal(fake.entries.get(env).text,original);
  assert.ok(fake.events.some(([op,name])=>op==='chmod-fd'&&name===env));
  assert.ok(!fake.events.some(([op])=>op==='chmod-path'));
});

test('a visible final link after an unconfirmed directory flush is kept on restart',()=>{
  const interrupted=exercise({}, {fault:'sync-dir'});
  assert.throws(interrupted.run,{code:'EIO'});
  const retained=interrupted.entries.get(env);
  assert.equal(retained.text,`BRIDGE_PATH_SECRET=${safeA}\n`);
  const retry=exercise({[env]:retained,[operator]:safeB+'\n'});
  assert.equal(retry.run().secret,safeA);
  assert.equal(retry.entries.get(env),retained);
  assert.ok(retry.events.some(([op,name])=>op==='sync-dir'&&name===configDir));
  assert.ok(!retry.events.some(([op])=>op==='write'||op==='link'));
});
