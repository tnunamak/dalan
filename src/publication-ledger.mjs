// Pure state machine. Persisting this transition atomically and supplying the current
// authority snapshot are future Store/W4 responsibilities. No transport can be invoked here.
const identity=['owner','epoch','credential','destination','base','route_version','work','binding'];
const opaque=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value);
const millis=value=>Number.isSafeInteger(value)&&value>=0;
const frozen=value=>{if(value&&typeof value==='object'&&!Object.isFrozen(value)){
  for(const item of Object.values(value))frozen(item);Object.freeze(value);
}return value;};

export function createFixturePublicationLedger(intent,now_ms){
  if(!intent||!millis(now_ms)||!millis(intent.cutoff_ms)||intent.cutoff_ms<=now_ms||
     ![intent.id,intent.owner,intent.audience,intent.credential,intent.destination,intent.base,intent.work,intent.binding].every(opaque)||
     ![intent.audience_generation,intent.epoch,intent.route_version].every(value=>millis(value)&&value>0))
    throw new TypeError('invalid fixture publication intent');
  // Select only immutable fields; never carry a callback, credential material or unexpected field.
  const selected=Object.fromEntries([...identity,'id','audience','audience_generation','cutoff_ms'].map(key=>[key,intent[key]]));
  return frozen({kind:'offline-publication-ledger/v1',intent:selected,clock_high_ms:now_ms,
    phase:'awaiting_claim',claim:null,effect:null,attempts:0,fenced:false,terminal:null,observations:[]});
}
const permitted=(ledger,facts)=>facts?.grants_current===true&&facts.credential_live===true&&
  facts.qualification_current===true&&facts.namespace_custody==='exclusive'&&
  identity.every(key=>facts[key]===ledger.intent[key]);

function terminal(ledger,state,now,reason){
  if(ledger.terminal!==null)return ledger;
  return {...ledger,terminal:{state,at_ms:now,reason,revision:1}};
}

export function advanceFixturePublication(ledger,event){
  if(ledger?.kind!=='offline-publication-ledger/v1')throw new TypeError('offline fixture ledger required');
  const reply=(state,disposition,effect=null)=>frozen({ledger:state,disposition,effect});
  const now=event?.now_ms;
  if(!millis(now)||event?.clock_known===false||now<ledger.clock_high_ms)
    return reply(ledger,'clock_unverified');
  let next={...ledger,clock_high_ms:now};
  if(now>=ledger.intent.cutoff_ms)next=terminal(next,'indeterminate',ledger.intent.cutoff_ms,'absolute_deadline');
  if(event.type==='observe'){
    // An absent-only lookup cannot decide whether a prior write happened. No observation creates an attempt.
    if(next.effect===null||!opaque(event.receipt)||event.owner!==next.intent.owner||
       event.claim!==next.claim||event.effect_id!==next.effect.id||!['accepted','refused'].includes(event.outcome))
      return reply(next,'observation_unbound');
    if(next.observations.some(item=>item.id===event.receipt))return reply(next,'observation_already_recorded');
    if(next.observations.length>=64)return reply(next,'observation_limit');
    if(next.terminal===null)next=terminal(next,event.outcome==='refused'?'refused':'effect_observed',now,'bound_provider_observation');
    const row={id:event.receipt,effect_id:next.effect.id,outcome:event.outcome,at_ms:now,revision:2+next.observations.length};
    return reply({...next,observations:[...next.observations,row]},'linked_observation');
  }
  if(next.terminal!==null)return reply(next,'terminal_already_recorded');
  switch(event.type){
    case 'reserve':
      if(next.phase!=='awaiting_claim'||next.fenced||!opaque(event.claim)||!permitted(next,event.facts))
        return reply(next,'claim_unavailable');
      return reply({...next,phase:'reserved',claim:event.claim},'claim_reserved');
    case 'ack':
      if(next.phase!=='reserved'||next.fenced||event.positive!==true||event.claim!==next.claim)
        return reply(next,'ack_unverified');
      return reply({...next,phase:'dispatch_acknowledged'},'dispatch_acknowledged');
    case 'fence':
      // An unknown old credential forbids a successor. Confirming a fence cannot settle an old effect.
      return reply({...next,fenced:true},event.confirmed_revoked===true?'credential_fenced':'credential_fence_unverified');
    case 'defer':
      if(!millis(event.until_ms)||event.until_ms>=next.intent.cutoff_ms)
        return reply(terminal(next,'indeterminate',now,'backoff_crosses_deadline'),'backoff_crosses_deadline');
      return reply(next,'backoff_without_permission');
    case 'egress': {
      if(next.phase!=='dispatch_acknowledged'||next.fenced||next.attempts!==0||
         event.claim!==next.claim)return reply(next,'egress_not_authorized');
      if(!permitted(next,event.facts))return reply({...next,fenced:true},'egress_not_authorized');
      const effect={simulation_only:true,id:next.intent.id+'-epoch-'+next.intent.epoch,credential:next.intent.credential,
        destination:next.intent.destination,base:next.intent.base,binding:next.intent.binding};
      // A caller must commit uncertainty before considering any external effect. Here it is data only.
      return reply({...next,phase:'effect_uncertain',attempts:1,effect},'inert_effect_order',effect);
    }
    default:return reply(next,'event_has_no_effect');
  }
}
