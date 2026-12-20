// Design-only finite-state model: abstract durable operations, no product modules or effects.
import assert from 'node:assert/strict';
import test from 'node:test';

const pre=['old','reserved'];
const freeze=['freeze-requested','draining','frozen','capture','sealed','restore-one',
  'restore-two','rehearsal','proof-ready','old-stopped'];
const cut=['candidate-selected','migration','ready','commit-recorded'];
const rb=['rollback-stage','rollback-ready','rollback-selected'];
const settled=new Set(['committed','rolled-back','refused']);
const faultStages=[...freeze,...cut,...rb,'abort'];
const diskStages=['capture','sealed','restore-one','restore-two','rehearsal','old-stopped',
  'candidate-selected','migration','ready','commit-recorded',...rb,'abort'];
const initial={phase:'old',selector:'old',writer:'old',fence:false,old:true,
  candidate:false,commit:false,newAck:false,isolatedAgain:false,
  gen:1,head:1,key:true,witness:true,journal:true,issuer:true,config:true,
  package:true,exclusive:true,stopped:true,uncertain:false,receipt:'none',clone:'none',
  cap:1,epoch:1,lastCap:1,lastEpoch:1,lastHead:1,bound:0,boundHead:0,
  accepted:false,reserved:false,blockedBy:'',resume:'',used:false,repairDisk:false};
const changed=(s,p)=>({...s,...p});
const locked={writer:'none',fence:true};
const bound=s=>s.bound===s.gen&&s.boundHead===s.head;
const restorable=s=>s.receipt==='valid'&&s.key&&s.witness&&bound(s);
const proof=s=>restorable(s)&&s.clone==='exact'&&s.journal&&s.issuer&&s.config&&
  s.package&&s.exclusive&&s.stopped&&!s.uncertain&&s.reserved;
const fresh=s=>s.cap>s.lastCap&&s.epoch>s.lastEpoch&&s.head>=s.lastHead;
const current=s=>s.accepted&&s.cap===s.lastCap&&s.epoch===s.lastEpoch&&s.head===s.lastHead;
const hasOld=s=>s.old&&s.witness&&s.head===s.gen&&s.issuer&&s.config&&s.exclusive&&
  s.stopped&&!s.uncertain&&s.journal;
const block=(s,why,resume)=>changed(s,{...locked,phase:'blocked',blockedBy:why,resume});
const beginAbort=s=>changed(s,{...locked,phase:s.selector==='old'?'abort':'rollback-stage'});
const stateKey=s=>JSON.stringify(s);

