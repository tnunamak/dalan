// Recovery-set slice: private normalized generations only. No serving, delivery,
// enrollment, production caller, recovery receipt, or upgrade authority.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { assertHeldUpdateLock } from './service-update-lock.mjs';
import { MANAGED_SCHEMA_FENCE } from './managed-schema-fence.mjs';
import { openSealed, readSnapshotBytes, sealFile, sealSnapshotBytes, snapshotKey, verifySealedFile } from './upgrade-snapshot.mjs';
import { observeHomeStorage } from './home-storage.mjs';
import { loadKeys, parseAsConfig } from './as-files.mjs';
import { openAsValue } from './as-store.mjs';
import { Store, SUPPORTED_SCHEMA_VERSION } from './store.mjs';
import { historyState } from './restore-witness.mjs';

const MAX_MANIFEST=16*1024*1024;
const NAME=/^[a-zA-Z0-9_.-]{1,255}$/u;
const ID=/^[a-f0-9]{32}$/u;
const DIGEST=/^[a-f0-9]{64}$/u;
const DB=new Set(['data/bridge.db','data/delivery-acks.db','data/notify-sent.db','config/as.sqlite','config/workers-audit-checkpoint.sqlite']);
const ROOTS=['config','data','state','artifacts'];
const DIRS=new Set([...ROOTS,'data/bridge.db.secrets','data/receipts','data/artifact-index']);
// Closed normalized profile. Do not copy executable service config, connection
// rosters, external OAuth, alert routing, worker runners or install metadata.
// Later profiles must explicitly validate their own location/identity schemas.
const CONFIG=new Set('env operator.key workers-audit.jsonl workers-audit-checkpoint.sqlite as.json as-jwks.json as-cookie-keys.json as-storage.key as.sqlite'.split(' '));
const REQUIRED=['data/bridge.db','data/delivery-acks.db','data/notify-sent.db','data/bridge.db.secrets/storage.key',
  'config/operator.key','config/as.sqlite','config/as.json','config/as-jwks.json','config/as-cookie-keys.json','config/as-storage.key',
  'config/workers-audit-checkpoint.sqlite','config/workers-audit.jsonl','state/requests.jsonl'];
const REQUIRED_DIRS=[...ROOTS,'data/receipts','data/artifact-index'];
const LOCALLY_SAFE_ENV=new Map([
  ['LANG',/^(?:C|POSIX|[a-z]{2,3}(?:_[A-Z]{2})?)(?:\.UTF-8)?$/u],
  ['LC_ALL',/^(?:C|POSIX|[a-z]{2,3}(?:_[A-Z]{2})?)(?:\.UTF-8)?$/u],
  ['TZ',/^UTC$/u], // Other values can be timezone-file locations.
]);
const SAFE={ recovery_set_invalid:'The recovery set or its normalized generation could not be verified.',
  recovery_set_stale:'The recovery set does not match the current fenced capture.',
  recovery_set_schema:'The recovery set does not match the recorded or supported Store schema.',
  recovery_set_key:'The separately held owner recovery key is missing or does not open this set.',
  recovery_set_roots:'The recovery set requires supported, separate private roots and built-in authorization.',
  recovery_set_space:'The target volume lacks verified free bytes or inodes for this recovery stage.',
  recovery_set_publish:'Publication durability is unconfirmed; retain the named set for exact retry.' };
const fail=code=>Object.assign(new Error(SAFE[code]),{code});
const uid=()=>BigInt(process.getuid());
const stat=file=>fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
const ownerOnly=(st,mode)=>st&&st.uid===uid()&&(st.mode&0o7777n)===BigInt(mode);
const privateFile=st=>ownerOnly(st,0o600)&&st.isFile()&&st.nlink===1n;
const privateDir=st=>ownerOnly(st,0o700)&&st.isDirectory();
const same=(a,b)=>!!a&&!!b&&['dev','ino','size','nlink','mode','uid','mtimeNs','ctimeNs'].every(k=>a[k]===b[k]);
const readFlags=fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const inside=(outer,inner)=>outer===inner||inner.startsWith(outer+path.sep);
const validName=s=>NAME.test(s)&&s!=='.'&&s!=='..';
const compare=(a,b)=>a<b?-1:a>b?1:0;

