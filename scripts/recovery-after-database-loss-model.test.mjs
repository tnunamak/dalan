// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';

// Independent storage writes and provider observations are modeled separately.
// An old worker's direct provider access is outside the Dalan claim endpoint.
const phases=['evidence','accepted','sealed','fenced','staged','reconciled','selected','ready'];
const initial={phase:'evidence',loss:1,floor:0,epoch:1,route:'closed',oldRoute:true,
  record:true,evidence:0,confirmed:-1,display:null,write:null,crashed:false,writer:false,
  retiredProvider:false,providerEffect:false,receipt:false,proof:-1,managedIntent:false,
  sentManaged:false,ackedManaged:false,admittedOld:false,freshCalls:0,duplicate:false,unsafeFresh:false,
  returned:false,servedArchive:false};
function edges(s,defect){
  const out=[];
  const add=(name, delta={})=>out.push([name,{...s,...delta}]);
  const go=(phase,delta={})=>add(phase,{phase,...delta});
  if(!s.retiredProvider&&!s.providerEffect)
    add('offline worker acts via its provider grant',{providerEffect:true,proof:-1,receipt:false});
  if(s.crashed){
    add('reread durable state',{crashed:false,write:null,writer:s.phase==='ready'&&s.record&&s.route==='open'&&!s.oldRoute});
    return out;
  }
  add('crash at '+s.phase,{crashed:true,write:null,writer:false});
  if(s.record)add('independent record unavailable',{record:false,writer:false,proof:-1});
  else add('independent record available',{record:true,writer:s.phase==='ready'&&s.route==='open'&&!s.oldRoute});
  if(s.evidence===0&&['evidence','accepted'].includes(s.phase))
    add('new evidence after display',{evidence:1});
  if(s.loss===1)add('second loss at '+s.phase,{phase:'evidence',loss:2,epoch:s.floor+1,
    oldRoute:true,route:'closed',writer:false,confirmed:-1,display:null,write:null,
    proof:-1,evidence:0,returned:false});
  if(s.display&&s.phase==='accepted'&&s.confirmed!==s.evidence)
    go('evidence',{confirmed:-1,display:null,write:null});
  if(s.phase==='evidence'&&s.record)go('accepted',{confirmed:s.evidence,
    display:{min:defect==='count-only-backup'?1:2,unknown:true}});
  if(s.phase==='accepted'&&s.record&&(s.confirmed===s.evidence||defect==='seal-cached-screen')){
    if(s.write===null)add('begin seal write',{write:'seal'});
    if(s.write==='seal'){
      add('torn seal write',{write:null});
      go('sealed',{write:null,floor:s.epoch});
    }
  }
  if(s.phase==='sealed'&&s.record){
    if(s.write===null)add('begin separate route fence write',{write:'fence'});
    if(s.write==='fence'){
      add('torn route fence write',{write:null});
      go('fenced',{write:null,oldRoute:defect==='seal-is-fence'});
    }
  }
  if(s.phase==='fenced'&&s.record)go('staged');
  if(s.phase==='staged'&&s.record)go('reconciled');
  if(s.phase==='reconciled'&&s.record)go('selected');
  if(s.phase==='selected'&&s.record&&s.floor===s.epoch&&(!s.oldRoute||defect==='seal-is-fence'))
    go('ready',{writer:true,route:'open'});
  if(!s.retiredProvider)add('provider confirms old grants and renewal paths removed',{retiredProvider:true});
  if(s.providerEffect&&!s.receipt&&s.record)add('provider receipt found',{receipt:true});
  if(s.phase==='ready'){
    if(s.writer){
      const suppliedEpoch=0, cachedEpoch=0;
      const expectedEpoch=defect==='cached-old-connection'?cachedEpoch:s.floor;
      add('old connection submits with cached authorization',{admittedOld:suppliedEpoch===expectedEpoch});
    }
    if(!s.returned)add('old database returned',{returned:true});
    else if(defect==='archive-auto-select'&&s.writer)add('discovery selects returned archive',{servedArchive:true});
    if(s.writer&&s.record&&s.retiredProvider&&!s.providerEffect&&s.proof!==s.epoch)
      add('provider definitively confirms not applied',{proof:s.epoch});
    if(s.writer&&s.record&&s.retiredProvider&&s.proof===s.epoch&&!s.managedIntent)
      add('persist stable outside intent',{managedIntent:true});
    const safe=s.writer&&s.record&&s.retiredProvider&&s.proof===s.epoch&&s.managedIntent&&!s.providerEffect;
    const lostReply=s.writer&&s.record&&s.retiredProvider&&s.providerEffect&&!s.receipt;
    if(!s.sentManaged&&(safe||(defect==='fresh-id-on-missing-receipt'&&lostReply)||
      (defect==='provider-first'&&s.writer&&s.record&&s.retiredProvider&&s.proof===s.epoch&&!s.providerEffect)))
      add('provider call',{sentManaged:true,providerEffect:true,freshCalls:s.freshCalls+1,
        duplicate:s.providerEffect,unsafeFresh:!safe});
    if(s.sentManaged&&s.writer&&s.record&&(s.receipt||defect==='ack-before-record')&&!s.ackedManaged)
      add('acknowledge recorded receipt',{ackedManaged:true});
  }
  return out;
}
function violation(s){
  if(s.display&&(s.display.min<2||!s.display.unknown))return 'loss understated';
  if(s.phase==='sealed'&&s.confirmed!==s.evidence)return 'sealed stale confirmation';
  if(s.writer&&(s.phase!=='ready'||s.floor!==s.epoch||!s.record||s.route!=='open'||s.oldRoute))
    return 'writer admitted without durable route fence';
  if(s.admittedOld)return 'old connection accepted';
  if(s.servedArchive)return 'returned archive served';
  if(s.duplicate)return 'missing receipt caused a duplicate';
  if(s.unsafeFresh)return 'outside call without witness intent or proof';
  if(s.ackedManaged&&!s.receipt)return 'outside effect acknowledged without durable receipt';
}
function explore(defect=''){
  const seen=new Set(),queue=[[initial,[]]],cuts=new Set(),losses=new Set(),offline=new Set();
  let transitions=0,second=false,ack=false,held=false,archive=false;
  for(let i=0;i<queue.length;i++){
    const [s,trace]=queue[i],key=JSON.stringify(s);
    if(seen.has(key))continue;
    seen.add(key);
    const problem=violation(s);
    if(problem)return {problem,trace};
    second ||= s.loss===2&&s.writer;
    ack ||= s.ackedManaged;
    held ||= s.writer&&s.providerEffect&&!s.receipt&&s.freshCalls===0;
    archive ||= s.returned&&!s.servedArchive;
    for(const [name,t] of edges(s,defect)){
      transitions++;
      if(name.startsWith('crash at '))cuts.add(s.phase);
      if(name.startsWith('second loss at '))losses.add(s.phase);
      if(name.startsWith('offline worker acts'))offline.add(s.phase);
      const next=JSON.stringify(t);
      if(next!==key&&!seen.has(next))queue.push([t,[...trace,name]]);
    }
  }
  return {states:seen.size,transitions,cuts,losses,offline,second,ack,held,archive};
}
test('a second loss and offline worker both reach every durable phase without replay',()=>{
  const r=explore();
  assert.equal(r.problem,undefined);
  for(const reached of [r.cuts,r.losses,r.offline])assert.deepEqual([...reached].sort(),[...phases].sort());
  assert.ok(r.second&&r.ack&&r.held&&r.archive);
  console.log('database-loss recovery:',r.states,'states,',r.transitions,'transitions');
});
for(const [defect,problem] of [
  ['count-only-backup','loss understated'],
  ['seal-cached-screen','sealed stale confirmation'],
  ['seal-is-fence','writer admitted without durable route fence'],
  ['cached-old-connection','old connection accepted'],
  ['archive-auto-select','returned archive served'],
  ['fresh-id-on-missing-receipt','missing receipt caused a duplicate'],
  ['provider-first','outside call without witness intent or proof'],
  ['ack-before-record','outside effect acknowledged without durable receipt'],
]){
  test('counterexample: '+defect,()=>{
    const r=explore(defect);
    assert.equal(r.problem,problem,JSON.stringify(r.trace));
    assert.ok(r.trace.length);
  });
}
