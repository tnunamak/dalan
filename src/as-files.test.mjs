import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { writeAtomic } from './as-files.mjs';

for(const cleanupFails of [false,true]) test(
  cleanupFails?'atomic publication reports the original rename error even if cleanup cannot remove the sibling':'atomic publication removes its sibling after rename fails and leaves the original intact',
  t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-atomic-fixture-'));
    const remove=fs.rmSync.bind(fs), file=path.join(dir,'value');
    t.after(()=>remove(dir,{recursive:true,force:true}));
    fs.writeFileSync(file,'old',{mode:0o600});
    const failure=Object.assign(new Error('fixture rename refused'),{code:'EIO'});
    let staged=null;
    t.mock.method(fs,'renameSync',(temp,destination)=>{
      assert.equal(destination,file);
      assert.equal(path.dirname(temp),dir);
      assert.equal(fs.readFileSync(temp,'utf8'),'new');
      assert.equal(fs.statSync(temp).mode&0o777,0o600);
      staged=temp;
      throw failure;
    });
    let cleanupAttempted=false;
    const originalRemove=fs.rmSync;
    t.mock.method(fs,'rmSync',(target,...args)=>{
      if(target===staged) {
        cleanupAttempted=true;
        if(cleanupFails)throw Object.assign(new Error('fixture cleanup refused'),{code:'EACCES'});
      }
      return originalRemove(target,...args);
    });
    assert.throws(()=>writeAtomic(file,'new'),error=>error===failure);
    assert.equal(fs.readFileSync(file,'utf8'),'old');
    assert.equal(cleanupAttempted,true);
    assert.equal(fs.existsSync(staged),cleanupFails);
    if(!cleanupFails)assert.deepEqual(fs.readdirSync(dir),['value']);
  });

test('a failed write preserves its original error even when sibling cleanup fails',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-atomic-write-'));
  const remove=fs.rmSync.bind(fs),file=path.join(dir,'value');
  t.after(()=>remove(dir,{recursive:true,force:true}));
  const write=fs.writeFileSync.bind(fs);write(file,'old');
  const primary=Object.assign(Error('fixture space exhausted'),{code:'ENOSPC'});
  t.mock.method(fs,'writeFileSync',(fd,text,...rest)=>{
    if(typeof fd==='number'&&text==='new')throw primary;
    return write(fd,text,...rest);
  });
  t.mock.method(fs,'rmSync',(name,...rest)=>{
    if(typeof name==='string'&&name.startsWith(file+'.'))throw Error('fixture cleanup refused');
    return remove(name,...rest);
  });
  assert.throws(()=>writeAtomic(file,'new'),error=>error===primary);
  assert.equal(fs.readFileSync(file,'utf8'),'old');
});

for(const createOnly of [false,true]) test('an error after publication identifies a visible, unconfirmed destination '+createOnly,t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-atomic-sync-'));
  const file=path.join(dir,'value');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  if(!createOnly)fs.writeFileSync(file,'old');
  const sync=fs.fsyncSync.bind(fs);
  const primary=Object.assign(Error('fixture directory sync refused'),{code:'ENOSPC'});
  t.mock.method(fs,'fsyncSync',fd=>{
    if(fs.fstatSync(fd).isDirectory())throw primary;
    return sync(fd);
  });
  assert.throws(()=>writeAtomic(file,'new',{createOnly}),
    error=>error.code==='atomic_publication_unconfirmed'&&error.cause===primary);
  assert.equal(fs.readFileSync(file,'utf8'),'new');
});
