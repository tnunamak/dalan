// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
// Bounded state model only; no systemd, filesystem or live upgrade effects.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const phases=['idle','intent','stopped','service-masked','timer-masked','all-masked',
  'census','locked','sentinel-written','fenced','captured','copied','verified','compared',
  'selection-intent','old-quarantined','selected','post-selection-proof','healthy',
  'committed','admitted','aborted'];
const at=Object.fromEntries(phases.map((p,i)=>[p,i]));
const initial={phase:'idle',serviceMask:false,timerMask:false,shimMask:false,lock:false,
  fenceRelease:null,oldName:'live',oldBytes:0,cap:null,oldHandle:false,updateHelper:false,wrote:false,
  selected:'old',complete:false,post:false,health:false,commit:false,admission:false,
  newAck:false,crashed:false,cut:false,repair:false,handback:null,split:false,
  maintenanceTouched:false,recoveryTouched:false,timerEnabled:true};
const is=(s,a,b=a)=>at[a]<=at[s.phase]&&at[s.phase]<=at[b];
const active=s=>is(s,'intent','committed');

function next(s,remove='',exception=false){
  const out=[];
  const off=x=>remove===x;
  const edge=(name,state={})=>out.push({name,s:{...s,...state}});
  const to=(phase,state={})=>edge(phase,{...state,phase});
  const abort=()=>to('aborted',{selected:'old',oldName:'live',handback:s.oldBytes,
    oldBytes:s.oldBytes+Number(off('preserve-handback')),fenceRelease:null,
    serviceMask:false,timerMask:false,shimMask:false,lock:false,
    admission:false,health:false,timerEnabled:true,repair:false});
  // Recovery repeats barriers; it never trusts a lost process-local lock or health.
  if(!s.cut){
    for(const action of ['crash','reboot'])edge(action+' at '+s.phase,{
      cut:true,crashed:true,lock:false,health:false,admission:false,
    });
  }
  if(s.crashed){
    const phase=s.phase==='admitted'?'committed':s.phase==='healthy'?'post-selection-proof':s.phase;
    if(is(s,'sentinel-written','post-selection-proof')&&!s.commit&&
       (s.oldHandle||(s.cap!==null&&s.cap!==s.oldBytes))){
      // Still fenced with a suspect old generation; the resumed locked path aborts.
      to(phase,{crashed:false,lock:true,repair:true});
    }else to(phase,{crashed:false,lock:is(s,'locked','committed')||s.commit});
  }

  // P1-D: queued activation is modeled even while the timer unit is masked,
  // just after reboot, and after reopening with the timer intentionally disabled.
  if(s.timerMask&&s.serviceMask){
    edge('update timer fires: updater and service masked',
      off('masks')?{recoveryTouched:true}:{});
  }else if(s.serviceMask){
    edge('update timer fires: updater may start, service masked',{updateHelper:true});
  }else if(s.timerEnabled&&s.oldName==='live'){
    edge('update timer fires: ordinary old startup before full masks',{oldHandle:true,updateHelper:true});
  }else edge('update timer fires: updater disabled or candidate-only');

  // P1-A: raw old binary does not rely on systemd. Before a readable sentinel
  // it may open the old generation; afterwards an existing handle can still write.
  if(is(s,'census','committed')&&!s.fenceRelease&&s.oldName==='live'&&!s.oldHandle)
    edge('manually start 0.9.92 against old database',{oldHandle:true});
  if(s.fenceRelease)
    edge('manually start 0.9.92: version mismatch refuses before open');
  if(s.oldHandle&&!s.wrote&&active(s)&&!s.commit)
    edge('previously opened legacy descriptor acknowledges write',
      {oldBytes:s.oldBytes+1,wrote:true});
  if(s.updateHelper&&is(s,'stopped','locked'))
    edge('old updater exits before interlock check',{updateHelper:false});
  if(s.oldHandle&&is(s,'stopped','locked'))
    edge('old process closes after servicing old generation',{oldHandle:false});

  if(s.fenceRelease){
    for(const verb of ['backup','restore']){
      edge('new CLI '+verb+(s.lock?': interlock busy; refuses':': takes interlock; sentinel refuses'),
        off('cli-interlock')?{maintenanceTouched:true}:{});
    }
  }
  if(exception&&is(s,'compared','selection-intent')&&!s.wrote)
    edge('forbidden command: hand-run old 0.9.92 restore before quarantine',
      {oldBytes:s.oldBytes+1,wrote:true});
  if(exception&&is(s,'old-quarantined','committed'))
    edge('forbidden command: hand-run old CLI cannot resolve quarantined generation');
  if(s.crashed)return out;

  switch(s.phase){
    case 'idle': to('intent');break;
    case 'intent':to('stopped',{oldHandle:false});break;
    case 'stopped':to('service-masked',{serviceMask:true});break;
    case 'service-masked':to('timer-masked',{timerMask:true});break;
    case 'timer-masked':to('all-masked',{shimMask:true});break;
    case 'all-masked':
      if(s.oldHandle||s.updateHelper)abort();else to('census');break;
    case 'census':
      if(s.oldHandle||s.updateHelper)abort();else to('locked',{lock:true});break;
    case 'locked':
      // The publishing check is after durable sentinel write, not merely before it.
      if(!s.lock||s.updateHelper||!s.serviceMask||!s.timerMask||!s.shimMask)abort();
      else to('sentinel-written',{fenceRelease:'candidate'});
      break;
    case 'sentinel-written':
      if((s.oldHandle||s.repair)&&!off('fence-re-census'))abort();else to('fenced');break;
    case 'fenced':
      if(s.repair&&!off('fence-re-census'))abort();else to('captured',{cap:s.oldBytes});break;
    case 'captured':to('copied');break;
    case 'copied':
      abort(); // failed verification or incomplete/torn candidate
      to('verified',{complete:!off('candidate-integrity')});
      break;
    case 'verified':
      if((s.oldHandle||s.oldBytes!==s.cap||s.repair)&&!off('final-proof'))abort();
      else to('compared');
      break;
    case 'compared':to('selection-intent');break;
    case 'selection-intent':
      to('old-quarantined',{oldName:'quarantine'});break;
    case 'old-quarantined':
      to('selected',{selected:'new',split:off('atomic-selection')});
      break;
    case 'selected':
      if((s.oldHandle||s.oldBytes!==s.cap||s.repair)&&!off('post-selection-proof'))abort();
      else to('post-selection-proof',{post:true});
      break;
    case 'post-selection-proof':
      if(s.repair&&!off('post-selection-proof'))abort();
      else {
        abort(); // failed private health, no public writes
        to('healthy',{health:true,...(off('private-admission')?{newAck:true}:{})});
      }
      break;
    case 'healthy':
      if(s.oldHandle||s.repair||s.oldBytes!==s.cap) {
        if(!off('post-selection-proof'))abort();
      }else to('committed',{commit:true});
      if(off('post-selection-proof')&&(s.oldHandle||s.repair||s.oldBytes!==s.cap))
        to('committed',{commit:true});
      break;
    case 'committed':
      if(off('forward-only'))abort();
      if(!s.health)edge('probe committed candidate privately',{health:true});
      else to('admitted',{admission:true,serviceMask:false,shimMask:false,
        lock:false,timerEnabled:false});
      break;
    case 'admitted':
      if(!s.newAck)edge('acknowledge candidate write',{newAck:true});
      break;
  }
  return out;
}

