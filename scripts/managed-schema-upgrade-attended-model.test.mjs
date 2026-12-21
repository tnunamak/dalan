// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
// Bounded protocol model only: no OS operations or upgrade effects.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const phases = ['idle','interlocked','sentinel','intent','stopped','service-masked','timer-masked','all-masked',
  'fenced','captured','copied','verified','compared','selection-intent','code-quarantined','old-quarantined',
  'tombstoned','selected','post-selected','healthy','committed','admitted','aborted'];
const idx = Object.fromEntries(phases.map((p,i)=>[p,i]));
const is = (s,a,b=a) => idx[a] <= idx[s.phase] && idx[s.phase] <= idx[b];
const oldProcesses = ['service','timer','raw-cli','tmux','wake-recovery'];
const initial = { phase:'idle', lock:false, sentinel:false, serviceMask:false, timerMask:false, shimMask:false,
  timer:true, actors:null, actorUsed:false, firstOpen:false, oldNameHandle:null, oldName:'live', legacyPath:'db', legacyCode:true,
  chosen:'old', oldBytes:0, captured:null, oldWrote:false, candidate:null, privateHealth:false, ack:false,
  commit:false, admitted:false, mixedCapture:false, staleCompare:false, recoveryRan:false, maintenanceTouched:false,
  cut:false, paused:false, mustRepair:false, handback:null };
const busy = s => s.actors !== null;
const same = s => s.captured === null || s.captured === s.oldBytes;
const guard = s => s.lock && s.sentinel && s.serviceMask && s.timerMask && s.shimMask && !busy(s) && same(s);
const fenced = s => s.lock || (s.sentinel && !s.admitted);