const identity=st=>st&&st.isDirectory()&&st.ino>0n?String(st.dev)+':'+String(st.ino):null;
const validIdentity=s=>typeof s==='string'&&/^\d+:[1-9]\d*$/u.test(s);
function ancestry(dir) {
  const result=[];
  for(let at=dir;;at=path.dirname(at)){
    const id=identity(stat(at));
    if(!id||result.includes(id))throw fail('recovery_set_roots');
    result.push(id);
    if(path.dirname(at)===at)return result;
  }
}
const unescapeMount=s=>s.replace(/\\([0-7]{3})/gu,(_,oct)=>String.fromCharCode(Number.parseInt(oct,8)));
function rejectSubtreeMounts(paths) {
  // A bind of an interior directory hides its original ancestors from lstat.
  // Unsupported subtree mounts (including bind aliases and subvolumes) refuse.
  if(process.platform!=='linux')throw fail('recovery_set_roots');
  for(const line of fs.readFileSync('/proc/self/mountinfo','utf8').trim().split('\n')){
    const fields=line.split(' ');
    if(fields.length<10||!fields.includes('-'))throw fail('recovery_set_roots');
    const [root,where]=fields.slice(3,5).map(unescapeMount);
    if(root!=='/'&&where!=='/'&&paths.some(dir=>inside(where,dir)||inside(dir,where)))throw fail('recovery_set_roots');
  }
}
function roots(...values) {
  for(const dir of values) {
    if(typeof dir!=='string'||!path.isAbsolute(dir)||path.resolve(dir)!==dir||
        fs.realpathSync(dir)!==dir||!privateDir(stat(dir))||observeHomeStorage(dir).supported!==true)throw fail('recovery_set_roots');
  }
  rejectSubtreeMounts(values);
  const chain=values.map(ancestry);
  for(let i=0;i<values.length;i++)for(let j=i+1;j<values.length;j++)
    if(inside(values[i],values[j])||inside(values[j],values[i])||
       chain[i].includes(chain[j][0])||chain[j].includes(chain[i][0]))throw fail('recovery_set_roots');
  return chain;
}
function readPinned(file,take) {
  const before=stat(file);
  if(!privateFile(before))throw fail('recovery_set_invalid');
  const fd=fs.openSync(file,readFlags);
  try {
    if(!same(before,fs.fstatSync(fd,{bigint:true})))throw fail('recovery_set_invalid');
    const v=take(fd,before);
    if(!same(before,fs.fstatSync(fd,{bigint:true}))||!same(before,stat(file)))throw fail('recovery_set_invalid');
    return v;
  } finally {fs.closeSync(fd);}
}
function small(file,max) {
  return readPinned(file,(fd,st)=>{
    if(st.size>BigInt(max))throw fail('recovery_set_invalid');
    const bytes=fs.readFileSync(fd);
    if(BigInt(bytes.length)!==st.size)throw fail('recovery_set_invalid');
    return bytes;
  });
}
function ownerKey(keyFile,dirs) {
  let key;
  try {
    if(typeof keyFile!=='string'||!path.isAbsolute(keyFile)||path.resolve(keyFile)!==keyFile||
       dirs.some(dir=>inside(dir,keyFile)))throw fail('recovery_set_key');
    const parent=path.dirname(keyFile);
    if(fs.realpathSync(parent)!==parent||!privateDir(stat(parent))||observeHomeStorage(parent).supported!==true)throw fail('recovery_set_key');
    rejectSubtreeMounts([parent]);
    const keyAncestry=ancestry(parent);
    if(dirs.some(dir=>keyAncestry.includes(ancestry(dir)[0])))throw fail('recovery_set_key');
    key=small(keyFile,32);
    if(key.length!==32)throw fail('recovery_set_key');
    const derived=snapshotKey(key);
    const raw=key;key=null;
    return {raw,derived};
  } catch { throw fail('recovery_set_key'); }
  finally {key?.fill(0);}
}
function equalSecret(keys, candidate) {
  try {
    if(candidate.length!==keys.raw.length)return false;
    // Evaluate both comparisons even if the first matches.
    return (Number(timingSafeEqual(keys.raw,candidate))|Number(timingSafeEqual(keys.derived,candidate)))!==0;
  } finally {candidate.fill(0);}
}
function jsonSmall(file) {
  return JSON.parse(small(file,1024*1024).toString('utf8'));
}
function schemaObject(value,known) {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!known.includes(k)))
    throw fail('recovery_set_roots');
}
function separateSecrets(dir,keys) {
  for(const file of ['data/bridge.db.secrets/storage.key','config/as-storage.key']){
    const b=small(path.join(dir,file),32);
    const length=b.length;
    if(equalSecret(keys,b))throw fail('recovery_set_key');
    if(length!==32)throw fail('recovery_set_invalid');
  }
  const operator=small(path.join(dir,'config/operator.key'),128);
  let hex;
  try {
    if(equalSecret(keys,Buffer.from(operator)))throw fail('recovery_set_key');
    hex=operator.toString('utf8').trim();
    if(!/^[a-fA-F0-9]{64}$/u.test(hex))throw fail('recovery_set_invalid');
    if(equalSecret(keys,Buffer.from(hex,'hex')))throw fail('recovery_set_key');
  } finally {operator.fill(0);}
  // Siblings: retained AS cookie and private signing material. Only canonical
  // containers are accepted. The decoder never reports values or key IDs.
  const cookie=jsonSmall(path.join(dir,'config/as-cookie-keys.json'));
  schemaObject(cookie,['keys']);
  const jwks=jsonSmall(path.join(dir,'config/as-jwks.json'));
  schemaObject(jwks,['signing_kid','retired','keys']);
  if(!Array.isArray(cookie.keys)||!cookie.keys.length||!Array.isArray(jwks.keys)||!jwks.keys.length||
     typeof jwks.signing_kid!=='string'||!jwks.keys.some(x=>x?.kid===jwks.signing_kid))throw fail('recovery_set_invalid');
  for(const item of cookie.keys){
    schemaObject(item,['key','retired_at']);
    if(typeof item.key!=='string'||!/^[A-Za-z0-9_-]{43}$/u.test(item.key)||
       (item.retired_at!==undefined&&item.retired_at!==null&&!Number.isSafeInteger(item.retired_at)))throw fail('recovery_set_invalid');
    if(equalSecret(keys,Buffer.from(item.key,'base64url')))throw fail('recovery_set_key');
  }
  for(const item of jwks.keys){
    schemaObject(item,['kty','crv','x','y','d','use','alg','kid','key_ops','ext']);
    if(item.kty!=='EC'||item.crv!=='P-256'||typeof item.d!=='string'||!/^[A-Za-z0-9_-]{43}$/u.test(item.d))throw fail('recovery_set_invalid');
    if(equalSecret(keys,Buffer.from(item.d,'base64url')))throw fail('recovery_set_key');
  }
  if(jwks.retired!==undefined){
    if(!jwks.retired||typeof jwks.retired!=='object'||Array.isArray(jwks.retired))throw fail('recovery_set_invalid');
    for(const [kid,when] of Object.entries(jwks.retired))
      if(!jwks.keys.some(x=>x.kid===kid)||(when!==null&&!Number.isSafeInteger(when)))throw fail('recovery_set_invalid');
  }
  // Existing built-in key parser verifies that the retained signing keys work.
  // It has no network, registration, or service lifecycle work.
  try {loadKeys(path.join(dir,'config'));} catch {throw fail('recovery_set_invalid');}
}
function fence(home,lock,phase) {
  assertHeldUpdateLock(home,lock);
  const f=JSON.parse(small(path.join(home,MANAGED_SCHEMA_FENCE),4096).toString('utf8'));
  if(Object.keys(f).length!==6||f.V!==1||!ID.test(f.id)||!DIGEST.test(f.oldGeneration)||
    !DIGEST.test(f.candidate)||!Number.isSafeInteger(f.sequence)||f.sequence<=0||
    !(phase==='seal'?['frozen','capture']:phase==='receipt'?['restore-one','restore-two','rehearsal','proof-ready']:
      ['sealed','restore-one','restore-two']).includes(f.phase))throw fail('recovery_set_stale');
  return f;
}
function readback(file) {
  return readPinned(file,(fd,st)=>{
    if(st.size>BigInt(Number.MAX_SAFE_INTEGER))throw fail('recovery_set_invalid');
    const h=createHash('sha256'),buf=Buffer.alloc(65536);
    let size=0;
    for(let n;(n=fs.readSync(fd,buf))>0;){ h.update(buf.subarray(0,n));size+=n; }
    if(BigInt(size)!==st.size)throw fail('recovery_set_invalid');
    return {size,sha256:h.digest('hex')};
  });
}
function names(dir) {
  return fs.readdirSync(dir,{encoding:'buffer'}).map(bytes=>{
    const s=bytes.toString('utf8');
    if(!validName(s)||!Buffer.from(s).equals(bytes))throw fail('recovery_set_invalid');
    return s;
  }).sort(compare);
}
function fileAllowed(rel) {
  const [area,leaf,child,more]=rel.split('/');
  if(more||!leaf)return false;
  if(DB.has(rel.slice(0,-4))&&rel.endsWith('-wal'))return true;
  if(area==='config')return !child&&CONFIG.has(leaf);
  if(area==='state')return !child&&leaf==='requests.jsonl';
  if(area==='artifacts')return !child&&/^art_[a-zA-Z0-9_-]{8,128}$/u.test(leaf);
  if(area!=='data')return false;
  if(!child)return DB.has(rel);
  if(leaf==='bridge.db.secrets')return child==='storage.key';
  return (leaf==='receipts'||leaf==='artifact-index')&&/^[a-zA-Z0-9_-]{1,128}(?:\.json)?$/u.test(child);
}
// SQLite/KERNEL ownership locks are namespace mechanics, never saved evidence.
// Keep both out of the manifest AND reject them in any pre-migration restore or clone.
const transientLocks=['data/bridge.db.secrets/owner.sqlite','data/.bridge-restore-open.sqlite'];
const ephemeral=rel=>transientLocks.includes(rel)||rel.endsWith('-shm')&&DB.has(rel.slice(0,-4));
function assertNoRestoredStoreLocks(dir) {
  for(const rel of transientLocks)if(stat(path.join(dir,rel)))throw fail('recovery_set_invalid');
}
function inventory(dir,{allowShm=false}={}) {
  const members=[],skip=[],device=stat(dir)?.dev;
  function walk(parent,rel) {
    const before=stat(parent);
    if(!privateDir(before)||before.dev!==device)throw fail('recovery_set_invalid');
    if(rel)members.push({path:rel,type:'dir'});
    for(const leaf of names(parent)) {
      const loc=rel?rel+'/'+leaf:leaf, full=path.join(parent,leaf), st=stat(full);
      if(st?.dev!==device)throw fail('recovery_set_roots');
      if(st?.isDirectory()&&DIRS.has(loc))walk(full,loc);
      else if(allowShm&&ephemeral(loc)&&privateFile(st))skip.push([full,st]);
      else if(fileAllowed(loc)&&privateFile(st))members.push({path:loc,type:'file',...readback(full)});
      else throw fail('recovery_set_invalid');
      if(members.length>50_000)throw fail('recovery_set_invalid');
    }
    if(!same(before,stat(parent)))throw fail('recovery_set_invalid');
  }
  walk(dir,'');
  members.sort((a,b)=>compare(a.path,b.path));
  // SHM is a transient index, not recovery content. Still require it not to change during capture.
  for(const [full,st] of skip)if(!same(st,stat(full)))throw fail('recovery_set_invalid');
  required(members);
  return members;
}
function required(entries) {
  for(const d of REQUIRED_DIRS)if(!entries.some(e=>e.path===d&&e.type==='dir'))throw fail('recovery_set_invalid');
  for(const p of REQUIRED)if(!entries.some(e=>e.path===p&&e.type==='file'))throw fail('recovery_set_invalid');
  const map=new Map(entries.map(e=>[e.path,e]));
  for(const e of entries) {
    if(e.path.includes('/')&&map.get(path.posix.dirname(e.path))?.type!=='dir')throw fail('recovery_set_invalid');
    if(e.path.endsWith('-wal')&&map.get(e.path.slice(0,-4))?.type!=='file')throw fail('recovery_set_invalid');
  }
}
function checkOverrides(dir) {
  const e=path.join(dir,'config','env');
  if(stat(e)){
    const payload=small(e,1024*1024).toString('utf8'),seen=new Set();
    for(const line of payload.split(/\r?\n/u)) {
      if(!line.trim()||line.trimStart().startsWith('#'))continue;
      const kv=/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*([A-Za-z0-9_.-]+)\s*$/u.exec(line);
      if(!kv||seen.has(kv[1])||!LOCALLY_SAFE_ENV.get(kv[1])?.test(kv[2]))throw fail('recovery_set_roots');
      seen.add(kv[1]);
    }
  }
  const as=jsonSmall(path.join(dir,'config','as.json'));
  schemaObject(as,['version','public_url','callbacks','limits']);
  let cfg;
  try {cfg=parseAsConfig(as,{loopback:true,allowLoopback:false,stored:false});}
  catch {throw fail('recovery_set_roots');}
  // The historical data is validated, never started. This profile does not
  // accept any external issuer origin or callback route even as configuration.
  if(!['127.0.0.1','localhost','[::1]'].includes(new URL(cfg.public_url).hostname)||cfg.callbacks.length)
    throw fail('recovery_set_roots');
}
function manifest(f,source,sourceAncestry,storeSchema,entries) {
  const result={v:3,id:f.id,oldGeneration:f.oldGeneration,candidate:f.candidate,captureSequence:f.sequence,storeSchema,artifactOrigin:source,sourceAncestry,entries};
  if(Buffer.byteLength(JSON.stringify(result))>MAX_MANIFEST)throw fail('recovery_set_invalid');
  return result;
}
const payloadName=i=>String(i).padStart(6,'0')+'.sealed';
const pointer=(dir,entry)=>path.join(dir,entry.path);
const archived=(dir,i)=>path.join(dir,payloadName(i));
const outerHeader=(kind,index)=>({kind,...(index==null?{}:{index})});

