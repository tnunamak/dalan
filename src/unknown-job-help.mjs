// A worker's helper that gets "not found" cannot see why. It hears what request_id means and which jobs its own worker holds.
// The words are the same for a job that does not exist and for one that this worker may not see, letter for letter.
const NOT_FOUND=new Set(['message not found','assignment not found']), SHOWN=8;
/** The fuller words for a call that named no job of this worker, else null. */
export function unknownJobHelp(db,{message,requestId,worker,subject}) {
  if(!NOT_FOUND.has(message)||typeof requestId!=='string'||!/^[-\w]{1,128}$/.test(requestId)) return null;
  const held=db.prepare("SELECT request_id FROM claims WHERE worker=? AND subject=? AND state='active' ORDER BY claimed_at DESC,request_id").all(worker,subject).map(row=>row.request_id);
  if(held.includes(requestId)) return null;
  const more=held.length-SHOWN;
  return `${message}: no job or message with this ID is here for you. request_id is the job's ID, copied exactly as list_pending or claim shows it, not a number you make up for the call. ${
    held.length?`Jobs you hold now: ${held.slice(0,SHOWN).join(', ')}${more>0?` and ${more} more`:''}.`:'You hold no job now.'}`;
}
