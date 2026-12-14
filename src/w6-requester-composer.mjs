import { createHash } from 'node:crypto';

// Inert composer model. The private WeakSet distinguishes copies in this
// fixture only; it is not a protected issuer, credential or platform attestor.
const refused=Object.freeze({status:'refused'});
const text=x=>typeof x==='string'&&x.length>0;
const tick=x=>Number.isSafeInteger(x)&&x>=0;
const planKeys=['tenant','worker','recipient','session','words','scope','maxSpend','expiresAt'];
export function fixtureDirectPlanDigest(plan){
  if(!plan||!['tenant','worker','recipient','session','words'].every(k=>text(plan[k]))||
    plan.words.length>4096||plan.scope!=='text-only'||plan.maxSpend!==0||!tick(plan.expiresAt))return null;
  return createHash('sha256').update(JSON.stringify(['w6-inert-plan-v1',...planKeys.map(k=>plan[k])])).digest('hex');
}

export function createComposerFixture(config,{enabled=false}={}){
  const support=structuredClone(config);
  const issued=new WeakSet();
  return Object.freeze({
    exportKey:()=>refused,
    inspect(plan){
      const digest=enabled?fixtureDirectPlanDigest(plan):null;
      return digest?Object.freeze({status:'fixture-inspected',digest}):refused;
    },
    issue(actor,plan,act){
      if(!enabled)return refused;
      if(support.peerAuthenticated!==true||support.privateCustody!==true||support.invocationSeparated!==true)
        return {status:'confirmation-required'};
      const digest=fixtureDirectPlanDigest(plan);
      if(!digest||!actor||!support.human||actor.id!==support.human.id||actor.role!=='human-composer'||
        actor.peer!==support.enrolledPeer||actor.session!==support.human.session||plan.session!==actor.session||
        act?.origin!=='human-fixture'||!text(act.id)||!text(act.operation)||!tick(act.at)||act.at>=plan.expiresAt)return refused;
      const permit=Object.freeze({status:'fixture-permit',act:act.id,operation:act.operation,
        digest,issuedAt:act.at,expiresAt:Math.min(plan.expiresAt,act.at+120_000)});
      issued.add(permit);
      return permit;
    },
    verify:permit=>enabled&&issued.has(permit),
  });
}
