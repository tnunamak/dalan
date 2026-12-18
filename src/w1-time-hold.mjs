// Disabled reference fixture with a qualified synthetic clock and no I/O.
const shape = (status, extra = {}) => ({status, ...extra});
const num = value => Number.isSafeInteger(value) && value >= 0;
const id = value => typeof value === 'string' && value.startsWith('fixture-') && value.length <= 80 &&
  value.trim() === value && /^[a-z0-9-]+$/.test(value);

export function createW1TimeHoldFixture({enabled=false,maxWidth=8,drift=5}={}) {
  if(enabled!==true) return {status:'disabled'};
  if(!num(maxWidth)||!num(drift)) throw new Error('invalid synthetic clock profile');
  let last=null,anchor=null,verified=false;
  const deadlines=[], holds=[];
  const unknown=()=>{verified=false;return shape('clock-unverified');};
  const interval=()=>verified&&last ? {lower:last.lower,upper:last.upper} : null;
  const sample=(r,reconcile)=>{
    if (!r || r.issuer!=='fixture-clock' || !id(r.boot) ||
      ![r.elapsed,r.lower,r.upper].every(num) || r.lower>r.upper || r.upper-r.lower>maxWidth) return unknown();
    const copy={boot:r.boot,elapsed:r.elapsed,lower:r.lower,upper:r.upper};
    if (!last) {
      anchor=copy;
    } else if (r.boot!==last.boot || !verified) {
      if(reconcile?.issuer!=='fixture-reconcile' || reconcile.previousBoot!==last.boot ||
        reconcile.previousLower!==last.lower || reconcile.previousUpper!==last.upper || copy.lower<last.lower) return unknown();
      anchor=copy;
    } else {
      const delta=copy.elapsed-anchor.elapsed;
      if(delta<0 || copy.elapsed<last.elapsed || copy.lower<last.lower ||
        copy.lower<anchor.lower+delta-drift || copy.upper>anchor.upper+delta+drift ||
        !num(anchor.upper+delta+drift)) return unknown();
    }
    last=copy;
    verified=true;
    return shape('trusted');
  };
  const assess=(deadline)=>{
    const v=interval();
    if(!v || !num(deadline)) return shape('uncertain');
    if(v.lower>=deadline) return shape('elapsed');
    return shape(v.upper<deadline?'before':'uncertain');
  };
  return Object.freeze({
    status:'fixture',
    sample, interval,
    observe:()=>structuredClone({last,anchor,verified,deadlines,holds}),
    freeze(x) {
      if(!id(x?.id)||!num(x.deadline)) return shape('invalid');
      const old=deadlines.find(d=>d.id===x.id);
      if(old) return shape(old.deadline===x.deadline?'recorded':'immutable');
      deadlines.push({id:x.id,deadline:x.deadline});
      return shape('recorded');
    },
    deadline(name) {return assess(deadlines.find(d=>d.id===name)?.deadline);},
    window(open,close) {
      const v=interval();
      if(!v || !num(open) || !num(close) || open>=close) return shape('uncertain');
      if(v.lower>=close) return shape('expired');
      if(v.upper<open) return shape('too-early');
      if(v.lower<open || v.upper>=close) return shape('uncertain');
      return shape('within');
    },
    hold(x) {
      if(!id(x?.id)||!id(x.realm)||!num(x.until)||assess(x.until).status!=='before') return shape('unverified');
      if(holds.some(h=>h.id===x.id || h.realm===x.realm&&!h.cleared&&assess(h.until).status!=='elapsed')) return shape('unverified');
      holds.push({id:x.id,realm:x.realm,until:x.until,cleared:false});
      return shape('recorded');
    },
    clear(x) {
      const h=holds.find(r=>r.id===x?.id && r.realm===x.realm);
      if(!h || x.issuer!=='fixture-provider-observer'||x.authorized!==true||!interval()) return shape('unverified');
      h.cleared=true;
      return shape('cleared');
    },
    newWork(realm) {
      if(!interval()) return shape('clock-unverified');
      if(holds.some(h=>h.realm===realm&&!h.cleared&&assess(h.until).status!=='elapsed')) return shape('hold');
      // This is a readiness condition only; any new work needs a new selection.
      return shape('select-again');
    },
  });
}
