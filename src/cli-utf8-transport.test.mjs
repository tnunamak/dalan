// Inert transport fixtures: exercise the actual CLI transport functions without starting a service.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
const cliSource=fs.readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
const mcpSource=fs.readFileSync(new URL('./mcp-stdio.mjs',import.meta.url),'utf8');
const words='a'.repeat(65536)+'é';
const fixture=Buffer.from(JSON.stringify({words}));
const cut=fixture.indexOf(Buffer.from('é'))+1;
const writeSplit=stream=>{stream.write(fixture.subarray(0,cut));stream.end(fixture.subarray(cut));};

test('the command retains UTF-8 across admin response chunks',async ()=>{
  const source=cliSource.slice(cliSource.indexOf('function request(route,'),cliSource.indexOf('const submitBridgeRequest=request;'));
  const http={request(_options,callback){
    const req=new EventEmitter(); req.setTimeout=()=>{}; req.end=()=>{
      const res=new PassThrough(); res.statusCode=200; callback(res); writeSplit(res);
    }; return req;
  }};
  const request=new Function('http','socket','adminRequestContext','adminSocketPathError','supportMode','ownerAccessConcealed',source+';return request;')(http,'fixture',()=>({}),()=>null,false,()=>false);
  assert.equal((await request('/status')).words,words);
});

test('MCP retains UTF-8 on both CLI output streams at a chunk boundary',async ()=>{
  const source=mcpSource.slice(mcpSource.indexOf('function runCli(args,'),mcpSource.indexOf('\n}',mcpSource.indexOf('function runCli(args,'))+2);
  const spawn=()=>{
    const child=new EventEmitter(); child.stdout=new PassThrough(); child.stderr=new PassThrough();
    child.stdin=new EventEmitter(); child.stdin.end=()=>{writeSplit(child.stdout);writeSplit(child.stderr);child.emit('close',0,null);};
    child.kill=()=>true;
    return child;
  };
  const runCli=new Function('spawn','programFile','CLI',source+';return runCli;')(spawn,()=>'/fixture','fixture');
  const out=await runCli([]);
  assert.equal(out.code,0);
  assert.equal(JSON.parse(out.stdout).words,words);
  assert.equal(JSON.parse(out.stderr).words,words);
});
