#!/usr/bin/env node
import './require-host-checks.mjs';
// Cancellation and claim rotation during awaited check preparation must prevent the sandbox launch, and a cancellation while the
// install phase runs must stop the job before its check phase starts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-check-cancel-await-'));
process.env.HOME=home;
process.env.DOT_BRIDGE_WORKSPACE_ROOT=path.join(home,'work');
delete process.env.DOT_BRIDGE_ALLOW_SHARED_NET_INSTALL;
delete process.env.DALAN_CHECKS_FILE;
// A host check runs only when the owner allows the (repository, check) pair and defines the check with a host budget. Install and
// check run as two phases of one host-budget launch through systemd-run, so the sandbox count below counts those launches.
const config=path.join(home,'.config/dot-bridge');fs.mkdirSync(config,{recursive:true,mode:0o700});
const budget={cpu_ms:20000,wall_ms:30000,memory_bytes:256*1024**2,processes:32,disk_write_bytes:8*1024**2,output_bytes:8192};
const checkArgv=['/runtime/node','-e','process.stdout.write("CHECK_PHASE_RAN")'];
fs.writeFileSync(path.join(config,'checks.json'),JSON.stringify({'example-owner/fixture':{checks:{
  default:{argv:checkArgv,host_budget:budget,timeout_ms:30000,output_bytes:8192},
  install:{install_argv:['/runtime/node','-e','process.stdout.write("INSTALL_PHASE_RAN");setTimeout(()=>{},20000)'],argv:checkArgv,host_budget:budget,timeout_ms:30000,output_bytes:8192}}}}),{mode:0o600});
fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({version:1,checks:[{repo:'example-owner/fixture',check_id:'default'},{repo:'example-owner/fixture',check_id:'install'}]}),{mode:0o600});

