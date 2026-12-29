// The current owner-sealed database backup does not include every service or artifact input.
// Do not mistake it for a complete migration snapshot.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readOwnerKey } from './upgrade-snapshot.mjs';
import { SubscriptionCodec } from './subscription-storage.mjs';
import { PUBLISHER_CREDENTIAL_DIR } from './publisher-credential.mjs';
import { SAVED_NAME, SAVED_TOOL_DIR } from './saved-tools.mjs';
import { TOKEN_STORE_FILE, tokenStoreBinding } from './as-snapshot.mjs';
import { asOwnerLockNames } from './as-files.mjs';
import { EXPIRED_ARTIFACT_CONDITION, EXPIRED_WITHOUT_PATCH_RULE, expiredArtifactParams, expiredWithoutPatchRuleParams } from './artifact-expiry.mjs';

const refuse=(code,message)=>Object.assign(new Error(message),{code});
const inputsUnknown=()=>refuse('upgrade_inputs_unverified','The managed Store schema or matching rehearsal could not be verified. No service switch was started. Recheck the existing Store and exact candidate.');

// Returns the schema on disk when the rehearsal ran from exactly that schema. A change of schema is allowed: the updater itself saves
// and re-checks a full copy of the stopped service before it switches, and keeps that copy afterwards (service-update.mjs).
export function requireUpgradeCustody(dbFile,rehearsal) {
  const file=fs.lstatSync(dbFile,{throwIfNoEntry:false});
  if(!file) {
    if(rehearsal!=null)throw inputsUnknown();
    return null; // Nothing exists to migrate; not a claim about an installed home.
  }
  if(!file.isFile()||!rehearsal?.ok)throw inputsUnknown();
  let db;
  try {
    db=new DatabaseSync(dbFile,{readOnly:true});
    const schema=db.prepare('PRAGMA user_version').get().user_version;
    if(schema<1||rehearsal.schema_from!==schema||!Number.isInteger(rehearsal.schema_to)||rehearsal.schema_to<schema)throw inputsUnknown();
    return schema;
  } catch { throw inputsUnknown(); }
  finally { db?.close(); }
}

// Version 4 binds the login-token database by its own mark (as-snapshot.mjs) instead of its file times and bytes, which the
// running service rewrites every few minutes. Versions 2 and 3 keep their exact rules and are never read under another's.
export const RECOVERY_CONFIG_MANIFEST_VERSION = 4;
// The token database and the owner lock (named by as-files.mjs, which alone owns the lock path) are runtime state, bound by the mark below and never by bytes or times.
const TOKEN_FILES = new Set([...[TOKEN_STORE_FILE].flatMap(name=>[name,name+'-wal',name+'-shm',name+'-journal']),...asOwnerLockNames()]);
const sameDirStat=(a,b)=>a?.dev===b?.dev&&a?.ino===b?.ino&&a?.mode===b?.mode&&a?.uid===b?.uid;
const sameStat=(a,b)=>a?.dev===b?.dev&&a?.ino===b?.ino&&a?.ctimeNs===b?.ctimeNs
  &&a?.mtimeNs===b?.mtimeNs&&a?.mode===b?.mode&&a?.uid===b?.uid&&a?.size===b?.size&&a?.nlink===b?.nlink;

// Byte-read only known policy files. Credential-capable entries (including env,
// operator.key, AS keys/databases and signal tokens), and unclassified flat files,
// contribute identity without being opened. Do not guess what arbitrary gh files
// contain: the documented hosts.yml is credential-only and config.yml is policy;
// saved tools are policy too. No other nested layout qualifies for in-place restore.
const toolParent=path.posix.dirname(SAVED_TOOL_DIR);
const byteBoundConfig = new Set([
  'checks.json','limits.json','lent-exec.json','materialize.json','publisher.json',
  'route-reference.json','service-catalog.json','service-install.json',
  'service-migration.json','steward.json','workers-repos.json','workers.json',
  PUBLISHER_CREDENTIAL_DIR+'/config.yml',
]);

export function recoveryConfigGeneration(config, key, options) { return recoveryConfigProof(config,key,options)?.generation??null; }

