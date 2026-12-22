// One short, authorized visit to a T3 thread: read its state, then perhaps send one message. The read and the send are as close
// together as T3 allows. T3 has no "send only if not stopped", so a stop in the moment between them can still give one turn.
// The read is T3's bounded view: the full view of a long thread is tens of megabytes.
import {authenticatedRequest,cliCommand,dispatchMode,issueSession,revokeSession,rpcRequest,runtime,t3Home,T3PreDispatchError} from './t3-transport.mjs';
import {heldRunStatuses,runnableRunStatuses} from './t3.mjs';

const ENDED_RUNS=new Set(['completed','failed']);

/** What a message would do in this thread now. `gone`: nobody works there. `held`: someone stopped it, or T3 reports a status Dalan
 *  does not know. `idle`: a message starts a turn, now or after the ones that wait. `running`: a message joins the turn that runs. */
export function threadView(projection) {
  const thread=projection?.thread;
  if(!thread) return {state:'gone',reason:'not_found'};
  const account=typeof thread.providerInstanceId==='string'?thread.providerInstanceId:null;
  const view=(state,reason=null)=>({state,reason,account});
  if(thread.deletedAt) return view('gone','deleted');
  if(thread.archivedAt) return view('gone','archived');
  if(thread.settledAt) return view('gone','settled');
  const latest=[...(projection.runs??[])].sort((a,b)=>(b.ordinal??0)-(a.ordinal??0))[0];
  if(!latest||ENDED_RUNS.has(latest.status)) return view('idle');
  if(heldRunStatuses.includes(latest.status)) return view('held','stopped');
  if(!runnableRunStatuses.includes(latest.status)) return view('held','unknown_status');
  return view(dispatchMode(projection).type==='steer_active'?'running':'idle');
}

// A message started a turn when a run names it as its first message; one that joined a running turn is only among the messages.
const startedBy=(projection,messageId)=>(projection?.runs??[]).some(r=>r.userMessageId===messageId);
const holds=(projection,messageId)=>(projection?.messages??[]).some(m=>m.id===messageId)||startedBy(projection,messageId);

/** Runs `work({view,has,started,send})` with one short session. `send` asks `allowed()` directly before the message leaves and answers
 *  whether it started a turn (null: not known). `send` throws an error with `notSent` when
 *  nothing left this computer; after any other error of `send` the outcome is unknown. */
export async function visitThread(threadId,work) {
  const target=await runtime(t3Home()), command=await cliCommand(target.serverVersion), session=await issueSession(command,target.baseDir);
  try {
    const read=async()=>{
      try { return (await authenticatedRequest(target.origin,session.token,`/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded`))?.projection; }
      catch(error) { if(error.status===404) return null; throw error; }
    };
    const projection=await read();
    if(projection&&projection.thread?.id!==threadId) throw new T3PreDispatchError('T3 thread binding changed');
    return await work({
      view:threadView(projection),
      has:messageId=>holds(projection,messageId),
      started:messageId=>startedBy(projection,messageId),
      async send({commandId,messageId,text,allowed}) {
        let ticket;
        try { ({ticket}=await authenticatedRequest(target.origin,session.token,'/api/auth/websocket-ticket','POST')); }
        catch(error) { throw Object.assign(error,{notSent:true}); }
        if(typeof ticket!=='string'||!ticket) throw Object.assign(new Error('T3 did not issue a WebSocket ticket'),{notSent:true});
        const url=new URL('/ws',target.origin);
        url.protocol=url.protocol==='https:'?'wss:':'ws:';
        url.searchParams.set('wsTicket',ticket); url.searchParams.set('orchestrationProtocol','2');
        await rpcRequest(url,'orchestration.dispatchCommand',{type:'message.dispatch',commandId,messageId,threadId,text,attachments:[],
          createdBy:'user',creationSource:'web',dispatchMode:dispatchMode(projection)},
          {beforeSend(){ if(!allowed()) throw Object.assign(new Error('the owner closed this thread'),{notSent:true}); return true; }});
        try { return startedBy(await read(),messageId); } catch { return null; }
      },
    });
  } finally { await revokeSession(command,target.baseDir,session.sessionId); }
}