function edges(s, mutation='', exception='') {
  const out=[];
  const edge=(name,p={})=>out.push([name,{...s,...p}]);
  const go=(phase,p={})=>edge(phase,{phase,...p});
  const abort=()=>go('aborted',{chosen:'old',oldName:'live',legacyPath:'db',legacyCode:true,lock:false,
    sentinel:false,serviceMask:false,timerMask:false,shimMask:false,timer:true,privateHealth:false,admitted:false,
    handback:s.oldBytes,oldBytes:s.oldBytes-Number(mutation==='handback'&&s.oldWrote)});
  if(!s.cut)
    for(const fault of ['crash','reboot'])edge(fault+' at '+s.phase,{
      cut:true,paused:true,lock:false,privateHealth:false,admitted:false,firstOpen:false
    });
  if(fenced(s))for(const v of ['backup','restore'])
    edge('new '+v+': refused',mutation==='maintenance'?{maintenanceTouched:true}:{});
  if(s.sentinel)edge('fresh legacy launcher: candidate mismatch');
  if(s.sentinel&&!s.commit)edge('matching candidate: no committed admission');
  if(s.timerMask||!s.timer)edge('timer: masked or off',mutation==='masks'&&s.timerMask?{recoveryRan:true}:{});
  else if(!s.actorUsed&&is(s,'idle','service-masked')&&!s.paused)
    edge('timer: helper before mask',{actors:{path:'timer',state:s.sentinel?'helper':'prechecked'},actorUsed:true});
  else edge('timer: existing or fenced attempt');
  if(!s.actorUsed&&is(s,'idle','interlocked')&&!s.paused)
    for(const path of oldProcesses)for(const state of ['prechecked','loaded','handle'])
      edge('pre-intent '+path+' '+state,{actors:{path,state},actorUsed:true});
  if(!s.actorUsed&&!s.shimMask&&is(s,'sentinel','timer-masked')&&!s.paused)
    edge('wake shim: old recovery helper before mask',{actors:{path:'wake-recovery',state:'helper'},actorUsed:true});
  else if(s.shimMask)edge('wake shim: masked');
  if(s.paused){
    if(s.phase==='idle'||s.phase==='interlocked'||s.phase==='aborted')
      edge('resume: no frozen capture',{paused:false,phase:s.phase==='interlocked'?'idle':s.phase});
    else if(s.commit)
      edge('resume: reprove committed candidate privately',{paused:false,phase:'committed',lock:true});
    else edge('resume: recensus and redigest', {paused:false,lock:true,
      mustRepair:busy(s)||!same(s),phase:s.phase==='healthy'?'post-selected':s.phase});
    return out;
  }
  if(busy(s)&&is(s,'intent','healthy')){
    edge('registered legacy process exits',{actors:null});
    if(s.actors.state==='handle'&&!s.oldWrote)
      edge('old handle acknowledges a write',{oldBytes:s.oldBytes+1,oldWrote:true});
  }
  if(busy(s)&&!s.legacyCode&&s.actors.state==='prechecked')
    edge('delayed opener: former code path unavailable');
  if(busy(s)&&s.legacyPath==='tombstone'&&s.actors.state==='loaded')
    edge('delayed opener: fixed store path unavailable');
  // No normal edge grants an in-flight old process access outside enrollment.
  // The explicit exception proves why a real admission boundary is required.
  if(exception==='old-name-opener'&&s.phase==='committed'&&!s.firstOpen&&!s.oldNameHandle)
    for(const held of ['legacy path','old db','old -wal','old -shm'])
      edge('delayed 0.9.92 opens '+held,{oldNameHandle:held});
  if(exception==='unenrolled'&&s.admitted&&!s.oldWrote)
    edge('unenrolled in-flight old write after commit',{oldBytes:s.oldBytes+1,oldWrote:true});
  if(((exception==='external-write'&&s.phase==='verified')||
      (exception==='late-write'&&s.phase==='healthy'))&&!s.oldWrote)
    edge('older generation changes after capture',{oldBytes:s.oldBytes+1,oldWrote:true});
  if(exception==='late-path'&&!s.actors&&is(s,'code-quarantined','healthy'))
    for(const state of ['prechecked','loaded'])
      edge('test delayed '+state,{actors:{path:'raw-cli',state},actorUsed:true});

  if(s.mustRepair&&!s.commit){ abort(); return out; }
  switch(s.phase){
    case 'idle':go('interlocked',{lock:true});break;
    case 'interlocked':go('sentinel',{sentinel:true});break;
    case 'sentinel':go('intent');break;
    case 'intent':go('stopped');break; // tmux/raw processes are not cleared by this action.
    case 'stopped':go('service-masked',{serviceMask:true});break;
    case 'service-masked':go('timer-masked',{timerMask:true});break;
    case 'timer-masked':go('all-masked',{shimMask:true});break;
    case 'all-masked':
      if(guard(s)||mutation==='fence-re-census')go('fenced');else abort();
      break;
    case 'fenced':
      if(!guard(s)&&mutation!=='fence-re-census')abort();
      else{
        go('captured',{captured:s.oldBytes});
        if(s.actors?.state==='handle'&&!s.oldWrote)
          edge('copy crosses an acknowledged legacy write',{phase:'captured',captured:s.oldBytes,
            oldBytes:s.oldBytes+1,oldWrote:true,mixedCapture:true});
      }
      break;
    case 'captured':go('copied',{candidate:s.captured});break;
    case 'copied':
      abort();
      go('verified',{candidate:mutation==='candidate-integrity'?null:s.candidate});
      break;
    case 'verified':
      if(guard(s)||mutation==='final-proof')go('compared',{staleCompare:!same(s)});else abort();
      break;
    case 'compared':go('selection-intent');break;
    case 'selection-intent':go('code-quarantined',{legacyCode:false});break;
    case 'code-quarantined':go('old-quarantined',{oldName:'offline',legacyPath:'vacant'});break;
    case 'old-quarantined':go('tombstoned',{legacyPath:'tombstone'});break;
    case 'tombstoned':go('selected',{chosen:'new'});break;
    case 'selected':
      if(guard(s)&&s.legacyPath==='tombstone'&&!s.legacyCode)go('post-selected');else abort();
      break;
    case 'post-selected':
      abort();
      go('healthy',{privateHealth:true,ack:mutation==='private-health'});
      break;
    case 'healthy':
      if(guard(s)&&s.privateHealth&&s.legacyPath==='tombstone'&&!s.legacyCode)go('committed',{commit:true});else abort();
      break;
    case 'committed':
      if(mutation==='forward-only')abort();
      if(!s.privateHealth)edge('committed private health',{privateHealth:true});
      else if(s.oldNameHandle||busy(s))edge('candidate first-open: legacy holder, refuses without writes');
      else if(!s.firstOpen)edge('candidate first-open: no legacy holder',{firstOpen:true});
      else go('admitted',{admitted:true,serviceMask:false,shimMask:false,lock:false,timer:false});
      break;
  }
  return out;
}

