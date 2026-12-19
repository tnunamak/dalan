// Inert origin and return policy fixture. No I/O, network, key, or service
// adapter is loaded here. The supplied observations are not proof of real TLS.
const refused=Object.freeze({status:'refused'});
const disabled=Object.freeze({status:'disabled'});
const text=x=>typeof x==='string'&&x.length>0;
const tick=x=>Number.isSafeInteger(x)&&x>=0;
const contextFields=['tenant','origin','issuer','generation','verifier','verifierGeneration','planDigest'];
const same=(a,b)=>contextFields.every(k=>a[k]===b[k]);
function fixtureOrigin(value){
  try {
    const u=new URL(value);
    return u.origin===value && u.protocol==='https:' && u.hostname.endsWith('.invalid');
  } catch {return false;}
}
function context(value) {
  return value && ['tenant','issuer','verifier','planDigest'].every(k=>text(value[k])) &&
    fixtureOrigin(value.origin) && tick(value.generation) && tick(value.verifierGeneration);
}
const project=value=>Object.fromEntries(contextFields.map(k=>[k,value[k]]));
const exactProof=p=>p?.tlsObserved===true && p.exactOriginObserved===true && p.independentlyObserved===true;

export function ownerInstallPreview(plan){
  if(plan?.approved!==true || !context(plan))return refused;
  return {status:'fixture-owner-preview',providerRequired:false,origin:plan.origin};
}

export function createOriginJournal(){
  let current={highWater:-1,local:new Map(),issued:0,rows:new Map()};
  return {
    view:()=>structuredClone(current),
    update(reduce){
      const next=structuredClone(current);
      const outcome=reduce(next);
      current=next;
      return structuredClone(outcome);
    },
  };
}

function trusted(state,clock){
  if(clock?.trusted!==true || !tick(clock.now) || !Number.isSafeInteger(clock.offset) ||
    !tick(clock.uncertainty) || Math.abs(clock.offset)+clock.uncertainty>30_000 || clock.now<state.highWater)return false;
  state.highWater=clock.now;
  return true;
}

export function createOriginFixture(current,{enabled=false,journal=createOriginJournal(),limits={local:4,global:16}}={}){
  const config=structuredClone(current);
  const enrolled=row=>context(config) && config.revoked!==true && config.suspected!==true && same(config,row);
  const budgets=()=>tick(limits.local)&&tick(limits.global);
  return Object.freeze({
    issue(offer,clock){
      if(!enabled)return disabled;
      return journal.update(state=>{
        if(!text(offer?.id)||!enrolled(offer)||!trusted(state,clock)||!budgets()||
          !tick(offer.issuedAt)||!tick(offer.expiresAt)||offer.issuedAt!==clock.now||
          !(offer.expiresAt>clock.now&&offer.expiresAt-clock.now<=120_000)||state.rows.has(offer.id))return refused;
        const scope=JSON.stringify([config.tenant,config.verifier]);
        const used=state.local.get(scope)??0;
        if(used>=limits.local||state.issued>=limits.global)return refused;
        state.local.set(scope,used+1);state.issued+=1;
        state.rows.set(offer.id,{...project(offer),id:offer.id,expiresAt:offer.expiresAt,served:false});
        return {status:'fixture-pending'};
      });
    },
    serve(id,observer,clock){
      if(!enabled)return disabled;
      return journal.update(state=>{
        const row=state.rows.get(id);
        if(!row||!enrolled(row)||observer!==row.verifier||!trusted(state,clock)||clock.now>=row.expiresAt||row.served)return refused;
        row.served=true;
        return {status:'fixture-transcript',origin:row.origin,issuer:row.issuer,generation:row.generation,
          id:row.id,expiresAt:row.expiresAt};
      });
    },
    observe(proof,clock){
      if(!enabled)return disabled;
      return journal.update(state=>{
        const row=state.rows.get(proof?.id);
        if(!row||!enrolled(row)||!same(row,proof)||!row.served||!exactProof(proof))return refused;
        if(row.receipt)return row.receipt;
        if(!trusted(state,clock)||clock.now>=row.expiresAt)return refused;
        row.receipt={status:'fixture-origin-observed',id:row.id,generation:row.generation};
        return row.receipt;
      });
    },
    historical(id){
      if(!enabled)return disabled;
      const row=journal.view().rows.get(id);
      return row?.receipt&&row.tenant===config.tenant
        ? {status:'fixture-historical-only'} : refused;
    },
  });
}

// Compare supplied W2-shaped receipt evidence; never start a send, allocate an
// effect key, perform address resolution, or choose an alternate recipient.
export function qualifyRecipientFixture(binding,observation,previous){
  if(binding?.approved!==true || !text(binding.effectKey) || !text(binding.recipient)||
    !tick(binding.generation)||!text(binding.validatedAddress)||!text(binding.host))return refused;
  if(binding.automatic!==true)return {status:'inbox-only'};
  if(observation?.independentlyObserved!==true||observation.redirected!==false||observation.proxied!==false||
    observation.effectKey!==binding.effectKey||observation.recipient!==binding.recipient||
    observation.generation!==binding.generation||observation.connectedAddress!==binding.validatedAddress||
    observation.tlsHost!==binding.host||observation.host!==binding.host)return refused;
  const exact={effectKey:binding.effectKey,recipient:binding.recipient,generation:binding.generation,
    validatedAddress:binding.validatedAddress,host:binding.host};
  if(previous){
    return Object.keys(exact).every(k=>previous[k]===exact[k])&&previous.status==='fixture-effect-uncertain'
      ? structuredClone(previous) : refused;
  }
  return {status:'fixture-receipt-eligible',...exact};
}
