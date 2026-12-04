// Where the time between "queued" and "claimed" goes, one log line per step (no schema, no behavior change):
//   wake_delivery      each wake webhook: queued-to-attempt time and how long the receiver took to answer
//   claim_phase        each new claim: the timestamps and gaps from submit to wake, wake to first listing, listing to claim
//   claim_first_action the holder's first call on a fresh claim after the claim itself
//   claim_silence      the holder's next call after at least SILENCE_MS without one, and (final:true) its finish, whatever the gap
// Fresh claims and finish handoffs are told apart by `handoff`: a handoff claim has no wake and no listing of its own.
// Remembered state is in memory and bounded; a restart forgets it, and the lines then carry nulls, never wrong numbers.
export const SILENCE_MS=120000;
export const OFFER_STALL_MS=5*60_000;
const OFFER_ALERT_INTERVAL_MS=30*60_000;
const HANDOFF_BACKOFF_MS=5*60_000;
const iso=ms=>new Date(ms).toISOString();
const gap=(from,to)=>from==null||to==null?null:Math.round(to-from);
export function createPhaseTrace({log:write,now=Date.now,max=5000}) {
  // Telemetry only: a failing log write (full disk, missing directory) must never change a tool result or a wake delivery.
  const log=entry=>{try{write(entry);}catch{}};
  const listed=new Map(),woke=new Map(),fresh=new Map(),active=new Map(),offers=new Map(),lastOfferAlert=new Map(),handoffBackoff=new Map();
  const remember=(map,key,value)=>{map.set(key,value);while(map.size>max)map.delete(map.keys().next().value);};
  // Measurement only: how long a claim goes quiet between the holder's calls. A claim that ends by cancel or lease expiry
  // makes no call, so its last silence is read offline from the last mcp_outcome line against claim_phase.
  const silence=({requestId,tool,subject})=>{
    const claim=active.get(requestId);
    if(!claim||claim.subject!==subject) return;
    const at=now(),silent=at-claim.last,final=tool==='finish';
    if(silent>=SILENCE_MS||final) log({kind:'claim_silence',request_id:requestId,claim_id:claim.claimId,tool,silence_ms:Math.round(silent),
      since:claim.calls?'previous_call':'claim',final,calls_before:claim.calls,claim_age_ms:Math.round(at-claim.claimedAt)});
    if(final) active.delete(requestId);
    else { claim.last=at;claim.calls++; }
  };
  function endOffer(worker,reason) {
    const offer=offers.get(worker);
    if(!offer)return;
    offers.delete(worker);
    if(offer.alerted) log({kind:'claim_offer_ended',worker,call_id:offer.callId,reason,stall_ms:gap(offer.since,now())});
  }
  return {
    // Only a locally finished response carrying an acquisition recommendation starts this clock.
    offered({worker,subject,callId,readyIds}) {
      if(!readyIds.length) { endOffer(worker,'no_eligible_offer'); return; }
      const previous=offers.get(worker), at=now();
      if(previous?.subject===subject&&readyIds.some(id=>previous.readyIds.includes(id))) {
        previous.seenSince=new Map(readyIds.map(id=>[id,previous.seenSince.get(id)??at]));
        previous.readyIds=readyIds;
        return;
      }
      endOffer(worker,'offer_changed');
      remember(offers,worker,{subject,callId,readyIds,since:at,seenSince:new Map(readyIds.map(id=>[id,at])),alerted:false});
    },
    claimAttempt(worker) { endOffer(worker,'claim_attempt'); },
    dueOfferStalls(stillOffered) {
      const at=now(), due=[];
      for(const [worker,offer] of offers) {
        if(at-offer.since<OFFER_STALL_MS) continue;
        const ready=stillOffered(worker,offer.subject,offer.readyIds);
        if(ready===false) endOffer(worker,'no_eligible_offer');
        if(ready!==true||offer.alertPending||offer.alerted||
           at-(lastOfferAlert.get(worker)??-Infinity)<OFFER_ALERT_INTERVAL_MS) continue;
        offer.alertPending=true;
        const same=offer.readyIds.filter(id=>stillOffered(worker,offer.subject,[id])===true);
        const earliest=same.length?Math.min(...same.map(id=>offer.seenSince.get(id))):null;
        due.push({worker,call_id:offer.callId,stall_ms:gap(offer.since,at),
          aggregate_offer_ms:gap(offer.since,at),oldest_continuous_observed_offer_ms:gap(earliest,at)});
      }
      return due;
    },
    offerAlertResult(stall,delivered) {
      const offer=offers.get(stall.worker);
      if(offer?.callId===stall.call_id) {
        offer.alertPending=false;
        if(delivered) offer.alerted=true;
      }
      if(delivered) {
        remember(lastOfferAlert,stall.worker,now());
        log({kind:'claim_offer_stalled',...stall});
      }
    },
    // A list_pending call showed these rows: keep the first time each one was seen.
    listed(requestIds) {
      const at=now();
      for(const id of requestIds) if(!listed.has(id)) remember(listed,id,at);
    },
    // One wake webhook attempt. `attemptAt` is when the send began; `ackMs` is how long the receiver took to answer (null on a transport error).
    wake({item,worker,attemptAt,ackMs,status,state}) {
      const created=Date.parse(item.created_at);
      log({kind:'wake_delivery',event_id:item.id,request_id:item.request_id??null,worker,wake_kind:item.wake_kind??null,state,http_status:status??null,
        enqueued_at:item.created_at,attempt_at:iso(attemptAt),queued_to_attempt_ms:gap(created,attemptAt),ack_ms:ackMs==null?null:Math.round(ackMs)});
      if(item.request_id&&state==='delivered'&&!woke.has(item.request_id)) remember(woke,item.request_id,{attemptAt,ackAt:ackMs==null?null:attemptAt+ackMs});
    },
    // A new claim was granted. `createdAt` is the assignment's submit time.
    claimed({requestId,worker,subject,claimId,handoff,createdAt}) {
      // A handoff claim has no wake and no listing of its own: whatever an earlier failed or lapsed attempt left behind is not its timing.
      const at=now(),seen=handoff?null:listed.get(requestId)??null,wake=handoff?null:woke.get(requestId)??null,created=Date.parse(createdAt);
      listed.delete(requestId);woke.delete(requestId);
      // Send, answer and listing are separate stamps. A row listed before the answer came back (or before the send) has no known order: null, never a negative gap.
      const wakeToListed=wake&&wake.ackAt!=null&&seen!=null&&seen>=wake.ackAt?gap(wake.ackAt,seen):null;
      remember(fresh,requestId,{claimId,subject,worker,at,handoff});
      remember(active,requestId,{claimId,subject,claimedAt:at,last:at,calls:0});
      log({kind:'claim_phase',request_id:requestId,worker,claim_id:claimId,handoff,created_at:createdAt,
        wake_attempt_at:wake?iso(wake.attemptAt):null,first_listed_at:seen==null?null:iso(seen),claimed_at:iso(at),
        submit_to_wake_ms:gap(created,wake?.attemptAt),wake_ack_ms:wake&&wake.ackAt!=null?Math.round(wake.ackAt-wake.attemptAt):null,
        wake_to_listed_ms:wakeToListed,listed_to_claim_ms:gap(seen,at),submit_to_claim_ms:gap(created,at)});
    },
    handoffBackingOff(worker) { return now()<(handoffBackoff.get(worker)??0); },
    // Proven successful bridge operations are not the same as activity on this connection.
    acceptedWork({requestId,claimId,subject,tool}) {
      const claim=active.get(requestId);
      if(!claim||claim.claimId!==claimId||claim.subject!==subject||claim.workAt!==undefined) return;
      const at=now();
      claim.workAt=at;
      log({kind:'claim_first_substantive_bridge_work',request_id:requestId,claim_id:claimId,tool,
        claim_to_work_ms:gap(claim.claimedAt,at)});
    },
    expired(requestId) {
      const tracked=active.get(requestId);
      if(tracked&&tracked.workAt===undefined) log({kind:'claim_expired_without_observed_bridge_work',
        request_id:requestId,claim_id:tracked.claimId,rpc_touches:tracked.calls,claim_age_ms:gap(tracked.claimedAt,now())});
      const claim=fresh.get(requestId);
      if(claim) {
        fresh.delete(requestId);
        if(claim.handoff) remember(handoffBackoff,claim.worker,now()+HANDOFF_BACKOFF_MS);
        log({kind:'claim_expired_before_first_action',request_id:requestId,claim_id:claim.claimId,
          worker:claim.worker,handoff:claim.handoff,claim_age_ms:gap(claim.at,now())});
      }
      active.delete(requestId);
    },
    // The server provides a snapshot taken before the successful progress write.
    progress({requestId,claimId,claimedAt,first,note}) {
      if(!first) return;
      const stamp=/^dispatched_at=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)(?=\s|$)/.exec(note)?.[1];
      const sent=Date.parse(stamp), claimed=Date.parse(claimedAt);
      if(!Number.isFinite(sent)||iso(sent)!==stamp.replace('Z','.000Z')) return;
      const known=Number.isFinite(claimed);
      log({kind:'claim_dispatch',source:'worker_note',request_id:requestId,claim_id:claimId,dispatched_at:stamp,
        claimed_at:known?claimedAt:null,gap_ms:known&&claimed>=sent?gap(sent,claimed):null});
    },
    // Any worker call that names a request. The first one by the claimant after a fresh claim is the first action.
    action({requestId,tool,subject}) {
      if(tool==='claim') return; // Replaying the grant is not starting the job.
      silence({requestId,tool,subject});
      const claim=fresh.get(requestId);
      if(!claim||claim.subject!==subject) return;
      fresh.delete(requestId);
      log({kind:'claim_first_action',request_id:requestId,claim_id:claim.claimId,tool,handoff:claim.handoff,after_claim_ms:gap(claim.at,now())});
    },
  };
}
