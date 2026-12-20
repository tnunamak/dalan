// Recovery-set slice: private normalized generations only. No serving, delivery,
// enrollment, production caller, recovery receipt, or upgrade authority.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { assertHeldUpdateLock } from './service-update-lock.mjs';
import { MANAGED_SCHEMA_FENCE } from './managed-schema-fence.mjs';
import { openSealed, readSnapshotBytes, sealFile, sealSnapshotBytes, snapshotKey, verifySealedFile } from './upgrade-snapshot.mjs';
import { observeHomeStorage } from './home-storage.mjs';

const MAX_MANIFEST=16*1024*1024;
const NAME=/^[a-zA-Z0-9_.-]{1,255}$/u;
const ID=/^[a-f0-9]{32}$/u;
const DIGEST=/^[a-f0-9]{64}$/u;
const DB=new Set(['data/bridge.db','data/delivery-acks.db','data/notify-sent.db','config/as.sqlite','config/workers-audit-checkpoint.sqlite']);
const ROOTS=['config','data','state','artifacts'];
const DIRS=new Set([...ROOTS,'data/bridge.db.secrets','data/receipts','data/artifact-index']);
const CONFIG=new Set(('env operator.key workers.json workers-repos.json workers-audit.jsonl workers-audit-checkpoint.sqlite limits.json alerts.env oauth.env as.json as-jwks.json as-cookie-keys.json as-storage.key as.sqlite checks.json lent-exec.json materialize.json publisher.json route-reference.json service-catalog.json service-install.json service-migration.json steward.json').split(' '));
const REQUIRED=['data/bridge.db','data/bridge.db.secrets/storage.key','config/operator.key','config/as.sqlite','config/as.json','config/as-jwks.json','config/as-cookie-keys.json','config/as-storage.key'];
const SAFE={ recovery_set_invalid:'The recovery set or its normalized generation could not be verified.',
  recovery_set_stale:'The recovery set does not match the current fenced capture.',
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

function roots(...values) {
  for(const dir of values) {
    if(typeof dir!=='string'||!path.isAbsolute(dir)||path.resolve(dir)!==dir||
        fs.realpathSync(dir)!==dir||!privateDir(stat(dir))||observeHomeStorage(dir).supported!==true)throw fail('recovery_set_roots');
  }
  for(let i=0;i<values.length;i++)for(let j=i+1;j<values.length;j++)
    if(inside(values[i],values[j])||inside(values[j],values[i]))throw fail('recovery_set_roots');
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
    if(fs.realpathSync(parent)!==parent||!privateDir(stat(parent)))throw fail('recovery_set_key');
    key=small(keyFile,32);
    if(key.length!==32)throw fail('recovery_set_key');
    return snapshotKey(key);
  } catch { throw fail('recovery_set_key'); }
  finally {key?.fill(0);}
}
function fence(home,lock,phase) {
  assertHeldUpdateLock(home,lock);
  const f=JSON.parse(small(path.join(home,MANAGED_SCHEMA_FENCE),4096).toString('utf8'));
  if(Object.keys(f).length!==6||f.V!==1||!ID.test(f.id)||!DIGEST.test(f.oldGeneration)||
    !DIGEST.test(f.candidate)||!Number.isSafeInteger(f.sequence)||f.sequence<=0||
    !(phase==='seal'?['frozen','capture']:['sealed','restore-one','restore-two']).includes(f.phase))throw fail('recovery_set_stale');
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
const ephemeral=rel=>rel.endsWith('-shm')&&DB.has(rel.slice(0,-4));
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
  for(const d of ROOTS)if(!entries.some(e=>e.path===d&&e.type==='dir'))throw fail('recovery_set_invalid');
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
    const payload=small(e,1024*1024).toString('utf8');
    for(const line of payload.split(/\r?\n/u)) {
      if(!line.trim()||line.trimStart().startsWith('#'))continue;
      const kv=/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/u.exec(line);
      if(!kv||/^(?:DALAN|DOT_BRIDGE)_(?:.*(?:ISSUER|ARTIFACT|DATABASE|WORKSPACE|CONFIG|WITNESS|RECEIPT)|DB(?:_|$))/u.test(kv[1]))throw fail('recovery_set_roots');
    }
  }
}
function manifest(f,source,entries) {
  const result={v:1,id:f.id,oldGeneration:f.oldGeneration,captureSequence:f.sequence,artifactOrigin:source,entries};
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
  if(m.v!==1||m.id!==f.id||m.oldGeneration!==f.oldGeneration||!Number.isSafeInteger(m.captureSequence)||
     m.captureSequence<1||m.captureSequence>f.sequence||typeof m.artifactOrigin!=='string'||
     !path.isAbsolute(m.artifactOrigin)||path.resolve(m.artifactOrigin)!==m.artifactOrigin)throw fail('recovery_set_stale');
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
function publish(parent,name,work) {
  const target=path.join(parent,name);
  const stage=fs.mkdtempSync(path.join(parent,'.recovery-stage-'));
  let moved=false;
  try {
    if(!privateDir(stat(stage))||stat(stage).dev!==stat(parent).dev)throw fail('recovery_set_roots');
    const value=work(stage);
    syncDir(stage);
    if(stat(target))throw fail('recovery_set_stale');
    fs.renameSync(stage,target);
    moved=true;
    try {syncDir(parent);}
    catch {throw fail('recovery_set_publish');}
    return value;
  } finally {
    if(!moved)try {fs.rmSync(stage,{force:true,recursive:true});} catch { /* retain private residue */ }
  }
}
function keyAndState(options,phase) {
  const {home,lock,custody,ownerKeyFile}=options;
  roots(home,custody,...(phase==='seal'?[options.source]:[options.restoreParent]));
  return {f:fence(home,lock,phase),key:ownerKey(ownerKeyFile,[home,custody,options.source,options.restoreParent].filter(Boolean))};
}
function stableFence(options,before,phase) {
  if(JSON.stringify(fence(options.home,options.lock,phase))!==JSON.stringify(before))throw fail('recovery_set_stale');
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
function checkPayload(header,i) {
  if(header.kind!=='managed-recovery-entry'||header.index!==i)throw fail('recovery_set_invalid');
}
export function sealManagedRecoverySet(options) {
  let key;
  try {
    const {source,custody}=options;
    const state=keyAndState(options,'seal');key=state.key;
    const {f}=state,bundle=path.join(custody,f.id),origin=path.join(source,'artifacts');
    checkOverrides(source);
    const entries=inventory(source,{allowShm:true});
    if(stat(bundle)){
      const {m,manifestDigest}=checkedBundle(bundle,key,f);
      if(m.artifactOrigin!==origin||!sameInventory(m.entries,entries))throw fail('recovery_set_stale');
      for(const [i,e] of m.entries.entries())if(e.type==='file')checkPayload(verifySealedFile(archived(bundle,i),key,{expected:e}),i);
      stableFence(options,f,'seal');
      if(!sameInventory(entries,inventory(source,{allowShm:true})))throw fail('recovery_set_stale');
      syncDir(bundle);syncDir(custody);
      return {bundleId:f.id,manifestDigest,reused:true};
    }
    // Only this normalized, already-isolated source is supported. A fence
    // record is not positive proof that all real service writers are stopped.
    const m=manifest(f,origin,entries),bytes=Buffer.from(JSON.stringify(m));
    space(custody,entries,bytes.length,true);
    return publish(custody,f.id,stage=>{
      for(const [i,e] of entries.entries())if(e.type==='file'){
        sealFile(pointer(source,e),archived(stage,i),key,outerHeader('managed-recovery-entry',i),{noFollow:true,expected:e});
      }
      stableFence(options,f,'seal');
      if(!sameInventory(entries,inventory(source,{allowShm:true})))throw fail('recovery_set_stale');
      sealSnapshotBytes(bytes,path.join(stage,'manifest.sealed'),key,outerHeader('managed-recovery-manifest'));
      return {bundleId:f.id,manifestDigest:hash(bytes),reused:false};
    });
  } catch(error){throw errorFor(error);} finally{key?.fill(0);}
}

function checkSqlite(stage,m) {
  const entries=new Map(m.entries.map(e=>[e.path,e]));
  for(const dbName of DB){
    if(!entries.has(dbName))continue;
    const file=path.join(stage,dbName);
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
      if(db.prepare('PRAGMA integrity_check').all().some(row=>row.integrity_check!=='ok'))throw fail('recovery_set_invalid');
      if(dbName!=='data/bridge.db')continue;
      if(db.prepare('PRAGMA user_version').get().user_version<1||
        !db.prepare("SELECT 1 FROM sqlite_master WHERE name='jobs' AND type='table'").get())throw fail('recovery_set_invalid');
      if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='artifacts' AND type='table'").get())throw fail('recovery_set_invalid');
      const associated=new Set();
      for(const a of db.prepare('SELECT path,size,sha256,sealed FROM artifacts').iterate()){
        const leaf=typeof a.path==='string'&&path.posix.basename(a.path);
        const e=leaf&&entries.get('artifacts/'+leaf);
        // Do not reinterpret unsealed uploads or external roots at readback.
        if(!e||a.path!==path.join(m.artifactOrigin,leaf)||a.sealed!==1||e.size!==a.size||
          e.sha256!==a.sha256)throw fail('recovery_set_invalid');
        associated.add(leaf);
      }
      for(const e of m.entries)if(e.path.startsWith('artifacts/')&&!associated.has(e.path.slice(10)))throw fail('recovery_set_invalid');
    } finally {
      db.close();
      // SQLite may rebuild transient SHM in isolated scratch. Never publish it.
      const shm=file+'-shm';
      if(stat(shm)){if(!privateFile(stat(shm)))throw fail('recovery_set_invalid');fs.unlinkSync(shm);}
    }
  }
}

export function restoreManagedRecoverySet(options) {
  let key;
  try {
    const {custody,restoreParent,restoreId}=options;
    if(!ID.test(restoreId??''))throw fail('recovery_set_invalid');
    const state=keyAndState(options,'restore');key=state.key;
    const {f}=state,bundle=path.join(custody,f.id);
    const {m,manifestDigest}=checkedBundle(bundle,key,f);
    const oldSource=path.dirname(m.artifactOrigin);
    if(inside(oldSource,restoreParent)||inside(restoreParent,oldSource))throw fail('recovery_set_roots');
    if(typeof options.expectedManifestDigest!=='string'||manifestDigest!==options.expectedManifestDigest||
        stat(path.join(restoreParent,restoreId)))throw fail('recovery_set_stale');
    space(restoreParent,m.entries,0,false);
    return publish(restoreParent,restoreId,stage=>{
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
      checkSqlite(stage,m);
      if(!sameInventory(m.entries,inventory(stage)))throw fail('recovery_set_invalid');
      const dirs=m.entries.filter(e=>e.type==='dir').reverse();
      for(const e of dirs)syncDir(pointer(stage,e));
      stableFence(options,f,'restore');
      return {bundleId:f.id,restoreId,manifestDigest};
    });
  } catch(error){throw errorFor(error);} finally {key?.fill(0);}
}
