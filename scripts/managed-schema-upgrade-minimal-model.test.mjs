// Falsifiable minimal upgrade design model. No host or product imports.
import assert from 'node:assert/strict';
import test from 'node:test';

const initial={p:'old',gate:'old',hold:false,mask:false,journal:false,legacyRecoveryNeutral:false,
  stopped:false,allHandlesGone:false,helperGone:false,localInterlock:false,proof:false,capture:null,
  stores:1,sidecars:1,witness:1,retained:true,reserve:true,time:true,spent:false,
  view:'old',ready:false,decision:'',witnessReadable:true,owner:true,epoch:1,observation:0,
  boot:1,cuts:0,fault:1,repair:1,stopEval:'',writes:false,ack:false,operation:'',fail:''};
const exact=s=>s.proof&&s.stopped&&s.allHandlesGone&&s.helperGone&&s.localInterlock&&
  s.legacyRecoveryNeutral&&s.journal&&s.mask;
const live=s=>exact(s)&&s.owner&&s.observation===s.epoch;
const frozen=s=>s.capture!==null&&s.capture.stores===s.stores&&
  s.capture.sidecars===s.sidecars&&s.capture.witness===s.witness;
const stages=['intent','isolate','journal','frozen','captured','verified','spent','copy','ready','selected',
  'prehealth','commit-intent','decided','mirrored','new','rollback-intent','restore-copy','old-selected',
  'old-health','abort-intent','aborted','old-restored'];
const reopen=['decided','mirrored','aborted'];
const direct=['legacy CLI backup','legacy CLI restore','auxiliary writer','old worker effect'];
const handoff=['legacy timer','stray supervisor restart','legacy pre-start recover'];
const protectedWork=new Set(['seal','spend','migrate','select','decide','restore','open']);
const change=(s,d)=>({...s,operation:'',...d});
const sortKey=s=>JSON.stringify(s);

