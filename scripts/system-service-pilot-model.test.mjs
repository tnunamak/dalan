// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Exact bounded safety model for an enrolled schema-90 move and its inverse.
// "Cold" is an assumed qualified boot-time OS exclusion, not evidence from a PID census.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const LEGACY='legacy', MANAGED='managed';
const first={base:1,wal:0,receipts:1,links:1};
const empty={base:0,wal:0,receipts:0,links:0};
const begin={phase:'idle',selected:LEGACY,epoch:0,route:LEGACY,oldOpen:true,socketOpen:false,
  intent:null,cut:false,quiesced:false,oldFd:false,boot:0,admitted:LEGACY,
  legacy: first, managed:empty, escrow:null, stage:null, stageProof:false, seenAck:1,
  lastFenceSource:null, canonicalDenied:false, selectedProof:true, foreignAccepted:false,
  restoredOld:false, changedDuringHold:false, abortImage:null, abortExpected:null, schema:90,
  remoteLegacyWriter:false, backupTouched:false, pathOwner:LEGACY, bootAuthorityFloor:0,
  undoProbe:false, hookEpoch:0, retiredWakeAccepted:false, privateBridge:false, privateDetected:false, privateJobs:0};
const copy = image => ({...image});
const fullJobs = image => image.base|image.wal;
const active = s => s[s.selected];
const target = s => s.intent === 'enroll' ? MANAGED : LEGACY;
const same = (a,b)=>a!==null&&b!==null&&fullJobs(a)===fullJobs(b)&&a.receipts===b.receipts&&a.links===b.links;
const valid = i => i!==null&&fullJobs(i)===i.receipts&&i.receipts===i.links;
const writerHold = s => s.admitted===null;
// A recreated owner path can open a private Store, not the retired enrolled Store.
const legacyCanOpen = s => s.pathOwner===LEGACY && !s.privateBridge && !s.cut && !writerHold(s);
const phases=['idle','intent','drained','cold','captured','staged','verified','retired','undo-proved','committed','admitted',
  'abort-staged','abort-restored','abort-verified','aborted'];
const routeKinds=['old-window','old-helper','timer','wake-hook','restore-history','backup-history','other-home'];
const supported = ['crash','reboot'];

