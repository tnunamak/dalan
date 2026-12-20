// Dormant, private managed schema proof primitives. Never imports a launcher,
// never opens admission, and never changes requireUpgradeCustody.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { assertHeldUpdateLock } from './service-update-lock.mjs';
import { MANAGED_SCHEMA_FENCE } from './managed-schema-fence.mjs';
import { observeManagedRecoveryGeneration, rehearseManagedRecoveryGeneration,
  managedSchemaCandidateIdentity } from './managed-recovery-set.mjs';
import { latestWitness, homeIdOf } from './restore-witness.mjs';
import { SUPPORTED_SCHEMA_VERSION } from './store.mjs';

const ROLES=['restore-one','restore-two','rehearsal','fence','owner'];
const LIMIT=131072;
const ID=/^[a-f0-9]{32}$/u;
const HEX=/^[a-f0-9]{64}$/u;
const positively=v=>Number.isSafeInteger(v)&&v>0;
const hash=x=>createHash('sha256').update(x).digest('hex');
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const err=code=>Object.assign(new Error({
  recovery_proof_invalid:'A required recovery proof is missing, invalid or does not match its observation.',
  recovery_proof_stale:'The fenced source, pinned candidate or independent witness changed.',
  recovery_receipt_spent:'The capture or fence watermark has already been spent.',
  recovery_receipt_state:'The independent recovery acceptance state could not be verified.',
  recovery_receipt_publish:'Recovery receipt publication is not confirmed. Keep existing evidence unchanged.',
}[code]),{code});
const refused=e=>String(e?.code??'').startsWith('recovery_')?e:err('recovery_proof_invalid');
const info=p=>fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});
const identity=s=>s?.isDirectory()?String(s.dev)+':'+String(s.ino):null;
const own=s=>s?.uid===BigInt(process.getuid());
const fileOK=s=>own(s)&&s.isFile()&&s.nlink===1n&&(s.mode&0o7777n)===0o600n;
const dirOK=s=>own(s)&&s.isDirectory()&&(s.mode&0o7777n)===0o700n;
const inside=(a,b)=>a===b||b.startsWith(a+path.sep);
function parents(root){
  const ids=[];
  for(let p=root;;p=path.dirname(p)){
    const id=identity(info(p));
    if(!id||ids.includes(id))throw err('recovery_proof_invalid');
    ids.push(id);
    if(p===path.dirname(p))return ids;
  }
}
function qualifyPaths(opts) {
  const roots=[opts.home,opts.source,opts.custody,opts.restoreParent,opts.inspectionParent,opts.rehearsalParent,
    opts.keyRoot,opts.witnessRoot,opts.receiptRoot];
  const chain=roots.map(dir=>{
    if(typeof dir!=='string'||!path.isAbsolute(dir)||path.resolve(dir)!==dir||
       fs.realpathSync(dir)!==dir||!dirOK(info(dir)))throw err('recovery_proof_invalid');
    return parents(dir);
  });
  for(let i=0;i<roots.length;i++)for(let j=i+1;j<roots.length;j++){
    if(inside(roots[i],roots[j])||inside(roots[j],roots[i])||
       chain[i].includes(chain[j][0])||chain[j].includes(chain[i][0]))throw err('recovery_proof_invalid');
  }
  const mounts=fs.readFileSync('/proc/self/mountinfo','utf8').trim().split('\n');
  const unescape=s=>s.replace(/\\([0-7]{3})/gu,(_,oct)=>String.fromCharCode(Number.parseInt(oct,8)));
  for(const line of mounts) {
    const cols=line.split(' ');
    if(cols.length<10||!cols.includes('-'))throw err('recovery_proof_invalid');
    const [source,mount]=cols.slice(3,5).map(unescape);
    if(source!=='/'&&mount!=='/'&&roots.some(dir=>inside(mount,dir)||inside(dir,mount)))throw err('recovery_proof_invalid');
  }
  return chain;
}
function loadPrivate(file,limit=LIMIT) {
  const before=info(file);
  if(!fileOK(before)||before.size>BigInt(limit))throw err('recovery_proof_invalid');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const matches=s=>fileOK(s)&&['dev','ino','size','mtimeNs','ctimeNs'].every(k=>s[k]===before[k]);
    if(!matches(fs.fstatSync(fd,{bigint:true})))throw err('recovery_proof_invalid');
    const bytes=fs.readFileSync(fd);
    if(BigInt(bytes.length)!==before.size||!matches(info(file))||!matches(fs.fstatSync(fd,{bigint:true})))
      throw err('recovery_proof_invalid');
    return bytes;
  } finally{fs.closeSync(fd);}
}
const keyPath=(o,role,extension)=>path.join(o.keyRoot,role+extension);
const wireText=(role,data)=>JSON.stringify({v:1,domain:'dalan-managed-recovery',role,data});
const pkDigest=key=>hash(key.export({type:'spki',format:'der'}));
function publicKeys(o) {
  const keys=new Map();
  for(const role of ROLES){
    const key=createPublicKey(loadPrivate(keyPath(o,role,'.pub.pem'),4096));
    if(key.asymmetricKeyType!=='ed25519'||[...keys.values()].some(existing=>pkDigest(existing)===pkDigest(key)))
      throw err('recovery_proof_invalid');
    keys.set(role,key);
  }
  return keys;
}
function sealProof(o,keys,role,data) {
  const bytes=loadPrivate(keyPath(o,role,'.pem'),4096);
  try{
    const key=createPrivateKey(bytes);
    if(key.asymmetricKeyType!=='ed25519'||pkDigest(createPublicKey(key))!==pkDigest(keys.get(role)))throw err('recovery_proof_invalid');
    const body=wireText(role,data);
    if(Buffer.byteLength(body)>LIMIT/2)throw err('recovery_proof_invalid');
    return {body,signature:sign(null,Buffer.from(body),key).toString('base64url')};
  } finally{bytes.fill(0);}
}
function openProof(keys,role,wire){
  if(!wire||typeof wire.body!=='string'||Object.keys(wire).length!==2||
     Buffer.byteLength(wire.body)>LIMIT/2||typeof wire.signature!=='string'||!/^[A-Za-z0-9_-]{86}$/u.test(wire.signature))
    throw err('recovery_proof_invalid');
  const sig=Buffer.from(wire.signature,'base64url');
  if(sig.toString('base64url')!==wire.signature||!verify(null,Buffer.from(wire.body),keys.get(role),sig))
    throw err('recovery_proof_invalid');
  const data=JSON.parse(wire.body)?.data;
  if(!data||wire.body!==wireText(role,data))throw err('recovery_proof_invalid');
  return data;
}
function phase(o,needed) {
  assertHeldUpdateLock(o.home,o.lock);
  const f=JSON.parse(loadPrivate(path.join(o.home,MANAGED_SCHEMA_FENCE),4096).toString('utf8'));
  if(f?.V!==1||!ID.test(f.id??'')||!HEX.test(f.candidate??'')||!HEX.test(f.oldGeneration??'')||
    !positively(f.sequence)||f.phase!==needed)throw err('recovery_proof_stale');
  return f;
}
function actualWitness(o) {
  // Existing independently signed recovery witness. Neither receipt nor
  // caller supplies its high-water identity as authority.
  const id=homeIdOf(path.join(o.source,'data','bridge.db'));
  const row=latestWitness(o.witnessRoot,id);
  if(row.home_id!==id||!positively(row.witness_generation)||!HEX.test(row.fact_digest??'')||
    !HEX.test(row.history_digest??'')||typeof row.issuer_generation!=='string'||
    !row.issuer_generation||!row.high_water)throw err('recovery_proof_stale');
  return {identity:hash(JSON.stringify([parents(o.witnessRoot)[0],id])),
    head:hash(JSON.stringify(row)),epoch:row.witness_generation, schema:row.schema,
    facts:row.fact_digest,history:row.history_digest,issuer:hash(JSON.stringify(row.issuer_generation)),
    highWater:hash(JSON.stringify(row.high_water))};
}
function withoutObservation(data) {
  const {restoreId,root,...binding}=data;
  return binding;
}
function observedWitness(o,observation){
  const w=actualWitness(o);
  if(w.facts!==observation.protectedFacts||w.history!==observation.history||
     w.highWater!==observation.highWater||w.issuer!==observation.issuer||
     w.schema!==observation.storeSchema)throw err('recovery_proof_stale');
  return w;
}
function start(o,needed) {
  const roots=qualifyPaths(o),f=phase(o,needed),keys=publicKeys(o);
  return {roots,keys,f,stable:()=>{
    if(!eq(roots,qualifyPaths(o))||!eq(f,phase(o,needed)))throw err('recovery_proof_stale');
  }};
}

