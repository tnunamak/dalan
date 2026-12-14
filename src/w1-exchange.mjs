// Disabled in-process W1 fixture. The allocation interface is the isolated
// Slice 1 adapter; the accepted finish fact is a simulated W5 input only.
const shape=(status,data={})=>({status,...data});
const keys=['id','epoch','seat','tenant','profile','actor'];
const equal=(a,b)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const isId=x=>typeof x==='string'&&x.startsWith('fixture-')&&x.length<=80&&/^[a-z0-9-]+$/.test(x);
const stamp=x=>Number.isSafeInteger(x)&&x>=0;

export function createW1ExchangeFixture({enabled=false,allocate,time}={}) {
  if(enabled!==true) return {status:'disabled'};
  const reminders=[];
  const capture=(x)=>{
    if (!x || x.issuer!=='fixture-w5'||!isId(x.receiptId)||!isId(x.realm)||!stamp(x.acceptedAt)||
      !stamp(x.acceptedAt+120_000)) return null;
    return {...Object.fromEntries(keys.map(k=>[k,x[k]])),
      receiptId:x.receiptId,realm:x.realm,acceptedAt:x.acceptedAt,readyAt:x.acceptedAt+30_000,endsAt:x.acceptedAt+120_000};
  };
  return Object.freeze({
    status:'fixture',
    observe:()=>structuredClone(reminders),
    offer(x) {
      const p=capture(x);
      if(!p) return shape('unverified');
      const old=reminders.find(r=>r.receiptId===p.receiptId);
      if(old)return shape(equal(old,p)&&old.acceptedAt===p.acceptedAt&&old.realm===p.realm?'offered':'unverified');
      if(reminders.some(r=>equal(r,p))) return shape('unverified');
      if(!allocate.observe().releases.some(r=>equal(r,p)&&!r.exchanged)) return shape('unreleased');
      reminders.push({...p,take:null});
      return shape('offered');
    },
    attempt(x) {
      const p=reminders.find(r=>r.receiptId===x?.receiptId);
      if(!p) return shape('no-offer');
      const f=x.fact;
      if(!f || ['tenant','profile','seat','actor'].some(k=>f[k]!==p[k]) ||
        f.authorized!==true || f.qualified!==true || f.configGeneration!==allocate.observe().configGeneration ||
        x.fixtureExecutor!==true || x.fixtureWaiter!==true || x.freshIntent!==true) return shape('continuity-unverified');
      if(p.take) return shape('exchanged',{take:structuredClone(p.take)});
      const clock=time.window(p.readyAt,p.endsAt);
      if(clock.status!=='within') return clock;
      const readiness=time.newWork(p.realm);
      if(readiness.status!=='select-again') return readiness;
      const take=allocate.acquire({route:'exchange',fact:{...f,exchangeId:p.id,exchangeEpoch:p.epoch}});
      if(take.status!=='granted') return take;
      // The fixture stores caller-loss replay, not a real W5/W2 atomicity
      // guarantee. The Slice 1 release receipt independently consumes at most
      // one selection even if this return record is lost.
      p.take=structuredClone(take);
      return shape('exchanged',{take});
    },
    resume:ask=>allocate.resume(ask),
  });
}