function steps(s, broken=''){
  const edges=[];
  const guard=(id,condition)=>broken===id||condition;
  const go=(label,d)=>edges.push({label,next:change(s,d)});
  const op=(label,p,operation,d={})=>go(label,{p,operation,...d});
  const block=fail=>go('stay fenced: '+fail,{p:'blocked',gate:'none',fail});
  const fault=(label,d)=>{if(s.fault)go(label,{...d,fault:0});};

  if(s.p==='old'){
    go('persist a boot-enforced writer hold before moving any state',{p:'intent',gate:'none',hold:true,
      mask:true,legacyRecoveryNeutral:true,localInterlock:true});
    return edges;
  }
  if(s.p==='permanently-fenced')return edges;
  if(s.hold){
    for(const trigger of handoff){
      // Journal only gates a fresh legacy server. The shipped recovery hook
      // has its own branch: its neutralization must survive the coordinator.
      const accepted=guard(trigger==='legacy pre-start recover'?'retire-legacy-recover':'persistent-server-fence',
        trigger==='legacy pre-start recover'?!s.legacyRecoveryNeutral&&!s.mask:!s.journal&&!s.mask);
      if(s.p!=='intent')go(accepted?trigger+' would reach State':trigger+' remains excluded',
        accepted?{writes:true}:{operation:s.operation});
    }
    for(const trigger of direct){
      const accepted=guard('all-local-writer-interlock',!s.localInterlock);
      if(!['intent','isolate'].includes(s.p))go(accepted?trigger+' can alter captured state':trigger+' suspended',
        accepted?{writes:true}:{operation:s.operation});
    }
  }
  if(stages.includes(s.p)&&s.cuts<2){
    const lost={p:'reconcile',gate:'none',owner:false,observation:0,proof:false,
      cuts:s.cuts+1,stopEval:s.p};
    go('crash at '+s.p,lost);
    // Runtime timer masks and stop evidence vanish, not the separate durable
    // launcher policy or holds retained by a qualified boot boundary.
    go('reboot at '+s.p,{...lost,boot:s.boot+1,stopped:false,allHandlesGone:false,helperGone:false,time:false});
  }
  if(s.p==='blocked'){
    if(s.repair)go('separate affirmative repair returns only to fenced reconciliation',{
      p:'reconcile',repair:s.repair-1,owner:false,proof:false,observation:0,witnessReadable:true,reserve:true,
    });
    go('keep permanently fenced if external proof never returns',{p:'permanently-fenced'});
    return edges;
  }
  if(s.p==='reconcile'){
    if(!s.owner){
      if(guard('affirm-native-observation',!s.fail||s.witnessReadable)){
        go('reprove fresh boot, process roster, native launches and local writer interlock',{
          owner:true,proof:true,stopped:true,allHandlesGone:true,helperGone:true,journal:true,
          mask:true,legacyRecoveryNeutral:true,localInterlock:true,
          epoch:s.epoch+1,observation:s.epoch+1,fail:'',
        });
      }else block('missing independent witness');
      return edges;
    }
    if(!s.witnessReadable){block('unknown decision');return edges;}
    if(s.decision==='commit'){
      if(guard('forward-only-after-commit',false))go('incorrectly route committed work to old',{p:'rollback-intent'});
      else if(s.ready&&s.view==='candidate')go('revalidate exact authorized candidate forward',{p:'decided'});
      else block('exact committed candidate absent');
    } else if(s.decision==='abort'){
      if(s.view==='old'&&s.retained)go('revalidate exact authorized old',{p:'aborted'});
      else block('exact aborted old absent');
    } else if(s.stopEval==='intent'||!s.capture){
      go('restart from pre-capture hold with no spent receipt',{p:'journal'});
    } else go('positive uncommitted witness permits recovery decision',{p:'rollback-intent'});
    return edges;
  }

  switch(s.p){
  case 'intent':
    go('persistently stop native starts and detach stock recovery hook',{
      p:'isolate',mask:true,legacyRecoveryNeutral:true,localInterlock:true,
    });
    break;
  case 'isolate':
    go('install exact legacy-readable fence outside movable roots',{p:'journal',journal:true});
    break;
  case 'journal':
    if(!s.stopped){
      go('verify real manager, timers, cgroup, outside holders and worker jobs stopped',{
        stopped:true,allHandlesGone:true,helperGone:true,proof:true,observation:s.epoch,
      });
    }
    if(guard('all-writers-proven-stopped',live(s))&&s.reserve&&s.time)
      op('capture only from exact stopped old','frozen','seal',{capture:{stores:s.stores,sidecars:s.sidecars,witness:s.witness}});
    else block('direct openings, work, or reservation unresolved');
    break;
  case 'frozen':
    op('seal complete independent recovery set','captured','seal');
    break;
  case 'captured':
    go('two signed restores and bound successful candidate rehearsal',{p:'verified'});
    fault('rehearsal failed before spending',{p:'rollback-intent',fail:'rehearsal failed'});
    break;
  case 'verified':
    if(live(s)&&frozen(s)&&s.reserve&&s.time)
      op('spend exact receipt once, before changing selected generation','spent','spend',{spent:true});
    else block('cannot spend exact receipt');
    break;
  case 'spent':
    fault('same Store but authorization or delivery facts changed',{sidecars:s.sidecars+1});
    fault('new independent witness head after capture',{witness:s.witness+1});
    fault('physically enforced allocation expired',{reserve:false});
    if(guard('recheck-every-domain',frozen(s))&&s.reserve&&s.time)
      op('migrate out of place, never mutate source','copy','migrate');
    else block('current generation or reserve changed');
    break;
  case 'copy':
    go('read back candidate staging evidence',{p:'ready',ready:s.fail!=='partial'});
    fault('incomplete candidate retained only in scratch',{fail:'partial'});
    break;
  case 'ready':
    if(guard('qualified-whole-candidate',s.ready)&&frozen(s))
      op('select a single complete generation','selected','select',{view:'candidate'});
    else block('wrong candidate or stale generation');
    break;
  case 'selected':
    if(guard('candidate-private-until-decision',false))
      go('incorrectly open candidate during health',{gate:'new'});
    go('start private candidate, then prove stop/restart and health',{p:'prehealth'});
    fault('candidate restart failed before commit',{p:'rollback-intent',fail:'failed candidate restart'});
    break;
  case 'prehealth':
    go('commit intent but no public acceptance',{p:'commit-intent'});
    break;
  case 'commit-intent':
    fault('lost witness response',{witnessReadable:false});
    if(guard('positive-decision-authority',s.witnessReadable)&&!s.decision)
      op('independent witness CAS decides forward','decided','decide',{decision:'commit'});
    else block('unknown decision response');
    break;
  case 'decided':
    if(s.witnessReadable&&s.view==='candidate'&&s.ready&&s.decision==='commit')
      op('reverify fresh installed health and mirror decision','mirrored','decide');
    else block('forward repair only');
    break;
  case 'mirrored':
    op('admit only exact committed candidate','new','open',{gate:'new'});
    break;
  case 'new':
    if(!s.ack)go('publish first ACK under commit',{ack:true});
    break;
  case 'rollback-intent':
    if(s.witnessReadable&&!s.decision&&s.reserve&&frozen(s))
      op('retain exact original and restore separately if needed','restore-copy','restore');
    else block('no exact affirmative rollback authority');
    break;
  case 'restore-copy':
    op('select complete verified old generation','old-selected','restore',{view:'old'});
    break;
  case 'old-selected':
    go('private old boot and verified restart',{p:'old-health'});
    break;
  case 'old-health':
    go('old decision intent',{p:'abort-intent'});
    break;
  case 'abort-intent':
    if(s.witnessReadable&&!s.decision&&s.retained)
      op('durable abort witness still preserving spend','aborted','decide',{decision:'abort'});
    else block('old proof changed');
    break;
  case 'aborted':
    if(s.witnessReadable&&s.retained)op('admit only healthy exact old generation','old-restored','open',{gate:'old'});
    break;
  }
  return edges;
}