function checkedBundle(dir,key,f) {
  if(!privateDir(stat(dir)))throw fail('recovery_set_invalid');
  const file=path.join(dir,'manifest.sealed');
  if(!privateFile(stat(file)))throw fail('recovery_set_invalid');
  const {bytes,header}=readSnapshotBytes(file,key,MAX_MANIFEST);
  if(header.kind!=='managed-recovery-manifest')throw fail('recovery_set_invalid');
  const m=JSON.parse(bytes.toString('utf8'));
  if(m.v!==3||m.id!==f.id||m.oldGeneration!==f.oldGeneration||m.candidate!==f.candidate||!Number.isSafeInteger(m.captureSequence)||
     m.captureSequence<1||m.captureSequence>f.sequence||typeof m.artifactOrigin!=='string'||
     !path.isAbsolute(m.artifactOrigin)||path.resolve(m.artifactOrigin)!==m.artifactOrigin||
     !Array.isArray(m.sourceAncestry)||m.sourceAncestry.length<2||m.sourceAncestry.length>128||
     !m.sourceAncestry.every(validIdentity))throw fail('recovery_set_stale');
  if(!schemaSupported(m.storeSchema))throw fail('recovery_set_schema');
  if(!Array.isArray(m.entries)||m.entries.length>50_000||JSON.stringify(m)!==bytes.toString('utf8'))throw fail('recovery_set_invalid');
  const expected=['manifest.sealed'];let prior='';
  for(const [i,e] of m.entries.entries()) {
    if(typeof e.path!=='string'||compare(e.path,prior)<=0||!e.path.split('/').every(validName))throw fail('recovery_set_invalid');
    prior=e.path;
    if(e.type==='dir'&&DIRS.has(e.path)&&Object.keys(e).length===2)continue;
    if(e.type!=='file'||!fileAllowed(e.path)||!Number.isSafeInteger(e.size)||e.size<0||
      !DIGEST.test(e.sha256??'')||Object.keys(e).length!==4||!privateFile(stat(archived(dir,i))))throw fail('recovery_set_invalid');
    expected.push(payloadName(i));
  }
  required(m.entries);
  if(JSON.stringify(names(dir))!==JSON.stringify(expected.sort(compare)))throw fail('recovery_set_invalid');
  return {m,manifestDigest:hash(bytes)};
}