function edges(s, mutation=''){
  const out=[];
  const take=(kind,label,patch)=>out.push({kind,label,next:changed(s,patch)});
  const mode=(label,p)=>take('policy',label,p);
  const env=(label,p)=>take('env',label,p);
  const recovery=(why,p={},resume=s.phase)=>env(why,block(changed(s,{...p,used:true}),why,resume));
  const ifBad=(id,label,p)=>{if(mutation===id)env('BAD: '+label,p);};

  if(s.phase==='blocked'){
    const {blockedBy, resume}=s;
    // Waiting is a visible self-loop; only fresh affirmative evidence may wake recovery.
    env('dependency still unavailable: '+blockedBy,{});
    ifBad('lift-while-blocked','clear fence with unresolved proof',{writer:'old',fence:false});
    const repaired={
      key:{key:true},witness:{witness:true},journal:{journal:true},
      selector:{selector:s.commit?'candidate':'old'},'old-updater':{exclusive:true},
      'unproved-stop':{stopped:true},'uncertain-effect':{uncertain:false},
      'witness-advance':{gen:s.head,selector:'old'},config:{config:true},issuer:{issuer:true},
      candidate:{package:true},disk:{repairDisk:true},
    }[blockedBy]??{};
    // Readback, not a guess. Precommit uncertainty never resumes the forward migration.
    const p=changed(s,repaired);
    const next=s.commit?'commit-recorded':
      blockedBy==='disk'&&[...rb,'abort'].includes(resume)?resume:
      p.selector==='old'?'abort':'rollback-stage';
    env('verified repair/recovery: '+blockedBy,{...repaired,blockedBy:'',resume:'',phase:next});
    if(blockedBy==='key')
      ifBad('keyless-is-restorable','discard old despite unavailable opening key',{old:false});
    if(blockedBy==='witness-advance')
      ifBad('stale-is-restorable','discard old using stale source bound',{old:false});
    if(blockedBy==='unproved-stop'&&freeze.includes(resume))
      ifBad('ignore-unproved-stop','capture while check stop is not proved',{phase:'capture'});
    return out;
  }
  if(settled.has(s.phase)){
    if(s.phase==='committed'&&!s.newAck)env('first new acknowledgement',{newAck:true});
    if(s.phase==='committed'&&s.newAck&&!s.used)recovery('journal',{journal:false});
    if(s.phase==='committed'&&s.newAck)
      ifBad('late-rollback','recover older history after committed acknowledgement',
        {phase:'rolled-back',selector:'old',writer:'old',fence:false});
    return out;
  }
  if(s.phase==='old'){
    mode('preflight and reserve',{phase:'reserved',reserved:true});
    mode('preflight denies unsupported layout or no approved budget',{phase:'refused'});
    env('reservation denied before freeze',{phase:'refused'});
    ifBad('ignore-reservation','freeze without reserved recovery space',
      {...locked,phase:'freeze-requested'});
    for(const command of ['backup','restore']){
      // Owner operations finish under the same exclusive gate before freeze can begin.
      if(s.gen===1)env('owner '+command+' completes before freeze',{gen:2,head:2});
    }
    return out;
  }
  if(s.phase==='reserved'){
    mode('persist intent and stop new admissions',{...locked,phase:'freeze-requested'});
    mode('preflight/measurement proof expired; refuse untouched',{phase:'refused'});
    return out;
  }

  if(faultStages.includes(s.phase)){
    if(!s.used){
      env('crash/recover at '+s.phase,{...beginAbort(s),used:true,
        ...(s.commit&&{phase:'commit-recorded'})});
      if(diskStages.includes(s.phase))recovery('disk',{},s.phase);
      recovery('journal',{journal:false});
      recovery('old-updater',{exclusive:false});
      if(freeze.includes(s.phase)||cut.includes(s.phase)){
        recovery('unproved-stop',{stopped:false});
        recovery('uncertain-effect',{uncertain:true});
      }
      if(s.bound){
        recovery('key',{key:false});
        recovery('witness',{witness:false});
        if(!s.commit)recovery('witness-advance',{head:s.head+1});
      }
      if(['old-stopped',...cut,...rb].includes(s.phase))
        recovery('selector',{selector:'partial'});
      if(['proof-ready','old-stopped','candidate-selected','migration','ready'].includes(s.phase))
        for(const [f,k] of [['candidate','package'],['issuer','issuer'],['config','config']])
          recovery(f,{[k]:false});
    }
    for(const kind of ['backup','restore','second updater','old timer'])
      env('fence refuses '+kind,{});
    ifBad('unfenced-backup','owner backup changes frozen checkpoint',{writer:'backup'});
    ifBad('unfenced-restore','owner restore changes protected state',{writer:'restore'});
    ifBad('old-updater-bypass','unqualified old updater starts a writer',{writer:'old-timer',exclusive:false});
    ifBad('second-updater-bypass','concurrent updater starts a writer',{writer:'second-updater'});
  }

  switch(s.phase){
    case 'freeze-requested':
      mode('mark drain underway',{phase:'draining'});
      ifBad('skip-drain','capture before admitted work/stop proof',{phase:'capture',stopped:false});
      break;
    case 'draining':
      mode('complete admitted operations and verify all stops',{phase:'frozen'});
      mode('freeze deadline; abort before capture',beginAbort(s));
      break;
    case 'frozen':
      mode('begin capture with exact frozen bound',{phase:'capture',bound:s.gen,boundHead:s.head,
        cap:s.lastCap+1,epoch:s.lastEpoch+1});
      mode('freeze headroom no longer fits; abort before capture',beginAbort(s));
      break;
    case 'capture':
      mode('seal complete immutable material',{phase:'sealed',receipt:'partial'});
      ifBad('disk-partial-publication','use disk-full partial set and remove old',
        {phase:'sealed',old:false,receipt:'partial'});
      ifBad('discard-before-verified','remove old during capture',{old:false});
      break;
    case 'sealed':mode('open exact bundle and start first isolated restore',{phase:'restore-one'});break;
    case 'restore-one':mode('verify first readback; start independent second restore',{phase:'restore-two'});break;
    case 'restore-two':
      mode('verify second restore and source clone digest',{phase:'rehearsal',clone:'exact',isolatedAgain:true});
      ifBad('wrong-clone','rehearse unrelated clone',{phase:'rehearsal',clone:'foreign',isolatedAgain:true});
      break;
    case 'rehearsal':
      mode('candidate succeeds; assemble exact receipt',{phase:'proof-ready',receipt:'valid'});
      mode('rehearsal fails or times out',beginAbort(s));
      break;
    case 'proof-ready': {
      if(!s.used){
        env('replayed authentic receipt: later capture already accepted',
          {lastCap:s.cap+1,lastEpoch:s.epoch+1,used:true});
        env('epoch-only replay',{lastEpoch:s.epoch,used:true});
        env('sequence-only replay',{lastCap:s.cap,used:true});
        env('witness regresses against independent high-water',{lastHead:s.head+1,used:true});
        env('foreign receipt',{receipt:'foreign',used:true});
        env('partial receipt',{receipt:'partial',used:true});
        env('stale source generation',{gen:s.gen+1,head:s.head+1,used:true});
      }
      const accept=p=>mode('durably spend fresh exact receipt; prove old stop',{
        phase:'old-stopped',accepted:true,lastCap:s.cap,lastEpoch:s.epoch,lastHead:s.head,...p});
      if(proof(s)&&fresh(s))accept({});
      else {
        mode('refuse non-current or unproved custody',beginAbort(s));
        if(s.lastCap>s.cap&&s.lastEpoch>s.epoch&&mutation==='receipt-replay')accept({badSpend:true});
        if(s.lastCap===s.cap&&mutation==='sequence-replay')accept({badSpend:true});
        if(s.lastEpoch===s.epoch&&mutation==='epoch-replay')accept({badSpend:true});
        if(s.lastHead>s.head&&mutation==='witness-regression')accept({badSpend:true});
        if(!restorable(s)&&s.receipt==='valid'&&mutation==='stale-cutover')accept({badSpend:true});
        if(s.receipt==='foreign'&&mutation==='foreign-receipt')accept({badSpend:true});
        if(s.receipt==='partial'&&mutation==='partial-receipt')accept({badSpend:true});
      }
      break;
    }
    case 'old-stopped':
      if(proof(s)&&current(s))
        mode('atomically select candidate; no admission',{phase:'candidate-selected',selector:'candidate'});
      else mode('live recheck fails',beginAbort(s));
      ifBad('early-admission','serve candidate during migration',{phase:'candidate-selected',selector:'candidate',writer:'new',fence:false});
      ifBad('partial-selector','select a mixture and pretend cutover healthy',{phase:'candidate-selected',selector:'partial'});
      ifBad('candidate-mismatch','cut over with wrong package',{phase:'candidate-selected',selector:'candidate',package:false});
      ifBad('issuer-mismatch','cut over with wrong issuer',{phase:'candidate-selected',selector:'candidate',issuer:false});
      ifBad('config-mismatch','cut over with wrong config',{phase:'candidate-selected',selector:'candidate',config:false});
      ifBad('uncertain-effect-commit','cut over with outstanding external effect',{phase:'candidate-selected',selector:'candidate',uncertain:true});
      break;
    case 'candidate-selected': mode('begin isolated migration',{phase:'migration'});break;
    case 'migration':
      mode('durably verify candidate generation and health',{phase:'ready',candidate:true});
      mode('migration fails; recover precommit',beginAbort(s));
      break;
    case 'ready':
      if(proof(s)&&current(s)&&s.candidate)mode('persist irreversible commit',{phase:'commit-recorded',commit:true});
      else mode('recheck fails before commit',beginAbort(s));
      break;
    case 'commit-recorded':
      if(s.candidate&&s.selector==='candidate'&&s.journal&&s.witness&&s.package&&s.issuer&&s.config&&
        s.exclusive&&s.stopped&&!s.uncertain)
        mode('verify durable forward state, then open new admission',{phase:'committed',writer:'new',fence:false});
      ifBad('ignore-journal','serve on uncertain journal after a torn write',{phase:'committed',writer:'new',fence:false,journal:false});
      ifBad('lost-witness','serve without independent witness',{phase:'committed',writer:'new',fence:false,witness:false});
      break;
    case 'abort':
      if(hasOld(s))mode('verify exact untouched old and clear fence',{phase:'refused',writer:'old',fence:false});
      break;
    case 'rollback-stage':
      if(restorable(s)&&current(s)&&!s.commit)
        mode('restore exact bound recovery out of place and verify',{phase:'rollback-ready'});
      break;
    case 'rollback-ready':
      mode('atomically select complete restored old',{selector:'restored',phase:'rollback-selected'});
      break;
    case 'rollback-selected':
      if(hasOld(s)&&restorable(s))
        mode('verify rollback health and reopen',{phase:'rolled-back',writer:'old',fence:false});
      break;
    default:throw Error('unknown phase '+s.phase);
  }
  return out;
}

