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
const dir=tmp();try {const file=path.join(dir,'job.json');fs.writeFileSync(file,Buffer.concat([Buffer.from('{"request_id":"req_local_fixture","inputs":[],"brief":"'),Buffer.from([0xff]),Buffer.from('"}')]));const r=spawnSync(process.execPath,[path.join(root,'bin/dot-worker.mjs'),'submit','--file',file,'--execution','bad-fixture-mode'],{encoding:'utf8',env:{PATH:process.env.PATH,HOME:dir,DALAN_HOME:dir}});assert.equal(r.status,1);assert.match(r.stderr,/not valid UTF-8/i);} finally {dispose(dir);}
console.log('PASS H-e89ac7267977');
