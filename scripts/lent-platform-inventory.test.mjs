import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import * as lent from '../src/lent-run.mjs';
import { createLentTools } from '../src/lent-tools.mjs';
import { readConfinedFile } from '../src/w4-inputs.mjs';
import { boundedArchiveRead, BOUNDED_ARCHIVE_READ, readerSha256 } from '../src/w4-archive-read.mjs';

const unavailable={code:'lent_file_inventory_unavailable',retryable:false};
test('non-Linux retained lent inventory is unavailable without descriptor access',t=>{
  const io={readdirSync:()=>assert.fail('no descriptor reads on an unsupported platform')};
  const pretendOpen=()=>assert.fail('no output descriptor opened on an unsupported platform');
  const args={max:5,hashCap:20,platform:'darwin',io,openRoot:pretendOpen};
  assert.throws(()=>lent.listOutFiles('/synthetic-run',args),unavailable);
  assert.deepEqual(lent.retainedLentFileInventory('/synthetic-run',args),{files_unavailable:unavailable});
  const r={id:'aaaaaaaaaaaaaaaa',dir:'/synthetic-run',state:'succeeded',exit_code:0,signal:null};
  t.mock.method(fs,'lstatSync',()=>{throw Object.assign(new Error('no synthetic log'),{code:'ENOENT'});});
  const {owner}=createLentTools({store:{db:{}},lent:{row:()=>r},inventoryPlatform:'darwin',environments:{environment:()=>assert.fail('unavailable inventory need not read the environment')}});
  const result=owner.files(r.id);
  assert.equal(result.run_id,r.id);
  assert.deepEqual(result.files_unavailable,unavailable);
  assert.equal(Object.hasOwn(result,'files'),false);
});

test('qualified Linux descriptor can attest a truly empty inventory',()=>{
  const calls=[];
  const args={platform:'linux',max:5,hashCap:20,openRoot:()=>7,io:{
    readdirSync:(name,options)=>{calls.push([name,options]);return [];},
    closeSync:id=>calls.push(id),
  }};
  assert.deepEqual(lent.retainedLentFileInventory('/synthetic-run',args),{files:[]});
  assert.deepEqual(calls,[['/proc/self/fd/7',{withFileTypes:true}],7]);
});

test('Linux inventory distinguishes a missing output root from an unobservable root',()=>{
  const unknown={files_unavailable:{...unavailable,retryable:true}};
  const args={platform:'linux',max:5,hashCap:20,io:{
    readdirSync:()=>assert.fail('no root descriptor was available'),
  }};
  const fail=code=>()=>{throw Object.assign(new Error('synthetic root observation'),{code});};
  assert.deepEqual(lent.retainedLentFileInventory('/synthetic-run',{...args,openRoot:fail('ENOENT')}),{files:[]});
  for(const code of ['EIO','EMFILE','EACCES'])
    assert.deepEqual(lent.retainedLentFileInventory('/synthetic-run',{...args,openRoot:fail(code)}),unknown);
});

test('Linux descriptor enumeration without observation is unavailable, not empty',()=>{
  const closed=[];
  const out=lent.retainedLentFileInventory('/synthetic-run',{platform:'linux',max:5,hashCap:20,openRoot:()=>7,io:{
    readdirSync:()=>{throw Object.assign(new Error('synthetic enumeration observation'),{code:'ENOENT'});},
    closeSync:id=>closed.push(id),
  }});
  assert.deepEqual(out,{files_unavailable:{...unavailable,retryable:true}});
  assert.deepEqual(closed,[7]);
});

test('Linux entry observation failures do not publish a partial inventory',()=>{
  const regular=name=>({name,isDirectory:()=>false,isFile:()=>true});
  for(const failure of ['open','stat','read']) {
    const closed=[];
    const out=lent.retainedLentFileInventory('/synthetic-run',{
      platform:'linux',max:5,hashCap:20,openRoot:()=>7,
      openEntry:(fd,name)=>{
        assert.equal(fd,7);
        if(failure==='open'&&name==='b')throw Object.assign(new Error('synthetic entry observation'),{code:'ENOENT'});
        return name==='a'?8:9;
      },
      io:{
        readdirSync:()=>[regular('a'),regular('b')],
        fstatSync:id=>{
          if(id===9&&failure==='stat')throw Object.assign(new Error('synthetic stat observation'),{code:'EIO'});
          return {isDirectory:()=>false,isFile:()=>true,size:id===8?0:1};
        },
        readSync:()=>{throw Object.assign(new Error('synthetic read observation'),{code:'EIO'});},
        closeSync:id=>closed.push(id),
      },
    });
    assert.deepEqual(out,{files_unavailable:{...unavailable,retryable:true}});
    assert.deepEqual(closed,failure==='open'?[8,7]:[8,9,7]);
  }
});

