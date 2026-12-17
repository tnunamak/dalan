// Disabled in-process W1 fixture. The allocation interface is the isolated
// Slice 1 adapter; the accepted finish fact is a simulated W5 input only.
const shape=(status,data={})=>({status,...data});
const keys=['id','epoch','seat','tenant','profile','actor'];
const equal=(a,b)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const isId=x=>typeof x==='string'&&x.startsWith('fixture-')&&x.length<=80&&/^[a-z0-9-]+$/.test(x);
const stamp=x=>Number.isSafeInteger(x)&&x>=0;
// M-413: every refusal is a typed zero, named for its status (offer() and attempt() alike, R-051).
const zero=r=>({zero:String(r.status).replaceAll('-','_'),...r});

export function createW1ExchangeFixture({enabled=false,allocate,time}={}) {
  if(enabled!==true) return {status:'disabled'};
  const reminders=[];
  const capture=(x)=>{
    if (!x || x.issuer!=='fixture-w5'||!isId(x.receiptId)||!isId(x.realm)||!stamp(x.acceptedAt)||
      !stamp(x.acceptedAt+120_000)) return null;
    return {...Object.fromEntries(keys.map(k=>[k,x[k]])),
      receiptId:x.receiptId,realm:x.realm,acceptedAt:x.acceptedAt,readyAt:x.acceptedAt,endsAt:x.acceptedAt+120_000};
  };
  return Object.freeze({
    status:'fixture',
    observe:()=>structuredClone(reminders),
    offer(x) {
      const p=capture(x);
      if(!p) return zero(shape('unverified'));
      const old=reminders.find(r=>r.receiptId===p.receiptId);
      if(old)return equal(old,p)&&old.acceptedAt===p.acceptedAt&&old.realm===p.realm?shape('offered'):zero(shape('unverified'));
      if(reminders.some(r=>equal(r,p))) return zero(shape('unverified'));
      if(!allocate.observe().releases.some(r=>equal(r,p)&&!r.exchanged)) return zero(shape('unreleased'));
      reminders.push({...p,take:null});
      return shape('offered');
    },
    attempt(x) {
      const p=reminders.find(r=>r.receiptId===x?.receiptId);
      if(!p) return zero(shape('no-offer'));
      const f=x.fact;
      const identity=!!f && ['tenant','profile','seat','actor'].every(k=>f[k]===p[k]);
      // M-413: a stored take is found again on receipt + identity alone, so a caller that lost the reply learns what was
      // taken. R-050 (v3:214): it is a live 'exchanged' grant only while the exchange window is still open and the actor is
      // still authorized, qualified and on the current config generation. Otherwise it is a typed-zero readback marked
      // replayed, never a grant: late reports do not resurrect rights.
      if(p.take) {
        if(!identity) return zero(shape('continuity-unverified'));
        const current=f.authorized===true&&f.qualified===true&&f.configGeneration===allocate.observe().configGeneration;
        const windowStatus=time.window(p.readyAt,p.endsAt).status;
        const open=current&&windowStatus==='within';
        const windowReason=['before','not-yet-open','pending'].includes(windowStatus)?'window-not-yet-open'
          :['after','ended','expired','closed'].includes(windowStatus)?'window-ended':`window-${windowStatus}`;
        return open?shape('exchanged',{take:structuredClone(p.take)})
          :zero(shape('replayed',{take:structuredClone(p.take),live:false,reason:current?windowReason:'continuity-changed'}));
      }
      if(!identity ||
        f.authorized!==true || f.qualified!==true || f.configGeneration!==allocate.observe().configGeneration ||
        x.fixtureExecutor!==true || x.fixtureWaiter!==true || x.freshIntent!==true) return zero(shape('continuity-unverified'));
      const clock=time.window(p.readyAt,p.endsAt);
      if(clock.status!=='within') return zero(clock);
      const readiness=time.newWork(p.realm);
      if(readiness.status!=='select-again') return zero(readiness);
      const take=allocate.acquire({route:'exchange',fact:{...f,exchangeId:p.id,exchangeEpoch:p.epoch}});
      if(take.status!=='granted') return zero(take);
      // The fixture stores caller-loss replay, not a real W5/W2 atomicity
      // guarantee. The Slice 1 release receipt independently consumes at most
      // one selection even if this return record is lost.
      p.take=structuredClone(take);
      return shape('exchanged',{take});
    },
    resume:ask=>allocate.resume(ask),
  });
}