export function signManagedRestoreProof(o,role,{restoreId,runId}) {
  try{
    if(!['restore-one','restore-two'].includes(role)||!ID.test(runId??''))throw err('recovery_proof_invalid');
    const c=start(o,role),obs=observeManagedRecoveryGeneration(o,restoreId),witness=observedWitness(o,obs);
    c.stable();
    return sealProof(o,c.keys,role,{runId,observed:obs,witness});
  }catch(e){throw refused(e);}
}
export function signManagedRehearsalProof(o,{restoreId,cloneId,runId}) {
  try{
    if(!ID.test(runId??''))throw err('recovery_proof_invalid');
    const c=start(o,'rehearsal'),obs=observeManagedRecoveryGeneration(o,restoreId),witness=observedWitness(o,obs);
    const trial=rehearseManagedRecoveryGeneration(o,{restoreId,cloneId});
    c.stable();
    if(!eq(witness,observedWitness(o,obs)))throw err('recovery_proof_stale');
    return sealProof(o,c.keys,'rehearsal',{runId,trial,binding:withoutObservation(obs),witness});
  }catch(e){throw refused(e);}
}

// Independent fixture/coordinator authority. The fence epoch is a separate
// monotone number, not a caller's unsigned value or the witness generation.
// No installed supervisor is qualified to mint this proof in slice 3.
export function signIsolatedManagedFenceEpoch(o,{epoch,captureOrdinal,restoreId}) {
  try{
    if(!positively(epoch)||!positively(captureOrdinal))throw err('recovery_proof_invalid');
    const c=start(o,'proof-ready'),obs=observeManagedRecoveryGeneration(o,restoreId);
    const witness=observedWitness(o,obs);
    c.stable();
    return sealProof(o,c.keys,'fence',{epoch,captureOrdinal,id:c.f.id,source:c.f.oldGeneration,candidate:c.f.candidate,
      phaseSequence:c.f.sequence,home:obs.home,captureSequence:obs.captureSequence,manifestDigest:obs.manifestDigest,witness});
  }catch(e){throw refused(e);}
}

