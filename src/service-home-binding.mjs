// Local same-home continuity for the installer. A matching observation is
// neither portable restore evidence nor proof of authority or readiness.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './as-files.mjs';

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
const ownerRecord=data=>path.join(data,'service-owner-binding');
export const readStoredServiceOwner=data=>readPrivate(ownerRecord(data),128);
function readPrivate(file, max) {
  let fd;
  try { fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK); }
  catch(error) { if(error.code==='ENOENT')return null; throw mismatch(); }
  try {
    const st=fs.fstatSync(fd);
    if(!st.isFile() || st.uid!==process.getuid() || (st.mode&0o777)!==0o600 || st.size>max)throw mismatch();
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
export function readManagedInstallReceipt(config,data=null) {
  const text=readPrivate(path.join(config,'service-install.json'),1024*1024);
  if(text===null){
    if(data!==null&&readStoredServiceOwner(data)!==null)throw mismatch();
    return null;
  }
  try {
    const receipt=JSON.parse(text);
    if(receipt.schema_version!==1 || typeof receipt.home!=='string' || typeof receipt.unit!=='string')throw mismatch();
    return receipt;
  } catch { throw mismatch(); }
}
export function readServiceOperatorKey(config,{create=false}={}) {
  const file=path.join(config,'operator.key');
  if(create&&readPrivate(file,256)===null) {
    try { writeAtomic(file,randomBytes(32).toString('hex')+'\n',{createOnly:true}); }
    catch(error) { if(error.code!=='EEXIST')throw error; }
  }
  const key=readPrivate(file,256);
  if(!key||!/^[a-f0-9]{64}$/.test(key))throw mismatch();
  return key;
}
export function verifyManagedServiceOwner(home,config,key,receipt,data=null) {
  const scope=serviceHomeDirectoryDigest(home,config);
  if(!scope || !/^[a-f0-9]{64}$/.test(key) || receipt.home!==home || !matchesStoredServiceHome(receipt,scope))throw mismatch();
  const owner=createHmac('sha256',key).update('dalan-managed-owner-v1\0').update(scope).digest('hex');
  if(Object.hasOwn(receipt,'install_owner_sha256')&&receipt.install_owner_sha256!==owner)throw mismatch();
  const recorded=data===null?null:readStoredServiceOwner(data);
  if(recorded!==null&&recorded!==owner)throw mismatch();
  return owner;
}
// The serving process calls this under its existing one-Store home lock before opening the Store.
export function bindManagedServiceOwner(home,config,data,key,receipt) {
  const owner=verifyManagedServiceOwner(home,config,key,receipt);
  const expected=[path.join(home,'.local/share/dalan'),path.join(home,'.local/share/dot-bridge')];
  if(!expected.includes(data)||fs.realpathSync(data)!==data)throw mismatch();
  const file=ownerRecord(data);
  if(readPrivate(file,128)===null) {
    try { writeAtomic(file,owner+'\n',{createOnly:true}); }
    catch(error) { if(error.code!=='EEXIST')throw error; }
  }
  if(readPrivate(file,128)!==owner)throw mismatch();
  return owner;
}
