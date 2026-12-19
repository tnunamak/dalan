import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {latestWitness,writeWitness} from './restore-witness.mjs';

const homeId='1'.repeat(16);
const fixture=t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'witness-enum-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,homeId);
  const fields={kind:'backup',state:{schema:90,high_water:{assignments:0},history_digest:'fixture-history',
    digest_version:4,fact_digest:'fixture-facts'},issuer:null,copy:'inert-copy'};
  const write=()=>writeWitness(root,homeId,fields);
  const latest=()=>latestWitness(root,homeId);
  const snapshot=()=>Object.fromEntries(fs.readdirSync(dir).sort().map(name=>[name,fs.readFileSync(path.join(dir,name)).toString('hex')]));
  return {root,dir,write,latest,snapshot};
};
for(const code of ['EIO','EACCES','ENOTDIR','ENOENT'])test('witness write refuses enumeration failure without changing the retained witness: '+code,t=>{
  const f=fixture(t);
  assert.equal(f.write().witness_generation,1);
  const before=f.snapshot(), read=fs.readdirSync;
  const hook=t.mock.method(fs,'readdirSync',(name,...args)=>{
    if(name===f.dir)throw Object.assign(new Error('fixture enumeration failure'),{code});
    return read(name,...args);
  });
  assert.throws(f.write,{code:'witness_unavailable'});
  hook.mock.restore();
  assert.deepEqual(f.snapshot(),before);
  assert.equal(f.latest().witness_generation,1);
  assert.equal(f.write().witness_generation,2);
});

test('reader distinguishes missing directory from indeterminate enumeration',t=>{
  const f=fixture(t);
  assert.throws(f.latest,{reason:'restore_witness_missing'});
  assert.equal(f.write().witness_generation,1);
  const read=fs.readdirSync;
  const hook=t.mock.method(fs,'readdirSync',(name,...args)=>{
    if(name===f.dir)throw Object.assign(new Error('fixture enumeration failure'),{code:'EIO'});
    return read(name,...args);
  });
  assert.throws(f.latest,{reason:'restore_witness_unavailable'});
  hook.mock.restore();
  assert.equal(f.latest().witness_generation,1);
});

test('a failed first enumeration leaves no key or witness',t=>{
  const f=fixture(t), read=fs.readdirSync;
  const hook=t.mock.method(fs,'readdirSync',(name,...args)=>{
    if(name===f.dir)throw Object.assign(new Error('fixture enumeration failure'),{code:'EIO'});
    return read(name,...args);
  });
  assert.throws(f.write,{code:'witness_unavailable'});
  hook.mock.restore();
  assert.deepEqual(f.snapshot(),{});
  assert.equal(f.write().witness_generation,1);
});

test('retention uses the successful enumeration and preserves the bound',t=>{
  const f=fixture(t);
  for(let generation=1;generation<=200;generation++)f.write();
  const read=fs.readdirSync;
  let calls=0;
  const hook=t.mock.method(fs,'readdirSync',(name,...args)=>{
    if(name===f.dir&&++calls>1)throw Object.assign(new Error('unexpected redundant enumeration'),{code:'EIO'});
    return read(name,...args);
  });
  assert.equal(f.write().witness_generation,201);
  assert.equal(calls,1);
  hook.mock.restore();
  assert.equal(Object.keys(f.snapshot()).filter(name=>name.startsWith('checkpoint-')).length,200);
  assert.equal(f.latest().witness_generation,201);
});
