import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const root=process.env.DROOT ?? path.resolve(import.meta.dirname, '..');
const imp=f=>import(path.join(root,f));
const src=f=>fs.readFileSync(path.join(root,f),'utf8');
const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'pilot-scale-'));
const dispose=f=>fs.rmSync(f,{force:true,recursive:true});
const vmFn=(file,start,end,name,ctx)=>{const s=src(file),i=s.indexOf(start),j=s.indexOf(end,i); assert(i>=0 && j>i,'fixture requires original function boundaries'); return runInNewContext(s.slice(i,j).replace(/^export /,'')+'\n'+name,ctx);};
const dir=tmp(),out=path.join(dir,'out');try {const req=new EventEmitter(),res=new EventEmitter();req.setTimeout=()=>req;req.destroy=()=>req;req.end=()=>{res.emit('data',Buffer.from('partial'));res.emit('close');res.emit('end');};res.statusCode=200;res.headers={'x-artifact-sha256':'0'.repeat(64)};const download=vmFn('bin/dot-worker.mjs','function download(','const artifactIdPattern','download',{adminSocketPathError:()=>null,socket:'unused',artifactIdPattern:/^art_/,http:{request(_o,cb){cb(res);return req;}},Buffer,createHash,fs,setTimeout,clearTimeout});let timer;try {const result=await Promise.race([download('art_abcd1234',out,{}).then(()=> 'success',e=>e.message),new Promise(r=>{timer=setTimeout(()=>r('fixture timeout'),100);})]);assert.match(result,/artifact.*(?:interrupted|ended early|aborted)/i);assert.equal(fs.existsSync(out),false);}finally{clearTimeout(timer);}} finally {dispose(dir);}
console.log('PASS H-8e4674271ceb');
