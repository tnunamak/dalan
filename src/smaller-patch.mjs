// The files of a finished patch that Dalan does not hold back, as a smaller patch. Git makes everything here from two trees: the base
// commit in the bridge's own copy of the repository, and that tree with the stored patch applied. Dalan never cuts the text of a patch.
// New objects and indexes go into a throw-away folder; nothing is written into the bridge's copy.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {artifactBytesDigest} from './artifact-journal.mjs';
import {gitEnv} from './git-env.mjs';
import {artifactSecretRule,artifactSecretSpot} from './redaction.mjs';

const fileLimit=200, byteLimit=8*1024*1024;
const DIFF=['diff-tree','-r','--no-renames','--no-ext-diff','--no-textconv'];
const PATCH=[...DIFF,'-p','--binary','--full-index','--no-color','--src-prefix=a/','--dst-prefix=b/'];

// The output of one git call as bytes; rejects on any other exit than 0, on too much output and after 20 seconds.
const gitOf=(repository,env)=>(args,{input='',index}={})=>new Promise((resolve,reject)=>{
  const child=spawn('git',['--git-dir',repository,...args],{env:{...env,...(index?{GIT_INDEX_FILE:index}:{})},cwd:'/',stdio:['pipe','pipe','ignore'],timeout:20_000,killSignal:'SIGKILL'});
  const chunks=[];let size=0;
  child.stdout.on('data',chunk=>{size+=chunk.length;if(size>byteLimit) child.kill('SIGKILL'); else chunks.push(chunk);});
  child.on('error',reject);child.on('close',code=>code===0?resolve(Buffer.concat(chunks)):reject(new Error(`git ${args[0]} failed`)));
  child.stdin.on('error',()=>{});child.stdin.end(input);
});

// What `git diff-tree --raw -z` lists: the modes, the old object, what happened and the path. Null when a path is no UTF-8.
function changesOf(raw) {
  const text=raw.toString('utf8');
  if(!Buffer.from(text).equals(raw)) return null;
  const parts=text.split('\0');parts.pop();
  const changes=[];
  for(let i=0;i<parts.length;i+=2) {
    const [oldMode,mode,object,,status]=parts[i].slice(1).split(' ');
    changes.push({oldMode,mode,object,status,path:parts[i+1]});
  }
  return changes;
}
const plainFile=mode=>mode==='100644'||mode==='100755';
// Whether the others can stand alone at all: only when each held file is changed in place, or new while the patch deletes nothing. Else
// it may be a file that moved. A path that is a file on one side and a folder on the other is a deletion too.
const mayHaveMoved=(held,others)=>{
  const deletes=[...held,...others].some(change=>change.status==='D');
  return !held.every(file=>plainFile(file.mode)&&(file.status==='A'?!deletes:file.status==='M'&&plainFile(file.oldMode)));
};

// Null when git cannot make both trees (no copy of the base, or the patch does not apply to it) or the patch is too large to read file
// by file. Else {files, held:[{file,line,change,rule,kind}], other_files, patch, sha256} or, without a patch, why in `not_given`.
export async function smallerPatch({repository,base,patch,scan=artifactSecretRule}) {
  if(!/^[a-f0-9]{40}$/.test(base??'')||!repository||!fs.existsSync(repository)) return null;
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-smaller-'));
  try {
    const git=gitOf(repository,{...gitEnv(),GIT_NO_REPLACE_OBJECTS:'1',GIT_OBJECT_DIRECTORY:path.join(folder,'objects'),GIT_ALTERNATE_OBJECT_DIRECTORIES:JSON.stringify(path.join(path.resolve(repository),'objects'))});
    fs.mkdirSync(path.join(folder,'objects'));
    const treeWith=async(name,input)=>{ // the tree of the base commit with a patch applied
      const index=path.join(folder,name);
      await git(['read-tree',base],{index});
      await git(['-c','apply.ignoreWhitespace=no','apply','--cached','--binary','--whitespace=nowarn','-'],{index,input});
      return {index,tree:(await git(['write-tree'],{index})).toString().trim()};
    };
    const whole=await treeWith('whole',patch);
    const changes=changesOf(await git([...DIFF,'--raw','--no-abbrev','-z',base,whole.tree]));
    if(!changes?.length||changes.length>fileLimit) return null;
    const held=[],others=[];
    for(const change of changes) {
      const bytes=await git([...PATCH,base,whole.tree,'--',`:(top,literal)${change.path}`]), rule=scan(bytes);
      if(rule) held.push({...change,place:{file:change.path,...artifactSecretSpot(bytes),rule:typeof rule==='string'?rule:'unscannable'}}); else others.push(change);
    }
    const found={files:changes.length,held:held.map(({place,status,oldMode,mode})=>({...place,kind:status==='A'?'new':status==='D'?'deleted':status==='M'&&plainFile(oldMode)&&plainFile(mode)?'changed':'other'})),
      other_files:others.map(change=>change.path)};
    if(!held.length) return null; // only the whole text looks like a secret, so there is no file to leave out
    const without=reason=>({...found,not_given:reason});
    if(!others.length) return without('only_held');
    if(mayHaveMoved(held,others)) return without('moved_or_deleted');
    // The whole tree with each held file as the base has it. The smaller patch is the way from the base to that tree.
    await git(['update-index','-z','--index-info'],{index:whole.index,input:held.map(change=>`${change.status==='A'?`0 ${'0'.repeat(40)}`:`${change.oldMode} ${change.object}`}\t${change.path}\0`).join('')});
    const wanted=(await git(['write-tree'],{index:whole.index})).toString().trim();
    const smaller=await git([...PATCH,base,wanted]);
    if(scan(smaller)) return without('secret_across_files');
    // The proof: applied to the base, these bytes give that tree and nothing else.
    if((await treeWith('proof',smaller)).tree!==wanted) return null;
    return {...found,patch:smaller,sha256:artifactBytesDigest(smaller)};
  } catch { return null; }
  finally { fs.rmSync(folder,{recursive:true,force:true}); }
}