function fault(s) {
  if(s.recoveryRan)return 'masked legacy housekeeping';
  if(s.maintenanceTouched)return 'maintenance touched protected state';
  if(s.mixedCapture)return 'snapshot mixed two old generations';
  if(s.staleCompare)return 'selection accepted a stale old capture';
  if(s.ack&&!s.commit)return 'candidate effect before commit';
  if(s.handback!==null&&s.oldBytes!==s.handback)return 'abort lost an old write';
  if(s.commit&&(s.chosen!=='new'||s.oldName!=='offline'||s.legacyPath!=='tombstone'||s.legacyCode))return 'commit rolled back or exposed old paths';
  if(s.commit&&s.candidate===null)return 'committed incomplete candidate';
  if(s.commit&&s.candidate!==s.oldBytes)return 'committed candidate omits an acknowledged old write';
  if(s.admitted&&(!s.commit||!s.privateHealth||!s.firstOpen||s.timer))return 'unsafe admission';
}
const step=(s,name,mutation='',exception='')=>{
  const found=edges(s,mutation,exception).find(([n])=>n===name);
  assert.ok(found, s.phase+': missing '+name);
  return found[1];
};
const through=(phase,s=initial,mutation='',exception='')=>phases.slice(idx[s.phase]+1,idx[phase]+1)
  .reduce((state,p)=>step(p==='admitted'&&!state.firstOpen
    ? step(state,'candidate first-open: no legacy holder',mutation,exception) : state,p,mutation,exception),s);
function explore(mutation='',exception=''){
  const paths=[{s:initial,path:[]}],seen=new Set(),cuts=new Set();
  let transitions=0,admitted=0,aborted=0;
  for(let i=0;i<paths.length;i++){
    const {s,path}=paths[i], key=JSON.stringify(s);
    if(seen.has(key))continue;seen.add(key);
    if(s.phase==='admitted')admitted++;
    if(s.phase==='aborted')aborted++;
    const violation=fault(s);
    if(violation)return {violation,path};
    for(const [name,state] of edges(s,mutation,exception)){
      transitions++;
      if(/^(crash|reboot) at /.test(name))cuts.add(name);
      paths.push({s:state,path:[...path,name]});
    }
  }
  return {states:seen.size,transitions,cuts:cuts.size,admitted,aborted};
}

