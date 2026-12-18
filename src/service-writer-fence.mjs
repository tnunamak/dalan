// Compare fresh supervisor and kernel observations against the exact managed Store writer.
// A stop command's success, a missing listener, and a stale PID alone are not stop evidence.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeAtomic } from './as-files.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { defaultPath } from './paths.mjs';

const unavailable=()=>Object.assign(new Error('The exact old Store writer and supervisor could not be proved stopped. No in-place cutover or restore was authorized.'),{code:'old_writer_unverified'});
const installedFile=home=>defaultPath(home,'.config/dot-bridge','service-install.json');
const recordFile=home=>path.join(home,'.service-writer.json');
const lockFile=home=>path.join(home,'.service-writer-lock.sqlite');
function readRecord(file,max=8192) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW);
  try {
    const st=fs.fstatSync(fd);
    if(!st.isFile()||(st.mode&0o777)!==0o600||st.uid!==process.getuid()||st.size>max)throw unavailable();
    const b=Buffer.alloc(max+1);
    const n=fs.readSync(fd,b);
    if(n!==st.size||n>max)throw unavailable();
    return JSON.parse(b.subarray(0,n).toString());
  } finally { fs.closeSync(fd); }
}
function scopeOf(home,receipt) {
  if(fs.realpathSync(home)!==home||receipt?.home!==home||receipt.platform==='darwin'||!/^[a-zA-Z0-9_.@-]+$/.test(receipt.unit??'')||!path.isAbsolute(receipt.unit_dir??''))throw unavailable();
  const name=receipt.unit.endsWith('.service')?receipt.unit:receipt.unit+'.service';
  const fragment=path.join(receipt.unit_dir,name), data=defaultPath(home,'.local/share/dot-bridge');
  if(fs.realpathSync(data)!==data||!fs.lstatSync(fragment).isFile()||fs.realpathSync(fragment)!==fragment)throw unavailable();
  return {home,data,unit:name,fragment};
}
function kernel(pid) {
  const boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(), namespace=fs.readlinkSync('/proc/self/ns/pid');
  if(!/^[0-9a-f-]{36}$/.test(boot)||!/^pid:\[\d+\]$/.test(namespace))throw unavailable();
  let proc=null;
  try {
    const stat=fs.readFileSync(`/proc/${pid}/stat`,'utf8');
    const start=stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];
    const ns=fs.readlinkSync(`/proc/${pid}/ns/pid`);
    const group=fs.readFileSync(`/proc/${pid}/cgroup`,'utf8').split('\n').find(l=>l.startsWith('0::'))?.slice(3);
    if(!/^\d+$/.test(start)||!group)throw unavailable();
    proc={pid,start,namespace:ns,group};
  } catch(error) { if(error.code!=='ENOENT'||fs.existsSync(`/proc/${pid}`))throw error; }
  return {boot,namespace,proc};
}
function readSupervisor(scope) {
  if(process.platform!=='linux')throw unavailable();
  const props=['Id','LoadState','ActiveState','SubState','MainPID','ControlGroup','InvocationID','FragmentPath','DropInPaths','NeedDaemonReload','KillMode'];
  const runtime=`/run/user/${process.getuid()}`,bus=path.join(runtime,'bus');
  const r=fs.lstatSync(runtime), b=fs.lstatSync(bus);
  if(!r.isDirectory()||r.uid!==process.getuid()||(r.mode&0o077)!==0||!b.isSocket()||b.uid!==process.getuid())throw unavailable();
  const output=execFileSync('/usr/bin/systemctl',['--user','show',...props.map(p=>'--property='+p),scope.unit],{
    env:{LC_ALL:'C',XDG_RUNTIME_DIR:runtime,DBUS_SESSION_BUS_ADDRESS:`unix:path=${bus}`},encoding:'utf8',timeout:3000,maxBuffer:16384});
  const pairs=output.trimEnd().split('\n').map(line=>{ const i=line.indexOf('='); return [line.slice(0,i),line.slice(i+1)]; });
  if(pairs.length!==props.length||new Set(pairs.map(([k])=>k)).size!==props.length)throw unavailable();
  return Object.fromEntries(pairs);
}
function scopeEmpty(group) {
  const base='/sys/fs/cgroup', folder=path.resolve(base,'.'+group);
  if(typeof group!=='string'||!group.startsWith('/')||!folder.startsWith(base+'/')||path.relative(base,folder)!==group.slice(1)
      ||fs.statfsSync(base).type!==0x63677270)throw unavailable();
  try { return /^populated 0$/m.test(fs.readFileSync(path.join(folder,'cgroup.events'),'utf8')); }
  catch(error) { if(error.code==='ENOENT'&&!fs.existsSync(folder))return true; throw error; }
}
const same=(a,b,keys)=>keys.every(k=>a?.[k]===b?.[k]);
function validRecord(record,scope) {
  if(!same(record,scope,['home','data','unit','fragment'])||!Number.isSafeInteger(record.pid)||record.pid<1
      ||!/^[a-f0-9]{32}$/.test(record.invocation??'')||!/^[a-f0-9-]{36}$/.test(record.boot??'')
      ||!/^pid:\[\d+\]$/.test(record.namespace??'')||!/^\d+$/.test(record.start??'')
      ||typeof record.group!=='string'||!record.group.startsWith('/')||!record.incarnation)throw unavailable();
}
function observe(home, {receipt=null,supervisor=readSupervisor,observeKernel=kernel,empty=scopeEmpty}={}) {
  const scope=scopeOf(home,receipt??readRecord(installedFile(home),1024*1024));
  const writer=readRecord(recordFile(home));
  validRecord(writer,scope);
  const service=supervisor(scope), host=observeKernel(writer.pid);
  if(service.Id!==scope.unit||service.FragmentPath!==scope.fragment||service.LoadState!=='loaded'||service.DropInPaths!==''
      ||service.NeedDaemonReload!=='no'||!['control-group','mixed'].includes(service.KillMode)
      ||host.boot!==writer.boot||host.namespace!==writer.namespace)throw unavailable();
  return {scope,writer,service,host,empty};
}
export function captureRunningWriter(home,options) {
  try {
    const {writer,service,host}=observe(home,options);
    if(service.ActiveState!=='active'||service.SubState!=='running'||service.MainPID!==String(writer.pid)
        ||service.InvocationID!==writer.invocation||service.ControlGroup!==writer.group
        ||!same(host.proc,writer,['pid','start','namespace','group']))throw unavailable();
    return Object.freeze(writer);
  } catch { throw unavailable(); }
}
// The lock is at the home root, outside .config/.local, so replacing those roots
// cannot drop the same one-writer fence used by the serving process.
export function takeStoppedWriterFence(home,{expected=null,dbFile=null,...options}={}) {
  let unlock,unlockData;
  try {
    unlock=acquirePrivateLock(lockFile(home),'the managed Store has another writer');
    const initial=observe(home,options);
    if(dbFile!==null&&path.resolve(dbFile)!==path.join(initial.scope.data,'bridge.db'))throw unavailable();
    unlockData=acquirePrivateLock(path.join(initial.scope.data,'home-owner.sqlite'),'the existing Store lock is still held');
    let pinned=expected??initial.writer;
    const check=()=>{
      try {
        const {writer,service,host,empty}=observe(home,options);
        if(pinned&&!same(writer,pinned,['incarnation','home','data','unit','fragment','invocation','pid','start','boot','namespace','group']))throw unavailable();
        if(service.ActiveState!=='inactive'||service.SubState!=='dead'||service.MainPID!=='0'
           ||(service.InvocationID&&!/^0{32}$/.test(service.InvocationID)&&service.InvocationID!==writer.invocation)
           ||(service.ControlGroup&&service.ControlGroup!==writer.group)
           ||host.proc!==null||empty(writer.group)!==true)throw unavailable();
        pinned=writer;
      } catch { throw unavailable(); }
    };
    check();
    return {release(){try {unlockData();}finally{unlock();}},check,evidence:{status:'verified',source:'systemd_user_cgroup'}};
  } catch { try {unlockData?.();}finally{unlock?.();} throw unavailable(); }
}
export function startManagedWriter(home) {
  let receipt;
  try { receipt=readRecord(installedFile(home),1024*1024); }
  catch(error) { if(error.code==='ENOENT'&&!fs.existsSync(recordFile(home)))return null; throw error; }
  const unlock=acquirePrivateLock(lockFile(home),'the managed Store has another writer');
  try {
    // Unsupported platforms can keep serving; they do not manufacture a qualified stopped-writer receipt.
    if(process.platform==='linux'&&receipt.platform!=='darwin') {
      const scope=scopeOf(home,receipt), host=kernel(process.pid);
      if(host.proc&&/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID??'')) {
        const writer={...scope,...host.proc,boot:host.boot,incarnation:randomUUID(),invocation:process.env.INVOCATION_ID};
        writeAtomic(recordFile(home),JSON.stringify(writer)+'\n');
      } else if(fs.existsSync(recordFile(home)))throw unavailable();
    }
    return unlock;
  } catch(error) { unlock(); throw error; }
}
export function assertSealedDrain(drain) {
  if(drain?.phase!=='sealed'||!['admitted_in_flight','delivery_in_flight','host_checks_unverified'].every(k=>drain.in_flight_at_seal?.[k]===0))
    throw Object.assign(new Error('The current writer did not prove a sealed drain with no in-flight calls, deliveries, or unverified host checks. No service switch was authorized.'),{code:'update_drain_unverified'});
}
