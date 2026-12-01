import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {adminArtifact,sha256} from '../src/acp-bridge.mjs';

test('the ACP artifact reader bounds declared and streamed bytes', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'acpa-'));
  const socket=path.join(dir,'admin.sock');
  const limit=5;
  const ordinary=Buffer.from('12345'), oversized=Buffer.from('123456');
  const server=http.createServer((req,res)=>{
    const kind=new URL(req.url,'http://fixture').searchParams.get('id');
    const body=kind==='allowed'||kind==='bad-digest'?ordinary:oversized;
    res.setHeader('x-artifact-sha256',kind==='bad-digest'?sha256(oversized):sha256(body));
    if(kind==='chunked') {
      res.write(body.subarray(0,3));
      res.end(body.subarray(3));
    } else {
      res.setHeader('content-length',body.length);
      res.end(body);
    }
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(socket,resolve));
  t.after(async ()=>{
    await new Promise(resolve=>server.close(resolve));
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const read=id=>adminArtifact(socket,id,'fixture',1000,{maxBytes:limit});
  assert.deepEqual(await Promise.all(['allowed','declared','chunked','bad-digest'].map(read)),
    [ordinary,null,null,null]);
});