// `version` 3 is the historical rule; the default is the current one. `token_store` is 'absent' or a keyed digest of the token store's mark.
export function recoveryConfigProof(config, key, {version=RECOVERY_CONFIG_MANIFEST_VERSION,scratchDirectory=null,onIncomplete}={}) {
  const incomplete=relative=>{onIncomplete?.(relative);return false;};
  if(!config) {incomplete('.');return null;}
  if(version!==3&&version!==4)throw new Error('unsupported configuration manifest version');
  const current=version===4;
  const unreadable=()=>refuse('restore_config_unverified','The exact owner configuration generation could not be verified. Use a verified backup or open the copy as an isolated archive.');
  const owner=BigInt(process.getuid()), stat=p=>fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});
  const hash=createHmac('sha256',key).update('dalan-recovery-config-v'+version+'\0');
  const record=(...fields)=>hash.update(JSON.stringify(fields)+'\0');
  try {
    const root=stat(config);
    if(!root) {incomplete('.');return null;}
    if(!root.isDirectory()||root.uid!==owner)throw unreadable();
    const seen=[], buf=Buffer.alloc(65536);
    // The settings folder gains and loses sidecar files while the service runs; its own times do not identify it.
    const same=(a,b)=>current&&a?.dev===root.dev&&a?.ino===root.ino?sameDirStat(a,b):sameStat(a,b);
    const stable=()=>seen.every(([file,before])=>same(before,stat(file)));
    function cover(dir, relative, initial) {
      // Reuse v4 content records. Older readers refuse the tree, or get a different
      // generation if it was removed. Empty scaffolding left by unsave adds no policy.
      const tools=relative===SAVED_TOOL_DIR;
      seen.push([dir,initial]);
      const entries=fs.readdirSync(dir,{encoding:'buffer'});
      if(!same(initial,stat(dir)))throw unreadable();
      const names=entries.map(entry=>entry.toString('utf8'));
      if(entries.some((entry,i)=>!Buffer.from(names[i],'utf8').equals(entry)))return incomplete(relative||'.');
      if(relative!==toolParent&&(!tools||names.length))record('directory',relative,String(initial.mode&0o7777n));
      for(const name of names.sort()) {
        const file=path.join(dir,name), rel=relative?relative+'/'+name:name, expected=stat(file);
        if(!expected)throw unreadable();
        if(expected.uid!==owner)return incomplete(rel);
        // The token database and its lock are bound by the token store's own mark below, never by file times or bytes.
        if(current&&!relative&&TOKEN_FILES.has(name)) { if(!expected.isFile())return incomplete(rel); continue; }
        if(rel===PUBLISHER_CREDENTIAL_DIR||(current&&expected.isDirectory()&&(rel===toolParent||rel===SAVED_TOOL_DIR))) {
          if(!expected.isDirectory())return incomplete(rel);
          if(rel!==PUBLISHER_CREDENTIAL_DIR&&(expected.mode&0o077n))return incomplete(rel);
          if(!cover(file,rel,expected))return false;
          continue;
        }
        // gh keeps its running state here (a device ID), never a setting. A link with this name stays refused.
        if(current&&relative===PUBLISHER_CREDENTIAL_DIR&&name==='.local') { if(!expected.isDirectory())return incomplete(rel); continue; }
        if(!expected.isFile()||expected.nlink!==1n)return incomplete(rel);
        if(tools) {
          if(!name.endsWith('.json')||!SAVED_NAME.test(name.slice(0,-5))||(expected.mode&0o077n))return incomplete(rel);
        } else if(relative&&!(relative===PUBLISHER_CREDENTIAL_DIR&&name==='hosts.yml')&&!byteBoundConfig.has(rel))return incomplete(rel);
        seen.push([file,expected]);
        const mode=String(expected.mode&0o7777n), size=String(expected.size);
        if(!tools&&!byteBoundConfig.has(rel)) {
          record('identity',rel,size,mode,...[expected.dev,expected.ino,expected.ctimeNs,expected.mtimeNs].map(String));
          continue;
        }
        const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW);
        try {
          const before=fs.fstatSync(fd,{bigint:true});
          if(!sameStat(before,expected)||!same(initial,stat(dir))||!same(root,stat(config)))throw unreadable();
          record('content',rel,size,mode);
          let count=0n;
          for(let n;(n=fs.readSync(fd,buf))>0;) { hash.update(buf.subarray(0,n)); count+=BigInt(n); }
          if(count!==before.size||!sameStat(before,fs.fstatSync(fd,{bigint:true})))throw unreadable();
        } finally { fs.closeSync(fd); }
      }
      return true;
    }
    if(!cover(config,'',root))return null;
    if(!stable())throw unreadable();
    let token_store;
    if(current) {
      // A named refusal from the token store passes through; any other fault is an unreadable configuration.
      try { token_store=tokenStoreBinding(config,key,{scratchDirectory})??'absent'; }
      catch(error) { error.tokenStore=true; throw error; }
      record('token-store',token_store);
    }
    return {generation:hash.digest('hex'),token_store};
  } catch(error) { if(error?.tokenStore)throw error; throw unreadable(); }
}

