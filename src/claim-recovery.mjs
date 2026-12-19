import {isCrash} from './diagnostic.mjs';

export class ClaimRecoveryError extends Error {
  constructor(boundary, state) {
    const observed=state==='queued_no_grant'||state==='original_grant_observed';
    const message=state==='queued_no_grant'?'The authorized assignment is still queued and no grant was observed.':
      state==='original_grant_observed'?'The original grant was observed.':'Whether a grant committed could not be verified.';
    super(observed?message+' Retry with the same claim arguments, including any acquisition_id.':
      message+' Reconcile the assignment with get before retrying with the same claim arguments.');
    this.detail={
      code:observed?'claim_retry_same_acquisition':'claim_reconcile_required',
      boundary,
      claim_state:state,
      retry:observed?'same_acquisition_id':'reconcile_then_same_acquisition_id',
      ...(state==='original_grant_observed'?{
        worker_start:'unverified',
        guidance:'The durable grant may occupy a lane. This reply does not confirm the worker started. Persist and reuse the original acquisition ID to reconcile; do not create a replacement grant.',
      }:{})
    };
  }
}

// No second acquisition is attempted here. Only the normal claim path can
// issue or replay a grant. The inspection must separately authorize its read.
export async function runRecoverableClaim(run,{acquisitionId,inspect}) {
  let boundary='before_grant';
  try {return await run(stage=>{boundary=stage;});}
  catch(error) {
    if(typeof acquisitionId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(acquisitionId)||!isCrash(error))throw error;
    throw observeClaimFailure(boundary,inspect);
  }
}

export function observeClaimFailure(boundary,inspect) {
  let state=null;
  try {state=inspect();}catch{ /* cannot safely infer assignment state */ }
  return new ClaimRecoveryError(boundary,state??'unknown');
}
