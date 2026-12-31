import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const home=fs.mkdtempSync(path.join(os.homedir(),'.tmp/dalan-mirror-limit-'));
process.env.HOME=home;
process.env.DALAN_WORKSPACE_ROOT=path.join(home,'work');
const {Workspace,noteMirrorUse}=await import('../src/workspace.mjs');
const root=path.join(process.env.DALAN_WORKSPACE_ROOT,'mirrors');
const minute=60000;
function mirror(name,age) {
  const dir=path.join(root,name+'.git');fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'HEAD'),'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(dir,'payload'),Buffer.alloc(8192));
  const marker=path.join(dir,'dot-last-used');fs.writeFileSync(marker,'');
  const when=new Date(Date.now()-age*minute);fs.utimesSync(marker,when,when);
  return dir;
}
const receiver=(onJobs=()=>{})=>({store:{db:{prepare(sql){return {all(){if(sql.includes('FROM assignments')) onJobs();return [];}};}}},freeBytes:async()=>2**40});
try {
  await test('size limit removes the oldest unused copy and retains in-use and recently used copies',async()=>{
    const busy=mirror('busy',40),old=mirror('old',30),next=mirror('next',20),recent=mirror('recent',5);
    const workspace=path.join(home,'checkout');fs.mkdirSync(workspace);
    const gitdir=path.join(busy,'worktrees','job');fs.mkdirSync(gitdir,{recursive:true});fs.writeFileSync(path.join(gitdir,'gitdir'),path.join(workspace,'.git'));
    const size=Number((await import('node:child_process')).execFileSync('du',['-sk',old],{encoding:'utf8'}).split(/\s/)[0])*1024;
    const busySize=Number((await import('node:child_process')).execFileSync('du',['-sk',busy],{encoding:'utf8'}).split(/\s/)[0])*1024;
    assert.equal(await Workspace.prototype.sweepMirrors.call(receiver(),false,0,()=>{},busySize+size*2),1);
    assert.equal(fs.existsSync(old),false);for(const d of [busy,next,recent]) assert.equal(fs.existsSync(d),true);
  });
  await test('a copy used after selection is retained, as is a recent use suppressed 25ms later',async()=>{
    const race=mirror('race',35),recent=path.join(root,'recent.git');
    noteMirrorUse(recent);await new Promise(resolve=>setTimeout(resolve,25));noteMirrorUse(recent);
    let touched=false;
    const r=receiver(()=>{if(!touched){touched=true;noteMirrorUse(race);}});
    await Workspace.prototype.sweepMirrors.call(r,false,0,()=>{},0);
    assert.equal(touched,true);assert.equal(fs.existsSync(race),true);assert.equal(fs.existsSync(recent),true);
  });
} finally {fs.rmSync(home,{recursive:true,force:true});}
