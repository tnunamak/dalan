// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
// Bounded design model; no host, systemd, live Store or actual upgrade calls.
import assert from 'node:assert/strict';
import {test} from 'node:test';

// Durable barriers: idle, reserve, stopped, masked, census, locked, fenced,
// captured, copied, verified, compared, selected, healthy, committed, admitted, aborted.
const initial={p:0,old:0,cap:-1,image:-1,selected:'old',mask:false,lock:false,fence:false,
  fd:false,verified:false,healthy:false,live:false,private:false,committed:false,newAck:false,
  crashAt:-1,cuts:0,short:false,late:false,bad:false,hook:false,oldOpen:false,helper:false,
  cliWrite:false,half:false,abortedOld:-1,timer:false};
const guards={
  reserve:'reserve bypass',
  mask:'legacy recovery hook ran',
  'fd-census':'open descriptor at freeze',
  lock:'second updater entered freeze',
  fence:'old server opened frozen data',
  'recovery-envelope':'old server opened frozen data',
  compare:'lost acknowledged old write',
  verify:'selected unverified bytes',
  atomic:'split active generation',
  private:'admission before commit',
  health:'committed without private health',
  'no-old-rollback':'old selected after commit',
  'abort-bytes':'abort changed old bytes',
  'new-cli':'new CLI wrote while fenced',
  timer:'automation timer reopened without owner',
};
function next(s,remove='',legacyException=false){
  const out=[];
  const add=(name,d)=>out.push({name,s:{...s,...d}});
  const to=(p,d={})=>add('phase '+p,{...d,p});
  const off=g=>remove===g;
  const abort=()=>to(15,{selected:'old',mask:false,lock:false,fence:false,oldOpen:false,
    abortedOld:s.old,old:s.old+Number(off('abort-bytes'))});
  if(s.p>=0&&s.p<16&&s.crashAt<0&&!s.cuts){
    for(const name of ['crash','reboot']){
      add(name+' after '+s.p,{crashAt:s.p,cuts:1,lock:false,live:false});
    }
  }
  if(s.crashAt>=0){
    const p=s.p===12 ? 11 : s.p===14 ? 13 : s.p;
    add('reconcile '+s.crashAt,{p,crashAt:-1,lock:p>=5&&p<=13&&!off('lock')});
  }
  if(s.p>=3&&s.p<=13&&!s.committed&&!s.mask&&!s.hook) add('scheduled legacy pre-start',{hook:true});
  if(s.p>=6&&s.p<=12&&!s.fence&&s.selected==='old'&&!s.oldOpen) add('accidental old server start',{oldOpen:true});
  if(s.p>=6&&s.p<=12&&s.fence&&off('recovery-envelope')) add('legacy recover consumes native-shaped prepared journal',{fence:false});
  if(s.p>=6&&s.p<=12&&!s.lock&&!s.helper&&s.crashAt<0) add('delayed legacy updater gets native lock',{helper:true});
  if(s.p>=6&&s.p<=12&&s.fd&&!s.late) add('held descriptor writes after census',{old:s.old+1,late:true});
  if(s.p>=6&&s.p<=12&&off('new-cli')&&!s.cliWrite) add('new backup or restore bypasses fence',{cliWrite:true});
  if(legacyException&&s.p===10&&!s.late) add('exception: manually invoke old 0.9.92 restore after final digest',{old:s.old+1,late:true});
  if(s.p===11&&!s.private&&!s.newAck) add('new health process admits prematurely',{newAck:true});
  if(s.crashAt>=0)return out;
  if(s.p===14){
    if(!s.newAck)add('acknowledge new write',{newAck:true});
    if(s.newAck&&off('no-old-rollback'))abort();
  }
  switch(s.p){
    case 0:
      if(!s.short)add('space or inode reserve unavailable',{short:true});
      if(!s.short||off('reserve'))to(1);
      break;
    case 1: to(2); break;
    case 2:
      if(!s.fd)add('discover existing descriptor or restart in stop-to-mask gap',{fd:true});
      to(3,{mask:!off('mask')}); break;
    case 3: if(s.fd&&!off('fd-census'))abort();else to(4);break;
    case 4: to(5,{lock:!off('lock')}); break;
    case 5: to(6,{fence:!off('fence')}); break;
    case 6: to(7,{cap:s.old}); break;
    case 7:
      if(!s.late)add('detectable side-domain change before final digest',{old:s.old+1,late:true});
      to(8,{image:s.cap}); break;
    case 8:
      if(!s.bad)add('migration integrity failure',{bad:true});
      if(s.bad&&!off('verify'))abort();else to(9,{verified:!s.bad}); break;
    case 9: if(s.cap!==s.old&&!off('compare'))abort();else to(10); break;
    case 10: to(11,{selected:'new',half:off('atomic'),private:!off('private')}); break;
    case 11:
      abort();
      if(!off('health'))to(12,{healthy:true,live:true});else to(12,{live:true});
      break;
    case 12: abort();if(s.live)to(13,{committed:true});break;
    case 13:
      if(!s.live)add('forward-only re-probe of committed candidate',{live:true});
      else to(14,{mask:false,lock:false,timer:off('timer')});
      break;
  }
  return out;
}
function broken(s){
  if(s.short&&s.p>=2&&s.p<15)return 'reserve bypass';
  if(s.hook)return 'legacy recovery hook ran';
  if(s.fd&&s.p>=4&&s.p<15)return 'open descriptor at freeze';
  if(s.helper)return 'second updater entered freeze';
  if(s.oldOpen)return 'old server opened frozen data';
  if(s.cliWrite)return 'new CLI wrote while fenced';
  if(s.half)return 'split active generation';
  if(s.selected==='new'&&!s.verified)return 'selected unverified bytes';
  if(s.selected==='new'&&s.image!==s.old)return 'lost acknowledged old write';
  if(s.newAck&&!s.committed)return 'admission before commit';
  if(s.committed&&!s.healthy)return 'committed without private health';
  if(s.committed&&s.selected!=='new')return 'old selected after commit';
  if(s.p===14&&s.crashAt<0&&!s.live)return 'opened without current private health';
  if(s.p===15&&s.old!==s.abortedOld)return 'abort changed old bytes';
  if(s.timer)return 'automation timer reopened without owner';
}
function explore(remove='',legacyException=false){
  const todo=[{s:initial,trace:[]}],seen=new Set(),cuts=new Set();let edges=0,aborts=0,admitted=0;
  for(let i=0;i<todo.length;i++){
    const {s,trace}=todo[i],key=JSON.stringify(s);
    if(seen.has(key))continue;seen.add(key);
    if(s.p===14)admitted++;
    if(s.p===15)aborts++;
    const violation=broken(s);
    if(violation)return {violation,trace,states:seen.size,edges};
    for(const e of next(s,remove,legacyException)){
      edges++;if(/^(crash|reboot) /.test(e.name))cuts.add(e.name);
      todo.push({s:e.s,trace:[...trace,e.name]});
    }
  }
  return {states:seen.size,edges,cuts:[...cuts].sort(),aborts,admitted};
}
test('attended migration preserves generations at every modeled crash or reboot boundary',()=>{
  const r=explore();assert.equal(r.violation,undefined,JSON.stringify(r));
  assert.equal(r.cuts.length,32);assert.ok(r.aborts&&r.admitted);
  console.log(`attended model: ${r.states} states, ${r.edges} transitions, ${r.cuts.length} crash/reboot boundary events, ${r.aborts} aborted states, ${r.admitted} admitted states`);
});
for(const [gate,expected] of Object.entries(guards))test('negative control: '+gate,()=>{
  const r=explore(gate);assert.equal(r.violation,expected,JSON.stringify(r));
});
test('a manually invoked old CLI restore after final digest remains an exception',()=>{
  const r=explore('',true);assert.equal(r.violation,'lost acknowledged old write',JSON.stringify(r));
  assert.ok(r.trace.some(step=>step.startsWith('exception:')));
});
