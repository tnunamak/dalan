// Root-only helper for a fresh, disposable test guest; never the Dalan installer.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { refusal } from './system-service-pilot-drill-state.mjs';

export const ROOT = '/var/lib/dalan-pilot-drills';
export const USER = 'dalan-pilot-legacy';
const MARKER = ROOT + '/disposable.json';
const PATH = '/usr/sbin:/usr/bin:/sbin:/bin';
const check = (condition, reason) => { if (!condition) throw new Error(reason); };
export const run = (cmd, args, accepted = [0]) => {
  const r = spawnSync(cmd,args,{encoding:'utf8',timeout:20000,maxBuffer:8*1024*1024,env:{PATH,LANG:'C',LC_ALL:'C'}});
  if (r.error || !accepted.includes(r.status)) throw new Error(cmd + ' did not complete successfully');
  return {status:r.status,stdout:r.stdout};
};
const read = (p) => fs.readFileSync(p,'utf8').trim();
const exists = (p) => {
  try { fs.lstatSync(p); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
};
const protectedPath = (p,directory) => {
  const s=fs.lstatSync(p);
  return s.uid===0 && (s.mode&0o077)===0 && (directory?s.isDirectory():s.isFile()&&s.nlink===1);
};
const haveRealInstall = () => {
  const account = run('getent',['passwd']).stdout;
  const homes = account.split('\n').filter(Boolean).map(x=>x.split(':')[5]).filter(p=>p?.startsWith('/')&&p!=='/');
  const tools = PATH.split(':').concat(['/usr/local/bin','/opt/dalan','/var/lib/dalan','/etc/dalan']);
  if (tools.some(d=>exists(d+'/dalan')||exists(d+'/dot-bridge'))) return true;
  if (['/opt/dalan','/var/lib/dalan','/etc/dalan','/etc/dot-bridge',
    '/usr/local/lib/node_modules/@dalan','/usr/local/lib/node_modules/dalan'].some(exists)) return true;
  if (homes.some(h=>['.config/dot-bridge','.local/share/dot-bridge','.config/dalan','.local/share/dalan',
    '.local/bin/dalan','node_modules/dalan'].some(s=>exists(path.join(h,s))))) return true;
  const units=run('systemctl',['list-unit-files','--all','--no-pager','--no-legend']).stdout;
  if (units.split('\n').some((l)=>{const name=l.trim().split(/\s+/)[0];return /dalan|dot-bridge/i.test(name)&&!name.startsWith('dalan-pilot-drill-');})) return true;
  const processes=run('ps',['-eo','args=']).stdout;
  return processes.split('\n').some(l=>/\/(?:dalan|dot-bridge)\/(?:src\/server\.mjs|bin\/)/.test(l));
};
export function guardGuest(stage,typedName) {
  check(process.getuid?.()===0,'this command requires root in a disposable virtual machine');
  const facts={stage,typedName,isRoot:true,machineName:os.hostname(),machineId:read('/etc/machine-id'),
    isVirtualMachine:run('systemd-detect-virt',['--vm'],[0,1]).status===0,
    isContainer:run('systemd-detect-virt',['--container'],[0,1]).status===0};
  // Avoid probing a physical host even if it has a marked-looking path.
  check(facts.isVirtualMachine&&!facts.isContainer,'refusing a physical host or container');
  facts.realDalanFound=haveRealInstall();
  if (stage!=='setup' && exists(ROOT) && exists(MARKER)) {
    facts.markerTrusted=protectedPath(ROOT,true)&&protectedPath(MARKER,false);
    if (facts.markerTrusted) facts.marker=JSON.parse(read(MARKER));
  }
  const reason=refusal(facts);
  check(!reason,reason);
  return facts;
}
export function writeExclusive(p,data,mode=0o600) {
  const fd=fs.openSync(p,'wx',mode);
  try { fs.writeFileSync(fd,data); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  const parent=fs.openSync(path.dirname(p),'r');
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}
export function setupGuest(typedName) {
  const facts=guardGuest('setup',typedName);
  check(!exists(ROOT),'fixture root already exists; restore a clean VM snapshot instead of reusing it');
  check(run('getent',['passwd',USER],[0,2]).status===2,'dedicated fixture account already exists');
  check(run('findmnt',['-no','FSTYPE','-T','/var/lib']).stdout.trim()==='ext4','fixture journal must live on local ext4');
  fs.mkdirSync(ROOT,{mode:0o700});
  // Leave an incomplete setup unmarked. No step can authorize the runner before this function completes.
  run('useradd',['--create-home','--shell','/bin/bash',USER]);
  const account=run('getent',['passwd',USER]).stdout.trim().split(':');
  const uid=Number(account[2]),gid=Number(account[3]),home=account[5];
  check(home==='/home/'+USER && Number.isInteger(uid) && uid>=1000,'unexpected fixture account');
  const base=home+'/.local/state/dalan-pilot-drill';
  const unitDir=home+'/.config/systemd/user';
  for (const d of [base,unitDir]) {
    fs.mkdirSync(d,{mode:0o700,recursive:true});
    for(let p=d;p!==home;p=path.dirname(p)) fs.chownSync(p,uid,gid);
  }
  writeExclusive(base+'/OLD-PATH-TEST-ONLY','This is a synthetic legacy path, not a Dalan Store.\n');
  fs.chownSync(base+'/OLD-PATH-TEST-ONLY',uid,gid);
  const writer='/usr/local/libexec/dalan-pilot-drill-writer';
  fs.mkdirSync(path.dirname(writer),{recursive:true});
  writeExclusive(writer+'.mjs',[
    "import fs from 'node:fs';",
    "const dir=process.argv[2];",
    "if (dir!=='/home/dalan-pilot-legacy/.local/state/dalan-pilot-drill' || !fs.existsSync(dir+'/OLD-PATH-TEST-ONLY')) process.exit(2);",
    "const fd=fs.openSync(dir+'/ack.jsonl','a',0o600);",
    "try {const row={label:'synthetic-only',boot_id:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),",
    "monotonic_ns:process.hrtime.bigint().toString(),wall_ms:Date.now()};",
    "fs.writeSync(fd,JSON.stringify(row)+'\\n'); fs.fsyncSync(fd);",
    "const parent=fs.openSync(dir,'r');try{fs.fsyncSync(parent);}finally{fs.closeSync(parent);}",
    "console.log('ACK '+JSON.stringify(row));} finally {fs.closeSync(fd);}",
  ].join('\n')+'\n',0o644);
  const service=['[Unit]','Description=Disposable legacy append-only writer','[Service]','Type=oneshot',
    'ExecStart='+process.execPath+' '+writer+'.mjs '+base,'[Install]','WantedBy=default.target',''].join('\n');
  const timer=['[Unit]','Description=Disposable legacy writer timer','[Timer]','OnStartupSec=2s','OnUnitActiveSec=2s',
    'Unit=dalan-pilot-drill-old.service','[Install]','WantedBy=timers.target',''].join('\n');
  for(const [name,contents] of [['dalan-pilot-drill-old.service',service],['dalan-pilot-drill-old.timer',timer]]) {
    const file=unitDir+'/'+name;
    writeExclusive(file,contents);
    fs.chownSync(file,uid,gid);
    run('systemctl',['--user','--machine='+USER+'@.host','enable',name],[0,1]);
  }
  // Start lingering before verifying enablement through its actual user manager.
  run('loginctl',['enable-linger',USER]);
  run('systemctl',['start','user@'+uid+'.service']);
  for(const name of ['dalan-pilot-drill-old.service','dalan-pilot-drill-old.timer'])
    run('systemctl',['--user','--machine='+USER+'@.host','enable','--now',name]);
  writeExclusive(MARKER,JSON.stringify({version:1,machineName:facts.machineName,machineId:facts.machineId,uid,home})+'\n');
  return {uid,home,root:ROOT};
}
