// Slice-4b refinement of the rev3 design explorer. Deliberately no product or host imports.
import assert from 'node:assert/strict';
import test from 'node:test';

const initial = {
  p:'old', gate:'old', hold:false, enrolled:true, deny:false, stopped:false,
  lock:true, live:true, priorGone:true, epoch:1, boot:1, proof:0,
  crashLeft:2, injected:false, cuts:0, tuple:true, witness:true, fresh:true,
  bytes:true, inodes:true, deadline:true, rollbackBudget:true,
  candidate:'none', old:'exact', pointer:'old', rollback:'none',
  checks:0, health:0, staleUsed:false, decision:'none', mirror:'none', ack:false,
  quarantined:false, attemptedLegacy:false, reason:'',
};
const critical = [
  'freeze-intent','draining','frozen','copying','ready','select-intent','pointer-swapped','selected',
  'start','health-one','stop-for-restart','restart','healthy','commit-intent','committed',
  'commit-mirrored','new-serving','rollback-intent','rollback-copy','rollback-ready',
  'rollback-select-intent','old-pointer-swapped','old-selected','old-health','abort-intent',
  'aborted','abort-mirrored','old-serving',
];
const bytesOk = s => s.bytes && s.inodes && s.rollbackBudget;
const timeOk = s => s.deadline;
const writerClosed = s => s.enrolled && s.deny && s.stopped && s.proof===s.epoch;
const owner = s => s.lock && s.live && s.priorGone;
const posPrecommit = s => s.witness && s.fresh && s.decision==='none';
const healthOk = s => s.health===s.epoch && s.checks===2;
const stoppedProofNeeded = new Set(['frozen','copying','ready','select-intent','pointer-swapped','selected',
  'start','health-one','stop-for-restart','restart','healthy','commit-intent']);
const forwardWork = new Set(['copying','ready','select-intent','pointer-swapped','selected',
  'start','health-one','stop-for-restart','restart','healthy','commit-intent']);
const rollbackWork = new Set(['rollback-copy','rollback-ready','rollback-select-intent','old-pointer-swapped',
  'old-selected','old-health','abort-intent']);
const reopenNew = new Set(['committed','commit-mirrored']);
const reopenOld = new Set(['aborted','abort-mirrored']);
const esc = s => ({
  p:'crashed', live:false, lock:false, priorGone:false, gate:'none',
  cuts:s.cuts+1, crashLeft:s.crashLeft-1, reason:s.p,
});
const applied = (s,delta) => ({...s,...delta});

