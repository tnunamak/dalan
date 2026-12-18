// The current owner-sealed database backup does not include every service or artifact input.
// Do not mistake it for a complete migration snapshot.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readOwnerKey } from './upgrade-snapshot.mjs';
import { SubscriptionCodec } from './subscription-storage.mjs';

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

const CONFIG_FACTS=['as.json','as-jwks.json','as-cookie-keys.json','as-storage.key','as.sqlite','as.sqlite-wal',
  'env','oauth.env','acp-secret','operator.key','service-install.json','workers.json','workers-audit-checkpoint.sqlite','workers-audit-checkpoint.sqlite-wal',
  'workers-audit.jsonl','workers-repos.json','limits.json','publisher.json','materialize.json','steward.json'];
// Bind exact bytes/modes and absence without storing configuration or a guessable public digest.
export function recoveryConfigGeneration(config, key) {
  if(!config)return null;
  const hash=createHmac('sha256',key).update('dalan-recovery-config-v1\0');
  const unreadable=()=>refuse('restore_config_unverified','The exact owner configuration generation could not be verified. Use a verified backup or open the copy as an isolated archive.');
  const root=fs.lstatSync(config,{throwIfNoEntry:false});
  if(!root)return null; // database-only copy, no authority claim
  if(!root.isDirectory())throw unreadable();
  const buf=Buffer.alloc(65536);
  for(const name of CONFIG_FACTS) {
    const file=path.join(config,name);
    hash.update(name+'\0');
    let fd;
    try { fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW); }
    catch(error) { if(error.code!=='ENOENT')throw unreadable(); hash.update('missing\0'); continue; }
    try {
      const before=fs.fstatSync(fd,{bigint:true});
      if(!before.isFile()||before.uid!==BigInt(process.getuid()))throw unreadable();
      hash.update(`${before.size}:${before.mode&0o777n}\0`);
      let count=0n;
      for(let n;(n=fs.readSync(fd,buf))>0;) { hash.update(buf.subarray(0,n)); count+=BigInt(n); }
      const after=fs.fstatSync(fd,{bigint:true}), at=fs.lstatSync(file,{bigint:true});
      if(count!==before.size||after.ctimeNs!==before.ctimeNs||after.mtimeNs!==before.mtimeNs||at.ino!==before.ino||at.dev!==before.dev)throw unreadable();
    } finally { fs.closeSync(fd); }
  }
  return hash.digest('hex');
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
export function verifyRecoveryArtifacts(candidate,dbFile) {
  const unavailable=()=>refuse('restore_artifact_unverified','A retained artifact body cannot be verified against the saved Store. The current Store was not changed. This copy is archive-only.');
  const dir=path.dirname(dbFile), share=path.dirname(dir), local=path.dirname(share), home=path.dirname(local);
  const knownHome=['dalan','dot-bridge'].includes(path.basename(dir))&&path.basename(share)==='share'&&path.basename(local)==='.local';
  const db=new DatabaseSync(candidate,{readOnly:true});
  const buffer=Buffer.alloc(65536);
  try {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='artifacts' AND type='table'").get())return;
    for(const row of db.prepare('SELECT path,size,sha256,sealed FROM artifacts').iterate()) {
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
  } catch { throw unavailable(); } finally { db.close(); }
}
