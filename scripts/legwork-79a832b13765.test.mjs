import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root=path.resolve(import.meta.dirname, '..');
const imp=f=>import(path.join(root,f));
const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'pilot-scale-'));
const dispose=f=>fs.rmSync(f,{force:true,recursive:true});
const {probeCandidate}=await imp('src/service-update-runtime.mjs');const home=tmp();try{const cfg=path.join(home,'.config','dot-bridge');fs.mkdirSync(cfg,{recursive:true});fs.writeFileSync(path.join(cfg,'as.json'),JSON.stringify({version:1,public_url:'https://example.test',callbacks:[]}));const orig=new Error('inert primary failure');const initial=fs.rmSync;fs.rmSync=(file,opts)=>{if(path.basename(file).startsWith('dalan-candidate-'))throw new Error('fixture scratch cleanup failed');return initial(file,opts);};try{await assert.rejects(probeCandidate(home,{},root,{scratchBase:home,serviceEnvironment:async()=>{throw orig;}}),e=>e===orig);}finally{fs.rmSync=initial;}}finally{dispose(home);}
console.log('PASS H-79a832b13765');
