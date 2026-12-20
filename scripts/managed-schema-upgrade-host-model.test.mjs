// Slice 4b rev2: finite host/witness refinement. Design only; no product/host imports.
import assert from 'node:assert/strict';
import test from 'node:test';

const init={
  p:'old',hold:false,gate:'old',enrolled:true,deny:false,stopped:false,proof:0,
  boot:1,epoch:1,owner:true,priorGone:true,cuts:0,saved:'',fault:1,repair:1,legacy:'',
  witness:true,tuple:true,decision:'',decidedFor:'',mirror:'',race:false,ack:false,
  blocks:true,inodes:true,reserve:true,time:true,oldExact:true,candidate:'none',
  restore:'none',pointer:'old',mode:'',health:0,checks:0,first:0,second:0,
  verdict:'',operation:'',conflict:false,staleEffect:false,rpcPending:false,
};
const changed=(s,d)=>({...s,operation:'',...d});
const current=s=>s.owner&&s.priorGone&&s.deny&&s.stopped&&s.proof===s.epoch;
const permit=(s,role)=>role==='new'?'candidate':s.pointer;
const candidateHealth=s=>s.mode.endsWith('new');
const healthOk=s=>s.health===s.epoch&&s.checks===2&&s.first===s.epoch&&s.second===s.epoch;
const hasDecision=s=>s.decision==='commit'||s.decision==='abort';
const witnessed=s=>s.witness&&s.tuple;
const barrierPhases=[
  'freeze','drain','frozen','copy','ready','select-intent','swapped','selected',
  'health-start','health-one','health-stop','health-restart','health-two',
  'decision-intent','witness-pending','witness-result','mirror','rollback-intent','rollback-copy',
  'rollback-ready','old-swap-intent','old-swapped','old-selected','serving',
];
const canCrash=new Set(barrierPhases);
const stagesThatMayLoseCapacity=new Set(['copy','health-one','rollback-copy']);
const healthState={health:0,checks:0,first:0,second:0};
const captured=(s,stage,mode)=>stage.startsWith('health-')?stage+':'+mode:stage;
const oldUsable=s=>s.pointer==='old'?s.oldExact:s.pointer==='rollback'&&s.restore==='ready';
const precommit=s=>witnessed(s)&&!s.decision&&!s.rpcPending;
const baseWork=new Set(['capture','materialize','select','health','append','mirror','restore','restore-select','open']);

