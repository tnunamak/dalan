// A message that cannot be prepared may still go out later: the other program may just be starting. The first tries keep the short pauses of
// every delivery, so that a hiccup costs a second. After about a minute the pauses grow to an hour, and the owner is told, once.
const QUICK_TRIES=6, MINUTE=60_000, HOUR=60*MINUTE;
/** The pause after this many tries, or null while the short pauses last. */
export const preparationPause=tries=>tries<QUICK_TRIES?null:Math.min(HOUR,MINUTE*2**Math.min(tries-QUICK_TRIES,6));
/** The alert's key holds the message and the reason and is stored, so a restart does not tell it again. */
export async function tellPreparationFailed(alertOwner,item,code) {
  return alertOwner('Dalan attention',
    `delivery_preparation_failed: the message for job ${item.request_id} cannot be prepared (${code}). Dalan keeps trying with growing pauses, and the result stays in the inbox. Look at it with dalan get ${item.request_id}.`,
    `alert:delivery_preparation_failed:${item.id}:${code}`,{routine:true,groupKind:'delivery_preparation_failed'});
}
/** {reason, retryInMs?} for a send that failed before it began. */
export function preparationFailed(error,item,tries,alertOwner) {
  const code=typeof error?.code==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(error.code)?error.code:'unavailable', retryInMs=preparationPause(tries);
  if(retryInMs!==null) void tellPreparationFailed(alertOwner,item,code).catch(()=>{});
  return {reason:`preparation_failed:${code}`,...(retryInMs===null?{}:{retryInMs})};
}