function invariant(s){
  if(!s.commit&&!(s.old||restorable(s)))return 'I1: no complete old generation or currently restorable custody';
  if(s.phase==='blocked'&&(!s.fence||s.writer!=='none'))return 'I5: blocked is not fail-closed';
  if(s.fence&&s.writer!=='none')return 'I2: a fenced writer started';
  if(s.writer==='new'&&!(s.selector==='candidate'&&s.candidate&&s.commit&&s.journal&&
    s.witness&&s.package&&s.issuer&&s.config&&s.exclusive&&s.stopped&&!s.uncertain))
    return 'I3: new writer lacks exact committed authority';
  if(s.writer==='old'&&(!hasOld(s)||s.selector==='candidate'||s.selector==='partial'||s.commit||s.newAck))
    return 'I4: old writer lacks authority or would discard new history';
  if(['capture','sealed','restore-one','restore-two','rehearsal'].includes(s.phase)&&
      (!s.fence||!s.stopped||!s.reserved||s.uncertain))
    return 'I6: capture or rehearsal without drain/stop/reservation';
  if(s.fence&&!s.reserved)return 'I6: fence armed without reservation';
  if(s.phase==='rehearsal'&&(s.clone!=='exact'||!s.isolatedAgain))
    return 'I7: rehearsal not bound to twice-restored bundle';
  if(s.badSpend)return 'I8: receipt spent without strict freshness and exact proof';
  if(s.phase!=='blocked'&&s.selector==='partial')return 'I9: partial selection escaped quarantine';
  if(s.phase!=='blocked'&&s.selector==='candidate'&&!s.commit&&!rb.includes(s.phase)&&!(proof(s)&&current(s)))
    return 'I9: cutover without exact, current custody';
  if(s.phase==='rolled-back'&&(!restorable(s)||s.commit||s.newAck))
    return 'I10: rollback from absent/stale custody or across commit';
  if(s.phase==='refused'&&(s.selector!=='old'||s.writer!=='old'||s.commit))
    return 'I11: refusal not proven unchanged';
  return null;
}