function steps(s, broken=''){
  const edges=[];
  // Named mutations delete or weaken the guard of an existing edge. The only
  // special alternate paths are explicitly modeled environmental failures.
  const ok=(guard,condition)=>broken===guard||condition;
  // Edge-only annotations do not multiply all downstream equivalent states.
  const go=(label,d)=>{
    const reset={};
    if(d.p&&d.p!==s.p)reset.legacy='';
    if(s.p==='reconcile'&&d.p&&d.p!==s.p){reset.saved='';reset.verdict='';reset.race='';}
    edges.push({label,next:changed(s,{...reset,...d})});
  };
  const block=reason=>go('fence: '+reason,{p:'blocked',gate:'none',verdict:reason});
  const op=(label,p,operation,d={})=>go(label,{p,operation,...d});
  const fault=(reason,d)=>{if(s.fault)go('environment: '+reason,{...d,fault:0});};
  const restart=(mode,label='start selected private health protocol')=>
    go(label,{p:'health-start',mode,gate:'none',verdict:'',...healthState});
  const canForward=()=>ok('work-bytes',s.blocks)&&ok('work-inodes',s.inodes)&&
    ok('retain-rollback-reserve',s.reserve)&&ok('precommit-deadline',s.time);
  const fencedEnvironment=s.hold&&s.p!=='old';
  // The old legacy timer/CLI is an actual allowed transition for an unmanaged
  // service. Disable alone does not change this edge; persistent host policy does.
  const scene=s.p==='boot-reproof'?'boot':s.p.startsWith('rollback')?'rollback':
    s.p==='serving'?'serving':s.p==='drain'?'drain':'';
  if(scene&&!s.legacy){
    for(const actor of scene==='boot'?['timer']:['timer','manual']){
      const unauthoritative=fencedEnvironment&&s.enrolled;
      const legacyMayWrite=ok(scene==='boot'&&s.boot>1?'boot-legacy-deny':'legacy-generation-deny',!unauthoritative);
      go(legacyMayWrite?'legacy '+actor+' reaches authoritative '+scene:'legacy '+actor+' denied at '+scene,
        {legacy:scene+':'+actor,gate:legacyMayWrite?'legacy':s.gate});
    }
  }
  if(s.p==='old'){
    fault('unenrolled user-service layout',{enrolled:false});
    if(ok('require-enrollment',s.enrolled))
      go('publish durable freeze before permits',{p:'freeze',hold:true,gate:'none'});
    else go('decline unchanged before freezing unqualified install',{p:'unchanged'});
    return edges;
  }
  if(s.p==='permanently-fenced'||s.p==='unchanged')return edges;
  if(s.p==='blocked'){
    // A documented stop/fence is not a silent terminal pass. The two possible
    // endings are independently supplied repair, or explicit permanent refusal.
    if(s.repair&&s.enrolled){
      go('independent repair reaches recovery-only boot path',{
        p:'boot-reproof',repair:s.repair-1,owner:false,priorGone:false,proof:0,deny:false,stopped:false,
        ...healthState,mode:'',witness:true,tuple:true,blocks:true,inodes:true,reserve:true,time:false,
        verdict:'affirmative independent proof, reservations and lock recovery',gate:'none',
      });
    }
    go('owner elects permanent fenced state without affirmative repair',{p:'permanently-fenced',gate:'none'});
    return edges;
  }
  if(canCrash.has(s.p)&&s.cuts<2){
    const loss={p:'boot-reproof',owner:false,priorGone:false,deny:false,stopped:false,proof:0,
      gate:ok('close-admission-on-crash',s.proof===0&&s.gate==='none')?s.gate:'none',cuts:s.cuts+1,saved:captured(s,s.p,s.mode),...healthState};
    go('coordinator crash at '+s.p,loss);
    go('power reboot at '+s.p,{...loss,boot:s.boot+1,time:false,legacy:''});
  }
  if(stagesThatMayLoseCapacity.has(s.p)){
    fault('lost byte capacity mid-'+s.p,{blocks:false});
    fault('lost inode capacity mid-'+s.p,{inodes:false});
    fault('lost untouched rollback allocation mid-'+s.p,{reserve:false});
    if(s.p==='health-one')fault('precutover time expired',{time:false});
  }
  if(s.p==='boot-reproof'){
    if(ok('prior-epoch-stopped',s.priorGone)&&ok('boot-current-stop-proof',s.deny&&s.stopped&&s.proof===s.boot)){
      go('acquire lock and rebind verified host facts to new epoch',{
        p:'reconcile',owner:true,epoch:s.epoch+1,proof:s.proof===s.boot?s.epoch+1:0,
      });
    }
    if(!s.priorGone&&!s.stopped){
      go('prove previous epoch exited, scheduler held and actual cgroup empty',{
        priorGone:true,deny:true,stopped:true,proof:s.boot,
      });
      // Independent observations can arrive separately. Both guards must be live.
      go('prior coordinator gone; boot stop/mask proof still missing',{priorGone:true});
      go('boot manager/cgroup proof ready, prior coordinator exit not yet attested',{deny:true,stopped:true,proof:s.boot});
    } else {
      if(!s.priorGone)go('prove prior coordinator exited',{priorGone:true});
      if(!s.stopped)go('prove fresh boot manager/masks and empty cgroup',{deny:true,stopped:true,proof:s.boot});
    }
    block('unproved boot boundary');
    return edges;
  }
  if(s.p==='freeze'){
    go('enforce persistent start hold and drain admitted work',{p:'drain',deny:true});
    return edges;
  }
  if(s.p==='drain'){
    if(!s.stopped){
      go('verify all stopped invocations and settled effects',{stopped:true,proof:s.epoch});
      fault('escaped old writer; no stop proof',{verdict:'escaped writer'});
    }
    if(ok('actual-old-writer-stop',current(s))&&s.verdict!=='escaped writer')op('confirm frozen source','frozen','capture');
    else block('unproved old writer or unresolved effects');
    return edges;
  }
  if(!current(s)){block('no fresh host proof');return edges;}

  if(s.p==='reconcile'){
    if(s.epoch>1){
      const queuedEpoch=s.epoch-1; // invocation retained a credential from before takeover
      if(ok('current-epoch-token',queuedEpoch===s.epoch))
        op('accept delayed older-epoch host effect','reconcile','capture',{staleEffect:true});
    }
    if(!witnessed(s)){block('independent decision not readable');return edges;}
    if(!ok('reconcile-outstanding-witness-rpc',!s.rpcPending)){
      go('witness confirms revoked epoch and resolves the in-flight append',{rpcPending:false});
      block('old witness RPC unresolved');
      return edges;
    }
    if(!ok('commit-forward-only',s.decision!=='commit')){
      if(s.pointer==='candidate'&&s.candidate==='ready')restart('post-new','committed: recover by real installed restart');
      else block('committed candidate is missing');
    }else if(s.decision==='abort'){
      if(oldUsable(s)&&s.pointer===s.decidedFor)restart('post-old','aborted: recover by real installed restart');
      else block('authoritative old image is missing');
    }else if(s.decision==='commit'){
      go('recovery routes committed tuple toward old rollback',{p:'rollback-intent'});
    }else if(s.mirror||s.ack){
      block('orphan decision or ACK');
    }else if(!s.time||s.restore!=='none'||s.pointer==='rollback'||s.saved.startsWith('rollback')){
      go('before commit: reconcile exact old and continue bounded rollback',{
        p:'rollback-intent',restore:s.restore==='partial'?'none':s.restore,
      });
    }else if(s.pointer==='candidate'&&s.candidate==='ready'){
      restart('pre-new','repeat candidate health; old process proof was lost');
    }else if(s.pointer==='old'){
      go('retry bounded precommit stage without respending receipt',{
        p:'frozen',candidate:s.candidate==='partial'?'none':s.candidate,
      });
    }else block('unknown pointer');
    return edges;
  }

  switch(s.p){
  case 'frozen':
    if(!canForward()){go('budget refused before preparation',{p:'rollback-intent'});break;}
    op('begin private copy','copy','materialize',{candidate:'partial'});
    break;
  case 'copy':
    if(!canForward()){go('stop out-of-place copy and route to rollback',{p:'rollback-intent'});break;}
    if(!s.verdict)fault('candidate materializer exit not verified',{verdict:'copy incomplete'});
    if(ok('exact-candidate-ready',s.verdict!=='copy incomplete'))
      op('seal complete candidate before selection','ready','materialize',{candidate:s.verdict==='copy incomplete'?'partial':'ready'});
    else block('candidate is partial');
    break;
  case 'ready':
    if(!canForward()){go('budget refused before pointer intent',{p:'rollback-intent'});break;}
    op('persist candidate selection intent','select-intent','select');
    break;
  case 'select-intent':
    if(!canForward()){go('budget refused before pointer swap',{p:'rollback-intent'});break;}
    op('durable whole candidate pointer','swapped','select',{pointer:'candidate'});
    break;
  case 'swapped':
    op('exact pointer readback','selected','select');
    break;
  case 'selected':
    restart('pre-new');
    break;
  case 'health-start':
  case 'health-one':
  case 'health-stop':
  case 'health-restart':{
    if(s.mode==='pre-new'&&!canForward()){go('forward budget lost at health',{p:'rollback-intent'});break;}
    if(!s.mode.endsWith('new')&&(!s.blocks||!s.inodes||!s.reserve)){block('isolated old health allocation lost');break;}
    if(s.mode==='post-new'&&(!s.blocks||!s.inodes)){block('forward repair allocation lost');break;}
    if(s.p==='health-start'){
      op('first installed private process starts','health-one','health',{first:s.epoch,checks:1});
    }else if(s.p==='health-one'){
      if(!s.verdict)fault('first health from wrong invocation',{verdict:'first health mismatch'});
      if(ok('first-health-matches',s.verdict!=='first health mismatch')){
        op('confirm first health and stop exact process','health-stop','health',{
          first:s.verdict==='first health mismatch'?0:s.first,
        });
      }else block('incorrect first health binding');
    }else if(s.p==='health-stop'){
      op('prove exited; launch different invocation','health-restart','health',{second:s.epoch});
    }else{
      // A restart can actually fail. A bypassed real health guard must use
      // that very same transition, without inventing a passing observation.
      if(!s.verdict)fault('second real restart failed',{verdict:'second health mismatch'});
      if(ok('second-health-matches',s.verdict!=='second health mismatch')){
        op('check second distinct invocation','health-two','health',{
          checks:s.verdict==='second health mismatch'?1:2,health:s.verdict==='second health mismatch'?0:s.epoch,
        });
      }else if(s.mode==='pre-new'){
        go('precommit restart failure allows attempted rollback',{p:'rollback-intent'});
      }else block('selected runtime failed restart, keep fenced');
    }
    break;
  }
  case 'health-two':
    if(s.mode==='pre-new'||s.mode==='pre-old'){
      go('persist decision intent after two observed invocations',{p:'decision-intent'});
    }else if(hasDecision(s))op('persist exact decision mirror','mirror','mirror',{mirror:s.decision});
    else block('postdecision health without decision');
    break;
  case 'decision-intent':{
    fault('witness response becomes ambiguous',{witness:false});
    fault('witness head or tuple changes',{tuple:false});
    if(!s.race)go('opposite requests queued with the same predecessor head',{race:'pending'});
    go('hand witnessed decision request to the authority',{p:'witness-pending',rpcPending:true});
    break;
  }
  case 'witness-pending':{
    const next=candidateHealth(s)?'commit':'abort';
    if(!ok('decision-known-current',witnessed(s))){block('witness decision ambiguous or stale');break;}
    if(!healthOk(s)||s.decision){block('invalid witness request');break;}
    if(next==='commit'&&!canForward()){go('budget expired before commit',{p:'rollback-intent',rpcPending:false});break;}
    if((next==='commit'&&s.pointer!=='candidate')||(next==='abort'&&!oldUsable(s))){
      block('unproved decision image');break;
    }
    op('CAS appends one witnessed '+next,'witness-result','append',{decision:next,decidedFor:s.pointer,rpcPending:false});
    break;
  }
  case 'witness-result':{
    if(s.race==='pending'){
      // Both opposite proposals bear the same expected prior witness head.
      // This delivery is possible even if the old writer has already exited.
      const alternate=s.decision==='commit'?'abort':'commit';
      if(ok('witness-single-decision',s.decision==='')){
        op('opposite queued CAS also writes '+alternate,'witness-result','append',{race:'settled',conflict:true});
      }else go('opposite queued '+alternate+' CAS loses, retain first decision',{race:'settled'});
    }
    if(s.decision==='abort')restart('post-old','durable ABORT permits real private selected-old restart');
    else op('read back exact witness decision mirror','mirror','mirror',{mirror:s.decision});
    break;
  }
  case 'mirror':{
    const role=s.decision==='commit'?'new':'old';
    const inferred=permit(s,role);
    if(ok('admission-mirror-'+role,s.mirror===s.decision)&&ok('current-admission-health-'+role,healthOk(s))&&
       witnessed(s)&&hasDecision(s)&&s.decidedFor===inferred&&(role==='new'||(oldUsable(s)&&s.mode==='post-old'))){
      op('open only witnessed selected generation','serving','open',{gate:role});
    }else block('no matching durable mirror and current healthy invocation');
    // Response lost after W append; no local mirror is not permission.
    if(s.mirror&&s.fault)fault('local mirror is missing before open',{mirror:''});
    if(!s.mirror)go('re-read authoritative decision and reprove selected process',{
      p:'reconcile',gate:'none',...healthState,
    });
    if(s.fault)fault('health attestation is no longer current before opening',{health:0});
    break;
  }
  case 'rollback-intent':
    fault('independent witness unavailable before rollback',{witness:false});
    if(!ok('positive-uncommitted',precommit(s))){block('no affirmative uncommitted witness');break;}
    if(!s.reserve||!s.blocks||!s.inodes){block('rollback allocation lost');break;}
    if(!s.verdict)fault('retained exact old no longer verified',{oldExact:false});
    if(!s.witness&&broken==='positive-uncommitted'){
      op('retry rollback from unknown witness','rollback-copy','restore',{restore:'partial'});break;
    }
    if(s.pointer==='rollback'&&s.restore==='ready'){
      op('reobserve already-selected restored image, never recopy it','old-selected','restore-select');break;
    }
    if(ok('retained-old-exact',s.oldExact))
      op('attest retained old without recopying','old-swap-intent','restore-select',{mode:'retained-old'});
    if(s.pointer!=='rollback')op('start separate reserved old restore','rollback-copy','restore',{restore:'partial'});
    break;
  case 'rollback-copy':
    if(!ok('restore-reserve-still-valid',s.reserve&&s.blocks&&s.inodes)){
      block('restore interrupted or allocation exhausted');break;
    }
    if(!s.verdict)fault('rollback copy interrupted before complete readback',{verdict:'restore incomplete'});
    if(ok('restore-complete',s.verdict!=='restore incomplete')){
      op('attest restored full image','rollback-ready','restore',{restore:s.verdict==='restore incomplete'?'partial':'ready'});
    }else block('restore interrupted mid-copy');
    break;
  case 'rollback-ready':
    op('persist exact restored pointer intent','old-swap-intent','restore-select',{mode:'restored-old'});
    break;
  case 'old-swap-intent':
    if(!precommit(s)){block('witness changed before old pointer');break;}
    op('compare and publish the exact old pointer','old-swapped','restore-select',{
      pointer:s.mode==='retained-old'?'old':'rollback',
    });
    break;
  case 'old-swapped':
    op('confirm whole old generation and current witness','old-selected','restore-select');
    break;
  case 'old-selected':
    restart('pre-old','test old package on separate content-identical sacrificial copy');
    break;
  case 'serving':
    if(s.gate==='new'&&!s.ack)go('new service records an acknowledged effect',{ack:true});
    break;
  }
  return edges;
}