const SPEND='accepted-recovery.sqlite';
const ledgerFile=o=>path.join(o.witnessRoot,SPEND);
const anchorFile=o=>path.join(o.witnessRoot,'accepted-recovery-head.json');
function syncDirectory(dir) {
  const fd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_DIRECTORY);
  try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
const ledgerOptions={readOnly:false};
function checkLedger(o,c,db) {
  const init=db.prepare('SELECT body,signature FROM genesis WHERE id=1').get();
  const g=openProof(c.keys,'owner',init);
  const witness=actualWitness(o);
  if(!eq(g,{kind:'genesis',root:hash(c.roots[7][0]),witness:witness.identity,home:hash(JSON.stringify(c.roots[0]))}))
    throw err('recovery_receipt_state');
  const latest=db.prepare('SELECT sequence,epoch,body,signature FROM accepted ORDER BY sequence DESC LIMIT 1').get();
  let anchor;
  try {anchor=openProof(c.keys,'owner',JSON.parse(loadPrivate(anchorFile(o)).toString('utf8')));}
  catch {throw err('recovery_receipt_state');}
  if(!latest){
    if(!eq(anchor,{kind:'spend-head',sequence:0,epoch:0,witness:witness.identity,record:null}))
      throw err('recovery_receipt_state');
    return {sequence:0,epoch:0,head:0};
  }
  const signed=openProof(c.keys,'owner',{body:latest.body,signature:latest.signature});
  if(signed.kind!=='spent'||!positively(signed.witnessGeneration)||signed.sequence!==latest.sequence||signed.epoch!==latest.epoch||
     signed.witness!==witness.identity||signed.home!==g.home||
     !eq(anchor,{kind:'spend-head',sequence:latest.sequence,epoch:latest.epoch,witness:witness.identity,record:hash(latest.body)}))
    throw err('recovery_receipt_state');
  return {sequence:latest.sequence,epoch:latest.epoch,head:signed.witnessGeneration};
}
// Explicit owner-only provisioning of an empty isolated proof ledger; never
// implicit on missing state, never a production custody provisioning command.
// Established witness state must already exist and remain independently retained.
export function provisionIsolatedRecoveryProofLedger(o) {
  let db;
  try{
    const c=start(o,'proof-ready'),w=actualWitness(o);
    const file=ledgerFile(o);
    if(info(anchorFile(o)))throw err('recovery_receipt_state');
    fs.closeSync(fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600));
    db=new DatabaseSync(file,ledgerOptions);
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE genesis(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, signature TEXT NOT NULL); CREATE TABLE accepted(sequence INTEGER PRIMARY KEY, epoch INTEGER NOT NULL UNIQUE, body TEXT NOT NULL, signature TEXT NOT NULL);');
    const g=sealProof(o,c.keys,'owner',{kind:'genesis',root:hash(c.roots[7][0]),witness:w.identity,home:hash(JSON.stringify(c.roots[0]))});
    db.prepare('INSERT INTO genesis VALUES(1,?,?)').run(g.body,g.signature);
    c.stable();
    db.exec('COMMIT');db.close();db=undefined;
    writeSpendHead(o,c,{kind:'spend-head',sequence:0,epoch:0,witness:w.identity,record:null},true);
  }catch(e){throw refused(e);}finally{db?.close();}
}
// A separately named authenticated head anchors the newest SQLite row.
// Failure between row commit and head update deliberately leaves a mismatch,
// which refuses all later operations instead of rolling either watermark back.
function writeSpendHead(o,c,data,first=false){
  const dest=anchorFile(o),tmp=path.join(o.witnessRoot,'.spend-'+randomUUID()+'.tmp'),
    bytes=Buffer.from(JSON.stringify(sealProof(o,c.keys,'owner',data))+'\n');
  if(first?!!info(dest):!fileOK(info(dest)))throw err('recovery_receipt_state');
  let fd,created=false;
  try{
    fd=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
    created=true;fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    c.stable();
    if(first){fs.linkSync(tmp,dest);fs.unlinkSync(tmp);}
    else fs.renameSync(tmp,dest);
    created=false;
    syncDirectory(o.witnessRoot);
    if(!loadPrivate(dest).equals(bytes))throw err('recovery_receipt_state');
  }finally{if(fd!==undefined)fs.closeSync(fd);if(created)fs.rmSync(tmp,{force:true});}
}
function withLedger(o,c,write,fn) {
  if(!fileOK(info(ledgerFile(o))))throw err('recovery_receipt_state');
  const db=new DatabaseSync(ledgerFile(o),{readOnly:!write});
  try{
    if(write)db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    const prior=checkLedger(o,c,db);
    const value=fn(prior,db);
    if(write)db.exec('COMMIT');
    return value;
  }finally{db.close();}
}
function checkClaims(o,c,proofs,prior) {
  const a=openProof(c.keys,'restore-one',proofs?.one),b=openProof(c.keys,'restore-two',proofs?.two),
    r=openProof(c.keys,'rehearsal',proofs?.rehearsal),fenceEpoch=openProof(c.keys,'fence',proofs?.fence);
  if(new Set([a.runId,b.runId,r.runId]).size!==3||![a.runId,b.runId,r.runId].every(v=>ID.test(v??'')))
    throw err('recovery_proof_invalid');
  const aa=observeManagedRecoveryGeneration(o,a.observed?.restoreId),bb=observeManagedRecoveryGeneration(o,b.observed?.restoreId);
  const binding=withoutObservation(aa);
  const w=observedWitness(o,aa);
  if(aa.restoreId===bb.restoreId||aa.root===bb.root||!eq(aa,a.observed)||!eq(bb,b.observed)||
    !eq(binding,withoutObservation(bb))||!eq(w,a.witness)||!eq(w,b.witness)||!eq(w,r.witness)||
    !eq(binding,r.binding)||binding.candidate!==c.f.candidate||binding.candidate!==managedSchemaCandidateIdentity())
    throw err('recovery_proof_stale');
  const t=r.trial??{};
  if(t.restoreId!==aa.restoreId||t.restoredRoot!==aa.root||t.preDigest!==binding.contents||
    !ID.test(t.cloneId??'')||[aa.restoreId,bb.restoreId].includes(t.cloneId)||!HEX.test(t.cloneRoot??'')||
    [aa.root,bb.root].includes(t.cloneRoot)||t.candidate!==binding.candidate||t.from!==binding.storeSchema||
    t.to!==SUPPORTED_SCHEMA_VERSION||t.to<=t.from||t.history!==binding.history||t.protectedFacts!==binding.protectedFacts||
    !HEX.test(t.storeDigest??'')||t.migration!=='current-store-forward-v1'||t.health!=='sqlite-integrity-subscription-and-count-readback')
    throw err('recovery_proof_invalid');
  if(!positively(fenceEpoch.epoch)||!positively(fenceEpoch.captureOrdinal)||
     !eq(fenceEpoch,{epoch:fenceEpoch.epoch,captureOrdinal:fenceEpoch.captureOrdinal,id:c.f.id,source:c.f.oldGeneration,candidate:c.f.candidate,
       phaseSequence:c.f.sequence,home:binding.home,captureSequence:binding.captureSequence,manifestDigest:binding.manifestDigest,witness:w}))
    throw err('recovery_proof_stale');
  if(fenceEpoch.captureOrdinal<=prior.sequence||fenceEpoch.epoch<=prior.epoch||w.epoch<prior.head)throw err('recovery_receipt_spent');
  c.stable();
  return {kind:'receipt',binding,witness:w,captureOrdinal:fenceEpoch.captureOrdinal,fenceEpoch:fenceEpoch.epoch,prior,
    proofs:{one:proofs.one,two:proofs.two,rehearsal:proofs.rehearsal,fence:proofs.fence}};
}
function publishReceipt(o,id,wire,c) {
  const target=path.join(o.receiptRoot,id+'.json'),bytes=Buffer.from(JSON.stringify(wire)+'\n');
  if(info(target)){
    if(!loadPrivate(target).equals(bytes))throw err('recovery_receipt_publish');
    syncDirectory(o.receiptRoot);
    c.stable();return hash(bytes);
  }
  const temp=path.join(o.receiptRoot,'.receipt-'+randomUUID()+'.tmp');
  let fd,exists=false,installed=false;
  try{
    fd=fs.openSync(temp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);exists=true;
    fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    c.stable();fs.linkSync(temp,target);installed=true;
    fs.unlinkSync(temp);exists=false;
    syncDirectory(o.receiptRoot);
    if(!loadPrivate(target).equals(bytes))throw err('recovery_receipt_publish');
    c.stable();return hash(bytes);
  }catch(e){throw installed?err('recovery_receipt_publish'):e;}
  finally{if(fd!==undefined)fs.closeSync(fd);if(exists)fs.rmSync(temp,{force:true});}
}

