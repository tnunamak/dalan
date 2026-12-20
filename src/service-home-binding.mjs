// Local same-home continuity for the installer. A matching observation is
// neither portable restore evidence nor proof of authority or readiness.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './as-files.mjs';
import { readStartupCredential } from './private-startup-files.mjs';
import { acquirePrivateLock, acquireUpdateLock } from './service-update-lock.mjs';
import { assertManagedRestoreTreeClear } from './restore-start-fence.mjs';

export function serviceHomeDirectoryDigest(home, config) {
  if (!path.isAbsolute(home) || ![path.join(home, '.config', 'dalan'), path.join(home, '.config', 'dot-bridge')].includes(config) ||
      typeof process.getuid !== 'function') return null;
  try {
    const owner = BigInt(process.getuid());
    const root = fs.lstatSync(home, { bigint: true });
    const selected = fs.lstatSync(config, { bigint: true });
    if (!root.isDirectory() || !selected.isDirectory() || root.uid !== owner || selected.uid !== owner ||
        fs.realpathSync(home) !== home || fs.realpathSync(config) !== config) return null;
    const scope = ['dalan-install-home-v1', home, config, owner, root.dev, root.ino, selected.dev, selected.ino].map(String);
    return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  } catch {
    return null;
  }
}

export function matchesStoredServiceHome(receipt, observed) {
  return !Object.hasOwn(receipt, 'install_home_sha256') ||
    (observed !== null && receipt.install_home_sha256 === observed);
}

const mismatch = () => Object.assign(new Error('The managed Dalan home does not match its recorded owner; refusing to serve or change enrollment.'), { code:'service_owner_binding_mismatch' });
const unpinned = () => Object.assign(new Error('This managed Dalan service has no owner pin. Rerun the explicit dalan service install step for this home before starting it.'), {code:'service_owner_pin_required'});

export function managedServiceDataPath(home, data, receipt, {create=false}={}) {
  const configured=[path.join(home,'.local/share/dalan'),path.join(home,'.local/share/dot-bridge')];
  if(!configured.includes(data))throw mismatch();
  const expected=receipt?.install_data_path;
  if(expected!==undefined && (typeof expected!=='string'||!path.isAbsolute(expected)))throw mismatch();
  // Check the prospective location before a mkdir can create directories on an unrelated target.
  const inspected=create?managedServiceDataPath(home,data,receipt):null;
  try {
    // Resolve an operator-configured directory alias to the actual directory used by the store and the lock.
    if(create)fs.mkdirSync(data,{recursive:true,mode:0o700});
    const canonical=fs.realpathSync(data);
    const st=fs.statSync(canonical);
    if(!st.isDirectory()||st.uid!==process.getuid()||(expected!==undefined&&expected!==canonical)||(create&&canonical!==inspected))throw mismatch();
    return canonical;
  } catch(error) {
    // A read-only inspector must not create state in a not-yet-started install.
    if(!create&&error.code==='ENOENT') {
      // Resolve the existing prefix without treating a dangling link as a missing directory.
      const missingCanonical=entry=>{
        try { return fs.realpathSync(entry); }
        catch(error) {
          if(error.code!=='ENOENT')throw error;
          try { fs.lstatSync(entry); } catch(missing) {
            if(missing.code==='ENOENT')return path.join(missingCanonical(path.dirname(entry)),path.basename(entry));
          }
          throw error;
        }
      };
      try {
        const pending=missingCanonical(data);
        if(expected===undefined||expected===pending)return pending;
      } catch { /* convert to the same typed mismatch */ }
    }
    throw mismatch();
  }
}

export function assertManagedServicePin(receipt) {
  if(!Object.hasOwn(receipt,'install_owner_sha256'))throw unpinned();
  if(typeof receipt.install_owner_sha256!=='string'||!/^[a-f0-9]{64}$/.test(receipt.install_owner_sha256))throw mismatch();
}
const ownerRecord=data=>path.join(data,'service-owner-binding');
export const readStoredServiceOwner=(data,options)=>readPrivate(ownerRecord(data),128,options);
// Serving startup never uses compatibility repair for either of these inputs.
function readServingRecord(file,max) {
  try { return readStartupCredential(file,max)?.trim()??null; }
  catch {
    throw Object.assign(new Error('The managed Dalan startup record is unsafe; restore a private regular file owned by this user (0600, one link) before starting the service.'),{code:'service_owner_binding_mismatch'});
  }
}
// A create-only writer can die after linking the canonical name but before
// dropping its temp name. Normal private readers still reject extra links.
function interruptedPublishSibling(file, opened) {
  if (!opened.isFile() || opened.uid !== BigInt(process.getuid()) ||
      opened.nlink !== 2n || (opened.mode & 0o7777n) !== 0o600n) return null;
  const dir=path.dirname(file), prefix=path.basename(file)+'.';
  const same=stat=>stat?.isFile() && stat.dev===opened.dev && stat.ino===opened.ino &&
    stat.uid===opened.uid && stat.mode===opened.mode && stat.nlink===2n;
  const info=name=>fs.lstatSync(name,{bigint:true,throwIfNoEntry:false});
  if (!same(info(file))) return null;
  const candidates=fs.readdirSync(dir).filter(name=>name.startsWith(prefix) &&
    /^\d+\.[a-f0-9]{12}\.tmp$/.test(name.slice(prefix.length)))
    .map(name=>path.join(dir,name)).filter(name=>same(info(name)));
  return candidates.length===1 && same(info(file)) && same(info(candidates[0])) ? candidates[0] : null;
}

