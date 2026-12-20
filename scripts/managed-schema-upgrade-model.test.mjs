// Finite design model only. No filesystem, process control, or product imports.
import assert from 'node:assert/strict';
import test from 'node:test';

const freeze=['freeze-requested','draining','frozen'];
const artifactStages=['capture','sealed','restore-one','restore-two','clone','rehearsal','proof'];
const switchStages=['accept','old-stopping','old-stopped','selected','migration','health','commit'];
const rollback=['rollback-stage','rollback-ready','rollback-selected'];
const done=new Set(['committed','rolled-back','refused']);
const before=['old','reserved'];
const timed=[...freeze,...artifactStages,...switchStages,'commit-recorded'];
const diskStages=[...before,...timed,...rollback];
const atRisk=[...diskStages,'abort','receipt-retry','forward-select'];
const packageId='candidate:C', homeId='home:H', issuerId='issuer:I', configId='config:F';
const initial={
  p:'old',sel:'old',admit:'old',reserved:false,oldGen:1,head:1,
  faults:2,waiters:0,effects:0,owner:'',other:'',
  key:true,witness:true,journal:true,exclusive:true,stopped:true,
  pkg:packageId,issuer:issuerId,config:configId,
  bundle:null,readOne:false,readTwo:false,clone:null,receipt:null,
  high:[1,1,1],spent:null,retry:false,resumed:false,
  migrated:false,commit:false,ack:false,
  cause:'',returnAt:'',repair:null,rollbackFrom:null,restored:null,
};
const as=(s,p)=>({...s,...p});
const serial=JSON.stringify, eq=(a,b)=>serial(a)===serial(b);
const exactEnv=s=>s.journal&&s.exclusive&&s.stopped&&s.witness&&s.issuer===issuerId&&
  s.config===configId&&s.waiters===0&&s.effects===0;
const realOld=s=>s.oldGen===s.head&&s.oldGen>0;
const custody=s=>Boolean(s.bundle&&s.key&&s.witness&&s.journal&&s.readOne&&s.readTwo&&
  s.bundle.home===homeId&&s.bundle.gen===s.head&&s.bundle.head===s.head&&
  s.bundle.issuer===issuerId&&s.bundle.config===configId);
const freezeBind=s=>({home:homeId,gen:s.head,head:s.head,issuer:issuerId,config:configId});
const receipts=(s,r)=>Boolean(r&&s.bundle&&s.clone&&s.readOne&&s.readTwo&&
  r.shape==='complete'&&r.home===homeId&&r.source===s.bundle.gen&&r.source===s.head&&
  r.head===s.head&&r.issuer===issuerId&&r.config===configId&&r.candidate===packageId&&
  r.bundle===s.bundle.id&&r.clone===s.clone.digest&&s.clone.bundle===s.bundle.id&&
  s.clone.source===s.bundle.gen&&s.clone.pkg===packageId);
const greater=(r,h)=>r.seq>h[0]&&r.epoch>h[1]&&r.head>=h[2];
const cutoverBase=s=>exactEnv(s)&&s.reserved&&s.pkg===packageId&&custody(s)&&
  receipts(s,s.spent?.receipt)&&eq(s.high,[s.spent?.receipt.seq,s.spent?.receipt.epoch,s.spent?.receipt.head]);
const noWrite={admit:'none'};
const block=(s,cause,delta={})=>as(s,{...delta,...noWrite,p:'blocked',cause,returnAt:s.p,repair:null});
const abortOrRollback=s=>s.commit?'commit-recorded':(s.sel==='old'&&realOld(s)?'abort':'rollback-stage');
const canRestore=s=>exactEnv(s)&&s.reserved&&s.key&&s.rollbackFrom&&s.rollbackFrom.gen===s.head&&
  s.rollbackFrom.home===homeId&&s.rollbackFrom.issuer===issuerId&&s.rollbackFrom.config===configId;
