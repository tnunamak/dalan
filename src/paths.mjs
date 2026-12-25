import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {readEnv} from './env.mjs';

const areas=['.config','.local/share','.local/state'];
const components={
  '.config':['env','operator.key','workers.json','workers-repos.json','workers-audit.jsonl','limits.json','alerts.env','acp-secret','oauth.env','as.json','as-jwks.json','as-cookie-keys.json','as-storage.key','as.sqlite'],
  '.local/share':['bridge.db','delivery-acks.db','notify-sent.db','bridge.db.secrets/storage.key','receipts','artifact-index'],
  '.local/state':['requests.jsonl'],
  '.tmp':['artifacts','host-receipts'],
};
function info(file) {
  try {return fs.lstatSync(file);} catch(error) {if(error.code==='ENOENT')return null;throw error;}
}
function populated(file) {
  const stat=info(file);
  if(!stat)return false;
  if(['.keep','.gitkeep','.DS_Store'].includes(path.basename(file))||/^as-owner\.sqlite(?:-(?:wal|shm))?$/.test(path.basename(file)))return false;
  if(stat.isDirectory()) {
    // One entry at a time: the artifact folder holds tens of thousands, and nearly always the first one answers.
    const folder=fs.opendirSync(file);
    try {for(let entry;(entry=folder.readSync());)if(populated(path.join(file,entry.name)))return true;return false;}
    finally {folder.closeSync();}
  }
  // Empty placeholder files and directory scaffolding do not initialize a root.
  // Do not follow symlinks: an explicitly linked root is an operator choice.
  return !stat.isFile()||stat.size>0;
}
// Signal tokens rotate between the shared signal-token and per-worker signal-token.<worker> files, and stale copies can
// remain. A root that had any signal token needs at least one in its replacement, not the same file names.
const signalToken=/^signal-token(?:\.[a-z][a-z0-9_-]{0,31})?$/;
function hasSignalToken(dir) {
  try {return fs.readdirSync(dir).some(name=>signalToken.test(name)&&populated(path.join(dir,name)));}
  catch(error) {if(error.code==='ENOENT'||error.code==='ENOTDIR')return false;throw error;}
}
function initialized(current,legacy,area) {
  return populated(current)&&(components[area]??[]).every(name=>!populated(path.join(legacy,name))||populated(path.join(current,name)))
    &&(area!=='.config'||!hasSignalToken(legacy)||hasSignalToken(current));
}
// Choose one complete root; never fill missing keys or databases from its sibling.
// Empty new scaffolding cannot hide an existing installation's durable state.
export function defaultPath(home, relative, ...tail) {
  const parts=relative.split('/'),index=parts.findIndex(part=>/^\.?dot-bridge(?:\.|$)/.test(part));
  if(index<0)throw new Error('defaultPath requires a legacy product path');
  const oldRoot=path.join(home,...parts.slice(0,index+1));
  const newRoot=path.join(home,...parts.slice(0,index),parts[index].replace('dot-bridge','dalan'));
  let root=newRoot;
  const area=parts.slice(0,index).join('/');
  if(!initialized(newRoot,oldRoot,area)) {
    const legacyInstall=areas.some(area=>info(path.join(home,area,'dot-bridge')));
    const currentInstall=areas.some(area=>initialized(path.join(home,area,'dalan'),path.join(home,area,'dot-bridge'),area));
    if(populated(oldRoot)||info(oldRoot)&&!info(newRoot)||legacyInstall&&!currentInstall)root=oldRoot;
  }
  return path.join(root,...parts.slice(index+1),...tail);
}
// Whether a bridge was ever set up in this home: one file that a bridge keeps is enough. Lock files, empty folders and the
// record of the default home do not count, and neither do request receipts, which a sender can have without a bridge.
export function hasInstallation(home) {
  return areas.some(area=>[...components[area],...(area==='.config'?['service-install.json']:[])]
    .some(name=>name!=='receipts'&&['dalan','dot-bridge'].some(root=>populated(path.join(home,area,root,name)))));
}
export function workspaceRoot(home=os.homedir(),env=process.env) {
  return readEnv('DALAN_WORKSPACE_ROOT',env)||defaultPath(home,'.tmp/dot-bridge');
}
// Generated managed services read their canonical roster, not the shell's override.
export function workerRepoDenialFile(selectedFile, configuredFile, {stat=fs.lstatSync}={}) {
  if(path.resolve(selectedFile)===path.resolve(configuredFile))return selectedFile;
  try {stat(path.join(path.dirname(configuredFile),'service-install.json'));}
  catch(error) {
    if(error.code==='ENOENT')return selectedFile; // Manual bridge: its override remains valid.
    throw new Error('Cannot confirm the roster for this bridge home; unset DALAN_WORKERS_FILE and DOT_BRIDGE_WORKERS_FILE before denying repository access.');
  }
  // Even an unreadable or old receipt is enough to avoid a misleading local denial.
  throw new Error('This managed bridge ignores the shell workers file override. Unset DALAN_WORKERS_FILE and DOT_BRIDGE_WORKERS_FILE before denying repository access.');
}