const originalSpawn=childProcess.spawn;
let hook=null;const launches=[];
// The host check's supervisor frames on stdout: the install phase's own output, and whether the launch ended. Each frame or exit
// wakes the waiters, so the install-cancellation case cancels once the install phase is really running, not after a fixed pause.
const host={installOutput:'',ended:false,listeners:new Set()};
const hostActivity=listener=>{host.listeners.add(listener);return()=>host.listeners.delete(listener);};
function watchHostCheck(child) {
  let buffer='';
  const wake=()=>{for(const listener of [...host.listeners])listener();};
  child.stdout.on('data',chunk=>{
    buffer+=chunk.toString('utf8');
    for(let end;(end=buffer.indexOf('\n'))>=0;buffer=buffer.slice(end+1)) {
      try{const frame=JSON.parse(buffer.slice(0,end));if(frame.event==='partial'&&frame.phase==='install')host.installOutput+=Buffer.from(frame.output,'base64').toString('utf8');}catch{}
    }
    wake();
  });
  child.once('close',()=>{host.ended=true;wake();});
}
childProcess.spawn=function(command,args=[],options={}) {
  const argv=Array.isArray(args)?args:[];
  if(command==='/usr/bin/systemd-run') launches[launches.length-1]=(launches.at(-1)??0)+1;
  const child=originalSpawn(command,args,options);
  if(command==='/usr/bin/systemd-run') watchHostCheck(child);
  if(hook?.kind==='digest'&&command==='git'&&argv.includes('ls-files')&&argv.includes('-v')) {
    const current=hook;hook=null;queueMicrotask(current.action);
  }
  return child;
};
syncBuiltinESMExports();
const {Store}=await import('../src/store.mjs');
const {until}=await import('../src/test-support/until.mjs');
const {Workspace}=await import('../src/workspace.mjs');
const run=(cmd,args,cwd)=>{const r=childProcess.spawnSync(cmd,args,{cwd,encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr||r.stdout);return r.stdout.trim();};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
try {
  const repo=path.join(home,'repo');fs.mkdirSync(repo);run('git',['init','-q'],repo);run('git',['config','user.email','test@example.com'],repo);run('git',['config','user.name','Test'],repo);
  fs.writeFileSync(path.join(repo,'hello.txt'),'base\n');
  run('git',['add','.'],repo);run('git',['commit','-qm','base'],repo);const base=run('git',['rev-parse','HEAD'],repo);
  process.env.DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE=repo;
  const store=new Store(path.join(home,'db.sqlite')),ws=new Workspace(store);
  function assignment() {
    const id=`req_${randomUUID()}`,payload={schema_version:1,request_id:id,brief:'cancel during awaited preparation',inputs:[{github_repo:'example-owner/fixture',base_sha:base}],expected_output:'patch',execution_scope:'implementation'};
    store.submit(payload,'thread','environment','owner');
    const claim=store.claim(id,'dot','subject',99).claim_id;
    ws.ensure(id,claim,'subject');
    return {id,claim};
  }
  const failures=[];
  const jobStatus=result=>result?.check_run_id?store.db.prepare('SELECT status FROM check_jobs WHERE id=?').get(result.check_run_id)?.status:null;
  const resultText=result=>JSON.stringify(result??null);

  // Positive control: with nothing interrupted, the same fixture launches the sandbox once and runs the check phase.
  {
    const item=assignment();launches.push(0);
    const result=await ws.check(item.id,item.claim,'subject','default');
    if(launches.at(-1)!==1) failures.push(`control launched ${launches.at(-1)} sandbox process(es), expected 1: ${resultText(result).slice(0,300)}`);
    if(!resultText(result).includes('CHECK_PHASE_RAN')) failures.push(`control check phase did not run: ${resultText(result).slice(0,300)}`);
  }

  // The authority changes while the tree digest is awaited: no sandbox launch may follow. An old lease alone changes nothing: a check
  // that prepares or waits for its place holds the job (hasSupervisedCheck), so nobody can take it and the check goes on. `held` is that case.
  for(const scenario of [{checkId:'default'},{checkId:'install'},{checkId:'default',rotate:true},{checkId:'default',rotate:true,held:true}]) {
    const item=assignment();launches.push(0);let rotated=null,rotateRefusal=null,fired=false;
    // A claim rotates only after its lease expired (Store.resume, assertRegrantReady), so the rotation ages the lease first. The
    // bridge may refuse it outright (a host check job of this request has not verifiably stopped); then nothing rotated.
    const rotate=()=>{
      const past='2000-01-01T00:00:00.000Z';
      store.db.prepare('UPDATE claims SET last_claim_activity_at=?,last_progress_at=?,lease_deadline_at=?,lease_boot_id=NULL,lease_deadline_monotonic_ms=NULL WHERE request_id=?').run(past,past,past,item.id);
      if(!scenario.held) store.db.prepare("UPDATE check_jobs SET stop_evidence=json_set(stop_evidence,'$.supervised_started_ms',?) WHERE request_id=?").run(Date.parse(past),item.id); // its time to wait is used up too
      try{rotated=store.resume(item.id,'subject');}catch(error){rotateRefusal=error.message;}
    };
    hook={kind:'digest',action:()=>{fired=true;if(scenario.rotate)rotate();else store.cancel(item.id,'cancelled during tree digest');}};
    const started=await ws.check(item.id,item.claim,'subject',scenario.checkId);
    await sleep(50);
    const label=JSON.stringify(scenario);
    if(!fired) { failures.push(`${label}: the tree-digest hook never fired: ${resultText(started).slice(0,300)}`); hook=null; continue; }
    if(!scenario.rotate&&store.get(item.id).status!=='cancelled') failures.push(`${label}: tree-digest cancellation did not leave a cancelled assignment`);
    if(process.env.CHECK_CANCEL_AWAIT_DEBUG) console.error(label,'rotated',rotated?.claim_id??null,'refusal',rotateRefusal,'status',store.get(item.id).status,'result',resultText(started).slice(0,400));
    if(scenario.rotate&&rotated&&(rotated.claim_id===item.claim||store.get(item.id).status!=='claimed')) failures.push(`${label}: resume did not rotate the active claim while keeping the assignment claimed`);
    if(scenario.rotate&&!rotated&&!/^claim_effects_unverified|^claim_busy/.test(rotateRefusal??'')) failures.push(`${label}: rotation neither happened nor was refused as unverified host work: ${rotateRefusal}`);
    if(ws.activeChecks.has(item.id)) failures.push(`${label}: activeChecks stayed set after the interrupted check`);
    if(scenario.held) {
      if(rotated||launches.at(-1)!==1||!resultText(started).includes('CHECK_PHASE_RAN')) failures.push(`${label}: a check that holds its job did not go on (rotated ${!!rotated}, ${launches.at(-1)} launches): ${resultText(started).slice(0,300)}`);
      continue;
    }
    if(resultText(started).includes('CHECK_PHASE_RAN')) failures.push(`${label}: check phase ran after tree-digest authority changed`);
    if(jobStatus(started)==='running') failures.push(`${label}: interrupted check job stayed running`);
    if(launches.at(-1)!==0) failures.push(`${label}: tree-digest race launched ${launches.at(-1)} sandbox process(es)`);
  }

  // Cancellation while the install phase runs: the one launch is stopped and the check phase never starts.
  {
    const gap=assignment();launches.push(0);host.installOutput='';host.ended=false;
    const pending=ws.check(gap.id,gap.claim,'subject','install');pending.catch(()=>{});
    const installRunning=()=>{
      if(host.installOutput.includes('INSTALL_PHASE_RAN')) return true;
      if(host.ended) throw new Error('install cancellation: the host check ended before its install phase wrote output');
      return false;
    };
    await until(installRunning,hostActivity,{timeoutMs:20000,label:'the install phase to start'});
    store.cancel(gap.id,'cancelled during install');
    const gapResult=await pending;
    await sleep(50);
    if(launches.at(-1)!==1) failures.push(`install cancellation: ${launches.at(-1)} sandbox launch(es), expected 1: ${resultText(gapResult).slice(0,300)}`);
    if(resultText(gapResult).includes('CHECK_PHASE_RAN')) failures.push('install cancellation: the check phase ran after the cancellation');
    if(store.get(gap.id).status!=='cancelled') failures.push('install cancellation did not leave a cancelled assignment');
    if(ws.activeChecks.has(gap.id)) failures.push('activeChecks stayed set after install cancellation');
    if(jobStatus(gapResult)==='running') failures.push('install cancellation: check job stayed running');
    if(process.env.CHECK_CANCEL_AWAIT_DEBUG) console.error('install cancellation result',resultText(gapResult).slice(0,1200));
  }

  assert.deepEqual(failures,[],`await-boundary authority failures: ${failures.join('; ')}`);
  console.log('check-cancel-await-test: PASS');
} finally {
  childProcess.spawn=originalSpawn;
  syncBuiltinESMExports();
  fs.rmSync(home,{recursive:true,force:true});
}