// A legacy rollback result corroborates an operator's confirmation. It is
// not a portable ownership proof: copies can contain both JSON records.
function restoredLegacyScope(home,config,data,receipt) {
  if(!receipt || receipt.home!==home)throw new Error('Repair is limited to the original recorded service home.');
  const scope=serviceHomeDirectoryDigest(home,config);
  if(!scope || typeof receipt.install_home_sha256!=='string' ||
     !/^[a-f0-9]{64}$/.test(receipt.install_home_sha256) || matchesStoredServiceHome(receipt,scope) ||
     Object.hasOwn(receipt,'install_owner_sha256') || managedServiceDataPath(home,data,receipt)!==data ||
     readStoredServiceOwner(data,{repair:false})!==null)
    throw mismatch();
  const refuse=()=>new Error('No verified rollback record for the stopped service at its recorded path; nothing changed.');
  if(['update-transaction.json','update-backup'].some(name=>fs.lstatSync(path.join(home,name),{throwIfNoEntry:false})))throw refuse();
  try {
    assertManagedRestoreTreeClear(home);
    const resultFile=path.join(home,'update-result.json');
    const result=JSON.parse(readPrivate(resultFile,1024*1024,{repair:false,strictMode:true}));
    const evidence=result?.rollback_receipt;
    const repo=fs.realpathSync(path.join(home,'current'));
    const installed=JSON.parse(fs.readFileSync(path.join(repo,'package.json'),'utf8')).version;
    if(result?.outcome!=='rolled_back'||evidence?.store?.database_restored!==true||
       !path.isAbsolute(evidence.artifact?.repo??'')||fs.realpathSync(evidence.artifact.repo)!==repo||
       evidence.executable?.current_link!==repo||typeof installed!=='string'||
       evidence.executable?.package_version!==installed||evidence.serving?.version!==installed||
       fs.lstatSync(resultFile).mtimeMs<fs.lstatSync(path.join(config,'service-install.json')).mtimeMs)throw refuse();
    const key=readPrivate(path.join(config,'operator.key'),256,{repair:false,strictMode:true});
    if(!key || !/^[a-f0-9]{64}$/.test(key))throw refuse();
  } catch {throw refuse();}
  return scope;
}

export function restoredHomeRebindHint(home,config,data,receipt) {
  try {restoredLegacyScope(home,config,data,receipt);} catch {return null;}
  const quoted="'"+home.replaceAll("'","'\"'\"'")+"'";
  return 'The rollback replaced the configuration folder. Stop the service, then use a Dalan CLI that supports: dalan service install --home '+quoted+' --repair-restored-home --confirm-same-home';
}

// Explicit offline recovery only. It updates the stale directory stamp, not
// operator credentials, enrollment, selected release or stored owner records.
export function rebindStoppedLegacyRollback(home,config,data) {
  const read=()=>readManagedInstallReceipt(config,data,{repair:false,strictMode:true});
  restoredLegacyScope(home,config,data,read());
  const releaseUpdate=acquireUpdateLock(home);
  try {
    const held=acquirePrivateLock(path.join(data,'home-owner.sqlite'),'Stop the Dalan service for this home before repairing its rollback binding.');
    try {
      const receipt=read(), scope=restoredLegacyScope(home,config,data,receipt);
      writeAtomic(path.join(config,'service-install.json'),JSON.stringify({...receipt,install_home_sha256:scope},null,2)+'\n');
      return {home,repaired:true};
    } finally {held();}
  } finally {releaseUpdate();}
}