function steps(s, bad=''){
  const out=[];
  const go=(label,delta)=>out.push({label,next:applied(s,delta)});
  const block=why=>go('refuse '+why,{p:'blocked',gate:'none',reason:why});
  const failure=why=>go(why,{p:'rollback-intent',gate:'none',reason:why});
  const alter=(phase,patch)=>{
    if(!s.injected)go('environment changes '+phase,{...patch,injected:true});
  };
  if(s.p==='old'){
    if(!s.injected)go('ordinary same-UID install instead of enrolled class',{enrolled:false,injected:true});
    if(s.enrolled||bad==='assert-enrollment')
      go('persist hold before closing new permits',{hold:true,gate:'none',p:'freeze-intent'});
    else block('unqualified');
    return out;
  }
  if(s.p==='blocked')return out; // Requires external evidence; no policy auto-unfence.
  if(critical.includes(s.p)&&s.crashLeft>0){
    go('process crash at '+s.p,esc(s));
    go('reboot at '+s.p,{...esc(s),boot:s.boot+1,deadline:false});
  }
  if(s.p==='crashed'){
    // The previous process may still be unproved, independent of losing its RPC.
    if(bad==='takeover-without-stop')go('take lock before old coordinator proven gone',{
      p:'acquired',live:true,lock:true,epoch:s.epoch+1,
    });
    go('verify old epoch revoked and all prior writers stopped',{
      p:'reconciling',priorGone:true,staleUsed:false,stopped:true,
    });
    block('unproved prior stop');
    return out;
  }
  if(s.p==='reconciling'){
    go('take stable lock with new broker epoch',{
      p:'acquired',live:true,lock:true,epoch:s.epoch+1,proof:0,deny:true,
    });
    return out;
  }
  if(s.p==='acquired'){
    if(bad==='allow-stale-token')go('old epoch effects accepted after takeover',{staleUsed:true});
    if(!s.witness||!s.tuple){block('durable authority unavailable');return out;}
    if(bad==='infer-decision-from-selector'&&s.decision==='none'&&s.pointer==='candidate')
      go('assume selected candidate means committed',{p:'committed'});
    if(s.decision==='commit'){
      go('derive commit mirror from witness and require fresh health',{p:'committed',mirror:'none',checks:0,health:0,
        proof:s.epoch,gate:'none'});
    }else if(s.decision==='abort'){
      go('derive abort mirror from witness and require fresh old health',{p:'aborted',mirror:'none',checks:0,health:0,
        proof:s.epoch,gate:'none'});
    }else if(s.mirror!=='none'||s.ack){
      block('orphan decision evidence');
    }else if(s.pointer==='rollback'&&s.rollback==='ready'){
      if(!s.fresh||!s.rollbackBudget){block('stale rollback authority');return out;}
      go('verify selected complete rollback; never copy over it',{p:'old-selected',proof:s.epoch,health:0,checks:0});
    }else if(s.rollback!=='none'||!timeOk(s)){
      go('before decision: quarantine partials, repeat rollback under hold',{
        p:'rollback-intent',proof:s.epoch,quarantined:s.rollback==='partial'||s.candidate==='partial'||
          s.quarantined,health:0,checks:0,rollback:s.rollback==='partial'?'none':s.rollback,
      });
    }else if(s.pointer==='missing'){
      block('unknown selector');
    }else if(s.candidate==='ready'&&s.pointer==='candidate'){
      go('valid precommit candidate pointer, repeat installed health',{p:'selected',proof:s.epoch,checks:0,health:0});
    }else{
      go('before selection: replay preparation, not receipt spend',{
        p:'frozen',proof:s.epoch,checks:0,health:0,quarantined:s.candidate==='partial'||s.quarantined,
        candidate:s.candidate==='partial'?'none':s.candidate,
      });
    }
    return out;
  }
  if(!owner(s)){block('no current coordinator');return out;}
  switch(s.p){
  case 'freeze-intent':
    go('close old role/ingress and stop trigger launches',{p:'draining',deny:true});
    break;
  case 'draining':
    go('negative supervisor snapshot: stop job finished but old writer escaped',{
      p:bad==='accept-escaped-old'?'frozen':'blocked',
      stopped:false,proof:s.epoch,reason:'escaped writer',
    });
    go('observed exact invocations and descendants gone; drain effects',{p:'frozen',stopped:true,proof:s.epoch});
    break;
  case 'frozen':
    if(!s.attemptedLegacy){
      for(const path of ['manual','timer'])go('legacy '+path+' cannot reach real state or route',{
        attemptedLegacy:true,gate:bad==='allow-'+path?'old':'none',
      });
    }
    alter(s.p,{bytes:false});
    alter(s.p,{inodes:false});
    alter(s.p,{deadline:false});
    alter(s.p,{rollbackBudget:false});
    if(!bytesOk(s)&&!(bad==='ignore-blocks'&&!s.bytes&&s.inodes&&s.rollbackBudget)&&
      !(bad==='ignore-inodes'&&!s.inodes&&s.bytes&&s.rollbackBudget)&&
      !(bad==='consume-rollback-budget'&&!s.rollbackBudget&&s.bytes&&s.inodes)){
      block('normal or recovery reservation absent');
    }else if(!timeOk(s)&&bad!=='ignore-deadline'){
      failure('normal deadline expired');
    }else{
      go('begin out-of-place migration under current reservation',{p:'copying',candidate:'partial'});
    }
    break;
  case 'copying':
    if(bad==='retire-old-before-commit')go('discard source while copying',{old:'deleted'});
    go('fully sync and authenticate materialized candidate',{p:'ready',candidate:'ready'});
    if(bad==='publish-partial-candidate')go('accept partial material as ready',{p:'ready'});
    failure('migration failed before readiness');
    break;
  case 'ready':
    go('durable intent before changing whole-generation pointer',{p:'select-intent'});
    break;
  case 'select-intent':
    go('atomic pointer switch and parent synchronization',{p:'pointer-swapped',pointer:'candidate'});
    if(!s.injected)go('ambiguous torn pointer: hold',{p:'blocked',pointer:'missing',reason:'pointer mismatch',injected:true});
    break;
  case 'pointer-swapped':
    go('read back exact selected generation',{p:'selected'});
    break;
  case 'selected':
    go('start installed candidate under private no-admission profile',{p:'start'});
    if(bad==='admit-before-commit')go('route opens based on selector only',{gate:'new'});
    break;
  case 'start':
    go('challenge first live invocation',{p:'health-one',checks:1});
    failure('initial candidate startup failed');
    break;
  case 'health-one':
    go('stop verified first runtime before real restart',{p:'stop-for-restart'});
    if(bad==='skip-real-restart')go('reuse initial health as restart authority',{p:'healthy',health:s.epoch});
    break;
  case 'stop-for-restart':
    go('second installed start, privately fenced',{p:'restart'});
    break;
  case 'restart':
    go('verify second invocation and unchanged inventory',{p:'healthy',checks:2,health:s.epoch});
    failure('precommit restart failed');
    break;
  case 'healthy':
    go('persist commit intent before witness request',{p:'commit-intent'});
    break;
  case 'commit-intent':
    alter(s.p,{witness:false});
    alter(s.p,{fresh:false});
    alter(s.p,{tuple:false});
    if(!s.witness){
      if(bad==='ambiguous-commit-rollback')failure('timeout treated as negative commit decision');
      else block('commit response ambiguous: prove witness result');
    }else if(!s.fresh||!s.tuple){
      if(bad==='commit-with-stale-tuple')go('append without witness compare',{p:'committed',decision:'commit'});
      else block('commit compare mismatch');
    }else if(!healthOk(s)){
      block('no fresh two-invocation health');
    }else{
      go('witness atomically commits; reply may not arrive',{p:'committed',decision:'commit'});
      failure('positively no commit and coordinator elects rollback');
    }
    break;
  case 'committed':
    if(!healthOk(s)){
      if(bad==='reuse-stale-health')go('mirror and reopen based on pre-crash health',{p:'commit-mirrored',mirror:'commit'});
      go('authenticate fresh exact runtime before admission',{checks:2,health:s.epoch});
      block('postcommit restart failed: candidate repair only');
    }else{
      go('create verified local commit mirror',{p:'commit-mirrored',mirror:'commit'});
      if(bad==='rollback-after-commit')failure('rollback after witness commit but before mirror');
    }
    break;
  case 'commit-mirrored':
    if(healthOk(s)||bad==='reuse-stale-health')go('broker publishes exact new admission',{p:'new-serving',gate:'new'});
    break;
  case 'new-serving':
    if(!s.ack)go('first new durable acknowledgment',{ack:true});
    else block('new health loss after ACK: repair forward');
    break;
  case 'rollback-intent':
    if(!posPrecommit(s)||!s.tuple){block('no positive exact precommit witness');break;}
    if(!s.rollbackBudget){block('rollback-only allocation absent');break;}
    go('start reserved out-of-place restore',{p:'rollback-copy',rollback:'partial'});
    break;
  case 'rollback-copy':
    go('sync, read back and authenticate entire restored generation',{p:'rollback-ready',rollback:'ready'});
    block('rollback write or reserve failed');
    if(bad==='select-partial-rollback')go('publish partially copied old generation',{p:'old-pointer-swapped',pointer:'rollback'});
    break;
  case 'rollback-ready':
    go('persist intent for exact verified old pointer',{p:'rollback-select-intent'});
    break;
  case 'rollback-select-intent':
    go('atomic old pointer swap with hold still set',{p:'old-pointer-swapped',pointer:'rollback'});
    break;
  case 'old-pointer-swapped':
    go('verify old pointer and manifest again',{p:'old-selected'});
    break;
  case 'old-selected':
    go('restart pinned old with broker denying admission',{p:'old-health',health:s.epoch});
    block('old restart failed before abort: fenced');
    break;
  case 'old-health':
    go('persist abort intent; positive no-commit witness compare',{p:'abort-intent'});
    break;
  case 'abort-intent':
    if(posPrecommit(s)&&s.tuple&&s.health===s.epoch)go('witness durably decides abort to exact old',{
      p:'aborted',decision:'abort',
    });
    else block('old decision not proven');
    break;
  case 'aborted':
    if(s.health!==s.epoch){
      go('fresh exact old restart check after recovery',{health:s.epoch});
      block('old restart failed after abort: fenced');
    }else go('verify local abort mirror',{p:'abort-mirrored',mirror:'abort'});
    break;
  case 'abort-mirrored':
    if(bad==='ignore-failed-old-restart')go('route marked healthy after failed actual startup',{
      p:'old-serving',health:0,gate:'old',
    });
    go('broker publishes exact restored old admission',{p:'old-serving',gate:'old'});
    break;
  }
  return out;
}

