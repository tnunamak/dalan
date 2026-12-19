// Drives one bounded foreground pass over an already-open setup journal.
// Only injected seams; this does not install, open a route, confirm pairing,
// connect a browser, submit, or wait on its own.
export async function runFirstWorkerSetup(journal, api, options={}) {
  let row=journal.start(options);
  const target=()=>({bridge:row.bridge,worker:row.worker,setup_id:row.setup_id});
  const move=(state,evidence={})=>row=journal.advance({...target(),state,...evidence},options.now);
  const pause=(reason,state='partial')=>move(state,{reason});
  const bound=r=>r?.bridge===row.bridge&&r?.worker===row.worker;
  const exact=r=>bound(r)&&r?.request_id===row.smoke_request_id;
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
        const install=await api.install({...target(),route_ref:route.route_ref});
        if(!bound(install))return pause('wrong_bridge_or_worker');
        if(install.status!=='ready')return pause(install.status==='conflict'?'existing_install_conflict':'outcome_unknown');
        if(install.route_approved!==true)return pause('route_approval_required');
        move('service_ready',{install_receipt:install.install_receipt}); break;
      }
      case 'service_ready': {
        // Adapter must reconcile its existing start by setup_id on resume.
        const pairing=await observe('beginPairing');
        if(!bound(pairing))return pause('wrong_bridge_or_worker');
        if(pairing.status!=='started')return pause('outcome_unknown');
        move('waiting_for_worker_signin',{pairing_ref:pairing.pairing_ref}); break;
      }
      case 'waiting_for_worker_signin':
      case 'waiting_for_owner_confirmation': {
        const pairing=await observe('readPairing');
        if(!bound(pairing)||pairing.pairing_ref!==row.pairing_ref)return pause('wrong_bridge_or_worker');
        if(pairing.status==='expired')return pause('pairing_expired','timed_out');
        if(pairing.status!=='sign_in_observed'&&pairing.status!=='confirmed')return pause('pairing_not_confirmed');
        if(row.cursor==='waiting_for_worker_signin'){move('waiting_for_owner_confirmation'); break;}
        if(pairing.status!=='confirmed'||pairing.owner_approved!==true||pairing.revoked===true)return pause('pairing_not_confirmed');
        move('paired',{pairing_ref:pairing.pairing_ref,confirmed:true}); break;
      }
      case 'paired': {
        const prior=await observe('readSmoke');
        if(!exact(prior))return pause('wrong_bridge_or_worker');
        if(liveStatus.has(prior.status)){move('smoke_submitted',{request_id:prior.request_id});break;}
        if(prior.status!=='absent'||row.blocker==='outcome_unknown')return pause('outcome_unknown');
        // Persist ambiguity before dispatch. If the response is lost, read
        // back this exact identity; an unavailable/provisional absence never
        // licenses another submission.
        pause('outcome_unknown');
        let sent;
        try { sent=await api.submitSmoke({...target(),request_id:row.smoke_request_id,job:job()}); }
        catch { return row; }
        if(!exact(sent)||!liveStatus.has(sent.status))return row;
        move('smoke_submitted',{request_id:sent.request_id}); break;
      }
      case 'smoke_submitted': move('waiting_for_worker',{request_id:row.smoke_request_id});break;
      case 'waiting_for_worker': {
        const result=await observe('readSmoke');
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