function readPrivate(file, max, {repair=true,interrupted=null,strictMode=false}={}) {
  let fd;
  try { fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK); }
  catch(error) { if(error.code==='ENOENT')return null; throw mismatch(); }
  try {
    const st=fs.fstatSync(fd);
    if(!st.isFile() || st.uid!==process.getuid() || st.size>max || (strictMode&&(st.mode&0o7777)!==0o600))throw mismatch();
    if(st.nlink!==1) {
      const sibling=interrupted && interruptedPublishSibling(file,fs.fstatSync(fd,{bigint:true}));
      if(!sibling)throw mismatch();
      if(interrupted==='repair') {
        const dir=fs.openSync(path.dirname(file),fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
        try {
          if(interruptedPublishSibling(file,fs.fstatSync(fd,{bigint:true}))!==sibling)throw mismatch();
          fs.unlinkSync(sibling);
          fs.fsyncSync(dir);
          if(fs.fstatSync(fd).nlink!==1)throw mismatch();
        } finally { fs.closeSync(dir); }
      }
    }
    if(repair&&(st.mode&0o7777)!==0o600)fs.fchmodSync(fd,0o600);
    const bytes=Buffer.alloc(max+1);
    let size=0;
    while(size<bytes.length) {
      const read=fs.readSync(fd,bytes,size,bytes.length-size,null);
      if(read===0)break;
      size+=read;
    }
    if(size>max)throw mismatch();
    return bytes.subarray(0,size).toString('utf8').trim();
  } finally { fs.closeSync(fd); }
}
export function readManagedInstallReceipt(config,data=null,options) {
  const file=path.join(config,'service-install.json');
  const text=options?.startup?readServingRecord(file,1024*1024):readPrivate(file,1024*1024,options);
  if(text===null){
    if(options?.managedLaunch||(data!==null&&readStoredServiceOwner(data,options)!==null))throw mismatch();
    return null;
  }
  try {
    const receipt=JSON.parse(text);
    if(receipt.schema_version!==1 || typeof receipt.home!=='string' || typeof receipt.unit!=='string')throw mismatch();
    return receipt;
  } catch { throw mismatch(); }
}
// Shared read-only startup preflight. A provable legacy receipt is observed
// here, but enrollment belongs to the serving process under its home lock.
function legacyStartupOwnerProof(home,config,selectedData,receipt) {
  const hint=restoredHomeRebindHint(home,config,selectedData,receipt);
  if(hint)throw Object.assign(new Error(hint),{code:'service_owner_pin_required'});
  try {
    const scope=serviceHomeDirectoryDigest(home,config);
    if(!scope||receipt.home!==home||!matchesStoredServiceHome(receipt,scope))throw unpinned();
    const data=managedServiceDataPath(home,selectedData,receipt);
    const key=readPrivate(path.join(config,'operator.key'),256,{repair:false,interrupted:'observe'});
    // An updater from before pins rewrites the receipt from its own copy after the new release has started, dropping the pin that start
    // recorded but not the stored owner. A stored owner equal to the one this key and home prove is that lost pin; any other refuses.
    const stored=readStoredServiceOwner(data,{repair:false,interrupted:'observe'});
    const owner=verifyManagedServiceOwner(home,config,key,receipt);
    if(stored!==null&&stored!==owner)throw unpinned();
    return {data,scope,owner};
  } catch {throw unpinned();}
}
export function inspectManagedServiceStartup(home, config, selectedData, {managedLaunch=false}={}) {
  const receipt=readManagedInstallReceipt(config,selectedData,{repair:false,managedLaunch,startup:true});
  if(!receipt)return {receipt:null,data:selectedData};
  if(!Object.hasOwn(receipt,'install_owner_sha256')) {
    const {data}=legacyStartupOwnerProof(home,config,selectedData,receipt);
    return {receipt,data,owner_pin_pending:true,owner_pin_message:'Owner pin will be recorded at start.'};
  }
  assertManagedServicePin(receipt);
  const scope=serviceHomeDirectoryDigest(home,config);
  if(!scope||receipt.home!==home||!matchesStoredServiceHome(receipt,scope))throw mismatch();
  return {receipt,data:managedServiceDataPath(home,selectedData,receipt)};
}

