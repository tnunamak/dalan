#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callT3, cliFailureWithUnconfirmedStop, preAcceptAuthRejection } from '../src/t3.mjs';
import { createT3Destination } from '../src/destinations/t3.mjs';
import { T3PreDispatchAuthError } from '../src/t3-transport.mjs';
// The W2 gate is open in this fixture: these tests drive the T3 transport; scripts/t3-w2-gate-test.mjs drives the gate.
const openT3Gate={claimThread:()=>({state:'sending',effectKey:'fixture'}),settleThread:()=>({ok:true})};

const failure = Object.assign(new Error('invalid session credential'), { code: 'DALAN_T3_TIMEOUT', t3ErrorCode: 'auth', exitCode: 1 });
const cleanup = cliFailureWithUnconfirmedStop(failure);
assert.equal(cleanup.code, failure.code);
assert.equal(cleanup.t3ErrorCode, failure.t3ErrorCode);
assert.equal(cleanup.exitCode, failure.exitCode);
assert.match(cleanup.message, /invalid session credential; T3 process cleanup could not be confirmed/);
// Row r091-t3-dispatch-proof: text or a child-reported code that looks like an auth failure never proves a non-send.
assert.equal(preAcceptAuthRejection(failure), false, 'auth-looking text is not proof the message was not sent');
const typed = new T3PreDispatchAuthError('fixture refusal before dispatch');
assert.equal(preAcceptAuthRejection(typed), true);
assert.equal(preAcceptAuthRejection(cliFailureWithUnconfirmedStop(typed)), false, 'a typed refusal with unconfirmed cleanup must not retry');
assert.equal(preAcceptAuthRejection(cleanup), false, 'uncertain cleanup must not enable a retry');
assert.equal(cliFailureWithUnconfirmedStop().message, 'T3 process cleanup could not be confirmed.');

