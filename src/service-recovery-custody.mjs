// The current owner-sealed database backup does not include every service or artifact input.
// Do not mistake it for a complete migration snapshot.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readOwnerKey } from './upgrade-snapshot.mjs';
import { SubscriptionCodec } from './subscription-storage.mjs';
import { PUBLISHER_CREDENTIAL_DIR } from './publisher-credential.mjs';

const refuse=(code,message)=>Object.assign(new Error(message),{code});
const notReady=()=>refuse('upgrade_custody_unverified','This managed schema change needs a verified owner-encrypted snapshot of the exact Store, configuration, authorization state and retained artifacts. The current database-only backup is not that snapshot. No service switch was started.');

const inputsUnknown=()=>refuse('upgrade_inputs_unverified','The managed Store schema or matching rehearsal could not be verified. No service switch was started. Recheck the existing Store and exact candidate.');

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
    if(rehearsal.schema_to!==schema)throw notReady();
    return schema;
  } catch(error) { if(['upgrade_custody_unverified','upgrade_inputs_unverified'].includes(error.code))throw error; throw inputsUnknown(); }
  finally { db?.close(); }
}

export const RECOVERY_CONFIG_MANIFEST_VERSION = 4;
export const supportedRecoveryConfigManifest = version => version === 2 || version === 3 || version === RECOVERY_CONFIG_MANIFEST_VERSION;
const sameStat=(a,b)=>a?.dev===b?.dev&&a?.ino===b?.ino&&a?.ctimeNs===b?.ctimeNs
  &&a?.mtimeNs===b?.mtimeNs&&a?.mode===b?.mode&&a?.uid===b?.uid&&a?.size===b?.size&&a?.nlink===b?.nlink;

// Byte-read only known policy files. Credential-capable entries (including env,
// operator.key, AS keys/databases and signal tokens), and unclassified flat files,
// contribute identity without being opened. Do not guess what arbitrary gh files
// contain: the documented hosts.yml is credential-only and config.yml is policy;
// any other nested layout is unsupported and cannot qualify for in-place restore.
const byteBoundConfig = new Set([
  'checks.json','limits.json','lent-exec.json','materialize.json','publisher.json',
  'route-reference.json','service-catalog.json','service-install.json',
  'service-migration.json','steward.json','workers-repos.json','workers.json',
  PUBLISHER_CREDENTIAL_DIR+'/config.yml',
]);

// These exact, top-level mains stay in place on a database-only restore. Bind
// as.sqlite (live grants and token state) and as-owner.sqlite (the AS lifetime
// lock) by identity and mode, not the timestamps and size that SQLite rewrites.
// Their WAL/SHM/journals are SQLite runtime companions, not owner configuration
// and not independently restored. as.json, issuer/cookie keys and every other
// configuration entry are still bound. A different main inode still fails.
const asRuntimeMains = new Set(['as.sqlite','as-owner.sqlite']);
const asRuntimeSidecars = new Set([...asRuntimeMains].flatMap(name =>
  ['-wal','-shm','-journal'].map(suffix=>name+suffix)));
const sameIdentity=(a,b)=>a?.dev===b?.dev&&a?.ino===b?.ino&&a?.mode===b?.mode&&a?.uid===b?.uid&&a?.nlink===b?.nlink;
const identityFields=stat=>[stat.dev,stat.ino,stat.ctimeNs,stat.mtimeNs].map(String);

