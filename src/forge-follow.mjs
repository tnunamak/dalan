// A foreground, opt-in follow. Adapters receive their remaining budget and
// abort signal; they must not extend the budget or write after cancellation.
import {setTimeout as sleepFor} from 'node:timers/promises';
import {forgeObservationRouteMissing} from './forge-verification.mjs';
export const FORGE_FOLLOW_DEFAULT_MS=30*60_000;
export const FORGE_FOLLOW_MAX_MS=2*60*60_000;
const PUBLICATION_WAIT_MS=10*60_000;
const OPERATE_MAX_MS=10_000;
const unreadable='forge_ci_unreadable';
const timeout='forge_follow_timeout';
const terminal=new Set(['passed','failed','none']);

async function within(operation,remaining,outer) {
  outer?.throwIfAborted();
  const timeSignal=AbortSignal.timeout(Math.max(1,Math.ceil(Math.min(remaining,OPERATE_MAX_MS))));
  const signal=outer?AbortSignal.any([outer,timeSignal]):timeSignal;
  let cancel;
  try{
    const aborted=new Promise((_,reject)=>{
      cancel=()=>reject(signal.reason);
      if(signal.aborted)cancel();else signal.addEventListener('abort',cancel,{once:true});
    });
    return await Promise.race([aborted,Promise.resolve().then(()=>{signal.throwIfAborted();return operation(signal);})]);
  }finally{
    signal.removeEventListener('abort',cancel);
  }
}

export async function followForgeChecks({
  readPublication,observe,record,now=()=>performance.now(),
  sleep=(ms,signal)=>sleepFor(ms,undefined,{signal}),signal,
  timeoutMs=FORGE_FOLLOW_DEFAULT_MS,random=Math.random,
}) {
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>FORGE_FOLLOW_MAX_MS)
    throw new RangeError('forge follow timeout must be between 1 ms and 2 hours');
  const start=now(), deadline=start+timeoutMs, publicationDeadline=Math.min(deadline,start+PUBLICATION_WAIT_MS);
  let active=null,last=null,delay=15000,unreadableCount=0,writeWarning=false,superseded=false,qualifiedAbsent=false;
  const view=(state,reason)=>({state,reason,head_sha:active?.head_sha??null,pr_url:active?.pr_url??null,
    last_observation:last,observation_not_recorded:writeWarning,superseded});
  const check=()=>signal?.throwIfAborted();
  const bounded=(callback,until=deadline)=>within(callback,until-now(),signal);
  const isSame=(a,b)=>a&&b&&['request_id','patch_sha256','repo','head_sha','pr_url','branch','generation']
    .every(key=>a[key]===b[key]);

  const unpublished=()=>view('not_run',qualifiedAbsent?'not_published':unreadable);
  const typedReadFailure=error=>forgeObservationRouteMissing(error)||
    ['forge_observation_response_invalid','forge_observation_version_unsupported'].includes(error?.code);
  for(;;){
    check();
    if(now()>=deadline)return active?view('pending',timeout):unpublished();
    let publication;
    try {
      publication=await bounded(s=>readPublication({signal:s}),active?deadline:publicationDeadline);
      qualifiedAbsent=publication===null;
    } catch(error) {
      check();
      if(typedReadFailure(error)){last=null;return view('not_run',error.code);}
      qualifiedAbsent=false;
      publication=null;
    }
    if(!active&&!publication&&now()>=publicationDeadline)return unpublished();
    if(publication&&!isSame(active,publication)){
      superseded ||= Boolean(active);
      active=publication;last=null;unreadableCount=0;delay=15000;
    }
    if(publication&&now()<deadline){
      let seen;
      try{seen=await bounded(s=>observe(active,{signal:s}));}
      catch{check();seen={state:'unreadable',reason:unreadable};}
      check();
      if(now()>=deadline)return view('pending',timeout);
      // The observation is always tied to the head given to observe, never
      // transferred to whatever publication the next loop discovers.
      last=seen;
      try{await bounded(s=>record(active,seen,{signal:s}));}
      catch{check();writeWarning=true;}
      if(now()>=deadline)return view('pending',timeout);
      if(terminal.has(seen.state)){
        let confirmed=null;
        try{confirmed=await bounded(s=>readPublication({signal:s}));}
        catch(error){check();if(typedReadFailure(error)){last=null;return view('not_run',error.code);}}
        if(now()>=deadline)return view('pending',timeout);
        if(isSame(active,confirmed))return view(seen.state,seen.reason??null);
        // A just-observed result is historical if the publication changed
        // while the check ran. Do not answer for it as the current result.
        if(confirmed){active=confirmed;last=null;unreadableCount=0;delay=15000;superseded=true;}
      }
      unreadableCount=seen.state==='unreadable'?unreadableCount+1:0;
      if(unreadableCount>=3)return view('unreadable',unreadable);
    }
    const cap=active?deadline:publicationDeadline;
    const factor=.85+.3*Math.min(1,Math.max(0,random()));
    await sleep(Math.max(0,Math.min(cap-now(),Math.ceil(delay*factor))),signal);
    delay=Math.min(delay*2,60000);
  }
}