function explore(mutation=''){
  const root=stateKey(initial);
  const nodes=new Map([[root,{s:initial,parent:null,label:''}]]);
  const queue=[root];
  let count=0;
  const trace=k=>{
    const t=[];
    while(nodes.get(k).parent!==null){const n=nodes.get(k);t.push(n.label);k=n.parent;}
    return t.reverse();
  };
  for(let i=0;i<queue.length;i++){
    const k=queue[i],s=nodes.get(k).s;
    const violation=invariant(s);
    if(violation)return {nodes,count,counterexample:{violation,trace:trace(k)}};
    for(const {label,next} of edges(s,mutation)){
      count++;
      const nk=stateKey(next);
      if(!nodes.has(nk)){nodes.set(nk,{s:next,parent:k,label});queue.push(nk);}
    }
  }
  return {nodes,count,counterexample:null};
}

const all=explore();
test('all reachable states satisfy I1-I11 and cover every guarded repair and stage',()=>{
  assert.equal(all.counterexample,null);
  const states=[...all.nodes.values()].map(n=>n.s);
  for(const phase of [...pre,...freeze,...cut,...rb,'abort','blocked',...settled])
    assert.ok(states.some(s=>s.phase===phase),'unreachable '+phase);
  for(const why of ['key','witness','witness-advance','journal','selector','old-updater',
    'unproved-stop','uncertain-effect','config','issuer','candidate','disk']){
    assert.ok(states.some(s=>s.phase==='blocked'&&s.blockedBy===why),'unreachable '+why);
    assert.ok(states.some(s=>s.phase==='blocked'&&s.blockedBy===why&&
      edges(s).some(e=>e.label.startsWith('verified repair/'))),'repair missing '+why);
  }
  for(const stage of diskStages)
    assert.ok(states.some(s=>s.phase==='blocked'&&s.blockedBy==='disk'&&s.resume===stage),
      'no disk exhaustion at '+stage);
  assert.ok(states.some(s=>s.phase==='committed'&&s.newAck));
  console.log('rev2 model: '+all.nodes.size+' states, '+all.count+' transitions');
});