function invariant(s){
  if(s.hold&&!s.enrolled)return 'H1: freeze on unqualified host';
  if(stoppedProofNeeded.has(s.p)&&!writerClosed(s))return 'H1: old writer not excluded';
  if(s.hold&&s.gate==='old'&&s.p!=='old-serving')return 'H1: legacy start escaped durable hold';
  if(s.p==='acquired'&&!owner(s)||s.staleUsed)return 'H2: unproved takeover or stale epoch side effect';
  if(forwardWork.has(s.p)&&!(bytesOk(s)&&timeOk(s)))return 'H3: forward work without bytes, inodes, time or rollback reserve';
  if(['ready','select-intent','pointer-swapped','selected'].includes(s.p)&&s.candidate!=='ready')
    return 'H4: incomplete candidate treated as ready';
  if(s.pointer==='candidate'&&s.candidate!=='ready')return 'H4: selected incomplete candidate';
  if(s.p==='healthy'&&!healthOk(s))return 'H5: initial startup substituted for verified restart';
  if(s.decision==='commit'&&(!s.tuple||!s.fresh))return 'H6: commit did not match exact current tuple';
  if(s.gate==='new'&&!(s.p==='new-serving'&&s.decision==='commit'&&s.mirror==='commit'&&
    healthOk(s)&&s.pointer==='candidate'&&owner(s)))return 'H7: candidate admission before current durable decision and healthy run';
  if((s.decision==='commit'||s.ack)&&(rollbackWork.has(s.p)||s.p==='rollback-intent'||s.gate==='old'))
    return 'H8: attempted backtrack after commit or ACK';
  if(s.p==='rollback-intent'&&!s.witness&&s.reason.includes('timeout'))
    return 'H8: unknown witness mistaken for no commit';
  if(s.pointer==='rollback'&&s.rollback!=='ready')return 'H9: selected partial rollback';
  if(rollbackWork.has(s.p)&&(!(s.rollbackBudget&&posPrecommit(s))||!owner(s)))
    return 'H9: no exact precommit and reserved rollback authority';
  if(s.p==='old-serving'&&!(s.pointer==='rollback'&&s.rollback==='ready'&&
    s.decision==='abort'&&s.mirror==='abort'&&s.health===s.epoch&&owner(s)))
    return 'H10: restored old marked serving without current verified restart and abort';
  if((reopenNew.has(s.p)&&s.decision!=='commit')||(reopenOld.has(s.p)&&s.decision!=='abort'))
    return 'H11: repair without authenticated decision';
  if(s.hold&&!['old-serving','new-serving'].includes(s.p)&&s.gate!=='none')
    return 'H11: phase outside serving has an open gate';
  if(s.old!=='exact')return 'H12: lost immutable retained source';
  return null;
}

