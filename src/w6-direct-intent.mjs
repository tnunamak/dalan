import { fixtureDirectPlanDigest } from './w6-requester-composer.mjs';

// Pure receipt-contract fixture. No W4 admission transaction, worker or
// sender is invoked. Report outputs are not conformance or provenance claims.
export const CONFIRMATION_TTL_MS=15*60_000;
const refused=Object.freeze({status:'refused'});
const unobserved=Object.freeze({status:'not-observed'});
const tick=x=>Number.isSafeInteger(x)&&x>=0;
const text=x=>typeof x==='string'&&x.length>0;
function checkedTick(clock){
  return clock?.trusted===true&&tick(clock.now)&&Number.isSafeInteger(clock.offset)&&
    tick(clock.uncertainty)&&Math.abs(clock.offset)+clock.uncertainty<=30_000;
}

export function createIntentJournal(){
  let state={highWater:-1,operations:new Map(),acts:new Set()};
  return {
    view:()=>structuredClone(state),
    transact(reduce,cut){
      const draft=structuredClone(state), result=reduce(draft);
      if(cut==='before-commit')return {status:'interrupted'};
      state=draft;
      return cut==='after-commit'?{status:'interrupted'}:structuredClone(result);
    },
  };
}

export function createIntentFixture(verify,{enabled=false,journal=createIntentJournal()}={}){
  return Object.freeze({
    admit(permit,plan,clock,cut){
      if(!enabled)return refused;
      const digest=fixtureDirectPlanDigest(plan);
      if(!digest||verify(permit)!==true||permit?.status!=='fixture-permit'||permit.digest!==digest)return refused;
      return journal.transact(s=>{
        const earlier=s.operations.get(permit.operation);
        if(earlier)return earlier.act===permit.act&&earlier.digest===digest?earlier.receipt:refused;
        if(!checkedTick(clock)||clock.now<s.highWater)return refused;
        s.highWater=clock.now;
        if(clock.now<permit.issuedAt||clock.now>=permit.expiresAt||s.acts.has(permit.act))return refused;
        const receipt={status:'fixture-intent-recorded',op:permit.operation,worker:plan.worker,expiresAt:permit.expiresAt};
        s.operations.set(permit.operation,{receipt,act:permit.act,digest});s.acts.add(permit.act);
        return receipt;
      },cut);
    },
    get:op=>enabled?journal.view().operations.get(op)?.receipt??{status:'not-found'}:refused,
    count:()=>enabled?journal.view().operations.size:0,
  });
}

export function confirmationFixture(plan,inspected,decision,setup,clock){
  const digest=fixtureDirectPlanDigest(plan);
  if(!digest||inspected?.status!=='fixture-inspected'||inspected.digest!==digest||!tick(inspected.inspectedAt)||
    decision?.digest!==digest||!decision.actor||!setup?.reviewer||!checkedTick(clock)||
    decision.actor.id!==setup.reviewer.id||decision.actor.role!=='reviewer'||
    decision.actor.uid!==setup.reviewer.uid||decision.actor.id===setup.requesterId)return refused;
  if(clock.now<inspected.inspectedAt)return refused;
  if(clock.now>=plan.expiresAt||clock.now>=inspected.inspectedAt+CONFIRMATION_TTL_MS)return {status:'expired'};
  if(decision.decision==='decline')return {status:'declined'};
  if(decision.decision!=='approve')return refused;
  return {status:'fixture-confirmed-manual'};
}

export function comparePollOnlyFixture(operation,capture){
  if(operation?.status!=='fixture-intent-recorded'||capture?.mode!=='poll-only'||capture.op!==operation.op||
    capture.worker!==operation.worker)return unobserved;
  if(['sleeping','quota-held','oversized','clarification'].includes(capture.held))
    return {status:'fixture-held',reason:capture.held};
  if(!text(capture.epoch)||!text(capture.digest)||
    !['pullObserved','workerReceipt','authoritativeFinish','originalReturn','separateUse'].every(k=>capture[k]===true)||
    (capture.followUpOp!==undefined&&(capture.followUpOp===operation.op||capture.followUpAuthorized!==true)))return unobserved;
  return {status:'fixture-chain-observed',op:operation.op,digest:capture.digest};
}
