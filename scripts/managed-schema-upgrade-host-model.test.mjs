// Slice 4b rev4: finite host/witness refinement. Design only; no product/host imports.
import assert from 'node:assert/strict';
import test from 'node:test';

const init={
  p:'unenrolled',hold:false,gate:'old',enrolled:false,deny:false,stopped:false,proof:0,
  originalQuarantined:false,shadowCredentials:true,routeRevoked:false,custody:'none',invalidSpend:false,
  boot:1,epoch:1,owner:true,priorGone:true,cuts:0,saved:'',fault:1,repair:1,
  witness:true,tuple:true,decision:'',decidedFor:'',mirror:'',race:false,ack:false,
  blocks:true,inodes:true,reserve:true,time:true,oldExact:true,candidate:'none',
  restore:'none',pointer:'old',mode:'',health:0,checks:0,first:0,second:0,
  verdict:'',operation:'',conflict:false,staleEffect:false,rpcPending:false,
  firstInv:0,secondInv:0,privateEscape:'',shadowEffect:'',signerEpoch:0,requestSigner:0,signerTrusted:true,badSignatureAccepted:false,
};
const changed=(s,d)=>({...s,operation:'',...d});
const current=s=>s.owner&&s.priorGone&&s.deny&&s.stopped&&s.proof===s.epoch;
const permit=(s,role)=>role==='new'?'candidate':s.pointer;
const candidateHealth=s=>s.mode.endsWith('new');
const launch=(s,n)=>s.epoch*4+n;
const firstCurrent=s=>s.first===s.epoch&&s.firstInv===launch(s,1);
const healthOk=s=>s.health===s.epoch&&s.checks===2&&firstCurrent(s)&&
  s.second===s.epoch&&s.secondInv===launch(s,2)&&s.firstInv!==s.secondInv;
const hasDecision=s=>s.decision==='commit'||s.decision==='abort';
const witnessed=s=>s.witness&&s.tuple;
const barrierPhases=[
  'enroll-revoke','enroll-stop','enroll-quarantine','enroll-verify',
  'freeze','drain','frozen','capture-sealed','read-one','read-two','rehearsal','receipt-spent','copy','ready','select-intent','swapped','selected',
  'health-start','health-one','health-stop','health-restart','health-two',
  'decision-intent','witness-pending','witness-result','mirror','rollback-intent','rollback-copy',
  'rollback-ready','old-swap-intent','old-swapped','old-selected','serving',
];
const canCrash=new Set(barrierPhases);
const stagesThatMayLoseCapacity=new Set(['copy','health-one','rollback-copy']);
const healthState={health:0,checks:0,first:0,second:0,firstInv:0,secondInv:0};
const captured=(s,stage,mode)=>stage.startsWith('health-')?stage+':'+mode:stage;
const oldUsable=s=>s.pointer==='old'?s.oldExact:s.pointer==='rollback'&&s.restore==='ready';
const precommit=s=>witnessed(s)&&!s.decision&&!s.rpcPending;
const enrollment=new Set(['enroll-revoke','enroll-stop','enroll-quarantine','enroll-verify']);
const committedOld=s=>s.enrolled&&!s.shadowCredentials&&s.originalQuarantined&&s.routeRevoked;
const baseWork=new Set(['capture','materialize','select','health','append','mirror','restore','restore-select','open']);