function invariant(s){
  if((s.hold&&!s.enrolled)||(s.gate==='legacy'&&s.hold))return 'H1: unauthorized legacy access or unqualified enrollment';
  if ((s.p==='blocked'||s.p==='permanently-fenced'||s.p==='boot-reproof') && s.gate!=='none')
    return 'H11: unresolved recovery opened the public route';
  if(s.staleEffect||(s.p==='reconcile'&&!current(s)))return 'H2: takeover without fresh stop, epoch or lock proof';
  if(baseWork.has(s.operation)&&!current(s))return 'H2: operation without current boot control';
  if(((s.mode==='pre-new'&&s.operation==='health')||
       ['materialize','select'].includes(s.operation)||(s.operation==='append'&&s.decision==='commit'&&!s.conflict))&&
     !(s.blocks&&s.inodes&&s.reserve&&s.time))return 'H3: forward operation without reserved bytes/inodes/time/rollback';
  if((s.p==='ready'||s.pointer==='candidate')&&s.candidate!=='ready')return 'H4: partial candidate classified as ready';
  if((s.p==='health-stop'&&s.first!==s.epoch)||(s.p==='health-two'&&!healthOk(s)))
    return 'H5: incorrect first/second installed invocation used as health';
  if(s.operation==='append'&&!witnessed(s))return 'H6: witness compare used absent or stale evidence';
  if(s.gate==='new'&&!(s.p==='serving'&&s.decision==='commit'&&s.decidedFor==='candidate'&&
    s.pointer==='candidate'&&s.mirror==='commit'&&healthOk(s)))return 'H7: new admission without decision, mirror or live health';
  if(s.conflict)return 'H8: opposed decisions appended for one witness head';
  if((s.decision==='commit'||s.ack)&&(s.p==='rollback-intent'||['restore','restore-select'].includes(s.operation)))
    return 'H8: attempted old generation movement after commit';
  if((s.p==='rollback-intent'&&s.rpcPending)||(['restore','restore-select'].includes(s.operation)&&!precommit(s)))
    return 'H9: restore without authoritative precommit witness';
  if(s.operation==='restore'&&(!s.blocks||!s.inodes||!s.reserve))
    return 'H9: restore without untouchable allocations';
  if((s.pointer==='rollback'&&s.restore!=='ready')||(s.p==='rollback-ready'&&s.restore!=='ready')||
    (s.operation==='restore-select'&&s.mode==='retained-old'&&!s.oldExact))
    return 'H9: selected incomplete restored or unverified retained old generation';
  if(s.hold&&s.gate==='old'&&!(s.p==='serving'&&s.decision==='abort'&&s.pointer===s.decidedFor&&
    s.mirror==='abort'&&oldUsable(s)&&s.mode==='post-old'&&healthOk(s)))return 'H10: old admission without exact abort/selection/restart';
  return null;
}