export function issueManagedRecoveryReceipt(o,proofs) {
  try{
    const c=start(o,'proof-ready');
    return withLedger(o,c,false,prior=>{
      const claims=checkClaims(o,c,proofs,prior);
      const wire=sealProof(o,c.keys,'owner',claims);
      const digest=publishReceipt(o,c.f.id,wire,c);
      if(!eq(actualWitness(o),claims.witness))throw err('recovery_proof_stale');
      return {receiptId:c.f.id,digest};
    });
  }catch(e){throw refused(e);}
}
export function spendIsolatedManagedRecoveryReceipt(o,{receiptId,digest}) {
  try{
    const c=start(o,'proof-ready');
    if(receiptId!==c.f.id||!HEX.test(digest??''))throw err('recovery_proof_invalid');
    const file=path.join(o.receiptRoot,receiptId+'.json'),bytes=loadPrivate(file);
    if(hash(bytes)!==digest)throw err('recovery_proof_invalid');
    const receipt=openProof(c.keys,'owner',JSON.parse(bytes.toString('utf8')));
    const accepted=withLedger(o,c,true,(prior,db)=>{
      const checked=checkClaims(o,c,receipt.proofs,prior);
      if(!eq(checked,receipt))throw err('recovery_proof_stale');
      if(!eq(actualWitness(o),receipt.witness)||!loadPrivate(file).equals(bytes))throw err('recovery_proof_stale');
      c.stable();
      const signed=sealProof(o,c.keys,'owner',{kind:'spent',receiptId,digest,home:receipt.binding.home,witness:receipt.witness.identity,
        sequence:receipt.captureOrdinal,epoch:receipt.fenceEpoch,witnessGeneration:receipt.witness.epoch,prior,
        source:receipt.binding.oldGeneration,candidate:receipt.binding.candidate});
      db.prepare('INSERT INTO accepted VALUES(?,?,?,?)').run(receipt.captureOrdinal,receipt.fenceEpoch,signed.body,signed.signature);
      return {w:receipt.witness,anchor:{kind:'spend-head',sequence:receipt.captureOrdinal,epoch:receipt.fenceEpoch,
        witness:receipt.witness.identity,record:hash(signed.body)}};
    });
    // If the independent witness moved across the durable spend, do not
    // authorize anything. Keep both spent counters; there is no reset/abort.
    writeSpendHead(o,c,accepted.anchor);
    if(!eq(actualWitness(o),accepted.w))throw err('recovery_proof_stale');
    c.stable();
    return {receiptId,digest,spent:true,serviceSwitchAuthorized:false};
  }catch(e){throw refused(e);}
}

