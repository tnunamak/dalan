// Outcome and custody only. Checkpoint signing, verification and naming stay in restore-witness.
export function witnessWriteOutcome({prepare,link,secure,prune,cleanup,where,root}) {
  let mayHaveLinked=false;
  let record;
  try {
    record=prepare();
    // Record the ambiguity before the filesystem operation; a failing call is
    // not proof that the new checkpoint name was never visible.
    mayHaveLinked=true;
    link(record);
    secure(record);
  } catch(error) {
    let cleanup_pending=false;
    try {cleanup();} catch {cleanup_pending=true;}
    throw Object.assign(new Error(mayHaveLinked?
      `The witness checkpoint may already reference this exact copy. Keep it and reconcile the witness in ${where} before retrying.`:
      `Could not record the witness checkpoint in ${where}: ${error.message}. Make ${root} writable, then try again.`,{cause:error}),
    {code:mayHaveLinked?'witness_checkpoint_unconfirmed':'witness_unavailable',checkpoint_may_exist:mayHaveLinked,...(cleanup_pending?{cleanup_pending:true}:{})});
  }
  // A committed checkpoint is still a checkpoint when rotating old entries
  // fails. The copy it names must not be removed by the caller.
  try {prune();} catch {return {...record,witness_prune_pending:true};}
  return record;
}

export function witnessCopyFailure(error,dest,remove) {
  if(error?.checkpoint_may_exist===true)return Object.assign(
    new Error(`Witness recording is unconfirmed. The exact backup at ${dest} was retained; reconcile before retrying.`,{cause:error}),
    {code:'witness_checkpoint_unconfirmed',checkpoint_may_exist:true,retained_copy:dest});
  try {remove();}
  catch(cleanup) {
    if(cleanup.code!=='ENOENT')return Object.assign(
      new AggregateError([error,cleanup],`Witness recording failed and removal of the backup at ${dest} could not be verified. Keep the copy and reconcile.`),
      {code:'backup_cleanup_unconfirmed',retained_copy:dest});
  }
  return Object.assign(new Error(`${error.message} The backup at ${dest} is no longer present.`,{cause:error}),{code:error.code??'backup_failed'});
}
