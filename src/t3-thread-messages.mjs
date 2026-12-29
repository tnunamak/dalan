// One short, authorized visit to a T3 thread: read its state, then perhaps send one message. The read and the send are as close
// together as T3 allows. T3 has no "send only if not stopped", so a stop, or a move to another
// account, in the moment between them can still give one turn.
// The read is T3's bounded view: the full view of a long thread is tens of megabytes.
import {authenticatedRequest,cliCommand,dispatchMode,issueSession,revokeSession,rpcRequest,runtime,t3Home,T3PreDispatchError} from './t3-transport.mjs';
import {heldRunStatuses,runnableRunStatuses} from './t3.mjs';
import {isThreadId} from './requester-thread.mjs';

const ENDED_RUNS=new Set(['completed','failed']);
// T3 may find out after a turn ended that the turn did not take a message any more. It then starts a turn for that message.
const JOIN_IS_FINAL_MS=10*60_000;

/** The thread that started this one as a helper and gets its report, or null. A fork or a side chat reports to nobody. `undefined`: T3 did
 *  not say, or the helper reports to a thread on another machine, which cannot be looked at from here. */
export function parentOf(thread) {
  const lineage=thread.lineage;
  if(!lineage||thread.delegatedFrom!=null) return undefined;
  if(lineage.relationshipToParent!=='subagent') return null;
  return isThreadId(lineage.parentThreadId)?lineage.parentThreadId:undefined;
}

/** Did an agent start this thread as one of its own, and not as a helper or for the person? A helper is never one: T3 starts the thread above
 *  it when its turn ends, and that one can be the person's. `undefined`: T3 did not say. */
export function agentThread(thread) {
  const parent=parentOf(thread);
  if(parent===undefined||!['user','agent','system'].includes(thread.createdBy)) return undefined;
  return parent===null&&thread.createdBy==='agent';
}

/** What a message would do in this thread now. `gone`: nobody works there. `held`: someone stopped it, it waits for a
 *  secret from the person, or T3 reports a status Dalan does not know. `open`: a message starts a turn or joins the one that runs; which of the two only T3's record shows afterwards (turnOf). */
export function threadView(projection) {
  const thread=projection?.thread;
  if(!thread) return {state:'gone',reason:'not_found'};
  const account=typeof thread.providerInstanceId==='string'?thread.providerInstanceId:null;
  // `ended`: T3 does not start it any more when one of its helpers ends. It still does that for a settled or stopped thread.
  const model=thread.modelSelection?.model, parent=parentOf(thread), ended=!!(thread.deletedAt||thread.archivedAt);
  const view=(state,reason=null)=>({state,reason,account,parent,agentThread:agentThread(thread),ended,model:typeof model==='string'?model:null});
  if(thread.deletedAt) return view('gone','deleted');
  if(thread.archivedAt) return view('gone','archived');
  if(thread.settledAt) return view('gone','settled');
  // Stop leaves the messages that waited behind the turn in a held queue. A new message would release them all.
  if((projection.runs??[]).some(run=>run.status==='queued'&&run.queueHeld===true)) return view('held','queue_held');
  // A message into a turn that asks the person for a secret closes that card, as if the person had typed instead of answering.
  const running=new Set((projection.runs??[]).filter(run=>run.status==='running').map(run=>run.id));
  if((projection.turnItems??[]).some(item=>item.type==='secret_request'&&item.secretStatus==='pending'&&running.has(item.runId))) return view('held','secret_request');
  // A waiting message that the person removed leaves a cancelled run that never ran. It says nothing about the thread.
  const ran=(projection.runs??[]).filter(run=>!(run.status==='cancelled'&&run.startedAt===null));
  const latest=ran.sort((a,b)=>(b.ordinal??0)-(a.ordinal??0))[0];
  if(!latest||ENDED_RUNS.has(latest.status)) return view('open');
  if(heldRunStatuses.includes(latest.status)) return view('held','stopped');
  if(!runnableRunStatuses.includes(latest.status)) return view('held','unknown_status');
  return view('open');
}

/** What T3's record says a message did: 'started' when a run names it as its first message, 'joined' when it is in a run that another
 *  message started and that ended long enough ago, null when the record does not settle it (yet). */
export function turnOf(projection,messageId,now=Date.now()) {
  const runs=projection?.runs??[];
  if(runs.some(r=>r.userMessageId===messageId)) return 'started';
  const runId=(projection?.messages??[]).find(m=>m.id===messageId)?.runId;
  return runs.some(r=>r.id===runId&&now-Date.parse(r.completedAt)>=JOIN_IS_FINAL_MS)?'joined':null;
}
const holds=(projection,messageId)=>(projection?.messages??[]).some(m=>m.id===messageId)||turnOf(projection,messageId)==='started';

/** Every thread in T3's list, with its account and model. T3 leaves archived threads out of it. */
export async function listThreads() {
  const target=await runtime(t3Home()), command=await cliCommand(target.serverVersion), session=await issueSession(command,target.baseDir);
  try {
    const shell=await authenticatedRequest(target.origin,session.token,'/api/orchestration/shell');
    return (shell?.threads??[]).filter(row=>!row.deletedAt).map(row=>({id:row.id,account:row.providerInstanceId??null,model:row.modelSelection?.model??null,parent:parentOf(row)??null,agentThread:agentThread(row)===true,settled:!!row.settledAt}));
  } finally { await revokeSession(command,target.baseDir,session.sessionId); }
}

/** Runs `work({view,has,turn,send})` with one short session. `send` asks `allowed()` directly before the message leaves and answers what
 *  T3's record says it did (turnOf). `send` throws an error with `notSent` when
 *  nothing left this computer, and with `refusedBefore` when T3 refused this message for good; after any other error the outcome is unknown. */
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
      turn:messageId=>turnOf(projection,messageId),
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
        try { return turnOf(await read(),messageId); } catch { return null; }
      },
    });
  } finally { await revokeSession(command,target.baseDir,session.sessionId); }
}
