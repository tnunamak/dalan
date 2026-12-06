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
const {latestRelease}=await imp('src/service-update-runtime.mjs');const srcFile=src('src/service-update-runtime.mjs');assert.ok(typeof latestRelease==='function');const {updateService}=await imp('src/service-update.mjs');for(const version of [undefined,null,42,'9007199254740992.0.0']){const home=tmp();try{const repo=path.join(home,'versions','0.6.0','node_modules','@tnunamak','dalan'),cfg=path.join(home,'.config','dot-bridge');fs.mkdirSync(cfg,{recursive:true});fs.mkdirSync(repo,{recursive:true});fs.writeFileSync(path.join(repo,'package.json'),'{"version":"0.6.0"}');fs.symlinkSync(repo,path.join(home,'current'));fs.writeFileSync(path.join(cfg,'service-install.json'),JSON.stringify({schema_version:1,home,unit:'dalan-unit',repo,workers:['codex'],node:process.execPath,unit_dir:path.join(home,'units'),auto_update:true}),{mode:0o600});await assert.rejects(updateService({home,check:true},{latestRelease:async()=>({name:'@tnunamak/dalan',version,dist:{integrity:'sha512-test'}})}),e=>!(e instanceof TypeError)&&/invalid stable release metadata/.test(e.message));}finally{dispose(home);}}
console.log('PASS H-ddfdd794575b');