const dir=await mkdtemp(join(tmpdir(),'t3-process-bound-'));
const bin=join(dir,'fake-t3'),marker=join(dir,'descendant-survived'),pidfile=join(dir,'descendant.pid');
const names=['NODE_ENV','DOT_BRIDGE_T3CODE_BIN','T3_TEST_MARKER','T3_TEST_PIDFILE'];
const previous=new Map(names.map(name=>[name,process.env[name]]));
const timeoutMs=5000;
async function descendant(pid) {
  try {
    const state=await readFile(`/proc/${pid}/stat`,'utf8');
    const fields=state.slice(state.lastIndexOf(')')+2).split(' ');
    return {state:fields[0],group:Number(fields[2]),parent:Number(fields[1])};
  } catch(error) { if(error.code==='ENOENT'||error.code==='ESRCH') return null; throw error; }
}
async function assertStopped(pid,label) {
  assert.ok(Number.isSafeInteger(pid)&&pid>1,`${label} fixture must identify an actual descendant PID`);
  const process=await descendant(pid);
  assert.ok(!process||['Z','X'].includes(process.state),`${label} descendant is no longer executing`);
}
try {
  const spawnDescendant=process.platform==='linux'
    ? `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e',"const fs=require('node:fs'),s=fs.readFileSync('/proc/'+process.pid+'/stat','utf8'),f=s.slice(s.lastIndexOf(')')+2).split(' ');fs.writeFileSync(process.env.T3_TEST_PIDFILE,JSON.stringify({pid:process.pid,parent:process.ppid,group:Number(f[2])}));process.send('ready');setTimeout(()=>fs.writeFileSync(process.env.T3_TEST_MARKER,'alive'),10000)"],{stdio:['ignore','ignore','ignore','ipc']});const ready=new Promise(resolve=>child.once('message',resolve));`
    : `const ready=Promise.resolve();`;
  await writeFile(bin,`#!${process.execPath}\n${spawnDescendant}\nsetInterval(()=>{},1000);\n`,{mode:0o700});
  await chmod(bin,0o700);
  process.env.NODE_ENV='test'; process.env.DOT_BRIDGE_T3CODE_BIN=bin; process.env.T3_TEST_MARKER=marker;process.env.T3_TEST_PIDFILE=pidfile;
  if(process.platform!=='win32') {
    await writeFile(bin,`#!${process.execPath}\nprocess.kill(process.pid,'SIGTERM');\n`,{mode:0o700});
    await assert.rejects(callT3(['threads','inspect'],'',{timeoutMs}),error=>
      error.exitCode===null&&error.signal==='SIGTERM'&&/signal SIGTERM/.test(error.message),
    'a signaled CLI failure must retain its signal rather than only exit null');
    await writeFile(bin,`#!${process.execPath}\n${spawnDescendant}\nsetInterval(()=>{},1000);\n`,{mode:0o700});
  }
  await assert.rejects(callT3(['threads','read'],'',{timeoutMs,maxOutputBytes:1024}),/timeout after 5000ms/);
  if(process.platform==='linux') { const child=JSON.parse(await readFile(pidfile,'utf8'));assert.equal(child.group,child.parent,'timeout fixture descendant stayed in the owned process group');await assertStopped(child.pid,'timeout'); }
  await new Promise(resolve=>setTimeout(resolve,800));
  assert.equal(await readFile(marker,'utf8').then(()=>true,()=>false),false,'timed-out descendant was killed before releasing the probe lock');
  await rm(pidfile,{force:true});await rm(marker,{force:true});
  await writeFile(bin,`#!${process.execPath}\n${spawnDescendant}\nready.then(()=>process.stdout.write('0123456789'));\nsetInterval(()=>{},1000);\n`,{mode:0o700});
  await assert.rejects(callT3(['threads','read'],'',{timeoutMs,maxOutputBytes:4}),/output exceeded 4 bytes/,
    'the overflow, not the general timeout, stops the child');
  if(process.platform==='linux') { const child=JSON.parse(await readFile(pidfile,'utf8'));assert.equal(child.group,child.parent,'overflow fixture descendant stayed in the owned process group');await assertStopped(child.pid,'output overflow'); }
  await rm(pidfile,{force:true});await rm(marker,{force:true});
  await writeFile(bin,`#!${process.execPath}\n${spawnDescendant}\nready.then(()=>{process.stdout.write(JSON.stringify({ok:true,data:{}}));process.exit(0)});\n`,{mode:0o700});
  await callT3(['threads','read'],'',{timeoutMs,maxOutputBytes:1024});
  if(process.platform==='linux') {
    const child=JSON.parse(await readFile(pidfile,'utf8'));
    assert.equal(child.group,child.parent,'success fixture descendant stayed in the owned process group');
    await assertStopped(child.pid,'successful leader exit');
  }
  await new Promise(resolve=>setTimeout(resolve,800));
  assert.equal(await readFile(marker,'utf8').then(()=>true,()=>false),false,'successful leader cannot leave a same-group delayed callback running');
  const firstInspect=join(dir,'first-inspect');
  await writeFile(bin,`#!${process.execPath}\nconst fs=require('node:fs');
const marker=${JSON.stringify(firstInspect)};
if(!fs.existsSync(marker)) {fs.writeFileSync(marker,'started');setInterval(()=>{},1000);}
else console.log(JSON.stringify({ok:true,data:{runtime:{environmentId:'fixture-env'},thread:{id:'fixture-thread'}}}));\n`,{mode:0o700});
  const budgets=[];
  const destination=createT3Destination({w2Wake:openT3Gate,callT3:(args,body,options)=>{
    budgets.push(options?.timeoutMs);
    // Accelerate the real process deadline; the first subprocess never exits on its own.
    return callT3(args,body,options ? {...options,timeoutMs:1500} : undefined);
  }});
  const verified=await destination.validate({threadId:'fixture-thread'});
  assert.deepEqual(budgets,[3000,undefined],'one bounded retry only');
  assert.equal(verified.environmentId,'fixture-env');
  assert.equal(JSON.parse(verified.generation).threadId,'fixture-thread');
  assert.equal(await readFile(firstInspect,'utf8'),'started');
  let hardErrors=0;
  const invalid=createT3Destination({w2Wake:openT3Gate,callT3:async()=>{hardErrors++;return {thread:{id:'wrong-thread'},runtime:{environmentId:'fixture-env'}};}});
  await assert.rejects(invalid.validate({threadId:'fixture-thread'}),/thread unavailable/);
  assert.equal(hardErrors,1,'a definitive identity failure is never retried');
  console.log('PASS success, timeout and output overflow settle owned process-group descendants before return');
} finally {
  if(process.platform==='linux') {
    const child=await readFile(pidfile,'utf8').then(JSON.parse,error=>{if(error.code==='ENOENT')return null;throw error;});
    if(child&&Number.isSafeInteger(child.group)&&child.group>1) {
      try { process.kill(-child.group,'SIGKILL'); } catch(error) { if(error.code!=='ESRCH')throw error; }
    }
  }
  for(const [name,value] of previous) if(value===undefined) delete process.env[name]; else process.env[name]=value;
  await rm(dir,{recursive:true,force:true});
}