// Observe the existing choice without merging roots or reading private file contents.
export function rootWarnings(home=os.homedir()) {
  return areas.flatMap((parent,index)=>{
    const legacy=path.join(home,parent,'dot-bridge'),current=path.join(home,parent,'dalan');
    const chosen=defaultPath(home,parent+'/dot-bridge');
    if(chosen!==legacy||!populated(current))return [];
    const missing=components[parent].filter(name=>populated(path.join(legacy,name))&&!populated(path.join(current,name)));
    if(parent==='.config'&&hasSignalToken(legacy)&&!hasSignalToken(current)) {
      missing.push(...fs.readdirSync(legacy).filter(name=>signalToken.test(name)&&populated(path.join(legacy,name))).sort());
    }
    const reason=missing.length?'incomplete_alternate_root':'unknown';
    const next_step=reason==='incomplete_alternate_root'
      ?'Keep using the selected root. If you meant to migrate, verify a complete backup before moving anything.'
      :'Keep using the selected root. Run dalan paths --json again under the service HOME before changing files.';
    return [{area:['config','data','state'][index],chosen,passed_over:current,missing,reason,next_step}];
  });
}


// A path inventory is not a backup or confirmation that a log matches its
// checkpoint. Inspect file metadata only, including the leaf symlink itself.
const backupFileState=(file,source)=>{
  if(file===null) return {path:null,source,state:'unresolved'};
  try {
    const stat=fs.lstatSync(file);
    return {path:file,source,state:stat.isFile()?'regular_file':'unresolved'};
  } catch(error) {
    return {path:file,source,state:error.code==='ENOENT'?'absent':'unresolved'};
  }
};
const safeLocalPath=value=>typeof value==='string'&&value.length>0&&value.length<=4096&&
  !/[\u0000-\u001f\u007f]/u.test(value)&&
  !/[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(value)&&
  !/^(?:https?|file|ftp|ssh|sftp|mailto|data|wss?):/iu.test(value);
function absoluteBackupInput(file,cwd) {
  if(!safeLocalPath(file)||file.split(path.sep).includes('..')||['','.'].includes(file.split(path.sep).at(-1))) return null;
  const resolved=path.isAbsolute(file)?path.normalize(file):safeLocalPath(cwd)&&path.isAbsolute(cwd)?path.resolve(cwd,file):null;
  return safeLocalPath(resolved)?resolved:null;
}

// Match the process-local HOME/override precedence of the worker commands.
// Historical companions are selected by workers.mjs from the configured name
// and directory, not from the target of a symlink or an alternate root.
export function backupInputPaths(home=os.homedir(),env=process.env) {
  const override=readEnv('DALAN_WORKERS_FILE',env);
  let file=null,source=override?(env.DALAN_WORKERS_FILE!==undefined?'DALAN_WORKERS_FILE':'DOT_BRIDGE_WORKERS_FILE'):'selected_config_root';
  try {
    if(override) file=absoluteBackupInput(override,path.isAbsolute(override)?undefined:process.cwd());
    else if(safeLocalPath(home)) {
      const selected=defaultPath(home,'.config/dot-bridge/workers.json');
      file=absoluteBackupInput(selected,path.isAbsolute(selected)?undefined:process.cwd());
      if(file!==null) source=path.basename(path.dirname(file))==='dot-bridge'?'legacy_config_root':'dalan_config_root';
    }
  } catch { /* A path we cannot resolve is not evidence for a default file. */ }
  const dir=file===null?null:path.dirname(file);
  const sibling=name=>dir===null?null:path.join(dir,name);
  return {
    workers_file:backupFileState(file,source),
    migration_journal:backupFileState(file===null?null:sibling(path.basename(file,'.json')+'-repos.json'),'workers_file_basename'),
    audit_log:backupFileState(sibling('workers-audit.jsonl'),'workers_file_directory'),
    audit_checkpoint:backupFileState(sibling('workers-audit-checkpoint.sqlite'),'workers_file_directory'),
  };
}

export const ownerReceiptFile = (directory, requestId) => path.join(directory, createHash('sha256').update(requestId).digest('hex') + '.json');
