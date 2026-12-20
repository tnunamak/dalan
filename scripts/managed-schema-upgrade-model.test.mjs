// Design-only, executable finite-state model; no product modules, disk operations or service commands.
import assert from 'node:assert/strict';
import test from 'node:test';

export const initial={
  phase:'old', selector:'old', writer:'old', fence:false, old:true, snapshot:'none',
  generation:0, bound:-1, candidate:'none', committed:false, newAck:false, full:false,
};
const terminal=new Set(['committed','rolled-back','refused']);
const beforeSwitch=new Set(['fenced','capturing','sealed','verifying','verified','rehearsing','rehearsed','stopped']);
const afterSwitch=new Set(['selected','migrating','migrated','healthy']);
const recovery=new Set(['restore-writing','restore-ready','rollback-selected']);
const exact=s=>s.snapshot==='verified'&&s.bound===s.generation;
const add=(s,patch)=>({...s,...patch});
const sealAbort=s=>add(s,{phase:'aborting',writer:'none',fence:true});
const recover=s=>{
  if(s.committed)return add(s,{phase:'commit-recorded',writer:'none',fence:true});
  if(terminal.has(s.phase))return s;
  if(recovery.has(s.phase))return s;
  if(s.selector==='candidate')return add(s,{phase:'restore-writing',writer:'none',fence:true});
  return sealAbort(s);
};

