// W4 gate-two service health. The Store's settlement adapter (src/w4-settlement.mjs) runs createW4ServiceReference
// on the bridge: each drain round is checked against an independent due-index read, and claims and submits consult
// admission(). The clock and incident references below remain test-only.
const isTick=n=>Number.isSafeInteger(n)&&n>=0;
const integer=(n,lower,upper)=>Number.isSafeInteger(n)&&n>=lower&&n<=upper;
const identity=n=>typeof n==='string'&&/^[a-z0-9][a-z0-9-]{0,47}$/u.test(n);
const isElapsed=(o,generation)=>o?.verified===true&&o.source==='independent-elapsed'&&
  o.generation===generation&&o.state==='idle'&&isTick(o.tick);
const disabled=()=>({status:'disabled'});
const unverified=()=>({status:'unverified'});
const held=reason=>({status:'held',reason});

function elapsedObserver(generation) {
  let highWater=-1;
  return observation=>{
    if(!isElapsed(observation,generation)||observation.tick<highWater) return false;
    highWater=observation.tick;
    return true;
  };
}

function indexView(view,tenant,tick) {
  return view?.source==='independent-index'&&view.tenant===tenant&&view.tick===tick&&
    (view.oldestDueSince===null||(isTick(view.oldestDueSince)&&view.oldestDueSince<=tick));
}

function boundedDistinctIds(ids,budget) {
  return Array.isArray(ids)&&ids.length<=budget&&ids.every(identity)&&new Set(ids).size===ids.length;
}

export function createW4ServiceReference({enabled=false,tenant,budget,maxHeartbeatAge,maxDrainAge,
  maxOldestDueAge,elapsedGeneration}={}) {
  if(!enabled) return {heartbeat:disabled,observeRound:disabled,admission:disabled};
  if(!identity(tenant)||!identity(elapsedGeneration)||!integer(budget,1,64)||
    ![maxHeartbeatAge,maxDrainAge,maxOldestDueAge].every(n=>integer(n,1,1_000_000))) throw new TypeError('fixture service limits');
  const elapsed=elapsedObserver(elapsedGeneration);
  let beat;
  let drained;
  return {
    heartbeat(observer,sequence) {
      if(!elapsed(observer)||!integer(sequence,0,Number.MAX_SAFE_INTEGER)||
        (beat!==undefined&&sequence<=beat.sequence)) return unverified();
      beat={sequence,tick:observer.tick};
      return {status:'observed'};
    },
    observeRound(observer,receipt,witness) {
      if(!elapsed(observer)||!indexView(witness,tenant,observer.tick)||
        receipt?.status!=='committed'||receipt.tenant!==tenant||!isTick(receipt.step)||!isTick(receipt.cutoff)||
        witness.step!==receipt.step||witness.cutoff!==receipt.cutoff||
        (drained!==undefined&&(receipt.step<=drained.step||receipt.cutoff<drained.cutoff))||
        !boundedDistinctIds(receipt.removed,budget)||!boundedDistinctIds(witness.removed,budget)||
        receipt.removed.length!==witness.removed.length||
        !receipt.removed.every((id,i)=>id===witness.removed[i])) return unverified();
      const emptyProved=receipt.empty===true&&witness.oldestDueSince===null;
      if(receipt.removed.length<budget&&!emptyProved) return unverified();
      drained={step:receipt.step,cutoff:receipt.cutoff,tick:observer.tick};
      return {status:'verified',step:receipt.step,emptyProved};
    },
    admission(observer,view) {
      if(!elapsed(observer)) return held('observer-unverified');
      if(!indexView(view,tenant,observer.tick)) return held('due-index-unverified');
      if(view.oldestDueSince!==null&&observer.tick-view.oldestDueSince>maxOldestDueAge) return held('due-overdue');
      if(!beat||observer.tick-beat.tick>maxHeartbeatAge) return held('heartbeat-unverified');
      if(!drained||observer.tick-drained.tick>maxDrainAge) return held('drain-unverified');
      return {status:'fixture-qualified'};
    },
  };
}

