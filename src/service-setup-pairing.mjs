// The supplied transport is already bound to the exact owner-authorized bridge.
// These operations never ask for, log, retain, or send the matching code.
export function setupPairingReadback(request,{bridge,worker}) {
  const assertTarget=target=>{
    if(target.bridge!==bridge||target.worker!==worker)throw new Error('wrong_bridge_or_worker');
  };
  const checked=(target,reply)=>{
    if(target.bridge!==bridge||target.worker!==worker||reply?.setup_id!==target.setup_id||reply.worker!==worker)
      throw new Error('setup pairing reply does not match the exact bridge, worker and setup');
    return {bridge,setup_id:reply.setup_id,worker,status:reply.status,
      ...(reply.pairing_ref===undefined?{}:{pairing_ref:reply.pairing_ref}),
      ...(reply.owner_approved===true?{owner_approved:true}:{}),
      ...(reply.revoked===true?{revoked:true}:{}),
      ...(reply.connection_id===undefined?{}:{connection_id:reply.connection_id})};
  };
  const read=async target=>{
    assertTarget(target);
    return checked(target,await request('GET','/connect/setup-window?'+new URLSearchParams({setup_id:target.setup_id,worker})));
  };
  const initial=reply=>['sign_in_observed','confirmed'].includes(reply.status)?{...reply,status:'started'}:reply;
  return {
    readPairingStart:async target=>initial(await read(target)),
    beginPairing:async target=>{
      assertTarget(target);
      return initial(checked(target,await request('POST','/connect/start',{setup_id:target.setup_id,worker})));
    },
    readPairing:async target=>{
      const reply=await read(target);
      if(reply.pairing_ref!==target.pairing_ref)throw new Error('setup pairing reference changed');
      return reply;
    },
  };
}
