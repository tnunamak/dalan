// Whether a smaller patch applies cleanly to the base commit of its job. Git reads the bridge's own copy of the repository with an
// index in a throw-away folder, and writes nothing into that copy. True or false; null when it cannot be told.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {gitEnv} from './git-env.mjs';

const run=(repository,args,env,input)=>new Promise(resolve=>{
  const child=spawn('git',['--git-dir',repository,...args],{env,cwd:'/',stdio:['pipe','ignore','ignore'],timeout:20_000,killSignal:'SIGKILL'});
  child.on('error',()=>resolve(null));child.on('close',code=>resolve(code));
  child.stdin.on('error',()=>{});child.stdin.end(input);
});
export async function appliesToBase({repository,base,patch}) {
  if(!/^[a-f0-9]{40}$/.test(base??'')||!repository||!fs.existsSync(repository)) return null;
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-rest-'));
  try {
    const env={...gitEnv(),GIT_NO_REPLACE_OBJECTS:'1',GIT_INDEX_FILE:path.join(folder,'index')};
    if(await run(repository,['read-tree',base],env)!==0) return null;
    const code=await run(repository,['-c','apply.ignoreWhitespace=no','apply','--cached','--check','--whitespace=nowarn','-'],env,patch);
    return code===0?true:code===1?false:null;
  } finally { fs.rmSync(folder,{recursive:true,force:true}); }
}