// This only composes reference decisions; it cannot issue rights or record a terminal event.
export function w4FixtureAdmission(service,clock) {
  if(service?.status!=='fixture-qualified') return held('service-unverified');
  if(clock?.status==='expired') return held('authority-expired');
  if(clock?.status==='ambiguous') return held('authority-ambiguous');
  if(clock?.status!=='before') return held('authority-unverified');
  return {status:'fixture-qualified'};
}

export function createW4ClockReference({enabled=false,deadline,maxDrift,maxUncertainty,authorityGeneration,
  elapsedGeneration}={}) {
  if(!enabled) return {read:disabled};
  if(!isTick(deadline)||!integer(maxDrift,0,1_000_000)||!integer(maxUncertainty,0,1_000_000)||
    !identity(authorityGeneration)||!identity(elapsedGeneration)||authorityGeneration===elapsedGeneration) {
    throw new TypeError('fixture clock limits');
  }
  const elapsed=elapsedObserver(elapsedGeneration);
  let anchor;
  let last;
  let fenced=false;
  const invalid=()=>{
    fenced=true;
    return {status:'unverified',deadline};
  };
  return {
    read(sample,observer) {
      if(fenced||!elapsed(observer)||sample?.source!=='authority'||sample.generation!==authorityGeneration||
        !isTick(sample.seq)||!isTick(sample.lower)||!isTick(sample.upper)||sample.upper<sample.lower||
        sample.upper-sample.lower>maxUncertainty||
        (last&&(sample.seq<=last.seq||sample.lower<last.lower||sample.upper<last.upper))) return invalid();
      if(!anchor) anchor={lower:sample.lower,tick:observer.tick};
      // The elapsed clock may detect invalid authority evidence, never supply a replacement L/U.
      // Keep the original comparison anchor: rolling it forward can hide repeated small fast ticks.
      const expected=anchor.lower+(observer.tick-anchor.tick);
      if(!isTick(expected)||Math.abs(sample.lower-expected)>maxDrift||!isTick(sample.upper+maxDrift)) return invalid();
      last={seq:sample.seq,lower:sample.lower,upper:sample.upper};
      const L=Math.max(0,sample.lower-maxDrift);
      const U=sample.upper+maxDrift;
      const status=L>=deadline?'expired':U>=deadline?'ambiguous':'before';
      return {status,L,U,deadline};
    },
  };
}

export function createW4IncidentReference({enabled=false,faultId,tenant,deadline,ackWithin,elapsedGeneration,opened}={}) {
  if(!enabled) return {inspect:disabled,advance:disabled,acknowledge:disabled,recordRepair:disabled};
  if(!identity(faultId)||!identity(tenant)||!identity(elapsedGeneration)||!isTick(deadline)||
    !integer(ackWithin,1,1_000_000)) throw new TypeError('fixture incident limits');
  const elapsed=elapsedObserver(elapsedGeneration);
  const started=elapsed(opened)?opened.tick:null;
  let acknowledged=false;
  let repaired=false;
  let intent=null;
  const posture=status=>({status,faultId,tenant,originalDeadline:deadline,charge:'retained',fence:'held',
    acknowledged,repair:repaired?'recorded':'pending',intent:intent===null?null:{...intent}});
  return {
    inspect(){return posture(started===null?'unverified':'held');},
    advance(observer) {
      if(started===null||!elapsed(observer)) return posture('unverified');
      if(!acknowledged&&observer.tick-started>=ackWithin&&intent===null) {
        intent={kind:'local-repair-escalation',tenant,faultId};
      }
      return posture('held');
    },
    acknowledge(id,observer) {
      if(id!==faultId||started===null||!elapsed(observer)) return posture('unverified');
      acknowledged=true;
      return posture('acknowledged');
    },
    recordRepair(id,observer,witness) {
      if(id!==faultId||started===null||!elapsed(observer)||
        witness?.source!=='independent-repair-record') return posture('unverified');
      repaired=true;
      return posture('held');
    },
  };
}
