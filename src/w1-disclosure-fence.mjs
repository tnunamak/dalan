import {reduceW1FixtureDebt,sameW1FixtureAttempt,validW1FixtureRetirementPolicy} from './w1-debt-retirement.mjs';

// Disabled unimported plan fixture: the writer and time are synthetic, and
// there is no transport, tool, host, product Store or actual seat integration.
const status = (value, properties={}) => ({status:value,...properties});
const label = x => typeof x==='string' && x.length<=80 && /^fixture-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(x);
const time = x => Number.isSafeInteger(x) && x>=0;
const fields = ['id','epoch','lineage','seat','tenant','pool','profile'];
const startWindows = Object.freeze({'fixture-fast':30_000,'fixture-slow':120_000});

function qualifiesRelease(charge, proof) {
  // The fixture witness must be later than both the exposure and any newer
  // possible effect observation. Equal ticks do not establish ordering.
  return sameW1FixtureAttempt(charge,proof) && proof.issuer==='fixture-observer' &&
    ['seat','tenant','pool','profile'].every(k=>proof[k]===charge[k]) &&
    time(proof.observedAt) && proof.observedAt>Math.max(charge.lastObservation,charge.markerAt??charge.at) &&
    ['qualified-no-start','qualified-stopped'].includes(proof.kind) &&
    ['none','reconciled'].includes(proof.effects);
}

export function createW1DisclosureFixture({enabled=false,capacity=1,retirement={}}={}) {
  if (enabled!==true) return {status:'disabled'};
  // R-047: the window and the physical ceiling reach the reducer; an invalid one is refused here, never defaulted there.
  const policy={enabled:retirement.enabled===true,allowance:retirement.allowance??0,
    coolingMs:retirement.coolingMs??0,reviewMs:retirement.reviewMs??1,
    ...(retirement.windowMs!==undefined&&{windowMs:retirement.windowMs}),
    ...(retirement.physicalCeiling!==undefined&&{physicalCeiling:retirement.physicalCeiling})};
  if (!validW1FixtureRetirementPolicy(policy) ||!Number.isSafeInteger(capacity) || capacity<1 || capacity>32 ||
    !Number.isSafeInteger(policy.allowance) || policy.allowance<0 || policy.allowance>capacity ||
    !time(policy.coolingMs) || !time(policy.reviewMs) || policy.reviewMs===0) throw new Error('invalid fixture policy');
  let ledger={charges:[],reviews:[],retirements:[],retirement:policy};
  const find=(s,exact)=>s.charges.find(r=>sameW1FixtureAttempt(r,exact));
  const change=(step,beforeCommit=false)=>{
    const next=structuredClone(ledger),answer=step(next);
    if(beforeCommit) return status('fixture-crash');
    ledger=next;
    return structuredClone(answer);
  };
  const open=()=>Object.freeze({
    observe:()=>structuredClone(ledger),
    register:(x,at)=>change(s=>{
      if (!x || Object.keys(x).length!==fields.length || !fields.every(k=>Object.hasOwn(x,k)) ||
        !fields.filter(k=>k!=='epoch').every(k=>label(x[k])) || !time(x.epoch) || x.epoch===0 ||
        !time(at) || !Object.hasOwn(startWindows,x.profile) || !time(at+startWindows[x.profile])) return status('invalid');
      if(s.charges.some(r=>r.lineage===x.lineage || r.id===x.id && r.epoch===x.epoch)) return status('lineage-fenced');
      if(s.charges.filter(r=>r.accounting==='charged').length>=capacity ||
        s.charges.some(r=>r.accounting==='charged' && r.pool===x.pool && r.seat===x.seat)) return status('capacity');
      s.charges.push({...x,at,startBy:at+startWindows[x.profile],markerAt:null,
        lastObservation:at,accounting:'charged',stopEvidence:'unknown',terminal:null,
        fencedAt:null,effects:'unknown',effectsAt:null});
      return status('held');
    }),
    mark:(exact,at,fault)=>change(s=>{
      const x=find(s,exact);
      if(!x || x.accounting!=='charged' || x.terminal) return status('stale');
      if(x.markerAt!==null) return status('exposure-committed');
      if(!time(at)||at<x.at||at>=x.startBy) return status('withheld');
      x.markerAt=at;
      return status('exposure-committed');
    },fault?.beforeCommit===true),
    view:(exact,at)=>{
      const x=find(ledger,exact);
      // Structural projection only, no executable authority or returned claims.
      return x && x.accounting==='charged' && !x.terminal && x.markerAt!==null &&
        time(at) && at>=x.markerAt && at<x.startBy ? status('fixture-disclosure') : status('withheld');
    },
    release:(exact,proof)=>change(s=>{
      const x=find(s,exact);
      if(!x || x.accounting!=='charged') return status('retained');
      // R-049 (v3:222): a charge never marked can be released once its start window has closed (mark is withheld from
      // startBy on, so no disclosure or effect can follow) and a qualified observer proves no start, later than every
      // observation. Before startBy it can still be marked, so it is retained.
      const sealedUnexposed=x.markerAt===null && proof?.kind==='qualified-no-start' && time(x.startBy) && proof.observedAt>=x.startBy;
      if ((x.markerAt!==null || sealedUnexposed) && qualifiesRelease(x,proof)) {
        x.stopEvidence=proof.kind;
        x.accounting='proved-released';
      } else return status('retained');
      return status('released');
    }),
    terminalUnknown:(exact,at)=>change(s=>{
      const x=find(s,exact);
      if(!x || x.markerAt===null || !time(at) || at<x.lastObservation ||
        at<x.markerAt || x.accounting!=='charged') return status('stale');
      if(!x.terminal){x.terminal={kind:'execution-unknown',at};x.lastObservation=at;}
      return status('unknown');
    }),
    observePossibleEffect:(exact,at)=>change(s=>{
      const x=find(s,exact);
      if(!x || !x.terminal || !time(at) || at<x.lastObservation || x.accounting!=='charged') return status('stale');
      x.lastObservation=at;
      return status('observation-recorded');
    }),
    // R-045 (v3:228): the old epoch's mediated credentials were revoked/fenced, and the effects it may have had were
    // reconciled after the latest observation. Retirement reads these ledger facts; the caller cannot assert them.
    fence:(exact,at)=>change(s=>{
      const x=find(s,exact);
      // A fence only counts as post-exposure revocation once exposure is committed
      // and execution is terminal-unknown, at or after both of those ticks; an
      // earlier fence (e.g. at registration, before mark) must not satisfy
      // retirement, and first-fencedAt-wins must not lock in such a stale tick.
      if(!x || x.accounting!=='charged' || x.markerAt===null || !x.terminal ||
        !time(at) || at<x.markerAt || at<x.terminal.at) return status('stale');
      if(x.fencedAt===null) x.fencedAt=at;
      return status('fenced');
    }),
    reconcileEffects:(exact,at,effects)=>change(s=>{
      const x=find(s,exact);
      if(!x || x.accounting!=='charged' || !time(at) || at<x.lastObservation || !['none','reconciled'].includes(effects)) return status('stale');
      x.effects=effects; x.effectsAt=at;
      return status('effects-recorded');
    }),
    review:event=>change(s=>reduceW1FixtureDebt(s,event)),
  });
  return Object.freeze({status:'fixture',open});
}
