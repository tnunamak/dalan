// Drives one bounded foreground pass over an already-open setup journal.
// Only injected seams; this does not install, open a route, confirm pairing,
// connect a browser, submit, or wait on its own.
export async function runFirstWorkerSetup(journal, api, options={}) {
  let row=journal.start(options);
  const target=()=>({bridge:row.bridge,worker:row.worker,setup_id:row.setup_id});
  const move=(state,evidence={})=>row=journal.advance({...target(),state,...evidence},options.now);
  const pause=(reason,state='partial')=>move(state,{reason});
  const pending=operation=>move('partial',{reason:'outcome_unknown',pending_write:operation});
  const dispatch=async(operation,fn,args)=>{
    pending(operation);
    try {return await api[fn](args);} catch {return null;}
  };
  const bound=r=>r?.bridge===row.bridge&&r?.worker===row.worker;
  const boundSetup=r=>bound(r)&&r.setup_id===row.setup_id;
  const boundPair=r=>boundSetup(r)&&r.pairing_ref===row.pairing_ref;
  const exact=r=>boundSetup(r)&&r?.request_id===row.smoke_request_id;
  const job=()=>({schema_version:1,request_id:row.smoke_request_id,expected_output:'Short proof report',execution_scope:'read-only',
    brief:'Report that you received this setup check. Do not read files, run commands or call other services.',
    execution:'none',consumer:'owner-digest',inputs:[]});
  const observe=fn=>api[fn]({...target(),pairing_ref:row.pairing_ref,request_id:row.smoke_request_id});
  const liveStatus=new Set(['queued','claimed','completed']);

  for (;;) {
    switch(row.cursor) {
      case 'plan': move('waiting_for_route'); break;
      case 'waiting_for_route': {
        const route=await observe('readRoute');
        if(!bound(route))return pause('wrong_bridge_or_worker');
        if(route.status!=='approved')return pause('route_approval_required');
        let install=await observe('readInstall');
        if(!boundSetup(install))return pause('wrong_bridge_or_worker');
        if(install.status==='absent'&&!row.pending_write)
          install=await dispatch('install','install',{...target(),route_ref:route.route_ref});
        if(!install)return pause('outcome_unknown');
        if(!boundSetup(install))return pause('wrong_bridge_or_worker');
        if(install.status!=='ready')return pause(install.status==='conflict'?'existing_install_conflict':'outcome_unknown');
        if(install.route_approved!==true)return pause('route_approval_required');
        move('service_ready',{install_receipt:install.install_receipt}); break;
      }
      case 'service_ready': {
        let pairing=await observe('readPairingStart');
        if(!boundSetup(pairing))return pause('wrong_bridge_or_worker');
        if(pairing.status==='absent'&&!row.pending_write)
          pairing=await dispatch('begin_pairing','beginPairing',target());
        if(!pairing)return pause('outcome_unknown');
        if(!boundSetup(pairing))return pause('wrong_bridge_or_worker');
        if(pairing.status!=='started')return pause('outcome_unknown');
        move('waiting_for_worker_signin',{pairing_ref:pairing.pairing_ref}); break;
      }
      case 'waiting_for_worker_signin':
      case 'waiting_for_owner_confirmation': {
        let pairing=await observe('readPairing');
        if(!boundPair(pairing))return pause('wrong_bridge_or_worker');
        if(pairing.status==='expired')return pause('pairing_expired','timed_out');
        if(pairing.revoked===true)return pause('pairing_not_confirmed');
        if(pairing.status!=='sign_in_observed'&&pairing.status!=='confirmed')return pause('pairing_not_confirmed');
        if(row.cursor==='waiting_for_worker_signin'){move('waiting_for_owner_confirmation'); break;}
        if(pairing.status==='sign_in_observed'&&!row.pending_write) {
          // This foreground observer must compare separate browser/owner views
          // and obtain an explicit approval. No displayed code is an argument
          // to the journal, nor does a lone 'confirmed' status grant consent.
          const decision=await observe('readOwnerDecision');
          if(!boundPair(decision))return pause('wrong_bridge_or_worker');
          if(decision.independent_match!==true||decision.explicit_approval!==true)return pause('pairing_not_confirmed');
          pairing=await dispatch('approve_pairing','approvePairing',{...target(),pairing_ref:row.pairing_ref});
        }
        if(!pairing)return pause('outcome_unknown');
        if(!boundPair(pairing))return pause('wrong_bridge_or_worker');
        if(pairing.status!=='confirmed'||pairing.owner_approved!==true||pairing.revoked===true||
           row.pending_write!=='approve_pairing')return pause('pairing_not_confirmed');
        move('paired',{pairing_ref:pairing.pairing_ref,confirmed:true}); break;
      }
      case 'paired': {
        if(row.pairing_approval_observed!==true)return pause('pairing_not_confirmed');
        const prior=await observe('readSmoke');
        if(!exact(prior))return pause('wrong_bridge_or_worker');
        if(liveStatus.has(prior.status)){move('smoke_submitted',{request_id:prior.request_id});break;}
        if(prior.status!=='absent'||row.pending_write||row.blocker==='outcome_unknown')return pause('outcome_unknown');
        // Persist ambiguity before dispatch. If the response is lost, read
        // back this exact identity; an unavailable/provisional absence never
        // licenses another submission.
        const pairing=await observe('readPairing');
        if(!boundPair(pairing))return pause('wrong_bridge_or_worker');
        if(pairing.status!=='confirmed'||pairing.owner_approved!==true||pairing.revoked===true)return pause('pairing_not_confirmed');
        const sent=await dispatch('submit_smoke','submitSmoke',{...target(),request_id:row.smoke_request_id,job:job()});
        if(!exact(sent)||!liveStatus.has(sent.status))return row;
        move('smoke_submitted',{request_id:sent.request_id}); break;
      }
      case 'smoke_submitted': move('waiting_for_worker',{request_id:row.smoke_request_id});break;
      case 'waiting_for_worker': {
        if(row.pairing_approval_observed!==true)return pause('pairing_not_confirmed');
        let result=await observe('readSmoke');
        if(exact(result)&&(result.status==='queued'||result.status==='claimed')&&api.waitForSmoke) {
          // Wait is only a hint. A lost or stale wait reply must not change
          // the job or count as its completion; read the exact result again.
          try { await api.waitForSmoke({...target(),request_id:row.smoke_request_id,timeout_seconds:4}); } catch {}
          result=await observe('readSmoke');
        }
        if(!exact(result))return pause('wrong_bridge_or_worker');
        if(result.status==='cancelled')return pause('smoke_inconclusive','cancelled');
        if(result.status==='queued')return pause(result.nudge_required===true?'worker_nudge_required':'worker_not_observed','timed_out');
        if(result.status==='claimed')return pause('worker_not_observed','timed_out');
        if(result.status!=='completed'||result.authoritative!==true||result.claim_worker!==row.worker||result.cancelled===true)
          return pause('smoke_inconclusive');
        return move('verified',{request_id:result.request_id,claim_worker:result.claim_worker,authoritative:true,
          outcome:'completed',claim_receipt:result.claim_receipt,result_receipt:result.result_receipt});
      }
      case 'verified':return row;
      default: throw new Error('invalid setup journal');
    }
  }
}