// This is a per-stage check, not an enforceable reserve or a complete cutover
// budget. Each allocation rounds up, including encrypted framing and SHM.
function space(dir,entries,manifestBytes,encrypted) {
  let st;
  try {st=fs.statfsSync(dir,{bigint:true});} catch{throw fail('recovery_set_space');}
  const {bsize:b,bavail,favail,ffree}=st, free=favail??ffree;
  if(typeof b!=='bigint'||b<=0n||typeof bavail!=='bigint'||typeof free!=='bigint'||free<0n)throw fail('recovery_set_space');
  const {blocks,inodes}=recoveryStageBudget(entries,manifestBytes,encrypted,b);
  if(blocks>bavail||inodes>free)throw fail('recovery_set_space');
}
export function recoveryStageBudget(entries,manifestBytes,encrypted,b) {
  const blocksOf=n=>(n+b-1n)/b;
  const envelope=n=>65536n+((n+1048575n)/1048576n+1n)*20n;
  let blocks=32n,inodes=16n; // directory/rename bookkeeping; not a rollback reservation
  if(encrypted){const m=BigInt(manifestBytes);blocks+=blocksOf(m+envelope(m));inodes++;}
  for(const e of entries) {
    if(e.type==='dir'){if(!encrypted){blocks+=4n;inodes++;}continue;}
    const n=BigInt(e.size);
    blocks+=blocksOf(n+(encrypted?envelope(n):0n))+1n;inodes++;
    if(!encrypted&&e.path.endsWith('-wal')){
      // Bound the temporary wal-index generously by the byte size of its WAL.
      blocks+=blocksOf(n+65536n);inodes++;
    }
  }
  return {blocks,inodes};
}
function syncDir(dir) {
  const fd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  try {fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
}
function publish(parent,name,work,validate) {
  const target=path.join(parent,name);
  const stage=fs.mkdtempSync(path.join(parent,'.recovery-stage-'));
  let moved=false;
  try {
    if(!privateDir(stat(stage))||stat(stage).dev!==stat(parent).dev)throw fail('recovery_set_roots');
    const value=work(stage);
    syncDir(stage);
    const expected=identity(stat(stage)),parentId=identity(stat(parent));
    if(!expected||!parentId)throw fail('recovery_set_roots');
    validate();
    if(stat(target))throw fail('recovery_set_stale');
    fs.renameSync(stage,target);
    moved=true;
    try {
      const readback=stat(target);
      if(!privateDir(readback)||identity(readback)!==expected||identity(stat(parent))!==parentId)throw fail('recovery_set_publish');
      syncDir(parent);
      validate();
      if(identity(stat(target))!==expected||identity(stat(parent))!==parentId)throw fail('recovery_set_publish');
    } catch {throw fail('recovery_set_publish');}
    return value;
  } finally {
    if(!moved)try {fs.rmSync(stage,{force:true,recursive:true});} catch { /* retain private residue */ }
  }
}
function keyAndState(options,phase) {
  const {home,lock,custody,ownerKeyFile}=options;
  const rootPaths=[home,custody,...(phase==='seal'?[options.source,options.inspectionParent]:[options.restoreParent])];
  const chains=roots(...rootPaths);
  return {f:fence(home,lock,phase),keys:ownerKey(ownerKeyFile,rootPaths),rootPaths,chains};
}
function stableFence(options,state,phase) {
  if(!sameInventory(fence(options.home,options.lock,phase),state.f)||
     !sameInventory(roots(...state.rootPaths),state.chains))throw fail('recovery_set_stale');
}
function errorFor(error) {
  if(error?.code==='owner_key_required')return fail('recovery_set_key');
  for (let e=error, depth=0;e&&depth<4;e=e.cause,depth++)
    if(e.code==='ENOSPC'||e.code==='EDQUOT')return fail('recovery_set_space');
  if(Object.prototype.hasOwnProperty.call(SAFE,error?.code))return fail(error.code);
  if(error?.code==='update_lock_required')return Object.assign(new Error('A held owner update lock is required.'),{code:error.code});
  return fail('recovery_set_invalid');
}
function sameInventory(a,b) {return JSON.stringify(a)===JSON.stringify(b);}
function syncPrivate(file) { readPinned(file,fd=>fs.fsyncSync(fd)); }
function checkPayload(header,i) {
  if(header.kind!=='managed-recovery-entry'||header.index!==i)throw fail('recovery_set_invalid');
}
export function sealManagedRecoverySet(options) {
  let key,raw;
  try {
    const {source,custody}=options;
    const state=keyAndState(options,'seal');({raw,derived:key}=state.keys);
    const {f}=state,bundle=path.join(custody,f.id),origin=path.join(source,'artifacts'),sourceChain=state.chains[2];
    const entries=inventory(source,{allowShm:true});
    checkOverrides(source);
    separateSecrets(source,state.keys);
    const recheck=()=>stableFence(options,state,'seal');
    const alreadySealed=stat(bundle);
    if(!alreadySealed){
      const projected=manifest(f,origin,sourceChain,SUPPORTED_SCHEMA_VERSION,entries);
      space(custody,entries,Buffer.byteLength(JSON.stringify(projected)),true);
    }
    const storeSchema=inspectCapture(options,entries,recheck);
    if(alreadySealed){
      const {m,manifestDigest}=checkedBundle(bundle,key,f);
      if(m.artifactOrigin!==origin||m.storeSchema!==storeSchema||!sameInventory(m.sourceAncestry,sourceChain)||!sameInventory(m.entries,entries))throw fail('recovery_set_stale');
      for(const [i,e] of m.entries.entries())if(e.type==='file'){
        const file=archived(bundle,i);
        checkPayload(verifySealedFile(file,key,{expected:e}),i);syncPrivate(file);
      }
      syncPrivate(path.join(bundle,'manifest.sealed'));
      recheck();
      if(!sameInventory(entries,inventory(source,{allowShm:true})))throw fail('recovery_set_stale');
      syncDir(bundle);syncDir(custody);recheck();
      return {bundleId:f.id,manifestDigest,reused:true};
    }
    // Only this normalized, already-isolated source is supported. A fence
    // record is not positive proof that all real service writers are stopped.
    const m=manifest(f,origin,sourceChain,storeSchema,entries),bytes=Buffer.from(JSON.stringify(m));
    space(custody,entries,bytes.length,true);
    return publish(custody,f.id,stage=>{
      for(const [i,e] of entries.entries())if(e.type==='file'){
        sealFile(pointer(source,e),archived(stage,i),key,outerHeader('managed-recovery-entry',i),{noFollow:true,expected:e});
      }
      separateSecrets(source,state.keys);
      recheck();
      if(!sameInventory(entries,inventory(source,{allowShm:true})))throw fail('recovery_set_stale');
      sealSnapshotBytes(bytes,path.join(stage,'manifest.sealed'),key,outerHeader('managed-recovery-manifest'));
      return {bundleId:f.id,manifestDigest:hash(bytes),reused:false};
    },recheck);
  } catch(error){throw errorFor(error);} finally{raw?.fill(0);key?.fill(0);}
}

const DB_SCHEMA={
  'data/bridge.db':[
    ['artifacts',{path:'TEXT',size:'INTEGER',sha256:'TEXT',sealed:'INTEGER'}],
  ],
  'config/as.sqlite':[
    ['oidc',{model:'TEXT',id:'TEXT',payload:'TEXT',grant_id:'TEXT'}],
    ['connections',{connection_id:'TEXT',grant_id:'TEXT',worker:'TEXT',client_id:'TEXT',resource:'TEXT'}],
    ['pairings',{code:'TEXT',resource:'TEXT'}],
    ['refresh_heads',{grant_id:'TEXT',payload:'TEXT'}],['refresh_receipts',{grant_id:'TEXT',payload:'TEXT'}],
    ['as_storage_meta',{id:'INTEGER',state:'TEXT',verifier:'TEXT'}],
  ],
  'data/delivery-acks.db':[['acknowledgments',{event_id:'TEXT',binding_sha256:'TEXT',body_sha256:'TEXT',acknowledged_at:'TEXT'}]],
  'data/notify-sent.db':[['sent',{key_sha256:'TEXT',result_json:'TEXT',state:'TEXT',sent_at:'INTEGER'}]],
  'config/workers-audit-checkpoint.sqlite':[['checkpoint',{id:'INTEGER',size:'INTEGER',sha256:'TEXT',last_event_id:'TEXT'}]],
};
function checkSchema(db,name) {
  for(const [table,columns] of DB_SCHEMA[name]){
    const t=db.prepare("SELECT type FROM sqlite_master WHERE name=?").get(table);
    if(t?.type!=='table')throw fail('recovery_set_invalid');
    const found=new Map(db.prepare('SELECT name,type FROM pragma_table_info(?)').all(table).map(x=>[x.name,x.type.toUpperCase()]));
    for(const [column,type] of Object.entries(columns))if(found.get(column)!==type)throw fail('recovery_set_invalid');
  }
}
// The installed managed source in the design is schema 90. Newer source
// versions are accepted only up through this exact application-supported version
// and only if the required Store column contract is present.
const schemaSupported=v=>Number.isSafeInteger(v)&&v>=90&&v<=SUPPORTED_SCHEMA_VERSION;
const schemaName=/^[A-Za-z_][A-Za-z0-9_]*$/u;
const projection92=new Set(['status_assignment_counts','status_assignment_count_insert',
  'status_assignment_count_delete','status_assignment_count_update']);
function catalog(db) {
  const rows=db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type,name").all();
  return rows.map(row=>{
    const {type,name,tbl_name,sql}=row;
    if(!schemaName.test(name)||!schemaName.test(tbl_name)||!['table','index','trigger','view'].includes(type)||typeof sql!=='string')
      throw fail('recovery_set_schema');
    const shape={type,name,table:tbl_name,sql};
    if(type==='table'||type==='view'){
      shape.columns=db.prepare('SELECT name,type,"notnull" AS required,dflt_value,pk,hidden FROM pragma_table_xinfo(?) ORDER BY cid').all(name);
    }
    if(type==='table'){
      shape.fks=db.prepare('SELECT * FROM pragma_foreign_key_list(?) ORDER BY id,seq').all(name);
      // Includes SQLite-generated uniqueness/primary-key autoindices, which
      // have no SQL text in sqlite_schema.
      shape.indexes=db.prepare('SELECT name,"unique",origin,partial FROM pragma_index_list(?) ORDER BY name').all(name)
        .map(index=>({...index,columns:db.prepare('SELECT * FROM pragma_index_xinfo(?) ORDER BY seqno').all(index.name)}));
    }
    return shape;
  });
}
let currentStoreCatalog;
function expectedStoreCatalog() {
  if(!currentStoreCatalog) {
    // Derive from the actual Store initializer, never from the recovery input.
    const fresh=new Store(':memory:',{now:()=>0});
    try {
      if(fresh.db.prepare('PRAGMA user_version').get().user_version!==SUPPORTED_SCHEMA_VERSION)
        throw fail('recovery_set_schema');
      currentStoreCatalog=catalog(fresh.db);
      if(!currentStoreCatalog.some(x=>x.type==='table'&&x.name==='assignments')||
        [...projection92].some(n=>!currentStoreCatalog.some(o=>o.name===n)))throw fail('recovery_set_schema');
    } finally {fresh.db.close();}
  }
  return currentStoreCatalog;
}
function checkStoreSchema(db,expected) {
  const schema=db.prepare('PRAGMA user_version').get().user_version;
  if(!schemaSupported(schema)||(expected!==undefined&&schema!==expected))throw fail('recovery_set_schema');
  // The explicit 91→92 migration introduces only this projection table and
  // its three triggers. Require every other derived object even at 90/91.
  const required=expectedStoreCatalog().filter(item=>schema>=92||!projection92.has(item.name));
  if(JSON.stringify(catalog(db))!==JSON.stringify(required))throw fail('recovery_set_schema');
  return schema;
}
function checkIntegrity(db) {
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
  const checks=db.prepare('PRAGMA integrity_check').all();
  if(checks.length!==1||checks[0].integrity_check!=='ok')throw fail('recovery_set_invalid');
}
function checkAuthorization(db,storageKeyFile) {
  const key=small(storageKeyFile,32);
  try {
    if(key.length!==32)throw fail('recovery_set_invalid');
    const rows=db.prepare('SELECT id,state,verifier FROM as_storage_meta').all();
    if(rows.length!==1||rows[0].id!==1||rows[0].state!=='ready'||
       openAsValue(key,rows[0].verifier,'verifier')!=='dot-bridge storage v1')throw fail('recovery_set_invalid');
    const ids=new Set();
    for(const row of db.prepare('SELECT model,id,payload FROM oidc').iterate()){
      if(typeof row.model!=='string'||!row.model||typeof row.id!=='string'||!row.id)throw fail('recovery_set_invalid');
      const id=JSON.stringify([row.model,row.id]);
      if(ids.has(id))throw fail('recovery_set_invalid');
      ids.add(id);
      JSON.parse(openAsValue(key,row.payload,'oidc:'+row.model+':'+row.id));
    }
    // Missing user rows are valid for a freshly initialized issuer. Existing
    // rows and resources must open with the context the real AS startup uses.
    for(const row of db.prepare('SELECT connection_id AS id,resource FROM connections').iterate())
      openAsValue(key,row.resource,'connections:'+row.id);
    for(const row of db.prepare('SELECT code AS id,resource FROM pairings').iterate())
      openAsValue(key,row.resource,'pairings:'+row.id);
    for(const row of db.prepare('SELECT grant_id AS id,payload FROM refresh_heads').iterate())
      openAsValue(key,row.payload,'refresh-head:'+row.id);
    for(const row of db.prepare('SELECT grant_id AS id,payload FROM refresh_receipts').iterate())
      JSON.parse(openAsValue(key,row.payload,'refresh-receipt:'+row.id));
  } catch {throw fail('recovery_set_invalid');}
  finally {key.fill(0);}
}
function copyInspectionFile(from,to,expected) {
  const out=fs.openSync(to,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  try {
    readPinned(from,(fd,st)=>{
      if(st.size!==BigInt(expected.size))throw fail('recovery_set_invalid');
      const h=createHash('sha256'),buf=Buffer.alloc(65536);let size=0;
      for(let n;(n=fs.readSync(fd,buf))>0;){
        h.update(buf.subarray(0,n));size+=n;
        for(let sent=0;sent<n;){
          const count=fs.writeSync(out,buf,sent,n-sent);
          if(!Number.isSafeInteger(count)||count<=0||count>n-sent)throw fail('recovery_set_invalid');
          sent+=count;
        }
      }
      if(size!==expected.size||h.digest('hex')!==expected.sha256)throw fail('recovery_set_invalid');
    });
  } finally {fs.closeSync(out);}
}
function inspectCapture({source,inspectionParent},entries,recheck) {
  const sqlEntries=entries.filter(e=>['data/bridge.db','data/bridge.db-wal','config/as.sqlite','config/as.sqlite-wal'].includes(e.path));
  // Only same-process private scratch (no bind/rename/publication, no key
  // staging); SQLite may rebuild its WAL indexes here, never on the source.
  space(inspectionParent,sqlEntries,0,false);
  recheck();
  const tmp=fs.mkdtempSync(path.join(inspectionParent,'.recovery-sqlite-'));
  try {
    if(!privateDir(stat(tmp))||stat(tmp).dev!==stat(inspectionParent).dev)throw fail('recovery_set_roots');
    for(const e of sqlEntries)copyInspectionFile(pointer(source,e),path.join(tmp,path.basename(e.path)),e);
    const store=new DatabaseSync(path.join(tmp,'bridge.db'),{readOnly:true});
    let version;
    try{checkIntegrity(store);checkSchema(store,'data/bridge.db');version=checkStoreSchema(store);}
    finally{store.close();}
    const as=new DatabaseSync(path.join(tmp,'as.sqlite'),{readOnly:true});
    try{checkIntegrity(as);checkSchema(as,'config/as.sqlite');checkAuthorization(as,path.join(source,'config/as-storage.key'));}
    finally{as.close();}
    recheck();
    return version;
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
}
function checkAuditCheckpoint(db,stage) {
  const rows=db.prepare('SELECT id,size,sha256 FROM checkpoint').all();
  if(rows.length!==1||rows[0].id!==1||!Number.isSafeInteger(rows[0].size)||rows[0].size<0||!DIGEST.test(rows[0].sha256??''))
    throw fail('recovery_set_invalid');
  const {size,sha256}=rows[0];
  readPinned(path.join(stage,'config/workers-audit.jsonl'),(fd,st)=>{
    if(BigInt(size)>st.size)throw fail('recovery_set_invalid');
    const h=createHash('sha256'),b=Buffer.alloc(65536);
    let remaining=size;
    while(remaining){
      const n=fs.readSync(fd,b,0,Math.min(remaining,b.length),null);
      if(n<=0)throw fail('recovery_set_invalid');
      h.update(b.subarray(0,n));remaining-=n;
    }
    if(h.digest('hex')!==sha256)throw fail('recovery_set_invalid');
  });
}
const VERIFIED_DOMAINS=Object.freeze(['store','authorization','delivery_acknowledgments','notification_ledger',
  'workers_audit_checkpoint_and_log','requests_journal_bytes','receipts_directory_bytes','artifact_index_directory_bytes',
  'retained_artifact_associations_and_bytes','isolated_configuration_and_separate_opening_key']);
const retainedDatabase=(e)=>DB.has(e.path)||e.path.endsWith('-wal')&&DB.has(e.path.slice(0,-4));
function checkSqlite(stage,sqlScratch,m) {
  const entries=new Map(m.entries.map(e=>[e.path,e]));
  for(const dbName of DB){
    if(!entries.has(dbName))continue;
    const file=path.join(sqlScratch,path.basename(dbName));
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      checkIntegrity(db);
      checkSchema(db,dbName);
      if(dbName==='config/workers-audit-checkpoint.sqlite')checkAuditCheckpoint(db,stage);
      if(dbName==='config/as.sqlite')checkAuthorization(db,path.join(stage,'config/as-storage.key'));
      if(dbName!=='data/bridge.db')continue;
      checkStoreSchema(db,m.storeSchema);
      const associated=new Set();
      for(const a of db.prepare('SELECT path,size,sha256,sealed FROM artifacts').iterate()){
        const leaf=typeof a.path==='string'&&path.posix.basename(a.path);
        const e=leaf&&entries.get('artifacts/'+leaf);
        // Do not reinterpret unsealed uploads or external roots at readback.
        if(!e||associated.has(leaf)||a.path!==path.join(m.artifactOrigin,leaf)||a.sealed!==1||e.size!==a.size||
          e.sha256!==a.sha256)throw fail('recovery_set_invalid');
        associated.add(leaf);
      }
      for(const e of m.entries)if(e.path.startsWith('artifacts/')&&!associated.has(e.path.slice(10)))throw fail('recovery_set_invalid');
    } finally {
      db.close();
      // SQLite-created WAL/SHM live only in verification scratch.
    }
  }
}

// Proof production requires a fresh allocation produced under this exact live lock.
// No startup/reconstitution protocol is authorized by this slice.
const verifiedRestoreAllocations=new WeakMap();
export function restoreManagedRecoverySet(options) {
  let key,raw;
  try {
    const {custody,restoreParent,restoreId}=options;
    if(!ID.test(restoreId??''))throw fail('recovery_set_invalid');
    const state=keyAndState(options,'restore');({raw,derived:key}=state.keys);
    const {f}=state,bundle=path.join(custody,f.id);
    const {m,manifestDigest}=checkedBundle(bundle,key,f);
    const oldSource=path.dirname(m.artifactOrigin);
    const targetChain=state.chains[2],keyChain=ancestry(path.dirname(options.ownerKeyFile));
    if(keyChain.includes(m.sourceAncestry[0]))throw fail('recovery_set_key');
    if(inside(oldSource,restoreParent)||inside(restoreParent,oldSource)||
       targetChain.includes(m.sourceAncestry[0])||m.sourceAncestry.includes(targetChain[0]))throw fail('recovery_set_roots');
    if(typeof options.expectedManifestDigest!=='string'||manifestDigest!==options.expectedManifestDigest||
        stat(path.join(restoreParent,restoreId)))throw fail('recovery_set_stale');
    const dbCopies=m.entries.filter(retainedDatabase);
    space(restoreParent,[...m.entries,...dbCopies],0,false);
    const recheck=()=>stableFence(options,state,'restore');
    const outcome=publish(restoreParent,restoreId,stage=>{
      for(const [i,e] of m.entries.entries()) {
        const target=pointer(stage,e);
        if(e.type==='dir')fs.mkdirSync(target,{mode:0o700});
        else {
          const header=openSealed(archived(bundle,i),key,target,{noFollow:true});
          checkPayload(header,i);
          const bytes=readback(target);
          if(bytes.size!==e.size||bytes.sha256!==e.sha256)throw fail('recovery_set_invalid');
        }
      }
      checkOverrides(stage);
      separateSecrets(stage,state.keys);
      // Read-only SQLite can still create WAL/SHM beside a clean WAL-mode
      // input. Read separate scratch copies so the restored bytes stay exact.
      assertNoRestoredStoreLocks(stage);
      const sqlScratch=fs.mkdtempSync(path.join(stage,'.recovery-sqlite-'));
      try{
        if(!privateDir(stat(sqlScratch))||stat(sqlScratch).dev!==stat(stage).dev)throw fail('recovery_set_roots');
        for(const e of dbCopies)copyInspectionFile(pointer(stage,e),path.join(sqlScratch,path.basename(e.path)),e);
        checkSqlite(stage,sqlScratch,m);
      } finally {fs.rmSync(sqlScratch,{recursive:true,force:true});}
      if(!sameInventory(m.entries,inventory(stage)))throw fail('recovery_set_invalid');
      const dirs=m.entries.filter(e=>e.type==='dir').reverse();
      for(const e of dirs)syncDir(pointer(stage,e));
      return {bundleId:f.id,restoreId,manifestDigest,storeSchema:m.storeSchema,verifiedDomains:[...VERIFIED_DOMAINS]};
    },recheck);
    const generation=path.join(restoreParent,restoreId),st=stat(generation),opened=identity(st);
    if(!opened||!privateDir(st))throw fail('recovery_set_publish');
    let allocations=verifiedRestoreAllocations.get(options.lock);
    if(!allocations){allocations=new Map();verifiedRestoreAllocations.set(options.lock,allocations);}
    allocations.set(generation,{opened,manifestDigest,bundleId:f.id});
    return outcome;
  } catch(error){throw errorFor(error);} finally {raw?.fill(0);key?.fill(0);}
}

// Private slice-3 primitives. The package identity is the actual running
// source distribution + dependency manifest/lock, not a caller-chosen label or
// a claim about a previously published tarball.
export function managedSchemaCandidateIdentity() {
  const root=fileURLToPath(new URL('../',import.meta.url));
  const hash=createHash('sha256').update('dalan-rehearsal-runtime-v1\0');
  function add(rel) {
    const f=path.join(root,rel),st=fs.lstatSync(f);
    if(st.isDirectory()){
      for(const child of fs.readdirSync(f).sort(compare))add(rel+'/'+child);
    } else {
      if(!st.isFile())throw fail('recovery_set_invalid');
      hash.update(JSON.stringify([rel,st.size])+'\0').update(fs.readFileSync(f));
    }
  }
  for(const rel of ['package.json','package-lock.json','src'])add(rel);
  return hash.digest('hex');
}
function recoveryFacts(generation, stageRoot, entries,shape=undefined,verifyCatalog=false) {
  const subset=entries.filter(e=>e.path==='data/bridge.db'||e.path==='data/bridge.db-wal');
  space(stageRoot,subset,0,false);
  const scratch=fs.mkdtempSync(path.join(stageRoot,'.recovery-facts-'));
  try {
    for(const e of subset)copyInspectionFile(pointer(generation,e),path.join(scratch,path.basename(e.path)),e);
    const file=path.join(scratch,'bridge.db');
    if(verifyCatalog){
      const db=new DatabaseSync(file,{readOnly:true});
      try{checkIntegrity(db);checkStoreSchema(db);}
      finally{db.close();}
    }
    return historyState(file,{shape});
  } finally{fs.rmSync(scratch,{recursive:true,force:true});}
}
// Bare observation, not receipt validation or allocation authority. Unlike the
// spent-receipt path, this can run after process death; the selector must compare
// it to independently authenticated records. SQLite never opens the original.
export function observeIsolatedSelectorGeneration({restoreParent,inspectionParent},restoreId) {
  try {
    if(!ID.test(restoreId??''))throw fail('recovery_set_invalid');
    const original=roots(restoreParent,inspectionParent);
    const generation=path.join(restoreParent,restoreId);
    if(!privateDir(stat(generation))||fs.realpathSync(generation)!==generation)throw fail('recovery_set_invalid');
    const chain=ancestry(generation);
    if(!sameInventory(chain.slice(1),original[0])||original.some(c=>c.includes(chain[0])))
      throw fail('recovery_set_roots');
    assertNoRestoredStoreLocks(generation);
    const entries=inventory(generation), facts=recoveryFacts(generation,inspectionParent,entries,undefined,true);
    if(!sameInventory(roots(restoreParent,inspectionParent),original)||
       !sameInventory(ancestry(generation),chain)||!sameInventory(inventory(generation),entries))
      throw fail('recovery_set_stale');
    return {restoreId,root:hash(JSON.stringify(chain[0])),contents:hash(JSON.stringify(entries)),storeSchema:facts.schema};
  }catch(error){throw errorFor(error);}
}

function observeForReceipt(options,id) {
  if(!ID.test(id??''))throw fail('recovery_set_invalid');
  const {home,lock,custody,restoreParent,inspectionParent,source,ownerKeyFile}=options;
  const paths=[home,custody,restoreParent,inspectionParent,source], chains=roots(...paths);
  const f=fence(home,lock,'receipt'),keys=ownerKey(ownerKeyFile,paths);
  const fresh=()=>{
    if(!sameInventory(roots(...paths),chains)||!sameInventory(fence(home,lock,'receipt'),f))
      throw fail('recovery_set_stale');
  };
  try {
    const {m,manifestDigest}=checkedBundle(path.join(custody,f.id),keys.derived,f);
    if(options.expectedManifestDigest!==manifestDigest||m.artifactOrigin!==path.join(source,'artifacts')||
       !sameInventory(m.sourceAncestry,chains[4])||!sameInventory(m.entries,inventory(source,{allowShm:true})))throw fail('recovery_set_stale');
    const generation=path.join(restoreParent,id);
    if(!privateDir(stat(generation)))throw fail('recovery_set_invalid');
    const rootIdentity=ancestry(generation)[0];
    const allocation=verifiedRestoreAllocations.get(lock)?.get(generation);
    if(!allocation||allocation.opened!==rootIdentity||allocation.bundleId!==f.id||allocation.manifestDigest!==manifestDigest)
      throw fail('recovery_set_invalid');
    if(chains.some(chain=>chain.includes(rootIdentity)))throw fail('recovery_set_roots');
    assertNoRestoredStoreLocks(generation);
    const entries=inventory(generation);
    if(!sameInventory(entries,m.entries))throw fail('recovery_set_invalid');
    // Verify current encrypted bytes, not merely an old manifest or a caller's
    // copy of the return value from a prior restore.
    for(const [i,e] of entries.entries())if(e.type==='file')
      checkPayload(verifySealedFile(archived(path.join(custody,f.id),i),keys.derived,{expected:e}),i);
    const facts=recoveryFacts(generation,inspectionParent,entries);
    if(facts.schema!==m.storeSchema)throw fail('recovery_set_schema');
    const issuer=jsonSmall(path.join(generation,'config','as-jwks.json')).signing_kid;
    if(typeof issuer!=='string'||!issuer.length)throw fail('recovery_set_invalid');
    const digest=list=>hash(JSON.stringify(list));
    const binding={
      home:digest(chains[0]),bundleId:f.id,manifestDigest,oldGeneration:f.oldGeneration,candidate:f.candidate,
      captureSequence:m.captureSequence,storeSchema:m.storeSchema,contents:digest(entries),
      issuer:digest(issuer),config:digest(entries.filter(e=>e.path.startsWith('config/'))),
      artifacts:digest(entries.filter(e=>e.path.startsWith('artifacts/'))),
      acknowledgments:digest(entries.filter(e=>e.path.startsWith('data/receipts/')||e.path.startsWith('data/delivery-acks.db'))),
      protectedFacts:facts.fact_digest,history:facts.history_digest,highWater:digest(facts.high_water),
    };
    fresh();
    if(ancestry(generation)[0]!==rootIdentity||!sameInventory(inventory(generation),entries))throw fail('recovery_set_stale');
    return {generation,entries,rootIdentity,facts,issuer,fresh,f,binding,observation:{restoreId:id,root:digest(rootIdentity),...binding}};
  } finally{keys.raw.fill(0);keys.derived.fill(0);}
}
export function observeManagedRecoveryGeneration(options,id) {
  try {return observeForReceipt(options,id).observation;}
  catch(error){throw errorFor(error);}
}

export function rehearseManagedRecoveryGeneration(options,{restoreId,cloneId}) {
  try {
    const observed=observeForReceipt(options,restoreId);
    const {home,custody,restoreParent,inspectionParent,source,rehearsalParent}=options;
    if(!ID.test(cloneId??'')||cloneId===restoreId||observed.f.phase!=='rehearsal'||
       observed.binding.candidate!==managedSchemaCandidateIdentity()||observed.binding.storeSchema>=SUPPORTED_SCHEMA_VERSION)
      throw fail('recovery_set_stale');
    roots(home,custody,restoreParent,inspectionParent,source,rehearsalParent);
    // Keep local migration backup/WAL scratch as additional full copies, not
    // free space that may be consumed by a later release rollback.
    const db=observed.entries.filter(retainedDatabase);
    space(rehearsalParent,[...observed.entries,...db,...db,...db],MAX_MANIFEST,false);
    const clone=fs.mkdtempSync(path.join(rehearsalParent,'.recovery-rehearsal-'));
    try {
      if(!privateDir(stat(clone))||stat(clone).dev!==stat(rehearsalParent).dev)throw fail('recovery_set_roots');
      const cloneRoot=hash(ancestry(clone)[0]);
      for(const e of observed.entries) {
        const target=pointer(clone,e);
        if(e.type==='dir')fs.mkdirSync(target,{mode:0o700});
        else copyInspectionFile(pointer(observed.generation,e),target,e);
      }
      observed.fresh();
      assertNoRestoredStoreLocks(clone);
      const pre=inventory(clone), preDigest=hash(JSON.stringify(pre));
      if(preDigest!==observed.binding.contents||!sameInventory(pre,observed.entries))throw fail('recovery_set_stale');
      // This is the actual candidate Store migration, on the byte-verified
      // clone only. Its migration backup and witness also stay inside scratch.
      const file=path.join(clone,'data','bridge.db'), scratchWitness=path.join(clone,'migration-witness');
      fs.mkdirSync(scratchWitness,{mode:0o700});
      const store=new Store(file,{now:()=>1734000000000,existingDatabaseOnly:true,
        upgradeSnapshot:{configDir:path.join(clone,'config'),witnessDir:scratchWitness}});
      try {
        // The candidate handle is allowed to write here, but health is read-only.
        store.validateSubscriptionStorage();
        checkStoreSchema(store.db,SUPPORTED_SCHEMA_VERSION);
        checkIntegrity(store.db);
        const counts=store.db.prepare('SELECT target_worker AS worker,status,count(*) AS count FROM assignments GROUP BY target_worker,status ORDER BY worker,status').all();
        const projection=store.db.prepare('SELECT worker,status,count FROM status_assignment_counts ORDER BY worker,status').all();
        if(!sameInventory(counts,projection))throw fail('recovery_set_invalid');
      } finally {store.db.close();}
      const after=historyState(file,{shape:observed.facts.fact_shape});
      if(after.schema!==SUPPORTED_SCHEMA_VERSION||after.history_digest!==observed.facts.history_digest||
         after.fact_digest!==observed.facts.fact_digest||hash(JSON.stringify(after.high_water))!==observed.binding.highWater)
        throw fail('recovery_set_invalid');
      observed.fresh();
      if(observed.binding.candidate!==managedSchemaCandidateIdentity())throw fail('recovery_set_stale');
      if(!sameInventory(inventory(observed.generation),observed.entries))throw fail('recovery_set_stale');
      return {restoreId,cloneId,cloneRoot,restoredRoot:observed.observation.root,preDigest,
        candidate:observed.binding.candidate,from:observed.binding.storeSchema,to:after.schema,
        history:after.history_digest,protectedFacts:after.fact_digest,storeDigest:readback(file).sha256,
        migration:'current-store-forward-v1',health:'sqlite-integrity-subscription-and-count-readback'};
    } finally{fs.rmSync(clone,{recursive:true,force:true});}
  } catch(error){throw errorFor(error);}
}