// Each labelled transition is the result of one atomic durable boundary. A crash during an operation
// is represented by the adjacent durable state; partial writes are explicit for capture/migration/restore.
export function transitions(s, mutation='') {
  if(terminal.has(s.phase)) {
    if(s.phase!=='committed')return [];
    return [
      ['kill/restart committed generation',recover(s)],
      ...(!s.newAck?[['acknowledge new work',add(s,{newAck:true})]]:[]),
    ];
  }
  const out=[];
  const take=(label,patch)=>out.push([label,add(s,patch)]);
  if(s.phase==='old') {
    take('freeze, persist intent and remove old writer',{phase:'fenced',writer:'none',fence:true});
    take('refuse preflight, old unchanged',{phase:'refused'});
    return out;
  }
  const bump=recover(s);
  out.push(['kill/restart',bump]);
  take(s.full?'space returns':'disk becomes full',{full:!s.full});
  // The owner APIs use the same fence. These commands return busy and cannot alter proof inputs.
  out.push(['owner backup/restore requests are refused',s]);
  if(mutation==='unfenced-owner-restore'&&!s.committed&&s.selector==='candidate')
    take('bad: another command rewrites selected store',{writer:'old',fence:false});
  if(beforeSwitch.has(s.phase)&&s.snapshot!=='none'&&s.generation===0)
    take('detect changed protected generation',{generation:1});
  if(s.full||s.phase==='blocked') return out;
  if(['sealed','verifying','rehearsing'].includes(s.phase))out.push(['proof or rehearsal refused',sealAbort(s)]);
  if(mutation==='discard-before-verified'&&s.phase==='capturing')
    take('bad: delete old generation before verified custody',{old:false});
  switch(s.phase) {
    case 'fenced': take('begin capture',{phase:'capturing',snapshot:'partial',bound:s.generation}); break;
    case 'capturing': take('publish complete immutable bundle',{phase:'sealed',snapshot:'sealed'}); break;
    case 'sealed': take('start isolated restore readback',{phase:'verifying'}); break;
    case 'verifying': take('restore verified',{phase:'verified',snapshot:'verified'}); break;
    case 'verified': take('start exact candidate rehearsal',{phase:'rehearsing'}); break;
    case 'rehearsing': take('candidate rehearsal verified',{phase:'rehearsed'}); break;
    case 'rehearsed':
      if(exact(s)||mutation==='stale-cutover')take('quiesced live generation rechecked; old process stopped',{phase:'stopped'});
      else out.push(['stale snapshot refused',sealAbort(s)]);
      break;
    case 'stopped':
      if(exact(s)||mutation==='stale-cutover')
        take('select candidate with admission fenced',{phase:'selected',selector:'candidate',
          ...(mutation==='early-admission'&&{writer:'new',fence:false})});
      else out.push(['stale snapshot refused',sealAbort(s)]);
      break;
    case 'selected': take('begin private migration',{phase:'migrating',candidate:'partial'}); break;
    case 'migrating': take('publish complete migrated generation',{phase:'migrated',candidate:'complete'}); break;
    case 'migrated': take('verify local health, issuer and catalogs',{phase:'healthy'}); break;
    case 'healthy': take('persist witnessed commit decision',{phase:'commit-recorded',committed:true}); break;
    case 'commit-recorded': take('lift fence and serve committed candidate',{phase:'committed',writer:'new',fence:false}); break;
    case 'aborting':
      if(s.old)take('prove intact old generation and resume it',{phase:'refused',selector:'old',writer:'old',fence:false});
      else take('retain evidence; owner recovery needed',{phase:'blocked'});
      break;
    case 'restore-writing':
      if(exact(s)&&!s.newAck)take('verify full rollback generation out of place',{phase:'restore-ready'});
      else take('retain both generations; refuse rollback',{phase:'blocked'});
      break;
    case 'restore-ready': take('atomically select verified old recovery generation',{phase:'rollback-selected',selector:'restored'}); break;
    case 'rollback-selected': take('prove old readiness and lift fence',{phase:'rolled-back',writer:'old',fence:false}); break;
    default: throw new Error('unknown phase: '+s.phase);
  }
  if(afterSwitch.has(s.phase))out.push(['candidate failure rolls back',recover(s)]);
  if(mutation==='rollback-after-commit'&&s.committed&&s.newAck)
    take('bad: restore after irreversible commit',{phase:'rolled-back',committed:true,writer:'old',fence:false,selector:'restored'});
  return out;
}
export function invariant(s) {
  if(!(s.old||s.snapshot==='verified'))return 'neither complete old generation nor restorable custody';
  if(s.fence&&s.writer!=='none')return 'fenced state has a writer';
  if(s.writer==='new'&&!(s.selector==='candidate'&&s.candidate==='complete'&&s.committed))
    return 'uncommitted or mixed candidate accepted writes';
  if(s.writer==='old'&&(!s.old||s.selector==='candidate'||s.committed||s.newAck))
    return 'old writer lacks authority';
  if(s.selector==='candidate'&&!s.committed&&!exact(s))return 'stale or uncovered custody at switch';
  if(s.phase==='rolled-back'&&(!exact(s)||s.committed||s.newAck))return 'rollback would erase protected history';
  if(s.phase==='refused'&&!(s.selector==='old'&&s.writer==='old'&&!s.committed))
    return 'refused did not leave old service available';
  return null;
}
const key=s=>JSON.stringify(s);
export function explore(mutation='') {
  const seen=new Map([[key(initial),{s:initial,trace:[]}]]);
  const work=[seen.get(key(initial))];
  let edges=0;
  for(let i=0;i<work.length;i++) {
    const {s,trace}=work[i];
    const violation=invariant(s);
    if(violation)return {seen,edges,counterexample:{violation,trace}};
    for(const [action,next] of transitions(s,mutation)) {
      edges++;
      const k=key(next);
      if(!seen.has(k)) {
        const n={s:next,trace:[...trace,action]};
        seen.set(k,n); work.push(n);
      }
    }
  }
  return {seen,edges,counterexample:null};
}
test('exhaustive design model: every durable state preserves custody and safe admission',()=>{
  const {seen,edges,counterexample}=explore();
  assert.equal(counterexample,null);
  assert.ok(seen.size>25);
  console.log('managed schema upgrade: '+seen.size+' states, '+edges+' transitions, no safety counterexample');
});
test('under fair recovery and eventual disk space every reachable state can settle',()=>{
  const {seen}=explore();
  // Retry/crash/error loops are environment edges, not productive progress; a permanent missing
  // old generation or failed proof is outside the progress assumptions and remains fail-closed.
  const settled=new Set([...seen].filter(([,n])=>terminal.has(n.s.phase)).map(([k])=>k));
  let grew=true;
  while(grew) {
    grew=false;
    for(const [k,n] of seen)if(!settled.has(k)&&transitions(n.s).some(([,next])=>settled.has(key(next)))) {
      settled.add(k); grew=true;
    }
  }
  assert.equal(settled.size,seen.size);
  // After failures stop, successful I/O and a working coordinator do not cycle.
  for(const {s} of seen.values()) {
    let cursor=s;
    const visited=new Set();
    while(!terminal.has(cursor.phase)) {
      assert.ok(!visited.has(key(cursor)),'productive protocol cycle');
      visited.add(key(cursor));
      const choices=transitions(cursor).filter(([name])=>![
        'kill/restart','disk becomes full','owner backup/restore requests are refused',
        'detect changed protected generation','candidate failure rolls back','proof or rehearsal refused',
      ].includes(name));
      assert.ok(choices.length,'productive protocol stuck at '+cursor.phase);
      // After preflight, there is one productive recovery/cutover transition.
      cursor=choices[0][1];
    }
  }
});
test('negative controls expose stale receipts, early admission and late rollback',()=>{
  for(const mutation of ['stale-cutover','early-admission','rollback-after-commit','unfenced-owner-restore','discard-before-verified']) {
    const result=explore(mutation);
    assert.ok(result.counterexample,'mutation should fail: '+mutation);
    assert.ok(result.counterexample.trace.length>=2);
  }
});