function invariant(s){
  if(s.hold&&s.writes)
    return 'M1: legacy server, stock recovery, direct CLI or side writer retained authority';
  if(protectedWork.has(s.operation)&&!live(s))
    return 'M2: work without current affirmative host proof';
  if(['spend','migrate','select','restore'].includes(s.operation)&&!frozen(s))
    return 'M3: work without exact Store, side-domain and witness binding';
  if(s.view==='candidate'&&(!s.ready||!s.spent))
    return 'M4: incomplete candidate or no spent receipt';
  if((s.gate==='new'&&!(s.p==='new'&&s.decision==='commit'&&s.view==='candidate'&&s.ready))||
     (s.gate==='old'&&s.hold&&!(s.p==='old-restored'&&s.decision==='abort'&&s.retained)))
    return 'M5: admission lacks exact witnessed healthy decision';
  if(s.operation==='decide'&&!s.witnessReadable)
    return 'M6: write on an ambiguous witness';
  if((s.decision==='commit'||s.ack)&&(s.operation==='restore'||s.p==='rollback-intent'))
    return 'M7: attempted precommit rollback after commit';
  return null;
}
function explore(broken=''){
  const key=sortKey(initial), nodes=new Map([[key,{s:initial,prev:null,edge:null}]]),queue=[key];
  let transitions=0;
  for(let i=0;i<queue.length;i++){
    const k=queue[i],s=nodes.get(k).s,problem=invariant(s);
    if(problem){
      const trace=[];
      for(let n=nodes.get(k);n.prev!==null;n=nodes.get(n.prev))trace.push(n.edge);
      return {nodes,transitions,problem,trace:trace.reverse()};
    }
    for(const e of steps(s,broken)){
      transitions++;
      const next=sortKey(e.next);
      if(!nodes.has(next)){nodes.set(next,{s:e.next,prev:k,edge:e.label});queue.push(next);}
    }
  }
  return {nodes,transitions,problem:null};
}
const controls={
  'persistent-server-fence':'M1','retire-legacy-recover':'M1','all-local-writer-interlock':'M1',
  'all-writers-proven-stopped':'M2','recheck-every-domain':'M3','qualified-whole-candidate':'M4',
  'candidate-private-until-decision':'M5','positive-decision-authority':'M6','forward-only-after-commit':'M7',
};
const result=explore();
test('hardened minimal profile only: bounded safety and actual recovery coverage',()=>{
  assert.equal(result.problem,null,JSON.stringify(result.trace));
  const states=[...result.nodes.values()].map(({s})=>s);
  const need=(label,match)=>assert.ok(states.some(match),label);
  for(const p of stages){
    need('crash '+p,s=>s.p==='reconcile'&&s.stopEval===p&&s.cuts===1&&s.boot===1);
    need('reboot '+p,s=>s.p==='reconcile'&&s.stopEval===p&&s.cuts===1&&s.boot===2);
  }
  need('post-ACK recovery stays committed',s=>s.p==='new'&&s.ack&&s.cuts===1&&s.decision==='commit');
  need('precommit restore admits exact old',s=>s.p==='old-restored'&&s.gate==='old');
  need('failed rehearsal never spends',s=>s.p==='rollback-intent'&&s.fail==='rehearsal failed'&&!s.spent);
  need('sidecar change poses real independent refusal',s=>s.p==='blocked'&&s.capture?.sidecars!==s.sidecars);
  need('unresolved reboot can be left permanently fenced',s=>s.p==='permanently-fenced');
  console.log('minimal design model: '+result.nodes.size+' states, '+result.transitions+' transitions; '+
    (2*stages.length)+' first crash/reboot cases, '+Object.keys(controls).length+' guard controls');
});
for(const [broken,expected] of Object.entries(controls))test('minimal guard removal: '+broken,()=>{
  const {problem,trace}=explore(broken);
  assert.ok(problem?.startsWith(expected+':'),JSON.stringify({broken,expected,problem,trace}));
  console.log(broken+' → '+problem.split(':')[0]+' in '+trace.length+' transitions');
});
