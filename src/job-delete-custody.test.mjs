import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

test('job artifact cleanup retains all pending tombstones when namespace sync fails',()=>{
  const code=readFileSync(new URL('./job-delete.mjs',import.meta.url),'utf8');
  const start=code.indexOf('const inside='), end=code.indexOf('/** Complete',start);
  const run=vm.runInNewContext(code.slice(start,end).replace('export function unlinkTombstonedFiles','function unlinkTombstonedFiles')+'\n;unlinkTombstonedFiles',{path,fs:{realpathSync:dir=>dir}});
  const root='/fixture/artifacts', requestId='fixture';
  const rows=new Map([
    ['one',{artifact_id:'one',request_id:requestId,path:root+'/one'}],
    ['two',{artifact_id:'two',request_id:requestId,path:root+'/two'}],
  ]);
  const calls=[];
  const db={prepare(sql){return sql.startsWith('SELECT')?
    {all:key=>[...rows.values()].filter(row=>row.path!==null&&(!key||row.request_id===key))}:
    {run:id=>{calls.push('clear:'+id);rows.get(id).path=null;}};}};
  const opts={root,requestId,realpath:dir=>dir,rm:file=>calls.push('unlink:'+path.basename(file))};
  const held=run(db,{...opts,sync:dir=>{calls.push('sync:'+dir);throw Object.assign(new Error('fixture sync failure'),{code:'EIO'});}});
  assert.equal(held.removed,0);
  assert.equal(held.failed.length,2);
  assert.equal([...rows.values()].filter(row=>row.path!==null).length,2);
  assert.deepEqual(calls,['unlink:one','unlink:two','sync:'+root]);
  calls.length=0;
  const retry=run(db,{...opts,sync:dir=>calls.push('sync:'+dir)});
  assert.equal(retry.removed,2);
  assert.deepEqual(calls,['unlink:one','unlink:two','sync:'+root,'clear:one','clear:two']);
  assert.ok([...rows.values()].every(row=>row.path===null));
});

test('unverified artifact root does not invoke physical cleanup',()=>{
  const code=readFileSync(new URL('./job-delete.mjs',import.meta.url),'utf8');
  const start=code.indexOf('const inside='), end=code.indexOf('/** Complete',start);
  const run=vm.runInNewContext(code.slice(start,end).replace('export function unlinkTombstonedFiles','function unlinkTombstonedFiles')+'\n;unlinkTombstonedFiles',{path,fs:{realpathSync:dir=>dir}});
  const row={artifact_id:'one',request_id:'fixture',path:'/fixture/artifacts/one'};
  const db={prepare(sql){return sql.startsWith('SELECT')?{all:()=>[row]}:{run:()=>assert.fail('unexpected clear')};}};
  const deny=()=>assert.fail('unexpected cleanup');
  const result=run(db,{requestId:'fixture',rm:deny,sync:deny});
  assert.equal(result.refused.length,1);
  assert.equal(result.removed,0);
});