function invariant(s){
  if(s.recoveryTouched)return 'legacy recovery housekeeping ran during masks';
  if(s.maintenanceTouched)return 'new CLI touched fenced data';
  if(s.split)return 'active generation was not selected as one unit';
  if(s.handback!==null&&s.oldBytes!==s.handback)return 'abort lost an old write';
  if(s.commit&&(s.selected!=='new'||s.oldName!=='quarantine'))return 'rollback after commit';
  if(s.newAck&&!s.commit)return 'candidate write before commit';
  if(s.admission&&(!s.commit||!s.health||!s.post))return 'admission without proof';
  if(s.commit&&!s.complete)return 'commit selected an incomplete generation';
  if(s.commit&&s.oldBytes!==s.cap)return 'commit lost an acknowledged old write';
  if(is(s,'sentinel-written','admitted'))assert.equal(s.fenceRelease,'candidate');
}

function explore(remove='',exception=false){
  let edges=0,aborts=0,admitted=0;
  const todo=[{s:initial,trace:[]}],seen=new Set(),cuts=new Set(),events=new Set();
  for(let i=0;i<todo.length;i++){
    const {s,trace}=todo[i], key=JSON.stringify(s);
    if(seen.has(key))continue;seen.add(key);
    if(s.phase==='admitted')admitted++;
    if(s.phase==='aborted')aborts++;
    const violation=invariant(s);
    if(violation)return {violation,trace,states:seen.size,edges};
    for(const e of next(s,remove,exception)){
      edges++;events.add(e.name);
      if(/^(crash|reboot) at /.test(e.name))cuts.add(e.name);
      todo.push({s:e.s,trace:[...trace,e.name]});
    }
  }
  return {states:seen.size,edges,cuts:[...cuts].sort(),aborts,admitted,events};
}
const step=(s,name,remove='',exception=false)=>{
  const event=next(s,remove,exception).find(e=>e.name===name);
  assert.ok(event,`missing ${name} from ${s.phase}`);
  return event.s;
};
const until=(phase,remove='')=>phases.slice(1,at[phase]+1).reduce((s,name)=>step(s,name,remove),initial);

