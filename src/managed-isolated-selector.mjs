// Slice 4a: private whole-generation selector and recover-before-start
// observation. There is deliberately no candidate promotion, commit writer,
// service restart/admission, or dependency from the installed updater.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { acquirePrivateLock, assertHeldUpdateLock } from './service-update-lock.mjs';
import { SUPPORTED_SCHEMA_VERSION } from './store.mjs';
import { managedSchemaCandidateIdentity, observeManagedRecoveryGeneration,
  observeIsolatedSelectorGeneration } from './managed-recovery-set.mjs';
import { inspectIsolatedSpentRecoveryReceipt } from './managed-schema-receipts.mjs';

const LIMIT=32768;
const ID=/^[0-9a-f]{32}$/u, DIGEST=/^[0-9a-f]{64}$/u;
const stages=new Set(['initialized','prepared','rolling-back','rolled-back','candidate-selected']);
const sum=value=>createHash('sha256').update(value).digest('hex');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const fail=code=>Object.assign(new Error({
  managed_selector_roots:'The isolated selector roots or keys could not be verified.',
  managed_selector_state:'The private selector or its transition journal could not be verified.',
  managed_selector_committed:'Commit intent exists; rollback may not be used.',
  managed_selector_receipt:'The isolated transition has no exact spent recovery receipt.',
  managed_selector_publication:'Selector publication could not be confirmed. Keep the service fenced.',
}[code]),{code});
const guarded=e=>String(e?.code??'').startsWith('managed_selector_')?e:fail('managed_selector_state');
const st=p=>fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});
const owned=x=>x?.uid===BigInt(process.getuid());
const isDirectory=x=>owned(x)&&x.isDirectory()&&(x.mode&0o7777n)===0o700n;
const isFile=x=>owned(x)&&x.isFile()&&x.nlink===1n&&(x.mode&0o7777n)===0o600n;
const id=x=>x?.isDirectory()?String(x.dev)+':'+String(x.ino):null;
const contains=(p,q)=>p===q||q.startsWith(p+path.sep);
const activeStages=new Set(['old','rollback','candidate']);
const stateNames={journal:'transition.json',selector:'selector.json',commit:'commit.json'};

