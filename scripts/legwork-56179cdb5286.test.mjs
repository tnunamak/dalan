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
const home=tmp();try{const file=path.join(root,'scripts/inbox-e2e.mjs');const source=fs.readFileSync(file,'utf8');const split=source.indexOf('\nlet service;');assert.ok(split>0);const setup=source.slice(0,split).replace(/^import .*from '\.\.[^']+';\n/gm,'').replace(/^import .*from '\.\/[^']+';\n/gm,'');const r=spawnSync(process.execPath,['--input-type=module','-e',setup+"\nawait fsAccess(join(home,'.config','dot-bridge','limits.json')); await fsAccess(join(home,'bin','t3code'),1); await rm(home,{recursive:true,force:true});\nimport {access as fsAccess} from 'node:fs/promises';"],{cwd:root,encoding:'utf8',timeout:6000,env:{PATH:process.env.PATH,HOME:home}});assert.equal(r.status,0,r.stderr);}finally{dispose(home);}
console.log('PASS H-56179cdb5286');