// Historical v2 binds file bytes, names, sizes and permission bits, not the
// v3 manifest's entry records. Keep that exact framing and stat comparison for
// existing backups only; new backups must never fall back to this format.
const sameLegacyStat=(a,b)=>a?.dev===b?.dev&&a?.ino===b?.ino&&a?.ctimeNs===b?.ctimeNs
  &&a?.mtimeNs===b?.mtimeNs&&a?.mode===b?.mode&&a?.uid===b?.uid&&a?.size===b?.size;

export function legacyRecoveryConfigGeneration(config, key) {
  if(!config)return null;
  const unreadable=()=>refuse('restore_config_unverified','The exact owner configuration generation could not be verified. Use a verified backup or open the copy as an isolated archive.');
  const owner=BigInt(process.getuid()), stat=p=>fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});
  const hash=createHmac('sha256',key).update('dalan-recovery-config-v2\0');
  try {
    const root=stat(config);
    if(!root)return null;
    if(!root.isDirectory()||root.uid!==owner)throw unreadable();
    hash.update(String(root.mode&0o777n)+'\0');
    const entries=fs.readdirSync(config,{encoding:'buffer'}), seen=[];
    const names=entries.map(entry=>entry.toString('utf8'));
    if(entries.some((entry,i)=>!Buffer.from(names[i],'utf8').equals(entry)))return null;
    names.sort();
    // Reject the entire unsupported layout before opening any entry.
    for(const name of names) {
      const file=path.join(config,name), expected=stat(file);
      if(!expected)throw unreadable();
      if(!expected.isFile()||expected.uid!==owner)return null;
      seen.push([name,file,expected]);
    }
    const buf=Buffer.alloc(65536);
    for(const [name,file,expected] of seen) {
      const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW);
      try {
        const before=fs.fstatSync(fd,{bigint:true});
        if(!sameLegacyStat(before,expected))throw unreadable();
        hash.update(JSON.stringify([name,String(before.size),String(before.mode&0o777n)])+'\0');
        let count=0n;
        for(let n;(n=fs.readSync(fd,buf))>0;) { hash.update(buf.subarray(0,n)); count+=BigInt(n); }
        if(count!==before.size||!sameLegacyStat(before,fs.fstatSync(fd,{bigint:true})))throw unreadable();
      } finally { fs.closeSync(fd); }
    }
    if(seen.some(([,file,before])=>!sameLegacyStat(before,stat(file)))||!sameLegacyStat(root,stat(config)))throw unreadable();
    return hash.digest('hex');
  } catch { throw unreadable(); }
}

// The home can be moved aside only if it keeps the owner-local readback material. No
// missing database or key may be silently created during uninstall or requested revocation.
export function requireRecoveryReadback(data,config) {
  const file=path.join(data,'bridge.db');
  if(!fs.lstatSync(file,{throwIfNoEntry:false}))return null;
  const unavailable=()=>refuse('owner_recovery_unverified','The existing Store has no verified owner-local recovery path. Dalan was not stopped or removed. Keep the home and restore the owner keys first; without a usable verified restore, start a new home and issuer and pair again. Missing originals are unrecoverable, and earlier effects are unknown.');
  let db;
  try {
    if(!fs.lstatSync(file).isFile())throw unavailable();
    db=new DatabaseSync(file,{readOnly:true});
    const schema=db.prepare('PRAGMA user_version').get().user_version;
    if(schema>=52||db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_storage_meta' AND type='table'").get()) {
      const key=readOwnerKey(file), marker=db.prepare('SELECT verifier FROM subscription_storage_meta WHERE id=1').get();
      if(new SubscriptionCodec(key).open(marker?.verifier,'verifier')!=='dot-bridge subscriptions v1')throw unavailable();
    }
    const owner=path.join(config,'operator.key'), st=fs.lstatSync(owner);
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||!/^[a-f0-9]{64}$/.test(fs.readFileSync(owner,'utf8').trim()))throw unavailable();
    return {status:'owner_local_material_retained',continuity:'not_verified'};
  } catch { throw unavailable(); } finally { db?.close(); }
}