function ancestry(root) {
  const ids=[];
  for(let p=root;;p=path.dirname(p)){
    const i=id(st(p));if(!i||ids.includes(i))throw fail('managed_selector_roots');
    ids.push(i);if(path.dirname(p)===p)return ids;
  }
}
function roots(o) {
  const paths=[o.controlRoot,o.selectorKeyRoot,o.home,o.source,o.custody,o.restoreParent,o.inspectionParent,
    o.rehearsalParent,o.keyRoot,o.witnessRoot,o.receiptRoot];
  const ids=paths.map(p=>{
    if(typeof p!=='string'||!path.isAbsolute(p)||path.resolve(p)!==p||fs.realpathSync(p)!==p||
       !isDirectory(st(p)))throw fail('managed_selector_roots');
    return ancestry(p);
  });
  for(let i=0;i<paths.length;i++)for(let j=i+1;j<paths.length;j++)
    if(contains(paths[i],paths[j])||contains(paths[j],paths[i])||
      ids[i].includes(ids[j][0])||ids[j].includes(ids[i][0]))throw fail('managed_selector_roots');
  const unescape=s=>s.replace(/\\([0-7]{3})/gu,(_,oct)=>String.fromCharCode(Number.parseInt(oct,8)));
  if(process.platform!=='linux')throw fail('managed_selector_roots');
  for(const line of fs.readFileSync('/proc/self/mountinfo','utf8').trim().split('\n')){
    const fields=line.split(' ');
    if(fields.length<10||!fields.includes('-'))throw fail('managed_selector_roots');
    const [source,mount]=fields.slice(3,5).map(unescape);
    if(source!=='/'&&mount!=='/'&&paths.some(p=>contains(mount,p)||contains(p,mount)))throw fail('managed_selector_roots');
  }
  return ids;
}
function readPrivate(file,limit=LIMIT){
  const before=st(file);
  if(!before)return null;
  if(!isFile(before)||before.size>BigInt(limit))throw fail('managed_selector_state');
  const equal=x=>isFile(x)&&['dev','ino','size','mtimeNs','ctimeNs'].every(k=>x[k]===before[k]);
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    if(!equal(fs.fstatSync(fd,{bigint:true})))throw fail('managed_selector_state');
    const bytes=fs.readFileSync(fd);
    if(BigInt(bytes.length)!==before.size||!equal(fs.fstatSync(fd,{bigint:true}))||!equal(st(file)))
      throw fail('managed_selector_state');
    return bytes;
  }finally{fs.closeSync(fd);}
}
function context(o) {
  const dirs=roots(o),key=readPrivate(path.join(o.selectorKeyRoot,'state.key'),32);
  if(key?.length!==32)throw fail('managed_selector_roots');
  return {key,scope:sum(JSON.stringify([dirs[0][0],dirs[2][0],dirs[5][0]])),
    stable:()=>{if(!same(dirs,roots(o)))throw fail('managed_selector_roots');}};
}
const serialize=(c,type,value)=>JSON.stringify({v:1,scope:c.scope,type,value});
const mac=(c,body)=>createHmac('sha256',c.key).update('dalan-isolated-generation-selector-v1\0').update(body).digest('hex');
function open(c,type,bytes){
  if(!bytes)return null;
  const w=JSON.parse(bytes.toString('utf8'));
  if(Object.keys(w).length!==2||typeof w.body!=='string'||!DIGEST.test(w.mac??'')||
    !timingSafeEqual(Buffer.from(mac(c,w.body),'hex'),Buffer.from(w.mac,'hex')))throw fail('managed_selector_state');
  const decoded=JSON.parse(w.body),value=decoded.value;
  if(!value||w.body!==serialize(c,type,value))throw fail('managed_selector_state');
  return value;
}
const file=(o,name)=>path.join(o.controlRoot,stateNames[name]);
function exact(c,kind,object){
  const body=serialize(c,kind,object);
  return Buffer.from(JSON.stringify({body,mac:mac(c,body)})+'\n');
}
function syncDir(root) {
  const fd=fs.openSync(root,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_DIRECTORY);
  try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function write(o,c,name,value,before){
  const bytes=exact(c,name,value),dest=file(o,name),temp=path.join(o.controlRoot,'.selector-'+randomUUID()+'.tmp');
  let fd,ownedTemp=false,renameAttempted=false;
  try{
    fd=fs.openSync(temp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
    ownedTemp=true;fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    c.stable();assertHeldUpdateLock(o.home,o.lock);
    if(st(file(o,'commit')))throw fail('managed_selector_committed');
    const found=readPrivate(dest);
    if(before===null?found!==null:!found?.equals(before))throw fail('managed_selector_state');
    renameAttempted=true;
    // The two writer locks serialize first publication as well as replacement.
    // A two-name hard-link window could leave a valid target unreadable after SIGKILL.
    fs.renameSync(temp,dest);
    ownedTemp=false;
    syncDir(o.controlRoot);
    c.stable();
    if(st(file(o,'commit')))throw fail('managed_selector_committed');
    if(!readPrivate(dest)?.equals(bytes)||!same(open(c,name,bytes),value))throw fail('managed_selector_publication');
    return bytes;
  }catch(e){throw renameAttempted&&e?.code!=='managed_selector_committed'?fail('managed_selector_publication'):e;}
  finally{if(fd!==undefined)fs.closeSync(fd);if(ownedTemp)fs.rmSync(temp,{force:true});}
}
function readState(o,c){
  const read=()=>Object.fromEntries(Object.keys(stateNames).map(k=>[k,readPrivate(file(o,k))]));
  const first=read(),decoded=Object.fromEntries(Object.entries(first).map(([k,v])=>[k,open(c,k,v)]));
  c.stable();const after=read();
  for(const k of Object.keys(first))if(first[k]===null?after[k]!==null:!after[k]?.equals(first[k]))throw fail('managed_selector_state');
  return {bytes:first,...decoded};
}
const validGen=g=>g&&Object.keys(g).length===4&&ID.test(g.id??'')&&DIGEST.test(g.root??'')&&
  DIGEST.test(g.contents??'')&&Number.isSafeInteger(g.schema)&&g.schema>=90&&g.schema<=SUPPORTED_SCHEMA_VERSION;
const validSelector=s=>s&&Object.keys(s).length===3&&ID.test(s.transaction??'')&&activeStages.has(s.slot)&&validGen(s.generation);
const genOf=obs=>({id:obs.restoreId,root:obs.root,contents:obs.contents,schema:obs.storeSchema});
function matchesGeneration(o,g){
  if(!validGen(g))return false;
  return same(genOf(observeIsolatedSelectorGeneration(o,g.id)),g);
}
const pointer=(transaction,slot,generation)=>({transaction,slot,generation});
function unchanged(o,c,v){
  const latest=readState(o,c);
  for(const k of Object.keys(v.bytes)){
    const from=v.bytes[k],to=latest.bytes[k];
    if(from===null?to!==null:!to?.equals(from))throw fail('managed_selector_state');
  }
}
function validJournal(j){
  if(!j||!ID.test(j.transaction??'')||!stages.has(j.phase)||!Number.isSafeInteger(j.sequence)||!validGen(j.old))return false;
  if(j.phase==='initialized')return j.sequence===1&&j.proof===null&&j.rollback===null;
  return j.sequence>=2&&validGen(j.rollback)&&j.rollback.id!==j.old.id&&j.rollback.root!==j.old.root&&
    j.rollback.schema===j.old.schema&&j.rollback.contents===j.old.contents&&
    j.proof?.receiptId===j.transaction&&DIGEST.test(j.proof.digest??'')&&DIGEST.test(j.proof.candidate??'')&&
    DIGEST.test(j.proof.witnessHead??'')&&Number.isSafeInteger(j.proof.captureOrdinal)&&j.proof.captureOrdinal>0&&
    Number.isSafeInteger(j.proof.fenceEpoch)&&j.proof.fenceEpoch>0;
}

// No selected state, authority or lock is mutated; SQLite only opens an
// expendable inspection copy. These are fenced dispositions, never admission.
export function inspectIsolatedManagedStartup(o) {
  let c;
  const result=disposition=>({disposition,serviceAdmission:false});
  try{
    c=context(o);
    const v=readState(o,c),{journal:j,selector:s,commit}=v;
    if(!validJournal(j))return result('blocked');
    const classify=disposition=>{unchanged(o,c,v);return result(disposition);};
    if(commit!==null){
      // The receipt candidate is a package digest, not an image digest.
      // The authenticated marker binds the exact observed image to that
      // package and the current receipt/witness: do not conflate the hashes.
      const g=commit.generation;
      try{
        const exact=Object.keys(commit).length===5&&j.phase==='candidate-selected'&&
          commit.transaction===j.transaction&&commit.receiptDigest===j.proof.digest&&
          commit.witnessHead===j.proof.witnessHead&&commit.candidatePackage===j.proof.candidate&&
          validGen(g)&&g.schema===SUPPORTED_SCHEMA_VERSION&&
          same(s,pointer(j.transaction,'candidate',g))&&
          ![j.old.id,j.rollback.id].includes(g.id)&&![j.old.root,j.rollback.root].includes(g.root)&&
          commit.candidatePackage===managedSchemaCandidateIdentity()&&matchesGeneration(o,g);
        return classify(exact?'recover-forward-only':'blocked-commit-present');
      }catch{return result('blocked-commit-present');}
    }
    const old=same(s,pointer(j.transaction,'old',j.old));
    const rollback=j.rollback&&same(s,pointer(j.transaction,'rollback',j.rollback));
    if(j.phase==='initialized'&&(old||s===null)&&matchesGeneration(o,j.old))
      return classify(old?'old-retained-fenced':'resume-isolated-initialize');
    if(!validSelector(s)||s.transaction!==j.transaction||
       !['prepared','rolling-back','rolled-back'].includes(j.phase)||
       !matchesGeneration(o,j.old)||!matchesGeneration(o,j.rollback))return result('blocked');
    if(j.phase==='prepared'&&old)return classify('precommit-old-retained-fenced');
    if(j.phase==='rolling-back'&&(old||rollback))return classify('resume-isolated-rollback');
    if(j.phase==='rolled-back'&&rollback)return classify('old-restore-selected-fenced');
    return result('blocked');
  }catch{return result('blocked');}
  finally{c?.key.fill(0);}
}
function withOwner(o,fn){
  let c,release;
  try{
    assertHeldUpdateLock(o.home,o.lock);c=context(o);
    release=acquirePrivateLock(path.join(o.controlRoot,'selector-writer.sqlite'),'another selector writer is active');
    return fn(c);
  }catch(e){throw guarded(e);}
  finally{try{release?.();}finally{c?.key.fill(0);}}
}
export function initializeIsolatedManagedSelector(o,{oldRestoreId}) {
  return withOwner(o,c=>{
    const current=readState(o,c);
    if(current.commit)throw fail('managed_selector_committed');
    let j=current.journal;
    if(j){
      if(!validJournal(j)||j.phase!=='initialized'||j.old.id!==oldRestoreId||
         !matchesGeneration(o,j.old))throw fail('managed_selector_state');
      const expected=pointer(j.transaction,'old',j.old);
      if(current.selector!==null&&!same(current.selector,expected))throw fail('managed_selector_state');
      syncDir(o.controlRoot);
      unchanged(o,c,current);
    }else{
      if(current.selector!==null)throw fail('managed_selector_state');
      const old=observeManagedRecoveryGeneration(o,oldRestoreId),gen=genOf(old);
      j={transaction:old.bundleId,phase:'initialized',sequence:1,old:gen,rollback:null,proof:null};
      write(o,c,'journal',j,null);
    }
    const expected=pointer(j.transaction,'old',j.old);
    if(current.selector===null)write(o,c,'selector',expected,null);
    const confirmed=readState(o,c);
    if(confirmed.commit)throw fail('managed_selector_committed');
    if(!same(confirmed.journal,j)||!same(confirmed.selector,expected)||!matchesGeneration(o,j.old))
      throw fail('managed_selector_publication');
    unchanged(o,c,confirmed);
    return {transaction:j.transaction,serviceAdmission:false};
  });
}
function spentEvidence(o,x){
  try{return inspectIsolatedSpentRecoveryReceipt(o,x);}
  catch{throw fail('managed_selector_receipt');}
}
export function prepareIsolatedManagedSelector(o,receiptRef) {
  return withOwner(o,c=>{
    const v=readState(o,c),prior=v.journal;
    if(v.commit)throw fail('managed_selector_committed');
    if(!validJournal(prior)||!['initialized','prepared'].includes(prior.phase)||!same(v.selector,pointer(prior.transaction,'old',prior.old)))
      throw fail('managed_selector_state');
    const spent=spentEvidence(o,receiptRef);
    const old=genOf(observeManagedRecoveryGeneration(o,spent.old)),restored=genOf(observeManagedRecoveryGeneration(o,spent.rollback));
    if(spent.receiptId!==prior.transaction||!same(old,prior.old)||old.id===restored.id||old.root===restored.root||
       old.schema!==restored.schema||old.contents!==restored.contents)throw fail('managed_selector_receipt');
    const proof={receiptId:spent.receiptId,digest:spent.digest,candidate:spent.binding.candidate,witnessHead:spent.witnessHead,
      captureOrdinal:spent.captureOrdinal,fenceEpoch:spent.fenceEpoch};
    const prepared=prior.phase==='prepared'?prior:{...prior,phase:'prepared',sequence:prior.sequence+1,rollback:restored,proof};
    if(prior.phase==='prepared'){
      if(!same(prior.rollback,restored)||!same(prior.proof,proof))throw fail('managed_selector_receipt');
      syncDir(o.controlRoot);unchanged(o,c,v);
    }else write(o,c,'journal',prepared,v.bytes.journal);
    const confirmed=readState(o,c);
    if(confirmed.commit)throw fail('managed_selector_committed');
    if(!same(confirmed.journal,prepared)||!same(confirmed.selector,v.selector))throw fail('managed_selector_publication');
    if(!same(spentEvidence(o,receiptRef),spent))throw fail('managed_selector_receipt');
    unchanged(o,c,confirmed);
    return {transaction:prior.transaction,candidate:proof.candidate,serviceAdmission:false};
  });
}

// Select a verified out-of-place OLD restore inside the isolated allocation.
// This does not perform production rollback or clear an admission fence.
export function selectIsolatedOldRecovery(o,receiptRef) {
  return withOwner(o,c=>{
    let v=readState(o,c),j=v.journal;
    if(v.commit)throw fail('managed_selector_committed');
    if(!validJournal(j)||!['prepared','rolling-back','rolled-back'].includes(j.phase))throw fail('managed_selector_state');
    const old=pointer(j.transaction,'old',j.old),restored=pointer(j.transaction,'rollback',j.rollback);
    if(!validSelector(v.selector)||!(same(v.selector,old)||same(v.selector,restored)))throw fail('managed_selector_state');
    const spend=spentEvidence(o,receiptRef);
    if(spend.receiptId!==j.transaction||spend.digest!==j.proof.digest||spend.witnessHead!==j.proof.witnessHead||
       !matchesGeneration(o,j.old)||!same(j.rollback,genOf(observeManagedRecoveryGeneration(o,spend.rollback))))throw fail('managed_selector_receipt');
    if(j.phase==='rolled-back'){
      if(!same(v.selector,restored))throw fail('managed_selector_state');
      return {transaction:j.transaction,selected:j.rollback.id,serviceAdmission:false};
    }
    if(j.phase==='prepared'){
      if(!same(v.selector,old))throw fail('managed_selector_state');
      j={...j,phase:'rolling-back',sequence:j.sequence+1};
      write(o,c,'journal',j,v.bytes.journal);
      v=readState(o,c);
    }
    if(v.commit)throw fail('managed_selector_committed');
    if(!(same(v.selector,old)||same(v.selector,restored)))throw fail('managed_selector_state');
    if(!same(spentEvidence(o,receiptRef),spend))throw fail('managed_selector_receipt');
    if(same(v.selector,old))write(o,c,'selector',restored,v.bytes.selector);
    const confirmed=readState(o,c);
    if(confirmed.commit)throw fail('managed_selector_committed');
    if(!same(confirmed.journal,j)||!same(confirmed.selector,restored)||!matchesGeneration(o,j.rollback))
      throw fail('managed_selector_publication');
    if(!same(spentEvidence(o,receiptRef),spend)||
       !same(j.rollback,genOf(observeManagedRecoveryGeneration(o,spend.rollback))))throw fail('managed_selector_receipt');
    write(o,c,'journal',{...j,phase:'rolled-back',sequence:j.sequence+1},confirmed.bytes.journal);
    if(!same(spentEvidence(o,receiptRef),spend))throw fail('managed_selector_receipt');
    return {transaction:j.transaction,selected:j.rollback.id,serviceAdmission:false};
  });
}
