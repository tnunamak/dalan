import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as http from './builtin-http.mjs';

const source=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const req=(parts,headers={})=>({headers,async *iterator(options){
  assert.deepEqual(options,{destroyOnReturn:false});
  for(const item of parts)yield Buffer.from(item);
}});
test('HTTP ingress shares receive-only deadlines and socket admission without changing builtin response behavior',()=>{
  const createServer=(options,handler)=>({options,handler,setTimeout(ms){this.timeout=ms;}});
  assert.equal(typeof http.createReceiveHttpServer,'function');
  const base=http.createReceiveHttpServer(()=>{},createServer);
  const builtin=http.createBuiltinHttpServer(()=>{},createServer);
  assert.equal(base.options,builtin.options);
  assert.deepEqual(base.options,{headersTimeout:10000,requestTimeout:30000,keepAliveTimeout:5000,
    connectionsCheckingInterval:1000,maxHeaderSize:16*1024});
  assert.equal(base.maxConnections,128);
  assert.equal(builtin.maxConnections,128);
  assert.equal(base.timeout,undefined);
  assert.equal(builtin.timeout,180000);
  let eventStream=false;
  // Apply the wrapper via its original handler to inspect SSE write behavior.
  const wrapped=http.createBuiltinHttpServer((_req,res)=>res.writeHead(200,{'Content-Type':'text/event-stream'}),createServer);
  wrapped.handler({},{
    writeHead(){},getHeader(){return null;},
    setTimeout(value){assert.equal(value,0);eventStream=true;},
  });
  assert.equal(eventStream,true);
  // In production the same helper handles external/public and private admin.
  const server=source('./server.mjs');
  assert.match(server,/as\?createBuiltinHttpServer:createReceiveHttpServer/);
  assert.match(server,/const adminServer=createReceiveHttpServer/);
});
test('body receive rejects a declared or observed excess, releases a refused slot, and bounds concurrent receipts',async()=>{
  const make=http.createHttpBodyReader;
  assert.equal(typeof make,'function');
  const receive=make({maxBytes:7,maxActive:1});
  const pending=Promise.withResolvers();
  let reads=0;
  const hold=receive({headers:{},async *iterator(){reads++;await pending.promise;yield Buffer.from('hello');}});
  await assert.rejects(receive(req(['hi'])),{code:'body_receive_busy'});
  pending.resolve();
  assert.equal((await hold).toString(),'hello');
  assert.equal(reads,1);
  await assert.rejects(receive({headers:{'content-length':'8'},iterator(){assert.fail('must not read');}}),{code:'body_too_large'});
  await assert.rejects(receive(req(['note','book'])),{code:'body_too_large'});
  assert.equal((await receive(req(['read','me']))).toString(),'readme');
  assert.equal(http.bodyReceiveRefusal({code:'body_too_large'}).status,413);
  assert.equal(http.bodyReceiveRefusal({code:'body_receive_busy'}).status,503);
  assert.equal(http.bodyReceiveRefusal({code:'unrelated'}),null);
});
function artifactReader() {
  const workspace=source('./workspace.mjs');
  const start=workspace.indexOf('function readBoundedSealedArtifact(');
  assert.ok(start>=0);
  const end=workspace.indexOf('\nconst root=',start);
  assert.ok(end>start);
  assert.match(workspace,/sealed=1'\)\.get\(id,requestId\);if\(!row\).*readBoundedSealedArtifact\(row\)/);
  return vm.runInNewContext(workspace.slice(start,end)+'\nreadBoundedSealedArtifact',
    {Buffer,SEALED_PATCH_MAX_BYTES:24*2**20,sha:bytes=>createHash('sha256').update(bytes).digest('hex')});
}
test('sealed artifact checks declared and opened sizes before reading, then verifies exact stable bytes on one descriptor',()=>{
  const read=artifactReader();
  const bytes=Buffer.from('fixture'), digest=createHash('sha256').update(bytes).digest('hex');
  const row={path:'fixture-file',size:bytes.length,sha256:digest};
  const info={isFile:()=>true,dev:1n,ino:77n,size:BigInt(bytes.length),mtimeNs:1n,ctimeNs:1n};
  let opens=0,reads=0,closes=0,stats=0,initial=info,final=info;
  const io={constants:{O_RDONLY:0,O_NOFOLLOW:8,O_NONBLOCK:16},
    openSync(path,flags){assert.equal(path,row.path);assert.equal(flags,24);opens++;return 5;},
    fstatSync(fd){assert.equal(fd,5);return (++stats%2===1)?initial:final;},
    readSync(fd,to,offset,length,position){assert.equal(fd,5);reads++;return bytes.copy(to,offset,position,position+Math.min(length,3));},
    closeSync(fd){assert.equal(fd,5);closes++;},
  };
  assert.throws(()=>read({...row,size:24*2**20+1},io),/artifact integrity failure/);
  assert.equal(opens,0);
  initial={...info,size:info.size+1n};
  assert.throws(()=>read(row,io),/artifact integrity failure/);
  assert.equal(reads,0);assert.equal(closes,1);
  initial=info;stats=0;
  assert.deepEqual(read(row,io),bytes);
  assert.equal(reads,3);
  final={...info,mtimeNs:2n};
  assert.throws(()=>read(row,io),/artifact integrity failure/);
  final=info;
  assert.throws(()=>read({...row,sha256:'different'},io),/artifact integrity failure/);
  assert.equal(opens,closes);
});
