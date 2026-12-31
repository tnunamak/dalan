import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
// Environment for the bridge's own git calls on mirrors and workspaces. They run outside the check sandbox, so neither the host's
// git configuration nor repository content may choose code for them to run: no system or global config (hooks via core.hooksPath,
// filter and LFS drivers, fsmonitor, external diff, url rewrites), no system attributes, and hooks and fsmonitor are off even if a
// repository-level config names them. Inherited GIT_* variables (GIT_CONFIG_PARAMETERS from a parent `git -c`, GIT_EXTERNAL_DIFF,
// GIT_DIR, ...) are dropped, except the helper the bridge sets itself for private-repository fetches. Environment-supplied config outranks
// every config file. Mirror-local config is bridge-owned: the bridge creates it, and neither a worker nor the check sandbox can reach it.
// Git reads $XDG_CONFIG_HOME/git/ignore and git/attributes (default <config>/git/) even with no global config file, so both are
// pointed at /dev/null: a host ignore pattern such as CLAUDE.md must not drop a worker-written file from the patch.
// Only whole paths of PATH stay: an empty or relative one names the folder a call runs in, and a worker writes in that folder.
// Git asks for a sign-in with the program in GIT_ASKPASS, then core.askPass, then SSH_ASKPASS, and last on the terminal. A desktop sets
// SSH_ASKPASS, some people GIT_ASKPASS too: then a call that nobody watches opens a password window and waits. So a program that always
// refuses stands in the first place, and SSH finds none. GCM_INTERACTIVE says the same to Git Credential Manager.
export function neverAsk(env,askpass='/usr/bin/false') {
  const {SSH_ASKPASS:_window,...rest}=env;
  return {...rest,GIT_ASKPASS:askpass,GIT_TERMINAL_PROMPT:'0',SSH_ASKPASS_REQUIRE:'never',GCM_INTERACTIVE:'never'};
}
export function gitEnv(base=process.env) {
  // hostGitEnv in src/projects.mjs sets DALAN_GH_HOME beside its own helper. Any other GIT_ASKPASS was inherited.
  const env=neverAsk(Object.fromEntries(Object.entries(base).filter(([key])=>!key.startsWith('GIT_'))),base.DALAN_GH_HOME!==undefined?base.GIT_ASKPASS:undefined);
  if(env.PATH!==undefined) env.PATH=env.PATH.split(path.delimiter).filter(entry=>path.isAbsolute(entry)).join(path.delimiter)||'/usr/bin:/bin';
  return {...env,GIT_PAGER:'cat',GIT_EDITOR:'false',GIT_SEQUENCE_EDITOR:'false',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ATTR_NOSYSTEM:'1',GIT_NO_LAZY_FETCH:'1',
    GIT_CONFIG_COUNT:'4',GIT_CONFIG_KEY_0:'core.hooksPath',GIT_CONFIG_VALUE_0:'/dev/null',GIT_CONFIG_KEY_1:'core.fsmonitor',GIT_CONFIG_VALUE_1:'false',
    GIT_CONFIG_KEY_2:'core.excludesFile',GIT_CONFIG_VALUE_2:'/dev/null',GIT_CONFIG_KEY_3:'core.attributesFile',GIT_CONFIG_VALUE_3:'/dev/null'};
}

// Dalan does not enter submodules when it reads a worker's changes: a submodule's folder has git settings of its own, which are
// not Dalan's. A call that compares files (diff, status) says so with this option; a change of the recorded commit still shows.
export const OUTSIDE_SUBMODULES='--ignore-submodules=dirty';
// `git add` has no such option. It passes over an entry with the skip-worktree mark, so a caller marks `folders` in an index of its
// own first. `listing` is `git ls-files --stage -z` of that index, as bytes. `filled` names those that hold something, or that
// cannot be read: what is in them is not looked at, so a caller must say it. A file or a link in the place of a submodule is
// not marked: git sees that change without entering anything. Where something can still change the folder meanwhile, a caller takes
// those entries (`gone`) out of its index: then git enters nothing, whatever it finds there later.
export function submoduleFolders(dir,listing) {
  const folders=[],filled=[],gone=[];
  for(let start=0,end;(end=listing.indexOf(0,start))>=0;start=end+1) {
    const row=listing.subarray(start,end);
    if(row.toString('latin1',0,7)!=='160000 ') continue;
    const name=row.subarray(row.indexOf(9)+1),at=Buffer.concat([Buffer.from(dir+path.sep),name]);
    if(!fs.lstatSync(at,{throwIfNoEntry:false})?.isDirectory()) { gone.push(name); continue; }
    folders.push(name);
    let empty=false;try{empty=fs.readdirSync(at).length===0;}catch{ /* not readable, so not known to be empty */ }
    if(!empty) filled.push(name.toString());
  }
  return {folders,filled,gone};
}
export const SKIP_FOLDERS=['update-index','--skip-worktree','-z','--stdin'];
export const skipInput=folders=>Buffer.concat(folders.flatMap(name=>[name,Buffer.from([0])]));

// The names whose part in this patch is not UTF-8 text, each with its part, or null when the parts cannot be told apart by
// their order: git writes them in the order of its list of names, two for a file that became a link or a folder.
export function unreadableParts(patch,names) {
  const bad=new Map();
  let at=-1,header;
  for(const part of patch.toString('latin1').split(/^(?=diff --git )/m)) {
    const first=part.slice(0,part.indexOf('\n'));
    if(first!==header) { at++; header=first; }
    const bytes=Buffer.from(part,'latin1');
    if(!isUtf8(bytes)) bad.set(names[at],bad.has(names[at])?Buffer.concat([bad.get(names[at]),bytes]):bytes);
  }
  return at+1===names.length?bad:null;
}

// A line for a git attributes file: git then writes this one file as a binary patch. Glob signs and quotes in the name
// are taken as they are written.
export const binaryAttribute = file => `"/${file.replace(/[*?[\\]/g,'\\$&').replace(/[\\"]/g,'\\$&').replace(/\n/g,'\\n').replace(/\t/g,'\\t')}" -diff\n`;