function edges(s, mutation='') {
  const out=[];
  const add=(name,delta={})=>out.push([name,{...s,...delta}]);
  const go=(phase,delta={})=>add(phase,{phase,...delta});
  const idleOrSettled=s.intent===null && ['idle','admitted','aborted'].includes(s.phase);
  const enrollmentBeforeCold=s.intent==='enroll'&&['intent','drained'].includes(s.phase);
  const selectedRecord=s.lastFenceSource!==null;
  if(!s.cut)for(const kind of supported) {
    add(kind+' at '+s.phase,{cut:true,admitted:null,oldOpen:false,socketOpen:false,oldFd:false,
      quiesced:s.quiesced && selectedRecord,selectedProof:s.selectedProof&&s.phase==='committed'});
  }
  if(s.cut) {
    // Before cold there was no copied/relabelled authority. Resume a held intent only after a new barrier.
    // Cuts after durable authority selection can only resume the selected tuple.
    if(s.phase==='committed')add('recover committed forward',{cut:false,selectedProof:true});
    else if(idleOrSettled)add('recover settled selection',{cut:false,selectedProof:true,
      admitted:s.selected,oldOpen:s.selected===LEGACY,socketOpen:s.selected===MANAGED});
    else if(s.lastFenceSource!==null)add('recover qualified boot with no writers',{cut:false,quiesced:true,oldFd:false});
    else add('recover intent without migration',{cut:false,quiesced:false,oldFd:false});
    if(mutation==='rewind-after-commit'&&s.phase==='committed')
      add('bad reboot fallback to retained old',{cut:false,selected:LEGACY,route:LEGACY,admitted:LEGACY,oldOpen:true,canonicalDenied:false});
    return out;
  }
  if(s.admitted!==null) {
    const bit=s.admitted===LEGACY?(s.epoch===0?2:8):4;
    const image=active(s);
    if(!(s.seenAck&bit))add('acknowledged job '+bit,{[s.admitted]:{...image,wal:image.wal|bit,receipts:image.receipts|bit,links:image.links|bit},
      seenAck:s.seenAck|bit});
    if(s.seenAck&bit)add('replay acknowledged job '+bit);
    if(legacyCanOpen(s)&&!s.oldFd)add('legacy opens write-capable handle',{oldFd:true});
    if(s.epoch>0&&s.hookEpoch===s.epoch)
      add('previous ingress epoch reaches the current endpoint',{retiredWakeAccepted:mutation==='stale-webhook'});
    if(s.selected===MANAGED&&s.admitted===MANAGED&&!s.privateBridge)
      add('legacy parent replaced: detect empty private bridge',{pathOwner:LEGACY,privateBridge:true,
        privateDetected:mutation!=='missed-private-status',privateJobs:0});
    if(s.privateBridge&&s.admitted===MANAGED&&mutation==='replaceable-legacy-parent')
      add('bad enrolled fallback to the recreated path',{route:'foreign',foreignAccepted:true});
  }
  for(const kind of routeKinds) {
    // All legacy route attempts are explicit. Before old cutoff, ordinary sanctioned mutations still land in the old
    // authoritative image through the writer, not an earlier copy. After cutoff, a private alternative root is not a route.
    if(mutation==='backup-before-fence'&&writerHold(s)&&kind==='backup-history')
      add(kind+' wrongly touches live files',{backupTouched:true});
    else if(mutation==='alternate-client-route'&&s.selected===MANAGED&&kind==='other-home')
      add(kind+' wrong client fallback',{route:'foreign',foreignAccepted:true});
    else if(mutation==='remote-legacy-authority'&&s.selected===MANAGED&&kind==='wake-hook')
      add(kind+' wrong remote durable writer',{remoteLegacyWriter:true});
    else if(mutation==='live-fd-write'&&s.oldFd&&s.lastFenceSource!==null&&kind==='old-window')
      add(kind+' mutates through surviving handle',{changedDuringHold:true});
    else add(kind+' '+(s.admitted===LEGACY ? 'legacy authority' : 'refused as enrolled writer'));
  }
  if(idleOrSettled&&s.admitted===LEGACY&&s.epoch===0)
    go('intent',{intent:'enroll',stage:null,stageProof:false,escrow:null,lastFenceSource:null,abortImage:null});
  if(idleOrSettled&&s.admitted===MANAGED&&s.epoch===1) {
    if(s.schema===90)go('intent',{intent:'undo',stage:null,stageProof:false,escrow:null,lastFenceSource:null,abortImage:null});
    else add('undo refuses a newer schema');
    if(s.schema===90)add('modeled later schema accepted',{schema:92});
  }
  if(s.intent===null)return out;
  if(s.phase==='intent')
    go('drained',{admitted:null,oldOpen:false,socketOpen:false,quiesced:true});
  if(s.phase==='drained') {
    // Cold boot means no inherited open file description; unlike chmod+rename it kills the last old FD.
    go('cold',{admitted:null,oldOpen:false,socketOpen:false,oldFd:mutation==='live-fd-write'&&s.oldFd,
      quiesced:true,boot:s.epoch+1,lastFenceSource:copy(active(s))});
  }
  if(s.phase==='cold')go('captured',{escrow:copy(active(s))});
  if(s.phase==='captured') {
    const src=mutation==='undo-stale-copy'&&s.intent==='undo'?first:s.escrow;
    const staged=copy(src);
    staged.base=mutation==='drop-wal'?staged.base:fullJobs(src);
    staged.wal=0;
    if(mutation==='drop-receipt')staged.receipts=0;
    if(mutation==='drop-artifact')staged.links=0;
    go('staged',{stage:staged});
  }
  if(s.phase==='staged') {
    if(valid(s.stage)&&same(s.stage,s.lastFenceSource))go('verified',{stageProof:true});
    else add('scope excludes a bad image', {});
    if(['drop-wal','drop-receipt','drop-artifact','undo-stale-copy'].includes(mutation))
      add('bad publication skips full verification',{phase:'verified',stageProof:true});
  }
  if(s.phase==='verified')go('retired',{canonicalDenied:true,pathOwner:'root',privateBridge:false,privateDetected:false,privateJobs:0});
  // Undo validates the exact staged old-release binding under the restricted boot, not by opening the public route.
  if(s.phase==='retired'&&s.intent==='undo'&&s.stageProof)go('undo-proved',{undoProbe:true});
  if((s.phase==='retired'&&s.intent==='enroll'||s.phase==='undo-proved'&&s.undoProbe)&&s.stageProof) {
    const dest=target(s);
    go('committed',{selected:dest,route:dest,[dest]:copy(s.stage),epoch:s.epoch+1,selectedProof:true,
      bootAuthorityFloor:s.epoch+1,hookEpoch:s.epoch+1});
    if(mutation==='admit-before-commit')
      add('wrong open before root selection',{admitted:dest,oldOpen:dest===LEGACY,socketOpen:dest===MANAGED});
  }
  if(s.phase==='committed'&&s.selectedProof&&s.epoch===s.bootAuthorityFloor&&s.epoch===s.hookEpoch)
    go('admitted',{intent:null,admitted:s.selected,pathOwner:s.selected===LEGACY?LEGACY:'root',
      oldOpen:s.selected===LEGACY,socketOpen:s.selected===MANAGED,canonicalDenied:s.selected===MANAGED});
  if(['cold','captured','staged','verified','retired','undo-proved'].includes(s.phase)) {
    go('abort-staged',{abortImage:copy(mutation==='abort-stale'?first:active(s)),abortExpected:copy(active(s)),
      pathOwner:'root',admitted:null});
  }
  if(s.phase==='abort-staged')go('abort-restored',{[s.selected]:copy(s.abortImage)});
  if(s.phase==='abort-restored'&&valid(active(s))&&same(active(s),s.abortExpected))go('abort-verified',{selectedProof:true});
  if(s.phase==='abort-verified')go('aborted',{intent:null,admitted:s.selected,pathOwner:s.selected===LEGACY?LEGACY:'root',
    oldOpen:s.selected===LEGACY,socketOpen:s.selected===MANAGED,canonicalDenied:s.selected===MANAGED,
    restoredOld:s.intent==='enroll',stage:null,stageProof:false,lastFenceSource:null,undoProbe:false});
  return out;
}
function violation(s) {
  if (s.oldOpen && s.socketOpen)return 'two writers';
  if (s.selected===MANAGED&&legacyCanOpen(s))return 'retired enrolled Store still permits a legacy writer';
  if (s.privateBridge&&(!s.privateDetected||s.privateJobs!==0||s.selected!==MANAGED||s.route!==MANAGED))
    return 'recreated owner Store is not detected, empty and unreachable';
  if (s.retiredWakeAccepted)return 'retired ingress credential accepted';
  if (s.epoch!==s.bootAuthorityFloor)return 'authority rolled behind the independent witness';
  if (s.admitted===LEGACY&&s.epoch===2&&!s.undoProbe)return 'legacy authority without undo probe';
  if (s.admitted!==null && s.admitted!==s.selected)return 'writer before durable selection';
  if (s.selected!==s.route||s.foreignAccepted)return 'foreign route';
  if (s.remoteLegacyWriter)return 'remote legacy writer';
  if (s.backupTouched||s.changedDuringHold)return 'write during hold';
  if (selectedAfterCold(s)&&s.oldFd)return 'surviving descriptor after cold boot';
  if (!valid(active(s))||(fullJobs(active(s))&s.seenAck)!==s.seenAck)return 'lost acknowledged job, receipt or referenced artifact';
  if (s.phase==='committed' && !same(s.stage,s.lastFenceSource))return 'unverified committed image';
  if (s.phase==='committed' && s.admitted!==null)return 'candidate opened before safe publication';
  if (s.abortImage!==null && !same(s.abortImage,s.abortExpected))return 'abort did not preserve source';
  if (s.phase.startsWith('abort-') && s.admitted!==null)return 'writer during physical restore';
  return undefined;
}
const selectedAfterCold=s=>s.intent!==null&&s.lastFenceSource!==null&&s.phase!=='admitted';
function explore(mutation='') {
  const seen=new Set(), states=[{s:begin,trace:[]}], cuts=new Set(), tried=new Set();
  let transitions=0, forward=false,undo=false,refusedNewer=false,privateDetected=false;
  for(let i=0;i<states.length;i++){
    const {s,trace}=states[i],key=JSON.stringify(s);
    if(seen.has(key))continue;
    seen.add(key);
    const error=violation(s);
    if(error)return { error, trace, states:seen.size };
    forward ||= s.admitted===MANAGED&&s.epoch===1;
    privateDetected ||= s.privateBridge&&s.privateDetected&&s.route===MANAGED&&s.privateJobs===0;
    undo ||= s.admitted===LEGACY&&s.epoch===2&&(s.seenAck&4)!==0;
    for(const [name,next] of edges(s,mutation)){
      transitions++;
      if(name.startsWith('crash at ')||name.startsWith('reboot at ')) {
        const direction=s.intent??(s.epoch===1?'enroll':s.epoch===2?'undo':'initial');
        cuts.add(direction+' '+name);
      }
      for(const route of routeKinds)if(name.startsWith(route+' '))tried.add(route);
      refusedNewer ||= name==='undo refuses a newer schema';
      if(JSON.stringify(next)!==key)states.push({s:next,trace:[...trace,name]});
    }
  }
  return {states:seen.size,transitions,cuts,tried,forward,undo,refusedNewer,privateDetected};
}
test('safe cutovers exhaust crash+reboot boundaries, old routes, both directions and schema-92 undo refusal',()=>{
  const proof=explore();
  assert.equal(proof.error,undefined,JSON.stringify(proof.trace));
  assert.ok(proof.forward&&proof.undo&&proof.refusedNewer&&proof.privateDetected);
  assert.deepEqual([...proof.tried].sort(),[...routeKinds].sort());
  for(const direction of ['enroll','undo'])for(const phase of phases.slice(1,-1))for(const fault of supported) {
    if(direction==='enroll'&&phase==='undo-proved')continue;
    assert.ok(proof.cuts.has(direction+' '+fault+' at '+phase),direction+' '+fault+' '+phase);
  }
  console.log('system-pilot model:', proof.states, 'states,',proof.transitions,'transitions,',proof.cuts.size,'phase crash/reboot cuts');
});
for(const mutant of ['drop-wal','drop-receipt','drop-artifact','undo-stale-copy','rewind-after-commit',
  'alternate-client-route','backup-before-fence','live-fd-write','remote-legacy-authority','admit-before-commit','abort-stale',
  'replaceable-legacy-parent','missed-private-status','stale-webhook']) {
  test('counterexample: '+mutant,()=>{const result=explore(mutant);assert.ok(result.error,mutant);assert.ok(result.trace.length);});
}
// Finite logical model, not a simulation of GRUB, systemd, measured boot or process latency.
// The VM owns evidence for those boundaries. Negative observations are inputs here.
function bootGate(mutant='') {
  const initial={phase:'move',saved:'restricted',boot:'restricted',pin:true,live:false,
    ticket:0,epoch:0,writers:false,privatePath:false,notice:false,badClaim:false};
  const seen=new Set(), queue=[{s:initial,trace:[]}];
  let transitions=0, admitted=false, recovery=false, rejected=false;
  for(let i=0;i<queue.length;i++){
    const {s,trace}=queue[i],key=JSON.stringify(s);
    if(seen.has(key))continue;
    seen.add(key);
    if((s.phase!=='settled'&&s.saved==='normal')||
      (s.writers&&(!s.live||!s.pin||s.ticket!==s.epoch||s.phase!=='settled'))||
      (s.notice&&!s.privatePath)||s.badClaim)return {error:true,trace};
    admitted ||= s.writers;
    recovery ||= s.phase==='recover'&&s.boot==='desktop';
    const add=(name,delta={})=>{
      transitions++;
      const next={...s,...delta};
      if(JSON.stringify(next)!==key)queue.push({s:next,trace:[...trace,name]});
    };
    if(s.phase!=='settled'){
      add('saved entry unavailable on readback',{saved:mutant==='lost-saved-entry'?'normal':'unreadable',live:false,writers:false});
      add('kernel/initrd evidence changed',{pin:false,live:false,writers:false});
      add('desktop only without saving',{boot:'desktop',live:false,writers:false});
      if(s.boot==='desktop'&&s.saved==='restricted')add('return to saved restricted boot',{boot:'restricted'});
      const verified=s.saved==='restricted'&&s.boot==='restricted'&&s.pin;
      if(verified||(mutant==='accept-kernel-change'&&s.saved==='restricted'&&s.boot==='restricted'))
        add('verify and admit',{phase:'settled',saved:'normal',live:true,writers:true,ticket:s.epoch});
      if(s.phase==='move')add('begin recovery',{phase:'recover',live:false,writers:false});
      if(s.phase==='recover'){
        add('power cut during recovery',{boot:'restricted',live:false,writers:mutant==='recovery-crash-reopens'});
      }
    }
    if(s.live){
      add('gate stops',{live:false,writers:mutant==='writers-outlive-gate'});
      if(s.epoch===0)add('replace ticket epoch',{epoch:1,writers:mutant==='stale-ticket',live:mutant==='stale-ticket'});
    }
    const authorized=s.writers&&s.live&&s.pin&&s.ticket===s.epoch&&s.phase==='settled';
    if(!authorized){
      rejected=true;
      add('manual or socket activation rejected');
    }else{
      add('selected enrolled route claims');
    }
    add('status read',{notice:s.privatePath||mutant==='premature-private-notice'});
    if(!s.privatePath&&s.phase==='settled')add('recreate private path',{privatePath:true});
    if(s.privatePath){
      add('old-port private request',{badClaim:mutant==='old-port-accepted'});
      add('retired wake credential',{badClaim:mutant==='retired-wake-accepted'});
    }
  }
  return {states:seen.size,transitions,admitted,recovery,rejected};
}
test('boot and live gate model keeps unavailable evidence fenced',()=>{
  const proof=bootGate();
  assert.equal(proof.error,undefined);
  assert.ok(proof.admitted&&proof.recovery&&proof.rejected);
  console.log('system-pilot gate model:',proof.states,'states,',proof.transitions,'transitions');
});
for(const mutant of ['lost-saved-entry','accept-kernel-change','writers-outlive-gate','stale-ticket',
  'old-port-accepted','retired-wake-accepted','premature-private-notice','recovery-crash-reopens']){
  test('boot and live gate counterexample: '+mutant,()=>{
    const outcome=bootGate(mutant);
    assert.equal(outcome.error,true,mutant);
    assert.ok(outcome.trace.length);
  });
}