export function recoveryConfigGeneration(config, key, version=RECOVERY_CONFIG_MANIFEST_VERSION) {
  if(!config)return null;
  if(version!==3&&version!==RECOVERY_CONFIG_MANIFEST_VERSION)throw new Error('Unsupported recovery configuration manifest');
  const runtimeAware=version===RECOVERY_CONFIG_MANIFEST_VERSION;
  const unreadable=()=>refuse('restore_config_unverified','The exact owner configuration generation could not be verified. Use a verified backup or open the copy as an isolated archive.');
  const owner=BigInt(process.getuid()), stat=p=>fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});
  const hash=createHmac('sha256',key).update('dalan-recovery-config-v'+version+'\0');
  const record=(...fields)=>hash.update(JSON.stringify(fields)+'\0');
  try {
    const root=stat(config);
    if(!root)return null;
    if(!root.isDirectory()||root.uid!==owner)throw unreadable();
    const seen=[], buf=Buffer.alloc(65536);
    const stable=()=>seen.every(([file,before,compare])=>compare(before,stat(file)));
    const rootCompare=runtimeAware?sameIdentity:sameStat;
    const namesOf=(dir,relative)=>{
      const entries=fs.readdirSync(dir,{encoding:'buffer'});
      const names=entries.map(entry=>entry.toString('utf8'));
      if(entries.some((entry,i)=>!Buffer.from(names[i],'utf8').equals(entry)))return null;
      return names.filter(name=>{
        if(!runtimeAware||relative||!asRuntimeSidecars.has(name))return true;
        const sidecar=stat(path.join(dir,name));
        if(sidecar&&(!sidecar.isFile()||sidecar.uid!==owner||sidecar.nlink!==1n))throw unreadable();
        return false;
      }).sort();
    };
    let rootNames;
    function cover(dir, relative, initial) {
      const dirCompare=relative?sameStat:rootCompare;
      record('directory',relative,String(initial.mode&0o7777n),...(runtimeAware?[String(initial.dev),String(initial.ino)]:[]));
      seen.push([dir,initial,dirCompare]);
      const names=namesOf(dir,relative);
      if(!dirCompare(initial,stat(dir)))throw unreadable();
      if(!names)return false;
      if(!relative)rootNames=names;
      for(const name of names) {
        const file=path.join(dir,name), rel=relative?relative+'/'+name:name, expected=stat(file);
        if(!expected)throw unreadable();
        if(expected.uid!==owner)return false;
        if(rel===PUBLISHER_CREDENTIAL_DIR) {
          if(!expected.isDirectory()||!cover(file,rel,expected))return false;
          continue;
        }
        if(!expected.isFile()||expected.nlink!==1n)return false;
        if(relative&&name!=='hosts.yml'&&!byteBoundConfig.has(rel))return false;
        const mode=String(expected.mode&0o7777n), size=String(expected.size);
        if(runtimeAware&&!relative&&asRuntimeMains.has(name)) {
          seen.push([file,expected,sameIdentity]);
          record('as-runtime',rel,mode,String(expected.dev),String(expected.ino));
          continue;
        }
        seen.push([file,expected,sameStat]);
        if(!byteBoundConfig.has(rel)) {
          record('identity',rel,size,mode,...identityFields(expected));
          continue;
        }
        const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW);
        try {
          const before=fs.fstatSync(fd,{bigint:true});
          if(!sameStat(before,expected)||!dirCompare(initial,stat(dir))||!rootCompare(root,stat(config)))throw unreadable();
          // Policy files are bound by bytes and mode. Stat checks above and
          // below still reject replacement during the read, but an editor
          // save that leaves the same effective policy is not config motion.
          record('content',rel,size,mode);
          let count=0n;
          for(let n;(n=fs.readSync(fd,buf))>0;) { hash.update(buf.subarray(0,n)); count+=BigInt(n); }
          if(count!==before.size||!sameStat(before,fs.fstatSync(fd,{bigint:true})))throw unreadable();
        } finally { fs.closeSync(fd); }
      }
      return true;
    }
    if(!cover(config,'',root))return null;
    // Re-enumerate covered names: only SQLite's own companions may appear or
    // disappear without invalidating the root inventory during the proof.
    if(runtimeAware&&JSON.stringify(rootNames)!==JSON.stringify(namesOf(config,'')))throw unreadable();
    if(!stable())throw unreadable();
    return hash.digest('hex');
  } catch { throw unreadable(); }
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
export function verifyRecoveryArtifacts(candidate,dbFile,{admissionAt=null}={}) {
  const unavailable=()=>refuse('restore_artifact_unverified','A retained artifact body cannot be verified against the saved Store. The current Store was not changed. This copy is archive-only.');
  const dir=path.dirname(dbFile), share=path.dirname(dir), local=path.dirname(share), home=path.dirname(local);
  const knownHome=['dalan','dot-bridge'].includes(path.basename(dir))&&path.basename(share)==='share'&&path.basename(local)==='.local';
  const db=new DatabaseSync(candidate,{readOnly:true});
  const buffer=Buffer.alloc(65536);
  try {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='artifacts' AND type='table'").get())return;
    const uploads={count:0,ids:[]};
    if(admissionAt!==null) {
      // Unsealed upload rows promise no body. Report the snapshot's
      // unresumable rows, but do not drop them or any files.
      for(const row of db.prepare(`SELECT a.id,j.status,c.state,c.lease_deadline_at FROM artifacts a
        LEFT JOIN assignments j ON j.request_id=a.request_id
        LEFT JOIN claims c ON c.request_id=a.request_id AND c.claim_id=a.claim_id
        WHERE a.kind='upload' AND a.sealed IS NOT 1 ORDER BY a.id`).iterate()) {
        if(row.state==='active'&&row.status==='claimed'&&Date.parse(row.lease_deadline_at)>admissionAt)continue;
        uploads.count++;
        if(uploads.ids.length<50)uploads.ids.push(row.id);
      }
    }
    const bodySql="SELECT path,size,sha256,sealed FROM artifacts"+
      (admissionAt===null?"":" WHERE NOT (kind='upload' AND sealed IS NOT 1)");
    for(const row of db.prepare(bodySql).iterate()) {
      if(!knownHome||row.sealed!==1||!Number.isSafeInteger(row.size)||row.size<0||!/^[0-9a-f]{64}$/.test(row.sha256??'')||typeof row.path!=='string')throw unavailable();
      const root=path.dirname(row.path), roots=['dalan','dot-bridge'].map(name=>path.join(home,'.tmp',name,'artifacts'));
      if(!roots.includes(root)||fs.realpathSync(root)!==root)throw unavailable();
      const fd=fs.openSync(row.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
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
        const after=fs.fstatSync(fd,{bigint:true}), at=fs.lstatSync(row.path,{bigint:true});
        if(after.ctimeNs!==stat.ctimeNs||after.mtimeNs!==stat.mtimeNs||at.ino!==stat.ino||at.dev!==stat.dev||h.digest('hex')!==row.sha256)throw unavailable();
      } finally { fs.closeSync(fd); }
    }
    return uploads;
  } catch { throw unavailable(); } finally { db.close(); }
}