// Private selector preparation may confirm the latest spent evidence under the
// same held lock. This is readback, not another spend or service authority.
export function inspectIsolatedSpentRecoveryReceipt(o,{receiptId,digest}) {
  try{
    const c=start(o,'proof-ready');
    if(receiptId!==c.f.id||!HEX.test(digest??''))throw err('recovery_proof_invalid');
    const file=path.join(o.receiptRoot,receiptId+'.json'),bytes=loadPrivate(file);
    if(hash(bytes)!==digest)throw err('recovery_proof_invalid');
    const receipt=openProof(c.keys,'owner',JSON.parse(bytes.toString('utf8')));
    return withLedger(o,c,false,(prior,db)=>{
      const row=db.prepare('SELECT sequence,epoch,body,signature FROM accepted ORDER BY sequence DESC LIMIT 1').get();
      if(!row)throw err('recovery_receipt_state');
      const spent=openProof(c.keys,'owner',{body:row.body,signature:row.signature});
      if(spent.kind!=='spent'||spent.receiptId!==receiptId||spent.digest!==digest||
         spent.sequence!==receipt.captureOrdinal||spent.epoch!==receipt.fenceEpoch||
         spent.witness!==receipt.witness.identity||spent.source!==receipt.binding.oldGeneration||
         spent.candidate!==receipt.binding.candidate||spent.home!==receipt.binding.home||
         prior.sequence!==spent.sequence||prior.epoch!==spent.epoch||!eq(spent.prior,receipt.prior))
        throw err('recovery_receipt_state');
      const checked=checkClaims(o,c,receipt.proofs,spent.prior);
      if(!eq(checked,receipt)||!eq(actualWitness(o),receipt.witness)||!loadPrivate(file).equals(bytes))throw err('recovery_proof_stale');
      c.stable();
      return {receiptId,digest,binding:receipt.binding,captureOrdinal:spent.sequence,fenceEpoch:spent.epoch,
        witnessHead:receipt.witness.head,old:openProof(c.keys,'restore-one',receipt.proofs.one).observed.restoreId,
        rollback:openProof(c.keys,'restore-two',receipt.proofs.two).observed.restoreId,serviceSwitchAuthorized:false};
    });
  }catch(e){throw refused(e);}
}