// A database-only package cannot carry an artifact body. In-place use is possible only
// when each indexed immutable body still exists with the exact recorded bytes at the
// owner Store's local workspace; anything else remains a read-only archive.
// `maintenance` (the automatic check and a real restore of a version 3 or 4 backup, schemas 90 to 92 only) adds two exceptions, and no others:
//  1. An upload that was never sealed (kind 'upload', sealed 0) was never accepted: every reader and the finish path use sealed uploads only,
//     so its file is not checked.
//  2. A sealed body whose file is gone (ENOENT only) because the hourly clean-up (workspace.mjs sweepExpired) removed it after the backup was
//     made. It is excused only when the clean-up's own condition (artifact-expiry.mjs) holds for that row in the backup at the moment the
//     missing file is found, the live Store does not hold the row under a longer retention, and nothing is promised to anybody: a file still
//     held by a claimed job, a W2 return promise or an input binding is still required. A file that exists is always fully hashed.
// `clock` is read only after a file is found missing.
export function verifyRecoveryArtifacts(candidate,dbFile,{maintenance=false,clock=Date.now}={}) {
  const unavailable=()=>refuse('restore_artifact_unverified','A retained artifact body cannot be verified against the saved Store. The current Store was not changed. This copy is archive-only.');
  const dir=path.dirname(dbFile), share=path.dirname(dir), local=path.dirname(share), home=path.dirname(local);
  const knownHome=['dalan','dot-bridge'].includes(path.basename(dir))&&path.basename(share)==='share'&&path.basename(local)==='.local';
  const db=new DatabaseSync(candidate,{readOnly:true});
  const buffer=Buffer.alloc(65536);
  try {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='artifacts' AND type='table'").get())return;
    const sweepable=maintenance&&[90,91,92].includes(db.prepare('PRAGMA user_version').get().user_version);
    const rows=db.prepare(sweepable?'SELECT id,path,size,sha256,sealed,kind,retention_until FROM artifacts':'SELECT path,size,sha256,sealed FROM artifacts');
    // True only when the clean-up could have removed this row's file after the backup was made.
    const sweptAway=row=>{
      const now=clock();
      const retained=Date.parse(row.retention_until??'');
      if(!Number.isSafeInteger(now)||!Number.isFinite(retained)||retained>now)return false;
      const expired=(store,condition,params)=>!!store.prepare(`SELECT 1 FROM artifacts x WHERE x.id=? AND ${condition}`).get(row.id,...params);
      if(!expired(db,EXPIRED_WITHOUT_PATCH_RULE,expiredWithoutPatchRuleParams(now)))return false;
      const live=new DatabaseSync(dbFile,{readOnly:true});
      try {
        if(!live.prepare("SELECT 1 FROM sqlite_master WHERE name='artifacts' AND type='table'").get())return true;
        if(!live.prepare('SELECT 1 FROM artifacts WHERE id=?').get(row.id))return true;
        return expired(live,EXPIRED_ARTIFACT_CONDITION,expiredArtifactParams(now)); // the live Store still has it: it must be expired there too
      } finally { live.close(); }
    };
    for(const row of rows.iterate()) {
      if(sweepable&&row.kind==='upload'&&row.sealed===0)continue;
      if(!knownHome||row.sealed!==1||!Number.isSafeInteger(row.size)||row.size<0||!/^[0-9a-f]{64}$/.test(row.sha256??'')||typeof row.path!=='string')throw unavailable();
      const root=path.dirname(row.path), roots=['dalan','dot-bridge'].map(name=>path.join(home,'.tmp',name,'artifacts'));
      if(!roots.includes(root)||fs.realpathSync(root)!==root)throw unavailable();
      let fd;
      try { fd=fs.openSync(row.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK); }
      catch(error) { if(sweepable&&error.code==='ENOENT'&&sweptAway(row))continue; throw unavailable(); }
      try {
        const stat=fs.fstatSync(fd,{bigint:true});
        if(!stat.isFile()||stat.uid!==BigInt(process.getuid())||stat.size!==BigInt(row.size))throw unavailable();
        let offset=0;
        const h=createHash('sha256');
        while(offset<row.size) {
          const n=fs.readSync(fd,buffer,0,Math.min(buffer.length,row.size-offset),offset);
          if(n===0)throw unavailable();
          offset+=n;h.update(buffer.subarray(0,n));
        }
        let named;
        try { named=fs.lstatSync(row.path,{bigint:true}); } catch(error) { if(error.code!=='ENOENT')throw error; }
        if(named===undefined) {
          // Removed while it was being read. Deleting a file changes its change time, so that is not compared; the bytes still must match.
          if(!sweepable||h.digest('hex')!==row.sha256||!sweptAway(row))throw unavailable();
          continue;
        }
        const after=fs.fstatSync(fd,{bigint:true});
        if(after.ctimeNs!==stat.ctimeNs||after.mtimeNs!==stat.mtimeNs||named.ino!==stat.ino||named.dev!==stat.dev||h.digest('hex')!==row.sha256)throw unavailable();
      } finally { fs.closeSync(fd); }
    }
  } catch { throw unavailable(); } finally { db.close(); }
}