function steps(s, broken=''){
  const edges=[];
  // Named mutations delete or weaken the guard of an existing edge. The only
  // special alternate paths are explicitly modeled environmental failures.
  const ok=(guard,condition)=>broken===guard||condition;
  // Edge-only annotations do not multiply all downstream equivalent states.
  const go=(label,d)=>{
    const reset={};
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
  // The attempts use actual transitions with no effect under policy. Self-loops
  // preserve the phase rather than multiplying the state space with an audit label.
  if(s.hold||s.enrolled){
    for(const actor of ['timer','manual']){
      const workPhase=s.p==='copy'||s.p.startsWith('health-')||['decision-intent','witness-pending','witness-result'].includes(s.p);
      const guard=s.p==='boot-reproof'&&s.boot>1?'boot-legacy-deny':
        workPhase?'legacy-fenced-work-'+actor:'legacy-generation-deny';
      const escaped=ok(guard,!s.routeRevoked&&!s.enrolled);
      go(escaped?'legacy '+actor+' reaches authoritative '+s.p:'legacy '+actor+' denied at '+s.p,
        escaped?{gate:'legacy'}:{operation:s.operation});
    }
  }
  if(s.enrolled&&['old','serving'].includes(s.p)){
    for(const [effect,guard] of [['authenticate','shadow-authentication-denied'],['deliver','shadow-delivery-denied']]){
      // Rotation/revocation invalidates copied authenticators, independent of the filesystem.
      const escaped=ok(guard,s.shadowCredentials);
      go(escaped?'stale copy can '+effect:'stale copy cannot '+effect,escaped?{shadowEffect:effect}:{operation:s.operation});
    }
  }
  // Model an installed runtime throughout the private interval and conservatively
  // during its unresolved stop/repair, until proof has removed it or admission opens.
  const privateMode=['pre-old','post-old','pre-new','post-new'].includes(s.mode);
  const privatePhase=privateMode&&s.gate==='none'&&s.p!=='serving';
  if(privatePhase){
    for(const [effect,guard] of [['witness-submit','private-witness-peer'],['other-generation-open','private-generation-mount'],
      ['network-egress','private-egress-filter'],['official-socket','private-route-socket']]){
      // The requesting peer here is the private runtime, not the coordinator.
      const lateGuard=s.p==='witness-pending'&&effect==='network-egress'?'private-pending-egress':
        s.p==='witness-result'&&effect==='witness-submit'?'private-result-witness-peer':
        s.p==='mirror'&&effect==='other-generation-open'?'private-mirror-generation':null;
      const escaped=ok(guard,false)||(lateGuard!==null&&ok(lateGuard,false));
      go(escaped?'private runtime can '+effect:'private runtime denied '+effect,escaped?{privateEscape:effect}:{operation:s.operation});
    }
  }
  if(s.p==='unenrolled'){
    go('decline enrollment, legacy stays unchanged',{p:'old'});
    go('root first revokes authoritative route/access and sets enrollment hold',{
      p:'enroll-revoke',hold:true,gate:'none',routeRevoked:true,deny:true,
    });
    return edges;
  }
  if(enrollment.has(s.p)){
    if(s.cuts<2){
      const loss={p:'boot-reproof',owner:false,priorGone:false,deny:false,stopped:false,proof:0,gate:'none',
        cuts:s.cuts+1,saved:s.p,...healthState};
      go('coordinator crash at '+s.p,loss);
      go('power reboot at '+s.p,{...loss,boot:s.boot+1,time:false});
    }
    if(s.p==='enroll-revoke'){
      go('drain, stop and prove no copied descriptors or effects',{p:'enroll-stop',stopped:true});
    }else if(s.p==='enroll-stop'){
      fault('left an operator-readable shadow home',{verdict:'old home not quarantined'});
      if(s.verdict==='old home not quarantined')go('record quarantine failure',{
        p:'enroll-quarantine',originalQuarantined:false,
      });
      else go('move and quarantine original credential/effect state',{p:'enroll-quarantine',originalQuarantined:true});
    }else if(s.p==='enroll-quarantine'){
      fault('old authenticator cannot be revoked',{verdict:'legacy credential still works'});
      go('inventory and rotate externally usable old credentials',{p:'enroll-verify',
        shadowCredentials:s.verdict==='legacy credential still works',
      });
    }else if(ok('verified-enrollment-disposition',s.originalQuarantined&&s.routeRevoked&&!s.shadowCredentials)){
      go('durably qualify isolated system service running unchanged old schema',{
        p:'old',enrolled:true,hold:false,deny:false,gate:'old',stopped:false,verdict:'',signerEpoch:s.epoch,signerTrusted:true,
      });
    }else block('enrollment disposition unsafe');
    return edges;
  }
  if(s.p==='old'){
    if(ok('require-enrollment',s.enrolled))
      go('publish durable freeze before permits',{p:'freeze',hold:true,gate:'none'});
    else go('decline unchanged before freezing unqualified install',{p:'unchanged'});
    return edges;
  }
  if(s.p==='permanently-fenced'||s.p==='unchanged')return edges;
  if(s.p==='blocked'){
    // A documented stop/fence is not a silent terminal pass. The two possible
    // endings are independently supplied repair, or explicit permanent refusal.
    if(s.repair&&(s.enrolled||s.routeRevoked)){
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
    go('power reboot at '+s.p,{...loss,boot:s.boot+1,time:false});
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
    if(s.enrolled&&(s.signerEpoch!==s.epoch||!s.signerTrusted)){
      // This is an independent root provisioning event observed by W, not a
      // coordinator request signed by the credential being retired.
      go('trusted provisioner atomically rotates W current coordinator credential',{
        signerEpoch:s.epoch,signerTrusted:true,requestSigner:0,
      });
      block('coordinator signer rollover unproved');
      return edges;
    }
    if(s.epoch>1){
      const queuedEpoch=s.epoch-1; // invocation retained a credential from before takeover
      if(ok('current-epoch-token',queuedEpoch===s.epoch))
        op('accept delayed older-epoch host effect','reconcile','capture',{staleEffect:true});
    }
    if(!witnessed(s)){block('independent decision not readable');return edges;}
    if(!s.enrolled){
      if(s.routeRevoked)go('recover incomplete enrollment while route stays shut',{p:'enroll-revoke'});
      else block('no qualified enrollment');
      return edges;
    }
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
    if(s.custody==='spent')op('begin private candidate copy with existing spend','copy','materialize',{candidate:'partial'});
    else op('seal independent recovery bundle, not a spend','capture-sealed','capture',{custody:'sealed'});
    break;
  case 'capture-sealed':
    op('first signed independent restore readback','read-one','capture',{custody:'one'});
    break;
  case 'read-one':
    op('second signed independent distinct restore readback','read-two','capture',{custody:'two'});
    break;
  case 'read-two':
    op('rehearse actual migration on exact bound clone','rehearsal','capture');
    break;
  case 'rehearsal':
    fault('rehearsal failed before issuance',{verdict:'rehearsal failed'});
    fault('signed readback identities do not name distinct allocations',{verdict:'same restore allocation'});
    fault('rehearsal clone is not byte-bound to the signed restore',{verdict:'unbound clone'});
    if(ok('successful-rehearsal-before-spend',s.verdict!=='rehearsal failed')&&
       ok('distinct-signed-restore-readbacks',s.custody==='two'&&s.verdict!=='same restore allocation')&&
       ok('exact-rehearsal-clone-binding',s.verdict!=='unbound clone')){
      if(canForward()&&precommit(s))
        op('issue and spend exact receipt before selector or candidate copy','receipt-spent','capture',{
          custody:'spent',invalidSpend:['rehearsal failed','same restore allocation','unbound clone'].includes(s.verdict),
        });
      else block('receipt would spend without current authority or reserve');
    }else go('leave receipt unspent; recover exact old',{p:'rollback-intent'});
    break;
  case 'receipt-spent':
    if(canForward())op('materialize candidate separate from rehearsal','copy','materialize',{candidate:'partial'});
    else go('no forward reserve; recover under spent-receipt rules',{p:'rollback-intent'});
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
      op('first installed private process starts','health-one','health',{first:s.epoch,firstInv:launch(s,1),checks:0});
    }else if(s.p==='health-one'){
      if(!s.verdict)fault('first health from wrong peer or stale challenge',{verdict:'first health mismatch'});
      if(ok('first-health-matches',s.verdict!=='first health mismatch'&&firstCurrent(s))){
        op('confirm first health and stop exact process','health-stop','health',{
          first:s.verdict==='first health mismatch'?0:s.first,checks:1,
        });
      }else block('incorrect first peer/invocation/challenge');
    }else if(s.p==='health-stop'){
      op('prove exited; launch different invocation','health-restart','health',{second:s.epoch,secondInv:launch(s,2)});
    }else{
      // A restart can actually fail. A bypassed real health guard must use
      // that very same transition, without inventing a passing observation.
      if(!s.verdict){
        fault('second real restart failed',{verdict:'second health mismatch'});
        fault('second invocation reuses first process identity',{secondInv:s.firstInv});
        fault('second challenge is bound to stale epoch',{second:s.epoch-1});
        fault('fresh invocation returns wrong Store or catalog digest',{verdict:'wrong health readback'});
      }
      if(ok('second-health-matches',s.verdict!=='second health mismatch')&&
         ok('distinct-health-invocations',s.firstInv!==s.secondInv&&s.secondInv===launch(s,2))&&
         ok('health-current-epoch',s.second===s.epoch)&&
         ok('health-real-readback',s.verdict!=='wrong health readback')){
        op('check second distinct invocation','health-two','health',{
          checks:s.verdict==='second health mismatch'?1:2,
          health:['second health mismatch','wrong health readback'].includes(s.verdict)?0:s.epoch,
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
    go('hand witnessed decision request to the authority',{p:'witness-pending',rpcPending:true,requestSigner:s.epoch});
    break;
  }
  case 'witness-pending':{
    const next=candidateHealth(s)?'commit':'abort';
    if(s.epoch>1)fault('old coordinator request signed before epoch takeover arrives',{requestSigner:s.epoch-1});
    fault('suspected current coordinator credential compromise',{signerTrusted:false});
    if(!s.signerTrusted){block('witness fences suspected coordinator signer compromise');break;}
    const authentic=s.signerEpoch===s.epoch&&s.requestSigner===s.signerEpoch;
    if(!ok('witness-current-coordinator-signature',authentic)){block('witness refuses stale coordinator signature');break;}
    if(!ok('decision-known-current',witnessed(s))){block('witness decision ambiguous or stale');break;}
    if(!healthOk(s)||s.decision){block('invalid witness request');break;}
    if(next==='commit'&&!canForward()){go('budget expired before commit',{p:'rollback-intent',rpcPending:false});break;}
    if((next==='commit'&&s.pointer!=='candidate')||(next==='abort'&&!oldUsable(s))){
      block('unproved decision image');break;
    }
    op('CAS appends one witnessed '+next,'witness-result','append',{decision:next,decidedFor:s.pointer,rpcPending:false,badSignatureAccepted:!authentic});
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
    if(s.pointer!=='rollback'&&['two','spent'].includes(s.custody))op('start separate reserved old restore','rollback-copy','restore',{restore:'partial'});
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
  if((s.enrolled&&!committedOld(s))||s.shadowEffect||s.gate==='legacy'||
     (s.hold&&!s.enrolled&&!s.routeRevoked))return 'H1: unauthorized legacy access or unqualified enrollment';
  if(s.privateEscape)return 'H12: private runtime escaped authority, generation, socket or egress isolation';
  if(s.badSignatureAccepted)return 'H14: witness accepted a stale, revoked or untrusted coordinator signature';
  if(s.invalidSpend||(s.candidate!=='none'&&s.custody!=='spent'))return 'H13: candidate or acceptance without successful signed rehearsal and restore pair';
  if ((s.p==='blocked'||s.p==='permanently-fenced'||s.p==='boot-reproof') && s.gate!=='none')
    return 'H11: unresolved recovery opened the public route';
  if(s.staleEffect||(s.p==='reconcile'&&!current(s)))return 'H2: takeover without fresh stop, epoch or lock proof';
  if(baseWork.has(s.operation)&&!current(s))return 'H2: operation without current boot control';
  if(((s.mode==='pre-new'&&s.operation==='health')||
       ['materialize','select'].includes(s.operation)||(s.operation==='append'&&s.decision==='commit'&&!s.conflict))&&
     !(s.blocks&&s.inodes&&s.reserve&&s.time))return 'H3: forward operation without reserved bytes/inodes/time/rollback';
  if((s.p==='ready'||s.pointer==='candidate')&&s.candidate!=='ready')return 'H4: partial candidate classified as ready';
  if((s.p==='health-stop'&&!firstCurrent(s))||(s.p==='health-two'&&!healthOk(s)))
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
  'require-enrollment':'H1','verified-enrollment-disposition':'H1','shadow-authentication-denied':'H1',
  'shadow-delivery-denied':'H1','boot-legacy-deny':'H1','legacy-generation-deny':'H1',
  'legacy-fenced-work-timer':'H1','legacy-fenced-work-manual':'H1',
  'private-witness-peer':'H12','private-generation-mount':'H12','private-egress-filter':'H12','private-route-socket':'H12',
  'private-pending-egress':'H12','private-result-witness-peer':'H12','private-mirror-generation':'H12',
  'witness-current-coordinator-signature':'H14',
  'successful-rehearsal-before-spend':'H13','distinct-signed-restore-readbacks':'H13','exact-rehearsal-clone-binding':'H13',
  'prior-epoch-stopped':'H2','boot-current-stop-proof':'H2','actual-old-writer-stop':'H2','current-epoch-token':'H2',
  'work-bytes':'H3','work-inodes':'H3','retain-rollback-reserve':'H3','precommit-deadline':'H3',
  'exact-candidate-ready':'H4','first-health-matches':'H5','second-health-matches':'H5','distinct-health-invocations':'H5','health-current-epoch':'H5','health-real-readback':'H5',
  'decision-known-current':'H6','admission-mirror-new':'H7','current-admission-health-new':'H7',
  'admission-mirror-old':'H10','current-admission-health-old':'H10',
  'witness-single-decision':'H8','positive-uncommitted':'H9','restore-reserve-still-valid':'H9',
  'restore-complete':'H9','retained-old-exact':'H9','commit-forward-only':'H8','close-admission-on-crash':'H11','reconcile-outstanding-witness-rpc':'H9',
};
test('slice 4b rev4 all reachable states and required scenarios',()=>{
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
  for(const phase of ['boot-reproof','rollback-copy','serving',...barrierPhases]){
    const inPhase=states.find(s=>s.p===phase&&(s.hold||s.enrolled));
    assert.ok(inPhase,'missing phase '+phase);
    const edges=steps(inPhase);
    for(const actor of ['timer','manual'])assert.ok(edges.some(e=>e.label==='legacy '+actor+' denied at '+phase),actor+' denial at '+phase);
  }
  need('genuine unprivileged bootstrap before enrollment',s=>s.p==='unenrolled'&&!s.enrolled&&s.shadowCredentials);
  need('enrollment verifies move and revocation before upgrade',s=>s.p==='old'&&committedOld(s));
  for(const reason of ['rehearsal failed','same restore allocation','unbound clone'])
    need(reason+' leaves receipt unspent',s=>s.p==='rollback-intent'&&s.verdict===reason&&s.custody==='two');
  for(const mode of ['pre-new','pre-old','post-old','post-new']){
    const state=states.find(s=>s.mode===mode&&s.p==='health-one');
    for(const effect of ['witness-submit','other-generation-open','network-egress','official-socket'])
      assert.ok(steps(state).some(e=>e.label==='private runtime denied '+effect),mode+' '+effect);
  }
  for(const phase of ['decision-intent','witness-pending','witness-result','mirror','boot-reproof','blocked']){
    const region=states.find(s=>s.p===phase&&s.gate==='none'&&['pre-old','post-old','pre-new','post-new'].includes(s.mode));
    assert.ok(region,'no private runtime during '+phase);
    for(const effect of ['witness-submit','other-generation-open','network-egress','official-socket'])
      assert.ok(steps(region).some(e=>e.label==='private runtime denied '+effect),phase+' '+effect);
  }
  need('independent signer epoch advanced after takeover',s=>s.p==='reconcile'&&s.epoch>1&&s.signerEpoch===s.epoch);
  need('a stale coordinator signature reached the witness ingress',s=>s.p==='witness-pending'&&s.requestSigner<s.signerEpoch);
  need('stale coordinator signature fences',s=>s.p==='blocked'&&s.verdict.includes('stale coordinator signature'));
  need('suspected signer compromise fences independently',s=>s.p==='blocked'&&s.verdict.includes('suspected coordinator signer compromise'));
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
  console.log('slice4b rev4 model: '+good.nodes.size+' states, '+good.transitions+' transitions; '+
    2*barrierPhases.length+' first-cut cases (crash and reboot) across '+barrierPhases.length+
    ' barriers; '+Object.keys(controls).length+' removed/weakened guard controls; bounds: 2 interruptions, 1 environmental fault, 1 repair token, 1 ACK');
});
for(const [bad,id] of Object.entries(controls))test('slice 4b rev4 guard removal: '+bad,()=>{
  const {problem,trace}=explore(bad);
  assert.ok(problem?.startsWith(id+':'),JSON.stringify({bad,id,problem,trace}));
  console.log(bad+' → '+problem.split(':')[0]+' in '+trace.length+' transitions');
});
