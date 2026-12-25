// The answer to an ordinary worker whose sign-in ended during its call (`dalan connect revoke`, or a new sign-in of the same
// worker). `result` is what the call would have answered, or undefined if it was not run; `writes` says that the tool can store
// or change something. No word of `result` goes out, but the answer says whether the call was carried out: Dalan keeps a finish
// that it stored, and the worker must not do that job again.
export function endedSignInResult(result,{name,writes}={}) {
  let own={}; try { own=JSON.parse(result.content[0].text)??{}; } catch { /* no result, or plain text */ }
  if(result?.isError&&own.error==='connection_not_live') return result; // the store refused it, in fixed words, and changed nothing
  const carriedOut=writes&&result?.isError===false&&own.ok!==false&&!own.deferred&&typeof own.error!=='string';
  const message=!result?'The sign-in of this worker has ended. The call was not carried out.'
    :'The sign-in of this worker ended during the call, so its answer is held back.'+(
      carriedOut&&name==='claim'?' Do not start a job from this claim: it cannot be used any more.'
      :carriedOut?' The call was carried out: do not send it again, and do not do its work again.'
      :writes?' The call may have been carried out: before you do any of its work again, sign in again and call get for the job.':'');
  return {content:[{type:'text',text:JSON.stringify({error:'connection_not_live',message})}],isError:true};
}