test('attended migration checks every reachable single crash/reboot cut',()=>{
  const r=explore();assert.equal(r.violation,undefined,JSON.stringify(r));
  assert.equal(r.cuts.length,phases.length*2);assert.ok(r.aborts&&r.admitted);
  console.log(`attended model: ${r.states} states, ${r.edges} transitions, ${r.cuts.length} crash/reboot events, ${r.aborts} aborted states, ${r.admitted} admitted states`);
});
test('A: old server opens after census; publication re-census aborts without losing its write',()=>{
  const opened=step(until('locked'),'manually start 0.9.92 against old database');
  const fenced=step(opened,'sentinel-written');
  const wrote=step(fenced,'previously opened legacy descriptor acknowledges write');
  const stopped=step(wrote,'aborted');
  assert.equal(stopped.oldBytes,1);
  assert.equal(stopped.selected,'old');
  assert.equal(invariant(stopped),undefined);

  // A weakened re-census really can let that handle write after the capture.
  let late=step(step(fenced,'fenced','fence-re-census'),'captured','fence-re-census');
  late=step(late,'previously opened legacy descriptor acknowledges write','fence-re-census');
  for(const name of ['copied','verified','aborted'])late=step(late,name,'fence-re-census');
  assert.equal(late.oldBytes,1);
});
for(const verb of ['backup','restore']){
  test(`B/C: new CLI ${verb} refuses at every fenced cut, before and after reboot`,()=>{
    for(const phase of phases.slice(at['sentinel-written'],at.admitted+1)){
      const s=until(phase);
      for(const v of [s,step(s,'reboot at '+phase)]){
        const label='new CLI '+verb+(v.lock?': interlock busy; refuses':': takes interlock; sentinel refuses');
        assert.deepEqual(step(v,label),v);
      }
    }
  });
}
test('C: old offline CLI is forbidden; post-selector proof rescues a pre-quarantine write',()=>{
  let s=until('selection-intent');
  s=step(s,'forbidden command: hand-run old 0.9.92 restore before quarantine','',true);
  s=step(step(s,'old-quarantined'),'selected');
  assert.equal(s.oldName,'quarantine');
  assert.deepEqual(step(s,'forbidden command: hand-run old CLI cannot resolve quarantined generation','',true),s);
  s=step(s,'aborted');
  assert.equal(s.oldBytes,1);
  assert.equal(s.oldName,'live');
  assert.equal(s.selected,'old');
  assert.equal(invariant(s),undefined);
});
test('D: queued update timer tries each phase and immediately after reboot',()=>{
  for(const phase of phases.slice(0,at.admitted+1)){
    const s=until(phase);
    for(const v of [s,step(s,'reboot at '+phase)]){
      const timer=next(v).filter(e=>e.name.startsWith('update timer fires:'));
      assert.equal(timer.length,1,phase);
      if(v.timerMask&&v.serviceMask)
        assert.match(timer[0].name,/updater and service masked/u);
      assert.equal(timer[0].s.selected,v.selected);
      assert.equal(timer[0].s.oldBytes,v.oldBytes);
    }
  }
});
for(const [gate,expected] of Object.entries({
  'candidate-integrity':'commit selected an incomplete generation',
  'atomic-selection':'active generation was not selected as one unit',
  'preserve-handback':'abort lost an old write',
  'private-admission':'candidate write before commit',
  'forward-only':'rollback after commit',
  'post-selection-proof':'commit lost an acknowledged old write',
})){
  test('data invariant control: '+gate,()=>{
    const r=explore(gate,gate==='post-selection-proof');
    assert.equal(r.violation,expected,JSON.stringify(r));
  });
}
for(const [gate,expected] of Object.entries({
  masks:'legacy recovery housekeeping ran during masks',
  'cli-interlock':'new CLI touched fenced data',
})){
  test('wiring check only: '+gate,()=>{
    const r=explore(gate);
    assert.equal(r.violation,expected,JSON.stringify(r));
  });
}
