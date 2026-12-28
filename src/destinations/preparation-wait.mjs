// A message that cannot be prepared may still go out later: the other program may just be starting. The first tries keep the short pauses of
// every delivery, so that a hiccup costs a second. After about a minute the pauses grow, but never over five minutes: when the other program
// is back, the result must not wait long. After about four minutes the owner is told, once.
const QUICK_TRIES=5, TELL_AT=8, MINUTE=60_000, MAX=5*MINUTE;
/** The number of this try. The count rides in the stored reason, so it survives a restart and counts no try that failed for another cause. */
export const preparationTry=item=>Number(/ \(try (\d{1,6})\)$/.exec(item?.last_error??'')?.[1]??0)+1;
/** The pause after this try, or null while the short pauses last. */
export const preparationPause=tries=>tries<=QUICK_TRIES?null:Math.min(MAX,MINUTE*2**Math.min(tries-QUICK_TRIES-1,6));
/** The alert's key holds the message and the reason and is stored, so a restart does not tell it again. */
export async function tellPreparationFailed(alertOwner,item,code,tries) {
  if(tries<TELL_AT) return;
  return alertOwner('Dalan attention',
    `delivery_preparation_failed: the message for job ${item.request_id} cannot be prepared (${code}). Dalan tries again every five minutes, and the result stays in the inbox. Look at it with dalan get ${item.request_id}.`,
    `alert:delivery_preparation_failed:${item.id}:${code}`,{routine:true,groupKind:'delivery_preparation_failed'});
}
/** {reason, retryInMs?} for a send that failed before it began. */
export function preparationFailed(error,item,alertOwner) {
  const code=typeof error?.code==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(error.code)?error.code:'unavailable';
  const tries=preparationTry(item), retryInMs=preparationPause(tries);
  void tellPreparationFailed(alertOwner,item,code,tries).catch(()=>{});
  return {reason:`preparation_failed:${code} (try ${tries})`,...(retryInMs===null?{}:{retryInMs})};
}
// Both alerts about a wait end with the reason, which holds no colon. What stands before it is the message or the job.
const NAMED=(event,kind)=>`rtrim(substr(rtrim(${event},'abcdefghijklmnopqrstuvwxyz0123456789_'),${`alert:${kind}:`.length+1}),':')`;
/** SQL: is this an alert about a message or a follow-up that no longer waits? Then it is over, also when it never went out. A message of
 *  the kind `wait` was prepared and lies in the inbox, because its chat is muted or gone. */
export const waitIsOverSql=event=>`(${event} GLOB 'alert:delivery_preparation_failed:*' AND NOT EXISTS(SELECT 1 FROM notifications waiting
    WHERE waiting.id=${NAMED(event,'delivery_preparation_failed')} AND waiting.kind<>'wait' AND waiting.state IN ('pending','sending','failed'))
  OR ${event} GLOB 'alert:followup_start_refused:*' AND NOT EXISTS(SELECT 1 FROM held_followups waiting
    WHERE waiting.request_id=${NAMED(event,'followup_start_refused')} AND waiting.state='held'))`;