test('bounded path exploration checks every crash/reboot cut',()=>{
  const r=explore();
  assert.equal(r.violation,undefined,JSON.stringify(r));
  assert.equal(r.cuts,phases.length*2);
  assert.ok(r.admitted&&r.aborted);
  console.log('attended model: '+JSON.stringify(r));
});
for(const verb of ['backup','restore'])test(verb+' refuses without mutating from interlock to durable commit',()=>{
  for(const phase of phases.slice(idx.interlocked,idx.committed+1)){
    const s=through(phase);
    assert.deepEqual(step(s,'new '+verb+': refused'),s,phase);
    const lost=step(s,'reboot at '+phase);
    if(s.sentinel)assert.deepEqual(step(lost,'new '+verb+': refused'),lost,phase);
  }
  // A durable commit does not open production until health and explicit admission.
  const committed=through('committed');
  assert.equal(committed.admitted,false);
});
test('prechecked service, timer, raw CLI, tmux and wake paths survive stop and block recensus even without FDs',()=>{
  for(const path of oldProcesses){
    const before=step(initial,'pre-intent '+path+' prechecked');
    const s=through('all-masked',before);
    assert.equal(s.actors.path,path);
    assert.equal(s.actors.state,'prechecked');
    assert.equal(step(s,'aborted').chosen,'old');
  }
});
test('wake shim may launch an old recovery helper before masks, never after',()=>{
  const early=step(through('intent'),'wake shim: old recovery helper before mask');
  assert.equal(step(through('all-masked',early),'aborted').chosen,'old');
  const late=through('all-masked');
  assert.deepEqual(step(late,'wake shim: masked'),late);
});
test('quarantine hides code first, then tombstones the old store name, then selects one generation',()=>{
  const code=through('code-quarantined'), old=step(code,'old-quarantined'), dead=step(old,'tombstoned');
  assert.equal(old.chosen,'old');assert.equal(old.legacyPath,'vacant');
  const delayed=step(code,'test delayed prechecked','','late-path');
  assert.deepEqual(step(delayed,'delayed opener: former code path unavailable'),delayed);
  const loaded=step(dead,'test delayed loaded','','late-path');
  assert.deepEqual(step(loaded,'delayed opener: fixed store path unavailable'),loaded);
  assert.equal(step(dead,'selected').chosen,'new');
});
test('post-selection and unconditional precommit each recheck for participants',()=>{
  for(const phase of ['selected','healthy']){
    const s=step(through(phase),'test delayed loaded','','late-path');
    assert.equal(step(s,'aborted').chosen,'old');
  }
});
test('precommit detects an intervening old write even without a crash or lost lock',()=>{
  const healthy=through('healthy');
  const changed=step(healthy,'older generation changes after capture','','late-write');
  assert.ok(changed.lock&&changed.privateHealth);
  assert.ok(!edges(changed).some(([name])=>name==='committed'));
  const returned=step(changed,'aborted');
  assert.equal(returned.oldBytes,1);
  assert.equal(returned.chosen,'old');
});
test('crash resume takes recensus and redigest before a previous proof can be reused',()=>{
  const candidate=step(through('verified'),'older generation changes after capture','','external-write');
  const interrupted=step(candidate,'crash at verified');
  const resumed=step(interrupted,'resume: recensus and redigest');
  assert.equal(resumed.mustRepair,true);
  const returned=step(resumed,'aborted');
  assert.equal(returned.oldBytes,1);
  assert.equal(returned.chosen,'old');
});
test('candidate-matching sentinel does not grant admission before commit',()=>{
  for(const phase of phases.slice(idx.sentinel,idx.committed)){
    const s=through(phase);
    assert.deepEqual(step(s,'matching candidate: no committed admission'),s);
    assert.equal(s.admitted,false);
  }
});
test('timer tries every cut and reboot; old enablement returns only after abort',()=>{
  for(const phase of phases.slice(0,-1)){
    const s=through(phase);
    for(const v of [s,step(s,'reboot at '+phase)]){
      const e=edges(v).find(([name])=>name.startsWith('timer:'));
      assert.ok(e,phase);assert.equal(e[1].chosen,v.chosen);assert.equal(e[1].oldBytes,v.oldBytes);
    }
  }
  assert.equal(step(through('copied'),'aborted').timer,true);
  assert.equal(through('admitted').timer,false);
});
test('candidate refuses first production open if delayed 0.9.92 is holding any old name after commit',()=>{
  const committed=through('committed');
  for(const held of ['legacy path','old db','old -wal','old -shm']){
    const delayed=step(committed,'delayed 0.9.92 opens '+held,'','old-name-opener');
    const refused=step(delayed,'candidate first-open: legacy holder, refuses without writes');
    assert.deepEqual(refused,delayed);
    assert.equal(refused.oldBytes,committed.oldBytes);
    assert.equal(refused.candidate,committed.candidate);
    assert.ok(!refused.firstOpen&&!refused.admitted);
  }
});
test('unenrolled in-flight residual can really lose an acknowledged old write',()=>{
  const r=explore('','unenrolled');
  assert.equal(r.violation,'committed candidate omits an acknowledged old write',JSON.stringify(r));
  assert.ok(r.path.includes('unenrolled in-flight old write after commit'));
});
for(const [gate,expected,exception] of [
  ['fence-re-census','snapshot mixed two old generations'],
  ['final-proof','selection accepted a stale old capture','external-write'],
  ['handback','abort lost an old write'],
  ['candidate-integrity','committed incomplete candidate'],
  ['private-health','candidate effect before commit'],
  ['forward-only','commit rolled back or exposed old paths']
])test('data invariant control: '+gate,()=>{
  const r=explore(gate,exception);
  assert.equal(r.violation,expected,JSON.stringify(r));
});
for(const [gate,expected] of [['masks','masked legacy housekeeping'],['maintenance','maintenance touched protected state']])
  test('wiring check only: '+gate,()=>assert.equal(explore(gate).violation,expected));