// Only the serving process calls this while holding its exact home-owner
// lock. A committed pin with no stored owner is already a supported retry.
export function pinManagedServiceOwnerOnStart(home,config,selectedData,expected) {
  const receipt=readManagedInstallReceipt(config,selectedData,{repair:false,managedLaunch:true,startup:true});
  if(JSON.stringify(receipt)!==JSON.stringify(expected)||Object.hasOwn(receipt,'install_owner_sha256'))throw mismatch();
  const {data,scope,owner}=legacyStartupOwnerProof(home,config,selectedData,receipt);
  const next={...receipt,install_home_sha256:receipt.install_home_sha256??scope,install_owner_sha256:owner};
  writeAtomic(path.join(config,'service-install.json'),JSON.stringify(next,null,2)+'\n');
  const confirmed=readManagedInstallReceipt(config,data,{repair:false,managedLaunch:true,startup:true});
  if(JSON.stringify(confirmed)!==JSON.stringify(next))throw mismatch();
  return confirmed;
}
// Only managed serving startup calls this, after re-inspection under
// the existing home-owner lock. Inspection can recognize the pair but not remove it.
export function repairInterruptedManagedOwnerPublish(home,config,data,receipt) {
  const canonical=managedServiceDataPath(home,data,receipt);
  const keyFile=path.join(config,'operator.key');
  const observe={repair:false,interrupted:'observe'};
  const key=readPrivate(keyFile,256,observe);
  if(!key || !/^[a-f0-9]{64}$/.test(key))throw mismatch();
  const owner=verifyManagedServiceOwner(home,config,key,receipt);
  const stored=readStoredServiceOwner(canonical,observe);
  if(stored!==null&&stored!==owner)throw mismatch();
  const repair={repair:false,interrupted:'repair'};
  readPrivate(keyFile,256,repair);
  readStoredServiceOwner(canonical,repair);
}

export function readServiceOperatorKey(config,{create=false,repair=true,startup=false}={}) {
  const file=path.join(config,'operator.key');
  if(!startup&&create&&readPrivate(file,256,{repair})===null) {
    try {writeAtomic(file,randomBytes(32).toString('hex')+'\n',{createOnly:true});}
    catch(error) {if(error.code!=='EEXIST')throw error;}
  }
  const key=startup?readServingRecord(file,256):readPrivate(file,256,{repair});
  if(!key||!/^[a-f0-9]{64}$/.test(key))throw mismatch();
  return key;
}
const ownerFor=(key,scope)=>createHmac('sha256',key).update('dalan-managed-owner-v1\0').update(scope).digest('hex');
export function verifyManagedServiceOwner(home,config,key,receipt,data=null) {
  const scope=serviceHomeDirectoryDigest(home,config);
  if(!scope || !/^[a-f0-9]{64}$/.test(key) || receipt.home!==home || !matchesStoredServiceHome(receipt,scope))throw mismatch();
  const owner=ownerFor(key,scope);
  if(Object.hasOwn(receipt,'install_owner_sha256')&&receipt.install_owner_sha256!==owner)throw mismatch();
  const recorded=data===null?null:readStoredServiceOwner(data);
  if(recorded!==null&&recorded!==owner)throw mismatch();
  return owner;
}
// The serving process calls this under its existing one-Store home lock before opening the Store.
export function bindManagedServiceOwner(home,config,data,key,receipt) {
  assertManagedServicePin(receipt);
  const owner=verifyManagedServiceOwner(home,config,key,receipt);
  const canonical=managedServiceDataPath(home,data,receipt,{create:true});
  const file=ownerRecord(canonical);
  if(readPrivate(file,128)===null) {
    try { writeAtomic(file,owner+'\n',{createOnly:true}); }
    catch(error) { if(error.code!=='EEXIST')throw error; }
  }
  if(readPrivate(file,128)!==owner)throw mismatch();
  return owner;
}

// An update that rolls back puts the saved configuration and data folders back as fresh copies, so the folder identities the receipt and the
// stored owner were derived from change while their contents do not. The updater, which already proved the home before it switched, calls
// this once after the restore to bind the same receipt and owner record to the restored folders. A receipt and stored owner that disagree
// with each other were not a consistent pin to begin with, so nothing is rebound.
export function rebindRestoredServiceHome(home,config,data) {
  const receipt=readManagedInstallReceipt(config,data,{repair:false});
  const stored=readStoredServiceOwner(data,{repair:false});
  if(!receipt||(!Object.hasOwn(receipt,'install_owner_sha256')&&stored===null))return false;
  if(Object.hasOwn(receipt,'install_owner_sha256')&&stored!==null&&stored!==receipt.install_owner_sha256)throw mismatch();
  const scope=serviceHomeDirectoryDigest(home,config);
  if(!scope||receipt.home!==home)throw mismatch();
  const owner=ownerFor(readServiceOperatorKey(config),scope);
  const next={...receipt};
  if(Object.hasOwn(receipt,'install_home_sha256'))next.install_home_sha256=scope;
  if(Object.hasOwn(receipt,'install_owner_sha256'))next.install_owner_sha256=owner;
  if(stored!==null)writeAtomic(ownerRecord(data),owner+'\n');
  writeAtomic(path.join(config,'service-install.json'),JSON.stringify(next,null,2)+'\n');
  return true;
}