const rollbackInput=s=>s.rollbackFrom?.gen===s.head?s.rollbackFrom:custody(s)?{...freezeBind(s),kind:'authenticated-bundle'}:
  realOld(s)&&s.key&&s.witness&&s.journal?{...freezeBind(s),kind:'attested-retained-old'}:null;

function steps(s, broken=''){
  const edges=[];
  const push=(k,label,next)=>edges.push({k,label,next});
  const go=(label,p)=>push('policy',label,as(s,p));
  const env=(label,p)=>push('env',label,as(s,p));
  const hurt=(label,p)=>{if(s.faults>0)env(label,{...p,faults:s.faults-1});};
  const fault=(why,p)=>hurt(why+' @ '+s.p,block(s,why,p));
  if(s.owner){
    // These are actual competing operations: first resolve their owner-held authorization.
    // A postcommit restore with stale old proof is refused; same-generation backup is allowed.
    if(s.p==='committed'&&s.owner==='restore'&&broken==='stale-owner-restore')
      go('unqualified old restore selected by owner operation',{owner:'',sel:'old',admit:'old',p:'rolled-back'});
    else go('resolve '+s.owner+' against current owner generation',{owner:''});
    return edges;
  }
  if(s.other){
    const allowed=broken===s.other+'-takes-lock'||(s.p==='old'&&!s.reserved&&s.admit==='old');
    if(allowed&&s.reserved)go('contending updater acquired fenced transaction',{other:'',admit:'other'});
    else go('serialize or refuse independent '+s.other+' transaction',{other:''});
    return edges;
  }
  if(['blocked','committed'].includes(s.p)&&s.bundle&&s.oldGen>0){
    const discard = retirementAllowed(s,broken);
    if(discard)go('run ordinary retained-generation disposal after purported custody',{oldGen:0});
  }
  if(s.p==='blocked'){
    env('wait without proof',{});
    // The evidence event does not update any generation. It identifies exactly what was attested.
    const bound=freezeBind(s);
    const kind=s.cause;
    if(kind==='selector'&&broken==='trust-partial')
      go('treat torn selector as already repaired',{p:'rollback-selected',cause:'',admit:'none'});
    const mode=kind==='witness-advance'?'external-generation':kind==='selector'?'selector-journal-readback':kind;
    push('repair','obtain affirmative independent '+mode+' evidence',
      as(s,{p:'repairing',repair:{kind:mode,bound,volumeReservation:kind==='disk',current:true}}));
    return edges;
  }
  if(s.p==='repairing'){
    const r=s.repair;
    if(!r?.current||!eq(r.bound,freezeBind(s)))return edges;
    const fix={
      key:{key:true},witness:{witness:true},journal:{journal:true},
      disk:{reserved:r.volumeReservation},deadline:{},'old-timer':{exclusive:true},
      'unproved-stop':{stopped:true},'effect-uncertain':{waiters:0,effects:0},
      issuer:{issuer:issuerId},config:{config:configId},candidate:{pkg:packageId},
      'external-generation':{witness:true},'selector-journal-readback':{journal:true},
    }[r.kind]??{};
    go('verify proof and durable facts',{...fix,p:'reconciled'});
    return edges;
  }
  if(s.p==='reconciled'){
    if(s.waiters){go('attest remaining waiter settled',{waiters:0});return edges;}
    if(s.effects){go('attest remaining external effect resolved',{effects:0});return edges;}
    if(!s.stopped){go('attest remaining helper process stopped',{stopped:true});return edges;}
    const external=s.repair?.kind==='external-generation';
    const source=external?{...s.repair.bound,kind:'independently-recovered-generation'}:rollbackInput(s);
    const next=s.commit?'forward-select':
      s.sel!=='old'||!realOld(s)?'rollback-stage':'abort';
    const planned={...s,rollbackFrom:source};
    if(next==='rollback-stage'&&!s.reserved&&source){
      go('require separately qualified rollback reservation',{p:'rollback-reserve',rollbackFrom:source,cause:'',returnAt:''});
      return edges;
    }
    if(next==='rollback-stage'&&!canRestore(planned)){
      go('refuse entry to rollback until reservation and source are proved',block(s,!s.key?'key':!s.reserved?'disk':'witness-advance'));
      return edges;
    }
    go('route according to durable decision and recovery source',{
      p:next,reserved:planned.reserved,
      rollbackFrom:source,cause:'',returnAt:'',
    });
    return edges;
  }
  if(s.p==='rollback-reserve'){
    const proven={...s,reserved:true};
    if(canRestore(proven))push('repair','verify physically reserved rollback space and inodes',as(s,{p:'rollback-stage',reserved:true}));
    return edges;
  }
  if(done.has(s.p)){
    if(s.p==='committed'){
      if(!s.ack)env('acknowledge first new write',{ack:true});
      for(const owner of ['backup','restore'])hurt('owner requests '+owner+' after commit',{owner});
      if(s.ack)fault('journal',{journal:false});
    }
    return edges;
  }
  if(atRisk.includes(s.p)&&s.pkg===packageId&&s.issuer===issuerId&&s.config===configId){
    fault('key',{key:false});
    fault('witness',{witness:false});
    fault('journal',{journal:false});
    if(diskStages.includes(s.p))fault('disk',{reserved:false});
    if(timed.includes(s.p))fault('deadline',{});
    if(!s.commit&&['capture','restore-one','restore-two','rehearsal','old-stopped'].includes(s.p)){
      // Around capture/restore/rehearsal these faults are quarantined; at the cutover boundary
      // they arrive as a newly changed fact which the selection guard itself must detect.
      for(const [kind,patch] of [['candidate',{pkg:'candidate:wrong'}],['issuer',{issuer:'issuer:wrong'}],
        ['config',{config:'config:wrong'}]]) {
        if(s.p==='old-stopped')hurt('actual live '+kind+' mismatch before select',patch);
        else fault(kind,patch);
      }
    }
    if(s.p==='old'||s.p==='old-stopped'||s.p==='selected')fault('selector',{sel:'partial'});
    if(s.p==='old-stopped'||s.p==='rollback-stage')fault('witness-advance',{head:s.head+1});
    if(freeze.includes(s.p)||s.p==='old-stopped'){
      fault('unproved-stop',{stopped:false});
      fault('effect-uncertain',{effects:1});
      fault('old-timer',{exclusive:false});
    }
    if(s.reserved&&!s.commit)hurt('second updater begins competing transaction',{other:'second-updater'});
    if(s.reserved&&!s.commit)hurt('old timer begins competing transaction',{other:'legacy-timer'});
  }
  if(s.p==='old'||s.p==='reserved')
    for(const owner of ['backup','restore'])hurt('owner requests '+owner+' before freeze',{owner});
  switch(s.p){
    case 'old':
      go('reserve every volume and preflight live authority',{p:'reserved',reserved:true});
      go('refuse untouched on reservation denial or missing owner threshold',{p:'refused'});
      if(broken==='reserve-bypass')go('arm freeze without reserve',{p:'freeze-requested',...noWrite,reserved:false});
      break;
    case 'reserved':
      go('persist intent and admission fence',{p:'freeze-requested',...noWrite,waiters:1,effects:1});
      go('preflight measurement expired before freeze',{p:'refused'});
      break;
    case 'freeze-requested':
      go('account admitted work in drain',{p:'draining'});
      break;
    case 'draining':
      if(s.waiters)go('settle last admitted waiter',{waiters:0});
      if(s.effects)go('reconcile last admitted external effect',{effects:0});
      if((s.waiters===0&&s.effects===0)||broken==='drain-bypass')
        go('certify drain with fence still armed',{p:'frozen'});
      break;
    case 'frozen':
      go('pin frozen source and create capture intent',{p:'capture',
        bundle:{...freezeBind(s),id:'sealed:'+s.head,seq:s.high[0]+1,epoch:s.high[1]+1}});
      break;
    case 'capture':
      go('publish immutable set after complete reservation and capture',{p:'sealed'});
      break;
    case 'sealed':go('start restore one',{p:'restore-one'});break;
    case 'restore-one':go('verify first signed restore and start second',{p:'restore-two',readOne:true});break;
    case 'restore-two':go('verify independent second signed restore',{p:'clone',readTwo:true});break;
    case 'clone':
      go('bind source digest and current package to separate clone',{p:'rehearsal',
        clone:{bundle:s.bundle.id,source:s.bundle.gen,digest:'digest:'+s.bundle.id,pkg:s.pkg}});
      break;
    case 'rehearsal':
      if(s.clone.pkg===packageId||broken==='wrong-rehearsal')
        go('verify candidate rehearsal and produce receipt',{p:'proof',receipt:{shape:'complete',
          ...freezeBind(s),source:s.bundle.gen,seq:s.bundle.seq,epoch:s.bundle.epoch,
          bundle:s.bundle.id,clone:s.clone.digest,candidate:s.clone.pkg}});
      else go('wrong package cannot qualify rehearsal',block(s,'candidate'));
      hurt('wrong candidate bytes on rehearsal clone',{clone:{...s.clone,pkg:'candidate:wrong'}});
      break;
    case 'proof':
      if(s.receipt){
        const r=s.receipt;
        for(const [label,patch] of [
          ['capture sequence replay',{seq:s.high[0]}],['fence epoch replay',{epoch:s.high[1]}],
          ['witness head regression',{head:s.high[2]-1}],['foreign home',{home:'home:other'}],
          ['wrong bound source',{source:r.source+1}],['foreign candidate receipt',{candidate:'candidate:wrong'}],
          ['partial receipt',{shape:'partial'}],['receipt unbound from clone',{clone:'wrong-digest'}]
        ])hurt(label,{receipt:{...r,...patch}});
      }
      go('begin distinct receipt acceptance',{p:'accept'});
      break;
    case 'accept':
    case 'receipt-retry':{
      const r=s.receipt,h=s.high;
      const fresh=r&&greater(r,h);
      const binding=receipts(s,r);
      // Each mutant removes exactly a guard; the recorded evidence remains the observed receipt.
      const bypassFresh=r&&((broken==='accept-sequence-replay'&&r.seq===h[0]&&r.epoch>h[1]&&r.head>=h[2])||
        (broken==='accept-epoch-replay'&&r.epoch===h[1]&&r.seq>h[0]&&r.head>=h[2])||
        (broken==='accept-regressed-head'&&r.head<h[2]&&r.seq>h[0]&&r.epoch>h[1])||
        (broken==='accept-spent-retry'&&s.p==='receipt-retry'));
      const bypassBinding=r&&((broken==='accept-foreign-home'&&r.home!==homeId)||
        (broken==='accept-wrong-source'&&r.source!==s.head)||
        (broken==='accept-wrong-candidate'&&r.candidate!==packageId)||
        (broken==='accept-partial'&&r.shape==='partial')||
        (broken==='accept-wrong-clone'&&r.clone!==s.clone?.digest)||
        (broken==='accept-regressed-head'&&r.head<h[2]));
      if(custody(s)&&(fresh||bypassFresh)&&(binding||bypassBinding))
        go('spend observed receipt against prior high-water',{p:'old-stopping',
          spent:{receipt:r,prior:h,bound:freezeBind(s),boundBundle:s.bundle.id,boundClone:s.clone.digest},
          high:[r.seq,r.epoch,r.head],stopped:false});
      else go('refuse invalid receipt and preserve durable high-water',{p:'abort'});
      break;
    }
    case 'old-stopping':
      if(broken==='stop-bypass')go('pretend stop need not complete',{p:'old-stopped'});
      else go('read back independently verified old process stop',{p:'old-stopped',stopped:true});
      break;
    case 'old-stopped':{
      const allowed={...s};
      if(broken==='select-wrong-candidate')allowed.pkg=packageId;
      if(broken==='select-wrong-issuer')allowed.issuer=issuerId;
      if(broken==='select-wrong-config')allowed.config=configId;
      if(cutoverBase(allowed))
        go('atomically select guarded candidate',{p:'selected',sel:'candidate',
          ...(broken==='admit-early'&&{admit:'new'})});
      else go('cutover recheck refuses mismatched source',block(s,
        s.pkg!==packageId?'candidate':s.issuer!==issuerId?'issuer':s.config!==configId?'config':'unproved-stop'));
      // Loss after spending a receipt is handled by the abort policy, not by replaying acceptance.
      if(cutoverBase(s))hurt('crash before cutover; abort with spent receipt',{p:'abort'});
      break;
    }
    case 'selected':go('start isolated migration',{p:'migration'});break;
    case 'migration':go('publish exact durable migrated generation',{p:'health',migrated:true});break;
    case 'health':go('verify exact migrated health and compatibility',{p:'commit'});break;
    case 'commit':
      if(cutoverBase(s)&&s.migrated)go('persist irreversible decision',{p:'commit-recorded',commit:true});
      break;
    case 'commit-recorded':
      if(s.commit&&s.migrated&&s.sel==='candidate'&&exactEnv(s))
        go('open exact committed candidate for writes',{p:'committed',admit:'new'});
      break;
    case 'forward-select':
      if(s.commit&&s.migrated&&exactEnv(s))go('reconcile exact committed selector forward',{p:'commit-recorded',sel:'candidate'});
      break;
    case 'abort':
      if(s.spent&&!s.retry)go('retry older spent receipt without clearing witness',{p:'receipt-retry',retry:true});
      if(realOld(s)&&s.sel==='old'&&exactEnv(s)&&!s.commit)go('prove old unchanged and reopen',{p:'refused',admit:'old'});
      if(!realOld(s)&&!s.commit)go('newer generation needed',block(s,'witness-advance'));
      break;
    case 'rollback-stage':
      if(canRestore(s))go('write exact rollback generation out of place',{p:'rollback-ready',restored:s.rollbackFrom});
      if(broken==='rollback-bypass')go('select without exact recovery proof',{p:'rollback-selected',sel:'restored'});
      break;
    case 'rollback-ready':
      if(canRestore(s)&&eq(s.restored,s.rollbackFrom))go('atomically select verified restored generation',
        {p:'rollback-selected',sel:'restored'});
      break;
    case 'rollback-selected':
      if(canRestore(s)&&s.sel==='restored'&&s.restored?.gen===s.head)
        go('verify restored health and reopen exact generation',{p:'rolled-back',admit:'old'});
      break;
    default:throw Error('unknown stage '+s.p);
  }
  return edges;
}
function retirementAllowed(s,broken){
  // The real cutover policy retains old until terminal and never retires during recovery.
  // Broken guards mistake readable inventory for independently recoverable current custody.
  if(broken==='keyless-retirement'&&s.cause==='key')return s.readOne&&s.readTwo&&s.bundle.gen===s.head;
  if(broken==='stale-retirement'&&s.cause==='witness-advance')return s.readOne&&s.readTwo&&s.key;
  return false; // No owner-authorized retention removal in this protocol.
}
function invariant(s){
  const unresolved=['blocked','repairing','reconciled'].includes(s.p);
  const quarantined=unresolved&&(s.sel==='partial'||!s.journal||s.cause==='witness-advance'||
    s.repair?.kind==='external-generation');
  if(!s.commit&&!quarantined&&!(realOld(s)||custody(s)||s.restored?.gen===s.head||
    (s.rollbackFrom?.gen===s.head&&s.rollbackFrom.kind==='independently-recovered-generation')))
    return 'I1: neither exact retained old nor currently restorable custody';
  if(!s.commit&&s.oldGen===0&&unresolved&&!custody(s))return 'I1: discarded retained old without proved custody';
  if((s.reserved&&s.admit==='other')||(!before.includes(s.p)&&!done.has(s.p)&&s.admit!=='none'))return 'I2: writer admitted during fence';
  if(s.admit==='new'&&!(s.sel==='candidate'&&s.migrated&&s.commit&&exactEnv(s)))
    return 'I3: new writes lack exact committed authority';
  if(s.admit==='old'&&(s.commit||s.ack||(s.sel==='old'&&!realOld(s))||
    (s.sel==='restored'&&s.restored?.gen!==s.head)))return 'I4: old writes lack exact old/restored authority';
  if(unresolved&&s.admit!=='none')return 'I5: blocked or repairing admitted writes';
  if([...freeze,...artifactStages,'accept'].includes(s.p)&&!unresolved&&!s.reserved)
    return 'I6: durable freeze or capture without reservation';
  if(['frozen',...artifactStages,'accept'].includes(s.p)&&(s.waiters||s.effects||!s.stopped))
    return 'I6: capture before actual waiter/effect drain and verified stop';
  if(s.p==='proof'&&(!s.clone||s.clone.pkg!==packageId||s.clone.bundle!==s.bundle?.id||
    !s.readOne||!s.readTwo))return 'I7: proof from wrong clone package or unverified restores';
  if(s.spent){
    const {receipt:r,prior:h,bound:b,boundBundle,boundClone}=s.spent;
    if(!(greater(r,h)&&r.shape==='complete'&&r.home===homeId&&r.home===b.home&&
      r.source===b.gen&&r.head===b.head&&r.issuer===b.issuer&&r.config===b.config&&
      r.candidate===packageId&&r.bundle===boundBundle&&r.clone===boundClone))
      return 'I8: accepted receipt violates old watermarks or exact bindings';
  }
  if(s.p==='old-stopped'&&!s.stopped)return 'I9: old stop asserted before readback';
  if(['selected','migration','health','commit'].includes(s.p)&&!(s.sel==='candidate'&&cutoverBase(s)))
    return 'I9: candidate selector lacks current complete matching proof';
  if(['rollback-stage','rollback-ready'].includes(s.p)&&!canRestore(s))return 'I10: rollback started without complete qualified input';
  if(['rollback-selected','rolled-back'].includes(s.p)&&
    !(s.sel==='restored'&&s.restored?.gen===s.head&&!s.commit&&canRestore(s)))
    return 'I10: old selection without restored current proof or across commit';
  if(s.p==='refused'&&!(s.sel==='old'&&s.admit==='old'&&realOld(s)&&!s.commit&&exactEnv(s)))
    return 'I11: refusal is not proven unchanged';
  return null;
}