test('every fair execution of recovery policy settles, not just one chosen successor',()=>{
  // After finite disruptions, a blocked wait exits on an affirmative repair event under
  // the stated assumptions. All coordinator alternatives AND all possible repairs are
  // checked; no first-successor choice. Terminal states are episode boundaries.
  const rank=new Map(), visiting=new Set();
  function visit(s){
    if(settled.has(s.phase))return 0;
    const k=stateKey(s);
    if(rank.has(k))return rank.get(k);
    assert.ok(!visiting.has(k),'policy cycle at '+s.phase);
    visiting.add(k);
    const allowed=edges(s).filter(e=>e.kind==='policy'||
      (s.phase==='blocked'&&e.label.startsWith('verified repair/')));
    assert.ok(allowed.length,'policy dead end at '+k);
    const max=1+Math.max(...allowed.map(e=>visit(e.next)));
    visiting.delete(k);
    rank.set(k,max);
    return max;
  }
  for(const {s} of all.nodes.values())visit(s);
  console.log('rev2 recovery policy: '+rank.size+' nonterminal states ranked; max '+Math.max(...rank.values())+' steps');
});

const controls={
  'ignore-reservation':'I6','skip-drain':'I6','disk-partial-publication':'I1',
  'discard-before-verified':'I1','unfenced-backup':'I2','unfenced-restore':'I2',
  'old-updater-bypass':'I2','second-updater-bypass':'I2','lift-while-blocked':'I5',
  'stale-is-restorable':'I1','keyless-is-restorable':'I1','ignore-unproved-stop':'I6',
  'wrong-clone':'I7','receipt-replay':'I8','sequence-replay':'I8','epoch-replay':'I8','witness-regression':'I8',
  'foreign-receipt':'I8','partial-receipt':'I8','stale-cutover':'I8',
  'early-admission':'I3','partial-selector':'I9','candidate-mismatch':'I9',
  'issuer-mismatch':'I9','config-mismatch':'I9','uncertain-effect-commit':'I9',
  'ignore-journal':'I3','lost-witness':'I3','late-rollback':'I4',
};
for(const [mutation,expected] of Object.entries(controls))test('negative control: '+mutation,()=>{
  const c=explore(mutation).counterexample;
  assert.ok(c,mutation+' escaped');
  assert.ok(c.violation.startsWith(expected+':'),JSON.stringify(c));
  console.log(mutation+': '+c.violation+'; '+c.trace.length+' transitions');
});