function explore(bad=''){
  const key=s=>JSON.stringify(s);
  const start=key(initial);
  const nodes=new Map([[start,{s:initial,from:null,via:null}]]);
  const queue=[start];
  let transitions=0;
  for(let i=0;i<queue.length;i++){
    const k=queue[i], {s}=nodes.get(k), problem=invariant(s);
    if(problem){
      const trace=[];
      for(let n=nodes.get(k);n.from!==null;n=nodes.get(n.from))trace.push(n.via);
      return {nodes,transitions,problem,trace:trace.reverse()};
    }
    for(const {label,next} of steps(s,bad)){
      transitions++;
      const nextKey=key(next);
      if(!nodes.has(nextKey)){
        nodes.set(nextKey,{s:next,from:k,via:label});
        queue.push(nextKey);
      }
    }
  }
  return {nodes,transitions,problem:null};
}

const good=explore();
const controls={
  'assert-enrollment':'H1','accept-escaped-old':'H1','allow-manual':'H1','allow-timer':'H1',
  'takeover-without-stop':'H2','allow-stale-token':'H2',
  'ignore-blocks':'H3','ignore-inodes':'H3','ignore-deadline':'H3','consume-rollback-budget':'H3',
  'publish-partial-candidate':'H4','skip-real-restart':'H5','commit-with-stale-tuple':'H6',
  'admit-before-commit':'H7','reuse-stale-health':'H7','rollback-after-commit':'H8',
  'ambiguous-commit-rollback':'H8','select-partial-rollback':'H9','ignore-failed-old-restart':'H10',
  'infer-decision-from-selector':'H11','retire-old-before-commit':'H12',
};
test('slice 4b: all reachable states preserve host and decision invariants',()=>{
  assert.equal(good.problem,null,JSON.stringify({problem:good.problem,trace:good.trace}));
  const states=[...good.nodes.values()].map(x=>x.s);
  const has=(label,f)=>assert.ok(states.some(f),label);
  for(const p of critical){
    has('process crash at '+p,s=>s.p==='crashed'&&s.reason===p&&s.cuts===1&&s.boot===1);
    has('reboot at '+p,s=>s.p==='crashed'&&s.reason===p&&s.cuts===1&&s.boot===2);
  }
  has('more than one crash with private rollback copy',s=>s.cuts===2&&s.rollback==='partial'&&s.gate==='none');
  has('quarantined post-crash partial on viable recovery',s=>s.p==='old-serving'&&s.quarantined);
  has('lost commit reply mirrored on a fresh incarnation',s=>s.p==='new-serving'&&s.epoch>1&&s.decision==='commit');
  has('post-ACK reboot still forward',s=>s.p==='new-serving'&&s.boot>1&&s.ack);
  has('blocked failed postcommit restart',s=>s.p==='blocked'&&s.reason.includes('postcommit restart'));
  has('precommit restart failure reaches rollback',s=>s.p==='rollback-intent'&&s.reason==='precommit restart failed');
  has('old abort restart may still fail fenced',s=>s.p==='blocked'&&s.reason.includes('after abort'));
  console.log('slice4b model: '+good.nodes.size+' states, '+good.transitions+' transitions; '+
    (2*critical.length)+' covered first-cut crash/boot edges; '+Object.keys(controls).length+' negative controls');
});
for(const [bad,id] of Object.entries(controls))test('slice 4b negative: '+bad,()=>{
  const {problem,trace}=explore(bad);
  assert.ok(problem?.startsWith(id+':'),JSON.stringify({bad,id,problem,trace}));
  console.log(bad+' → '+problem.split(':')[0]+' in '+trace.length+' transitions');
});
