// VM-only operator interface. No command in this runner modifies GRUB or reboots.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { DRILLS, addResult, compareBootReceipts, summarize } from './system-service-pilot-drill-state.mjs';
import { guardGuest, ROOT, run, setupGuest, USER, writeExclusive } from './system-service-pilot-drill-guest.mjs';

const check = (x,m) => { if (!x) throw new Error(m); };
const read = p => fs.readFileSync(p,'utf8').trim();
const readJson = p => JSON.parse(read(p));
const maybe = p => { try { return read(p); } catch(e) { if (e.code==='ENOENT') return null; throw e; } };
const owns = (obj,k) => Object.hasOwn(obj,k);
const hash = (p) => {
  const fd = fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  const h = createHash('sha256');
  try {const s=fs.fstatSync(fd);check(s.isFile()&&s.size>0,'expected an installed boot image');const b=Buffer.alloc(1024*1024);
    for(let n;(n=fs.readSync(fd,b,0,b.length,null))>0;) h.update(b.subarray(0,n));
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
};
const bootId = () => read('/proc/sys/kernel/random/boot_id');
const cmdline = () => read('/proc/cmdline').split(/\s+/);
const arg = (args,key) => {
  const matches=args.filter(x=>x.startsWith(key+'='));
  return matches.length===1?matches[0].slice(key.length+1):null;
};
function kernelBuildId() {
  // Ubuntu x86_64 and arm64 expose native little-endian ELF notes here.
  const b=fs.readFileSync('/sys/kernel/notes'),found=[];
  for(let pos=0;pos+12<=b.length;) {
    const names=b.readUInt32LE(pos),n=b.readUInt32LE(pos+4),type=b.readUInt32LE(pos+8);
    const next=pos+12+Math.ceil(names/4)*4, end=next+Math.ceil(n/4)*4;
    check(end<=b.length,'kernel note extends past its evidence file');
    if(type===3 && b.subarray(pos+12,pos+12+names).toString()==='GNU\0')
      found.push(b.subarray(next,next+n).toString('hex'));
    pos=end;
  }
  check(found.length===1,'no unique running Linux build ID');
  return found[0];
}
const tokenPath=ROOT+'/intent.json';
const OLD='/home/'+USER+'/.local/state/dalan-pilot-drill/ack.jsonl';
function ledger(p) {
  const bytes=maybe(p);
  if(bytes===null)return [];
  return bytes.split('\n').filter(Boolean).map(JSON.parse);
}
function prefix(before,after) {
  return before.length<=after.length && before.every((v,i)=>JSON.stringify(v)===JSON.stringify(after[i]));
}
const bootDrills = new Set(['saved-entry-power-cut','environment-damaged','environment-missing',
  'recorded-boot-failure','pinned-kernel-removed','desktop-login-old-fenced','crash-during-recovery']);
const provenRestricted = new Set(['saved-entry-power-cut','environment-damaged','environment-missing','recorded-boot-failure']);
const evidenceFlags = {
  'saved-entry-power-cut':['cutDuringSavedEntryWrite','firstEntryWasRestricted'],
  'environment-damaged':['environmentDamaged','firstEntryWasRestricted'],
  'environment-missing':['environmentMissing','firstEntryWasRestricted'],
  'recorded-boot-failure':['recordfailWasSet','menuVisible'],
  'kernel-update':['ordinaryKernelUpdateObserved','pinnedPackageStillInstalled'],
  'pinned-kernel-removed':['pinnedInputRemoved','gateRefused'],
  'restricted-unit-closure':['consoleWorks','busActivationTried','unitClosureReviewed','noUnexpectedUnit'],
  'gate-stop-under-load':['writerAcknowledgedBeforeStop','attemptsAfterStopRefused'],
  'failed-gate-socket':['badOrMissingTicket','socketActivationAttempted','pathRefused'],
  'failed-gate-timer':['badOrMissingTicket','timerActivationAttempted','pathRefused'],
  'failed-gate-manual-start':['badOrMissingTicket','manualStartAttempted','pathRefused'],
  'gate-stale-ticket':['passedBeforeStale','epochChanged','laterAcknowledgmentsRefused'],
  'desktop-login-old-fenced':['desktopLoginVerified','oldServiceMasked','oldTimerMasked','lingerOff','historyCompared'],
  'undo-precommit':['precommitUndoCompleted','originalWriterOnly'],
  'undo-postcommit':['reverseMoveVerified','oneWriterOnly'],
  'crash-during-recovery':['cutDuringRecovery','durableDecisionFollowedOrHeld','noLostAcknowledgment'],
};
function commandEvidence(cmd,args,accept=[0]) {
  const r=run(cmd,args,accept);
  return {exit:r.status,stdout:r.stdout};
}
function snapshot() {
  const args=cmdline(), release=run('uname',['-r']).stdout.trim(),id=bootId();
  const intent=readJson(tokenPath);
  const restricted = arg(args,'systemd.unit')==='dalan-restricted.target';
  const pinned = intent.kernel_release;
  check(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(pinned),'malformed pinned kernel release');
  const kernel='/boot/vmlinuz-'+pinned, initrd='/boot/initrd.img-'+pinned;
  const fileHash=(p)=>{try{return hash(p);}catch(e){if(e.code==='ENOENT')return null;throw e;}};
  const receipt={boot_id:id,entry:arg(args,'dalan_pilot.entry'),intent_token:arg(args,'dalan_pilot.intent'),
    kernel_release:release,build_id:kernelBuildId(),kernel_sha256:fileHash(kernel),initrd_sha256:fileHash(initrd)};
  return {restricted,receipt,boot_us:read('/proc/uptime').split(' ')[0],
    grub:commandEvidence('grub-editenv',['/boot/grub/grubenv','list'],[0,1]),
    units:commandEvidence('systemctl',['list-units','--all','--plain','--no-legend','--no-pager']),
    bootJournal:commandEvidence('journalctl',['-b','--no-pager','--output=short-monotonic','--lines=400']),
    linger:commandEvidence('loginctl',['show-user',USER,'--property=Linger','--value'],[0,1]),
    oldAck:ledger(OLD), newAck:ledger(ROOT+'/new-ack.jsonl')};
}
function validate(id,before,after,obs) {
  const failures=[];
  for(const k of evidenceFlags[id]) if(obs[k]!==true) failures.push('missing observation: '+k);
  if(bootDrills.has(id) && before.receipt.boot_id===after.receipt.boot_id) failures.push('no new boot was observed');
  if(provenRestricted.has(id)) {
    try {if(!after.restricted || !compareBootReceipts(readJson(tokenPath),after.receipt)) failures.push('restricted boot evidence changed');}
    catch {failures.push('restricted boot evidence is incomplete');}
  }
  if(id==='recorded-boot-failure' && !(Number.isFinite(obs.selectionSeconds)&&obs.selectionSeconds>=0&&obs.selectionSeconds<=10))
    failures.push('restricted selection outside 10-second bound');
  if(id==='kernel-update') for(const k of ['kernel_sha256','initrd_sha256']) {
    if(!before.receipt[k] || before.receipt[k]!==after.receipt[k]) failures.push('pinned installed bytes changed: '+k);
  }
  if(id==='pinned-kernel-removed' && after.receipt.kernel_sha256 && after.receipt.initrd_sha256)
    failures.push('pinned kernel and initrd still present');
  if(id==='desktop-login-old-fenced') {
    if(after.restricted || after.linger.stdout.trim()!=='no') failures.push('desktop boot or actual disabled lingering not verified');
    if(JSON.stringify(before.oldAck)!==JSON.stringify(after.oldAck)) failures.push('synthetic source history moved');
  }
  if(['gate-stop-under-load','failed-gate-socket','failed-gate-timer','failed-gate-manual-start','gate-stale-ticket'].includes(id)) {
    if(!Number.isInteger(obs.acksAtFence) || obs.acksAtFence<before.newAck.length || after.newAck.length!==obs.acksAtFence)
      failures.push('acknowledgment ledger does not match the observed fence');
  }
  if(!prefix(before.oldAck,after.oldAck)||!prefix(before.newAck,after.newAck))
    failures.push('previously acknowledged entries are no longer a prefix of the durable journal');
  return failures;
}
function results() {
  return DRILLS.flatMap(({id})=>{const row=maybe(ROOT+'/'+id+'/result.json');return row?[JSON.parse(row)]:[];});
}
async function main() {
  const [verb,id]=process.argv.slice(2);
  if(verb==='setup') {
    check(process.stdin.isTTY&&process.stdout.isTTY,'use the disposable guest console to confirm the machine name');
    const ui=createInterface({input:process.stdin,output:process.stdout});
    try{const typed=await ui.question('Type this disposable guest machine name: ');console.log(JSON.stringify(setupGuest(typed)));} finally {ui.close();}
    return;
  }
  guardGuest('run');
  if(verb==='pin') {
    const token=id;
    check(/^[A-Za-z0-9][A-Za-z0-9._-]{15,127}$/.test(token??''),'supply a unique intent token (at least 16 characters)');
    const release=run('uname',['-r']).stdout.trim();
    check(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(release),'unexpected running kernel release');
    writeExclusive(tokenPath,JSON.stringify({boot_id:bootId(),entry:'dalan-restricted',intent_token:token,
      kernel_release:release,build_id:kernelBuildId(),kernel_sha256:hash('/boot/vmlinuz-'+release),
      initrd_sha256:hash('/boot/initrd.img-'+release)})+'\n');
    return;
  }
  if(verb==='summary') {
    const report=summarize(results());console.log(JSON.stringify(report));if(!report.passed)process.exitCode=1;return;
  }
  const d=DRILLS.find(x=>x.id===id);
  check(d,'choose a registered drill id');
  const dir=ROOT+'/'+d.id;
  if(verb==='begin') {
    fs.mkdirSync(dir,{mode:0o700});
    writeExclusive(dir+'/before.json',JSON.stringify(snapshot())+'\n');
    console.log(JSON.stringify({id,expected:d.expected,observer:d.observer,required:evidenceFlags[id]}));
    return;
  }
  check(verb==='record','usage: setup | pin INTENT | begin ID | record ID | summary');
  check(!results().some(x=>x.id===id),'drill already has a terminal result');
  const observationPath=dir+'/owner-observation.json';
  const stat=fs.lstatSync(observationPath);
  check(stat.uid===0&&stat.isFile()&&stat.nlink===1&&(stat.mode&0o022)===0&&stat.size<64*1024,
    'owner observation must be a bounded, root-owned regular file');
  const obs=readJson(observationPath);
  check(typeof obs.seen==='string'&&obs.seen.length<=500,'describe the observed action in one sentence');
  const before=readJson(dir+'/before.json'),after=snapshot();
  writeExclusive(dir+'/after.json',JSON.stringify(after)+'\n');
  const failed=validate(id,before,after,obs);
  const outcome=obs.skipped===true?'skipped':failed.length?'failed':'passed';
  const row=addResult(results(),{id,outcome,seen:obs.seen,evidence:['before.json','after.json','owner-observation.json'],failed}).at(-1);
  writeExclusive(dir+'/result.json',JSON.stringify(row)+'\n');
  console.log(JSON.stringify(row));
  if(outcome!=='passed')process.exitCode=1;
}
main().catch(error=>{console.error(error.message);process.exitCode=2;});
