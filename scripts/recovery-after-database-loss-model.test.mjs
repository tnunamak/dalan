// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';

const steps=['lost','accepted','fenced','staged','reconciled','selected','ready'];
const initial={phase:'lost',generation:0,floor:0,source:0,pending:1,writer:false,cut:false,confirmed:null,
  knownMissing:2,unknownGap:true,disclosed:null,oldAccepted:false,effectDuplicates:0,returnedLive:false,
  disabledGrant:true,returnedArchived:false,heldEffect:true,alreadySent:true,losses:1};
function moves(s,mutant) {
  const out=[];
  const add=(name,delta={})=>out.push([name,{...s,...delta}]);
  if(s.cut){
    add('recover durable phase',{cut:false,writer:s.phase==='ready'&&s.generation===s.floor});
    return out;
  }
  add('crash at '+s.phase,{cut:true,writer:false});
  if(s.phase==='lost')add('explicit confirmation',{phase:'accepted',confirmed:s.pending,
    disclosed:{min:mutant==='understate'?s.knownMissing-1:s.knownMissing,unknown:s.unknownGap}});
  if(s.phase==='accepted'&&s.confirmed===s.pending)add('seal independent authority floor',{phase:'fenced',floor:s.pending});
  if(s.phase==='fenced')add('stage verified immutable copy',{phase:'staged'});
  if(s.phase==='staged')add('hold ambiguous effects and grants',{phase:'reconciled',
    effectDuplicates:s.effectDuplicates+(mutant==='repeat-effect'&&s.alreadySent?1:0)});
  if(s.phase==='reconciled')add('select under current floor',{phase:'selected',generation:s.pending});
  if(s.phase==='selected'&&s.generation===s.floor)add('admit selected writer',{phase:'ready',writer:true});
  if(s.phase==='ready'){
    add('repeat exact operation returns same receipt');
    add('old connection submits pre-loss claim',{oldAccepted:mutant==='accept-old-claim'});
    add('unknown pre-loss lease submits late evidence',{oldAccepted:mutant==='accept-old-claim'});
    add('returned DB is isolated',{returnedArchived:true,returnedLive:mutant==='returned-live'});
    if(s.losses===1)add('second loss',{phase:'lost',source:s.generation,pending:s.generation+1,writer:false,
      confirmed:null,disclosed:null,returnedArchived:false,losses:2});
  }
  return out;
}
function violation(s){
  if(s.disclosed&&(s.disclosed.min<s.knownMissing||s.unknownGap&&!s.disclosed.unknown))return 'loss understated';
  if(s.writer&&(s.generation!==s.floor||s.phase!=='ready'||s.generation===s.source))return 'writer not independently fenced';
  if(s.oldAccepted)return 'old claim accepted';
  if(s.effectDuplicates||!s.heldEffect)return 'ambiguous or settled effect replayed';
  if(s.returnedLive)return 'returned Store served';
  if(!s.disabledGrant)return 'unproved authority revived';
}
function explore(mutant=''){
  const seen=new Set(),work=[[initial,[]]],cuts=new Set();let transitions=0,second=false,archive=false;
  for(let i=0;i<work.length;i++){
    const [s,path]=work[i],key=JSON.stringify(s);
    if(seen.has(key))continue;
    seen.add(key);
    const problem=violation(s);
    if(problem)return {problem,path};
    second||=s.phase==='ready'&&s.losses===2;
    archive||=s.returnedArchived;
    for(const [name,t] of moves(s,mutant)){
      transitions++;
      if(name.startsWith('crash at '))cuts.add(name.slice(9));
      const serialized=JSON.stringify(t);
      if(serialized!==key&&!seen.has(serialized))work.push([t,[...path,name]]);
    }
  }
  return {states:seen.size,transitions,cuts,second,archive};
}
test('genuine loss recovers under a new generation with every durable crash cut',()=>{
  const r=explore();
  assert.equal(r.problem,undefined);
  assert.deepEqual([...r.cuts].sort(),[...steps].sort());
  assert.ok(r.second&&r.archive);
});
for(const [mutant,problem] of [['understate','loss understated'],['accept-old-claim','old claim accepted'],
  ['repeat-effect','ambiguous or settled effect replayed'],['returned-live','returned Store served']]){
  test('planted '+mutant,()=>assert.equal(explore(mutant).problem,problem));
}