const sqlQuote=s=>"'"+s.replaceAll("'","''")+"'";
const put=(db,id,claim,epoch,data)=>{
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(id,claim,epoch,data);
    db.prepare('INSERT INTO acks VALUES (?,?)').run(id,'ack-'+id);
    db.exec('COMMIT');
  } catch(error) { db.exec('ROLLBACK'); throw error; }
};
const verify=(db, ids, dir)=>{
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,90);
  const rows=db.prepare('SELECT j.id, j.claim, j.epoch, j.artifact, a.receipt FROM jobs j JOIN acks a USING(id) ORDER BY j.id').all();
  assert.deepEqual(rows.map(r=>[r.id,r.claim,r.epoch,r.receipt]),ids.map(r=>[r[0],r[1],r[2],'ack-'+r[0]]));
  for(const r of rows)assert.equal(readFileSync(join(dir,r.artifact),'utf8'),'bytes-'+r.id);
};
test('genuine SQLite controls: committed WAL, exact claims + acks + artifacts, reverse from current generation',()=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-system-model-'));
  const oldPath=join(dir,'old.db'), wrongPath=join(dir,'bad-main-only.db'), currentPath=join(dir,'current.db'), undoPath=join(dir,'undo.db');
  const databases=[];
  const oldBlobs=join(dir,'legacy-artifacts'),currentBlobs=join(dir,'service-artifacts'),undoBlobs=join(dir,'undo-artifacts');
  for(const p of [oldBlobs,currentBlobs,undoBlobs])mkdirSync(p,{mode:0o700});
  const open=(p, options={})=>{const db=new DatabaseSync(p,options);databases.push(db);return db;};
  const legacy=open(oldPath);
  try {
    legacy.exec('PRAGMA user_version=90; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=FULL; CREATE TABLE jobs(id TEXT PRIMARY KEY, claim TEXT, epoch INTEGER, artifact TEXT); CREATE TABLE acks(id TEXT PRIMARY KEY, receipt TEXT)');
    put(legacy,'a','claim-a',7,'a.bin'); writeFileSync(join(oldBlobs,'a.bin'),'bytes-a');
    legacy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    put(legacy,'b','claim-b',11,'b.bin'); writeFileSync(join(oldBlobs,'b.bin'),'bytes-b');
    const before=[['a','claim-a',7],['b','claim-b',11]];
    copyFileSync(oldPath,wrongPath);
    const stale=open(wrongPath,{readOnly:true});
    assert.throws(()=>verify(stale,before,oldBlobs),'main file alone must omit the WAL-only committed job');
    // SQLite creates a consistent, independent snapshot; WAL is still authoritative on the old connection.
    legacy.exec('VACUUM INTO '+sqlQuote(currentPath));
    const current=open(currentPath);
    assert.throws(()=>verify(current,before,currentBlobs),'a good SQLite copy alone is not the full application state');
    for(const [id] of before)copyFileSync(join(oldBlobs,id+'.bin'),join(currentBlobs,id+'.bin'));
    verify(current,before,currentBlobs);
    current.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=FULL');
    put(current,'c','claim-c',23,'c.bin'); writeFileSync(join(currentBlobs,'c.bin'),'bytes-c');
    const after=[...before,['c','claim-c',23]];
    assert.throws(()=>verify(legacy,after,oldBlobs),'old escrow is not an undo after a new acknowledgement');
    current.exec('VACUUM INTO '+sqlQuote(undoPath));
    for(const [id] of after)copyFileSync(join(currentBlobs,id+'.bin'),join(undoBlobs,id+'.bin'));
    verify(open(undoPath,{readOnly:true}),after,undoBlobs);
  } finally {
    for(const db of databases.reverse())db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