function explore(broken=''){
  const root=serial(initial), nodes=new Map([[root,{s:initial,parent:null,label:''}]]), queue=[root];
  let count=0;
  for(let i=0;i<queue.length;i++){
    const key=queue[i],s=nodes.get(key).s;
    const violated=invariant(s);
    if(violated){
      const trace=[];let k=key;
      while(nodes.get(k).parent!==null){const n=nodes.get(k);trace.push(n.label);k=n.parent;}
      return {nodes,count,fail:{violated,trace:trace.reverse()}};
    }
    for(const edge of steps(s,broken)){
      count++;
      const k=serial(edge.next);
      if(!nodes.has(k)){nodes.set(k,{s:edge.next,parent:key,label:edge.label});queue.push(k);}
    }
  }
  return {nodes,count,fail:null};
}
const all=explore();
test('all reachable rev3 states satisfy I1-I11 and exercise stage faults and guarded repair',()=>{
  assert.equal(all.fail,null,JSON.stringify(all.fail));
  const states=[...all.nodes.values()].map(x=>x.s);
  const need=(label,condition)=>assert.ok(states.some(condition),label);
  for(const stage of timed)need('deadline: '+stage,s=>s.p==='blocked'&&s.cause==='deadline'&&s.returnAt===stage);
  for(const stage of diskStages)need('disk: '+stage,s=>s.p==='blocked'&&s.cause==='disk'&&s.returnAt===stage);
  for(const stage of [...before,...freeze])for(const cause of ['key','witness','journal'])
    need(cause+' @ '+stage,s=>s.p==='blocked'&&s.cause===cause&&s.returnAt===stage);
  for(const stage of ['capture','restore-one','restore-two','rehearsal'])
    for(const cause of ['candidate','issuer','config'])need(cause+' @ '+stage,s=>s.p==='blocked'&&s.cause===cause&&s.returnAt===stage);
  for(const owner of ['backup','restore'])for(const stage of ['reserved','committed'])
    need(owner+' @ '+stage,s=>s.owner===owner&&s.p===stage);
  need('second fault after proof repair',s=>s.p==='blocked'&&s.faults===0&&s.returnAt==='rollback-stage');
  need('separate stop proof after acceptance',s=>s.p==='old-stopping'&&s.spent&&!s.stopped);
  need('spent-receipt retry',s=>s.p==='receipt-retry'&&s.spent&&s.retry);
  need('separately recovered newer generation',s=>s.p==='rolled-back'&&s.restored.kind==='independently-recovered-generation');
  need('pre-existing torn selector',s=>s.p==='blocked'&&s.sel==='partial'&&s.returnAt==='old');
  console.log('rev3 model: '+all.nodes.size+' states, '+all.count+' transitions');
});
test('all policy and affirmative evidence paths rank; two environmental faults are bounded',()=>{
  assert.equal(all.fail,null);
  const ranks=new Map(), active=new Set();
  const rank=s=>{
    if(done.has(s.p)&&!s.owner&&!s.other)return 0;
    const k=serial(s);
    if(ranks.has(k))return ranks.get(k);
    assert.ok(!active.has(k),'policy cycle: '+k);
    active.add(k);
    const deterministic=steps(s).filter(e=>e.k==='policy'||e.k==='repair');
    assert.ok(deterministic.length,'no guarded recovery edge: '+k);
    const n=1+Math.max(...deterministic.map(e=>rank(e.next)));
    active.delete(k);ranks.set(k,n);return n;
  };
  let max=0;
  for(const {s} of all.nodes.values())max=Math.max(max,rank(s));
  for(const {s} of all.nodes.values())for(const e of steps(s)){
    if(e.k!=='env'||eq(e.next,s)||e.label==='acknowledge first new write')continue;
    assert.ok(e.next.faults<s.faults,'unbounded environmental disruption: '+e.label);
  }
  console.log('rev3 recovery: '+ranks.size+' nonterminal states ranked; max '+max+' policy steps after faults stop');
});
const controls={
  'reserve-bypass':'I6','drain-bypass':'I6','second-updater-takes-lock':'I2','legacy-timer-takes-lock':'I2',
  'keyless-retirement':'I1','stale-retirement':'I1','wrong-rehearsal':'I7',
  'accept-sequence-replay':'I8','accept-epoch-replay':'I8','accept-regressed-head':'I8',
  'accept-foreign-home':'I8','accept-wrong-source':'I8','accept-wrong-candidate':'I8',
  'accept-partial':'I8','accept-wrong-clone':'I8','accept-spent-retry':'I8',
  'stop-bypass':'I9','select-wrong-candidate':'I9','select-wrong-issuer':'I9','select-wrong-config':'I9',
  'admit-early':'I2','trust-partial':'I10','rollback-bypass':'I10','stale-owner-restore':'I4',
};
for(const [bad,code] of Object.entries(controls))test('negative: '+bad,()=>{
  const {fail}=explore(bad);
  assert.ok(fail,bad+' escaped');
  assert.ok(fail.violated.startsWith(code+':'),JSON.stringify(fail));
  console.log(bad+': '+fail.violated+'; '+fail.trace.length+' transitions');
});