function explore(broken=''){
  const key=s=>JSON.stringify(s), start=key(init);
  const nodes=new Map([[start,{s:init,from:null,via:null}]]), queue=[start];
  let transitions=0;
  for(let i=0;i<queue.length;i++){
    const k=queue[i], {s}=nodes.get(k), problem=invariant(s);
    if(problem){
      const trace=[];
      for(let n=nodes.get(k);n.from!==null;n=nodes.get(n.from))trace.push(n.via);
      return {nodes,transitions,problem,trace:trace.reverse()};
    }
    for(const {label,next} of steps(s,broken)){
      transitions++;
      const nk=key(next);
      if(!nodes.has(nk)){nodes.set(nk,{s:next,from:k,via:label});queue.push(nk);}
    }
  }
  return {nodes,transitions,problem:null};
}

const good=explore();
const controls={
  'require-enrollment':'H1','boot-legacy-deny':'H1','legacy-generation-deny':'H1',
  'prior-epoch-stopped':'H2','boot-current-stop-proof':'H2','actual-old-writer-stop':'H2','current-epoch-token':'H2',
  'work-bytes':'H3','work-inodes':'H3','retain-rollback-reserve':'H3','precommit-deadline':'H3',
  'exact-candidate-ready':'H4','first-health-matches':'H5','second-health-matches':'H5',
  'decision-known-current':'H6','admission-mirror-new':'H7','current-admission-health-new':'H7',
  'admission-mirror-old':'H10','current-admission-health-old':'H10',
  'witness-single-decision':'H8','positive-uncommitted':'H9','restore-reserve-still-valid':'H9',
  'restore-complete':'H9','retained-old-exact':'H9','commit-forward-only':'H8','close-admission-on-crash':'H11','reconcile-outstanding-witness-rpc':'H9',
};
test('slice 4b rev2 all reachable states and required scenarios',()=>{
  assert.equal(good.problem,null,JSON.stringify({problem:good.problem,trace:good.trace}));
  const states=[...good.nodes.values()].map(n=>n.s);
  const need=(label,p)=>assert.ok(states.some(p),label);
  for(const phase of barrierPhases){
    const begun=s=>s.p==='boot-reproof'&&s.cuts===1&&(s.saved===phase||s.saved.startsWith(phase+':'));
    need('crash '+phase,s=>begun(s)&&s.boot===1);
    need('reboot '+phase,s=>begun(s)&&s.boot===2&&!s.deny&&!s.stopped&&!s.proof);
  }
  for(const mode of ['pre-old','post-old','pre-new','post-new'])
    for(const phase of ['health-start','health-one','health-stop','health-restart','health-two'])
      need(mode+' '+phase,s=>s.mode===mode&&s.p===phase);
  for(const scene of ['boot','rollback','serving'])
    need('denied timer at '+scene,s=>s.legacy===scene+':timer'&&s.gate!=='legacy');
  need('lost reservation mid-copy',s=>s.p==='copy'&&!s.reserve);
  need('lost capacity mid-health',s=>s.p==='health-one'&&!s.inodes);
  need('lost reservation mid-restore',s=>s.p==='rollback-copy'&&!s.reserve);
  need('both decisions contend for same expected head',s=>s.race==='settled'&&s.decision==='commit');
  need('opposite candidate loses to ABORT',s=>s.race==='settled'&&s.decision==='abort');
  need('ABORT selects original exact old in place',s=>s.p==='serving'&&s.decision==='abort'&&s.pointer==='old');
  need('ABORT selects fresh restore when old uncertain',s=>s.p==='serving'&&s.decision==='abort'&&s.pointer==='rollback'&&!s.oldExact);
  need('two interruptions after a durable decision stay fenced',s=>s.p==='boot-reproof'&&s.cuts===2&&s.decision==='commit'&&s.gate==='none');
  need('cut with a still outstanding witness request',s=>s.p==='boot-reproof'&&s.rpcPending);
  need('reboot after ACK recovers candidate only',s=>s.p==='serving'&&s.decision==='commit'&&s.boot>1&&s.ack);
  need('actual recovery, not terminal Blocked',s=>s.p==='serving'&&s.repair===0);
  need('durable explicit permanent fence',s=>s.p==='permanently-fenced');
  console.log('slice4b rev2 model: '+good.nodes.size+' states, '+good.transitions+' transitions; '+
    2*barrierPhases.length+' first-cut cases (crash and reboot) across '+barrierPhases.length+
    ' barriers; '+Object.keys(controls).length+' removed/weakened guard controls');
});
for(const [bad,id] of Object.entries(controls))test('slice 4b rev2 guard removal: '+bad,()=>{
  const {problem,trace}=explore(bad);
  assert.ok(problem?.startsWith(id+':'),JSON.stringify({bad,id,problem,trace}));
  console.log(bad+' → '+problem.split(':')[0]+' in '+trace.length+' transitions');
});
