import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// Model file data and directory entries separately. No disk or host process is started.
const root='/fixture-w5-artifacts';
process.env.DALAN_WORKSPACE_ROOT=root;
const { Workspace }=await import('../src/workspace.mjs');
const folder=join(root,'artifacts'), id='art_00000000';
const file=join(folder,id), bytes=Buffer.from('a sealed candidate\n');

function storage(t,cut=null) {
  const stages=[], fds=new Map();
  let dataWritten=false, fileSynced=false, folderSynced=false, rootSynced=false, row=false;
  const step=(name)=>{stages.push(name);if(name===cut) throw new Error('synthetic power cut: '+name);};
  t.mock.method(fs,'openSync',(name,flags)=>{
    const fd=name===file?101:name===folder?102:name===root?103:0;
    assert.notEqual(fd,0,'all storage stays in the synthetic model');
    assert.equal(fd===101?flags==='wx':flags!=='wx',true);
    fds.set(fd,name);return fd;
  });
  t.mock.method(fs,'writeFileSync',(fd,value)=>{
    assert.equal(fds.get(fd),file); assert.deepEqual(value,bytes); step('write');dataWritten=true;
  });
  t.mock.method(fs,'fsyncSync',fd=>{
    if(fd===101) {assert.equal(dataWritten,true);step('file sync');fileSynced=true;}
    else if(fd===102) {assert.equal(fileSynced,true);step('artifact dir sync');folderSynced=true;}
    else if(fd===103) {assert.equal(folderSynced,true);step('workspace dir sync');rootSynced=true;}
    else assert.fail('unknown sync');
  });
  t.mock.method(fs,'closeSync',fd=>{assert.equal(fds.delete(fd),true);});
  t.mock.method(fs,'rmSync',name=>{assert.equal(name,file);dataWritten=false;});
  const workspace=Object.create(Workspace.prototype);
  workspace.retention=()=>null;
  workspace.store={
    db:{isTransaction:true,prepare(sql){
      if(sql.startsWith('SELECT subject')) return {get:()=>({subject:'fixture',worker:'dot'})};
      assert.match(sql,/^INSERT INTO artifacts/);
      return {run:()=>{step('row commit');row=true;}};
    }},
    assertClaim(){},
    get:()=>({status:'claimed'})
  };
  return {save:()=>{
    const rollbacks=[];
    try{return workspace.saveArtifactInTransaction('fixture','claim','patch',bytes,id,
      callback=>rollbacks.push(callback));}
    catch(error){for(const fn of rollbacks)fn();throw error;}
  }, view:()=>({row, restartHasBytes:dataWritten&&fileSynced&&folderSynced&&rootSynced, stages, openDescriptors:fds.size})};
}

test('SealGcPowerCut: a sealed snapshot row follows the file and directory barriers',t=>{
  const f=storage(t);
  assert.equal(f.save().artifact_id,id);
  assert.deepEqual(f.view(),{row:true,restartHasBytes:true,
    stages:['write','file sync','artifact dir sync','workspace dir sync','row commit'],openDescriptors:0});
});

for(const cut of ['write','file sync','artifact dir sync','workspace dir sync','row commit'])
  test('SealGcPowerCut: no sealed snapshot on '+cut+' failure',t=>{
    const f=storage(t,cut);
    assert.throws(()=>f.save(),new RegExp('synthetic power cut: '+cut));
    assert.equal(f.view().row,false);
    assert.equal(f.view().openDescriptors,0);
  });