test('premature EOF withholds the inventory; complete fragmented reads still count exact bytes',()=>{
  for (const complete of [false,true]) {
    const closed=[],reads=[];
    const args={platform:'linux',max:5,hashCap:2,openRoot:()=>7,openEntry:(_dir,name)=>name==='a'?8:name==='b'?9:10,io:{
      readdirSync:()=>['a','b','c'].map(name=>({name,isDirectory:()=>false,isFile:()=>true})),
      fstatSync:id=>({isDirectory:()=>false,isFile:()=>true,size:id===8?0:id===9?2:3}),
      readSync:(fd,buffer,offset,length,position)=>{
        assert.equal(fd,9);
        reads.push([position,length]);
        if (position===1 && !complete) return 0;
        buffer[offset]=position+97; // plain fixture text: "ab"
        return 1;
      },
      closeSync:id=>closed.push(id),
    }};
    const out=lent.retainedLentFileInventory('/synthetic-run',args);
    assert.deepEqual(reads,[[0,2],[1,1]]);
    if (complete) {
      assert.deepEqual(out.files.map(({path,bytes})=>[path,bytes]),[['a',0],['b',2],['c',3]]);
      assert.equal(out.files[1].sha256,createHash('sha256').update('ab').digest('hex'));
      assert.equal(out.files[2].sha256,null,'out-of-cap files do not attempt a content read');
      assert.deepEqual(closed,[8,9,10,7]);
    } else {
      assert.deepEqual(out,{files_unavailable:{...unavailable,retryable:true}});
      assert.deepEqual(closed,[8,9,7]);
    }
  }
});

test('regular log reads report an incomplete observation as unreadable',t=>{
  const summary={isFile:()=>true,size:2};
  const closed=[];
  t.mock.method(fs,'openSync',()=>9);
  t.mock.method(fs,'fstatSync',()=>summary);
  t.mock.method(fs,'readSync',(_fd,buffer,offset,_length,position)=>{
    if (position===1) return 0;
    buffer[offset]=97;
    return 1;
  });
  t.mock.method(fs,'closeSync',fd=>closed.push(fd));
  assert.equal(lent.regularDigest('/synthetic-log'),null);
  assert.deepEqual(closed,[9]);
});

test('an unqualified W4 storage alias remains typed unverified and leaves the exact receipt unchanged',t=>{
  t.mock.method(fs,'lstatSync',()=>({isSymbolicLink:()=>false,isFile:()=>true,nlink:1n,size:1n}));
  t.mock.method(fs,'realpathSync',()=>'/managed-canonical/recorded');
  t.mock.method(fs,'openSync',()=>assert.fail('an unqualified observation must not open the leaf'));
  const receipt=Object.freeze({kind:'artifact_file',media_type:'application/x-tar',size:1,artifact_id:'fixture-artifact'});
  const requests=[];
  const fake={db:{prepare:sql=>{assert.match(sql,/request_id=\? AND alias=\?/);return {get:(...args)=>{requests.push(args);return receipt;}};}},
    inputs:{verifiedBytes:(row)=>{
      assert.equal(row,receipt);
      assert.deepEqual(readConfinedFile('/managed-selected/recorded'),{refused:'symlinked_parent'});
      throw Object.assign(new Error('exact bytes unavailable'),{code:'input_unverified'});
    }}};
  const qualification={reader:BOUNDED_ARCHIVE_READ,reader_sha256:readerSha256(),corpus:'passed'};
  assert.throws(()=>boundedArchiveRead({store:fake,request_id:'fixture-job',alias:'fixture-archive',scopeHolds:()=>true,qualification}),{code:'input_unverified'});
  assert.deepEqual(requests,[['fixture-job','fixture-archive']]);
  assert.equal(receipt.artifact_id,'fixture-artifact');
});
