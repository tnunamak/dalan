import {createHash} from 'node:crypto';
import {Role,TaskState} from '@a2a-js/sdk';
import {ClientFactory,JsonRpcTransportFactory,RestTransportFactory} from '@a2a-js/sdk/client';
import {continuingEvent} from './continuing-events.mjs';
const digest=x=>createHash('sha256').update(x).digest('hex');
const validId=x=>typeof x==='string'&&/^[-A-Za-z0-9_.:]{1,160}$/.test(x);
const tag='dev.dalan/operation';
const maxText=65536;
const state={
  [TaskState.TASK_STATE_SUBMITTED]:'accepted',[TaskState.TASK_STATE_WORKING]:'working',
  [TaskState.TASK_STATE_INPUT_REQUIRED]:'input_required',[TaskState.TASK_STATE_COMPLETED]:'completed',
  [TaskState.TASK_STATE_FAILED]:'failed',[TaskState.TASK_STATE_REJECTED]:'rejected',
  [TaskState.TASK_STATE_CANCELED]:'canceled',[TaskState.TASK_STATE_AUTH_REQUIRED]:'auth_required',
};
const bounded=(x,max=maxText)=>typeof x==='string'&&Buffer.byteLength(x)<=max&&!x.includes('\0');
const fail=code=>{throw Object.assign(Error(code),{code});};
const textOnly=parts=>Array.isArray(parts)&&parts.length===1&&parts[0]?.content?.$case==='text'
  &&bounded(parts[0].content.value)?parts[0].content.value:null;
export function createApprovedA2aClient(card,{endpoint,authenticatedFetch}){
  const base=new URL(endpoint);
  if(base.protocol!=='https:'||base.username||base.password||base.hash||typeof authenticatedFetch!=='function')fail('unsupported_a2a_authorized_endpoint');
  const interfaces=(card?.supportedInterfaces??[]).filter(i=>i.url===base.href&&['1.0','1.0.0','1.0.1'].includes(i.protocolVersion));
  if(!interfaces.length)fail('unsupported_a2a_negotiation');
  // Do not follow remote card redirections or permit the transport to use
  // arbitrary unapproved destinations. Its caller supplies scoped auth.
  const fetchImpl=(url,options)=>{
    const target=new URL(typeof url==='string'?url:url.url??url.href);
    if(target.origin!==base.origin||target.username||target.password||
       !(target.pathname===base.pathname||target.pathname.startsWith(base.pathname.replace(/\/$/,'')+'/')))fail('a2a_destination_mismatch');
    return authenticatedFetch(url,{...options,redirect:'error'});
  };
  const factory=new ClientFactory({transports:[new JsonRpcTransportFactory({fetchImpl}),new RestTransportFactory({fetchImpl})]});
  return factory.createFromAgentCard({...card,supportedInterfaces:interfaces});
}

const terminalCancel=new Set(['completed','failed','rejected','canceled']);
const outboundBindingKey=(routeId,ctx)=>digest(JSON.stringify([routeId,ctx.request_id,ctx.claim_id,ctx.epoch]));
const schemaHas=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

function cancelView(status,detail) {
  const terminal=terminalCancel.has(status), unknown=status==='cancel_unresolved'||status==='acceptance_unresolved';
  return {state:status,...(detail?.acknowledged===1?{cancel_request_acknowledged:true}:{}),compute_stopped:null,
    compute_stop:{state:terminal?'already_terminal':unknown?'stop_unknown':'stop_requested',
      adapter:'a2a',attempted_at:detail?.attempted_at??null,evidence:terminal?'a2a_task_terminal:'+status:null,
      reason_code:terminal?'adapter_task_terminal':unknown?(detail?.reason_code??'adapter_cancel_unresolved'):null}};
}

export function hasBoundA2aTask(db,routeId,ctx) {
  return schemaHas(db,'outbound_a2a_bindings')&&!!db.prepare('SELECT 1 FROM outbound_a2a_bindings WHERE binding=?').get(outboundBindingKey(routeId,ctx));
}

function savedCancel(db,b) {
  const row=db.prepare('SELECT state FROM outbound_a2a_cancellations WHERE binding=?').get(b);
  if(!row)return null;
  const detail=db.prepare('SELECT * FROM outbound_a2a_cancel_details WHERE binding=?').get(b);
  return cancelView(row.state,detail??{acknowledged:Number(row.state!=='cancel_unresolved')});
}

export function readBoundA2aCancel(db,routeId,ctx) {
  if(!hasBoundA2aTask(db,routeId,ctx)||!schemaHas(db,'outbound_a2a_cancellations')||!schemaHas(db,'outbound_a2a_cancel_details'))return null;
  return savedCancel(db,outboundBindingKey(routeId,ctx));
}

// The owner config supplies the authenticated client, approved destination and
// qualification, never the remote card/message. Existing claim authority is rechecked
// before external effects, after awaits, and by the supplied Store write callbacks.
export function createA2aWorkerAdapter({db,client,route,authorize,finish,question,authorizeAnswer=()=>true,consumeAnswer=()=>{},reconcileOperation,now=Date.now}){
  if(!validId(route?.id)||route?.qualified!==true||typeof authorize!=='function'||typeof finish!=='function'||typeof question!=='function')
    fail('a2a_route_unqualified');
  const atomic=fn=>{
    if(db.isTransaction) return fn();
    db.exec('BEGIN IMMEDIATE');
    try{const out=fn();db.exec('COMMIT');return out;}
    catch(error){db.exec('ROLLBACK');throw error;}
  };
  db.exec(`
    CREATE TABLE IF NOT EXISTS outbound_a2a_operations(
      op_id TEXT PRIMARY KEY,binding TEXT NOT NULL,kind TEXT NOT NULL,scope_key TEXT NOT NULL UNIQUE,intent_hash TEXT NOT NULL,
      status TEXT NOT NULL,task_id TEXT,context_id TEXT,question_id TEXT
    );
    CREATE TABLE IF NOT EXISTS outbound_a2a_bindings(
      binding TEXT PRIMARY KEY, task_id TEXT NOT NULL, context_id TEXT NOT NULL, finish_receipt TEXT
    );
    CREATE TABLE IF NOT EXISTS outbound_a2a_cancellations(
      binding TEXT PRIMARY KEY, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outbound_a2a_cancel_retries(
      binding TEXT PRIMARY KEY, used INTEGER NOT NULL CHECK(used IN (0,1))
    );
    CREATE TRIGGER IF NOT EXISTS outbound_a2a_cancel_resend_used
    AFTER UPDATE OF state ON outbound_a2a_cancellations
    WHEN OLD.state<>'cancel_unresolved' AND NEW.state='cancel_unresolved'
    BEGIN
      INSERT INTO outbound_a2a_cancel_retries(binding,used) VALUES(NEW.binding,1)
        ON CONFLICT(binding) DO UPDATE SET used=1;
    END;
    CREATE TABLE IF NOT EXISTS outbound_a2a_cancel_details(binding TEXT PRIMARY KEY,attempted_at TEXT,acknowledged INTEGER NOT NULL DEFAULT 0,reason_code TEXT);
    CREATE TABLE IF NOT EXISTS outbound_a2a_inputs(
      binding TEXT PRIMARY KEY, question_id TEXT NOT NULL, message_id TEXT NOT NULL
    );`);
  const check=ctx=>{
    if(!validId(ctx?.request_id)||!validId(ctx.claim_id)||!Number.isSafeInteger(ctx.epoch)||ctx.epoch<1||
       !Number.isFinite(ctx.deadline_ms)||ctx.deadline_ms<=now()||ctx.destination_id!==route.id||
       authorize(ctx,route)!==true)fail('a2a_claim_or_destination_unavailable');
    return outboundBindingKey(route.id,ctx);
  };
  const current=b=>db.prepare('SELECT * FROM outbound_a2a_bindings WHERE binding=?').get(b);
  const taskOf=reply=>reply?.task??(reply?.id&&reply?.status?reply:null);
  function taskBinding(b,task){
    if(!validId(task?.id)||!validId(task.contextId)||!state[task.status?.state])fail('a2a_invalid_task_receipt');
    const old=current(b);
    if(old&&(old.task_id!==task.id||old.context_id!==task.contextId))fail('a2a_task_binding_conflict');
    db.prepare('INSERT OR IGNORE INTO outbound_a2a_bindings(binding,task_id,context_id) VALUES(?,?,?)').run(b,task.id,task.contextId);
    return task;
  }
  const noteProviderTimeout=(ctx,detail)=>{
    if(db.prepare('SELECT 1 FROM continuing_events WHERE request_id=? AND claim_id=? AND kind=? AND reason=?').get(ctx.request_id,ctx.claim_id,'provider_timeout',detail))return;
    continuingEvent(db,ctx.request_id,'provider_timeout',new Date(now()).toISOString(),{claim_id:ctx.claim_id,epoch:ctx.epoch},detail);
  };
  const signalFor=ctx=>AbortSignal.timeout(Math.max(1,Math.min(60000,ctx.deadline_ms-now())));
  function message(opId,text,task){
    return {tenant:'',message:{messageId:opId,taskId:task?.task_id??'',contextId:task?.context_id??'',role:Role.ROLE_USER,
      parts:[{content:{$case:'text',value:text}}],metadata:{[tag]:opId},extensions:[],referenceTaskIds:[]},
      configuration:{returnImmediately:true,acceptedOutputModes:['text/plain']}};
  }
  async function send(ctx,kind,commandKey,text,questionId=null){
    const b=check(ctx);
    if(!validId(commandKey)||!bounded(text)||!text.trim())fail('a2a_invalid_operation');
    const task=current(b);
    if(kind==='answer'&&!task)fail('a2a_task_not_bound');
    const intent=digest(JSON.stringify([kind,text,kind==='answer'?task.task_id:null]));
    const op='dln_'+digest(JSON.stringify([b,kind,commandKey])).slice(0,48);
    // Changing an operation key or reclaiming the local job cannot start a
    // second remote offer after an unresolved/accepted first attempt.
    const scopeKey=digest(JSON.stringify([route.id,ctx.request_id,kind,questionId]));
    const insert=db.prepare("INSERT OR IGNORE INTO outbound_a2a_operations(op_id,binding,kind,scope_key,intent_hash,status,question_id) VALUES(?,?,?,?,?,'uncertain',?)").run(op,b,kind,scopeKey,intent,questionId);
    const old=db.prepare('SELECT * FROM outbound_a2a_operations WHERE op_id=?').get(op);
    if(!old||old.intent_hash!==intent)fail('a2a_operation_conflict');
    if(!insert.changes){
      if(old.status==='bound'){if(old.question_id)await consumeAnswer(ctx,old.question_id);return {state:'accepted',operation_id:op,task_id:old.task_id,context_id:old.context_id,replayed:true};}
      return {state:'acceptance_unresolved',operation_id:op};
    }
    let reply;
    try{reply=await client.sendMessage(message(op,text,kind==='answer'?task:null),{signal:signalFor(ctx)});}
    catch(error){
      // The remote provider did not answer in time: its own fact, apart from the unresolved acceptance it leaves behind.
      if(error?.name==='TimeoutError'){try{noteProviderTimeout(ctx,'send:'+kind);}catch{/* observation only */}}
      return {state:'acceptance_unresolved',operation_id:op};
    }
    check(ctx);
    const parsed=taskBinding(b,taskOf(reply));
    db.prepare("UPDATE outbound_a2a_operations SET status='bound',task_id=?,context_id=? WHERE op_id=?").run(parsed.id,parsed.contextId,op);
    if(questionId)await consumeAnswer(ctx,questionId);
    return {state:'accepted',operation_id:op,task_id:parsed.id,context_id:parsed.contextId,replayed:false};
  }
  async function recover(ctx,op){
    const b=check(ctx),old=db.prepare('SELECT * FROM outbound_a2a_operations WHERE op_id=? AND binding=?').get(op,b);
    if(!old)fail('a2a_unknown_operation');
    if(old.status==='bound'){if(old.question_id)await consumeAnswer(ctx,old.question_id);return {state:'accepted',operation_id:op,task_id:old.task_id,context_id:old.context_id,replayed:true};}
    // Generic A2A does not require remote message deduplication or get-by-message.
    // Unknown therefore stays unknown without a qualified independent reconciler.
    if(route.reconcileQualified!==true||typeof reconcileOperation!=='function')return {state:'acceptance_unresolved',operation_id:op};
    const recovered=await reconcileOperation({operation_id:op,destination_id:route.id,signal:signalFor(ctx)});
    check(ctx);
    if(recovered?.operation_id!==op||!recovered.task)return {state:'acceptance_unresolved',operation_id:op};
    const task=taskBinding(b,recovered.task);
    db.prepare("UPDATE outbound_a2a_operations SET status='bound',task_id=?,context_id=? WHERE op_id=?").run(task.id,task.contextId,op);
    if(old.question_id)await consumeAnswer(ctx,old.question_id);
    return {state:'accepted',operation_id:op,task_id:task.id,context_id:task.contextId,replayed:true};
  }
  // Preserve the first acknowledged non-terminal observation; only an
  // exact terminal receipt may advance it. It still does not prove compute stopped.
  function advanceCancel(b,status) {
    if(terminalCancel.has(status))db.prepare("UPDATE outbound_a2a_cancellations SET state=? WHERE binding=? AND state NOT IN ('completed','failed','rejected','canceled')").run(status,b);
    else db.prepare("UPDATE outbound_a2a_cancellations SET state=? WHERE binding=? AND state='cancel_unresolved'").run(status,b);
  }
  async function cancellationIO(ctx,call) {
    const controller=new AbortController();
    const timeout=Math.max(1,Math.min(5000,ctx.deadline_ms-now()));
    let timer;
    try {
      return await Promise.race([new Promise((_,reject)=>{timer=setTimeout(()=>{
        const error=Object.assign(Error('adapter cancel timed out'),{name:'TimeoutError'});
        controller.abort(error);reject(error);
      },timeout)}),new Promise(resolve=>resolve(call(controller.signal)))]);
    } finally {clearTimeout(timer);}
  }
  // One cancelTask dispatch. The caller has already fenced the binding at 'cancel_unresolved', so an
  // uncertain send is never repeated.
  async function dispatchCancel(ctx,b,bound) {
    db.prepare('INSERT INTO outbound_a2a_cancel_details(binding,attempted_at) VALUES(?,?) ON CONFLICT(binding) DO UPDATE SET attempted_at=COALESCE(outbound_a2a_cancel_details.attempted_at,excluded.attempted_at)').run(b,new Date(now()).toISOString());
    try {
      const task=await cancellationIO(ctx,signal=>client.cancelTask({tenant:'',id:bound.task_id},{signal}));
      check(ctx);taskBinding(b,task);
      db.prepare('UPDATE outbound_a2a_cancel_details SET acknowledged=1,reason_code=NULL WHERE binding=?').run(b);
      advanceCancel(b,state[task.status.state]);
    } catch(error) {
      if(error?.code?.startsWith('a2a_'))throw error;
      const reason=error?.name==='TimeoutError'?'adapter_cancel_timeout':'adapter_cancel_unresolved';
      db.prepare('UPDATE outbound_a2a_cancel_details SET reason_code=? WHERE binding=?').run(reason,b);
    }
    return savedCancel(db,b);
  }
  async function observeCancel(ctx,b,bound) {
    const before=savedCancel(db,b);
    if(terminalCancel.has(before.state))return before;
    db.prepare('INSERT OR IGNORE INTO outbound_a2a_cancel_details(binding,acknowledged) VALUES(?,?)').run(b,Number(before.cancel_request_acknowledged===true));
    let status=null;
    try {
      const task=await cancellationIO(ctx,signal=>client.getTask({tenant:'',id:bound.task_id,historyLength:0},{signal}));
      check(ctx);taskBinding(b,task);
      status=state[task.status.state];
      if(terminalCancel.has(status)||before.cancel_request_acknowledged===true)advanceCancel(b,status);
    } catch(error) {
      if(error?.code?.startsWith('a2a_'))throw error;
    }
    // An acknowledged cancel whose task is still observed running may be sent once more. Older rows have no
    // resend history and get none. Only the winner of this state change may dispatch; the same SQLite change
    // writes the resend marker, so a restart after it keeps the fence.
    if(status!==null&&!terminalCancel.has(status)&&before.cancel_request_acknowledged===true&&before.state!=='cancel_unresolved') {
      const won=db.prepare(`UPDATE outbound_a2a_cancellations SET state='cancel_unresolved' WHERE binding=? AND state=?
        AND COALESCE((SELECT r.used FROM outbound_a2a_cancel_retries r WHERE r.binding=outbound_a2a_cancellations.binding),1)=0`).run(b,before.state).changes;
      if(won)return dispatchCancel(ctx,b,bound);
    }
    return savedCancel(db,b);
  }
  async function inspect(ctx){
    const b=check(ctx),bound=current(b);
    if(!bound)return {state:'acceptance_unresolved'};
    // A cancellation intent forfeits a later remote result through this
    // binding. Inspect may record its exact terminal status but does not finish
    // the assignment after the owner has withdrawn that result's authority.
    if(savedCancel(db,b))return observeCancel(ctx,b,bound);
    if(bound.finish_receipt)return {state:'completed',receipt_id:bound.finish_receipt,replayed:true};
    const task=await client.getTask({tenant:'',id:bound.task_id,historyLength:0},{signal:signalFor(ctx)});
    check(ctx);taskBinding(b,task);
    const status=state[task.status.state];
    if(status==='input_required'){
      const q=task.status.message?.messageId, text=textOnly(task.status.message?.parts);
      if(!validId(q)||!text)fail('a2a_unsupported_input_request');
      const id='a2a_'+digest(JSON.stringify([b,q])).slice(0,40);
      await question(ctx,id,text);
      check(ctx);
      db.prepare('INSERT OR REPLACE INTO outbound_a2a_inputs VALUES(?,?,?)').run(b,id,q);
      return {state:status,question_id:id};
    }
    if(status==='completed'){
      const text=Array.isArray(task.artifacts)&&task.artifacts.length===1?textOnly(task.artifacts[0].parts):null;
      if(text===null)fail('a2a_unsupported_result');
      const received=await finish(ctx,text);
      if(!validId(received?.receipt_id)||received.result_authority!==true)fail('a2a_original_finish_not_authoritative');
      // The finish callback is the atomic fenced Store write. A newer claim
      // cannot overwrite its original receipt, even if this cache write is lost.
      db.prepare('UPDATE outbound_a2a_bindings SET finish_receipt=COALESCE(finish_receipt,?) WHERE binding=?').run(received.receipt_id,b);
      return {state:status,receipt_id:received.receipt_id,replayed:false};
    }
    return {state:status,compute_stopped:null};
  }
  return {
    offer:(ctx,key,brief)=>send(ctx,'offer',key,brief),
    async answer(ctx,key,questionId,text){
      const b=check(ctx), input=db.prepare('SELECT question_id FROM outbound_a2a_inputs WHERE binding=?').get(b);
      if(input?.question_id!==questionId||authorizeAnswer(ctx,questionId,text)!==true)fail('a2a_question_binding_mismatch');
      return send(ctx,'answer',key,text,questionId);
    },
    recover,inspect,
    async cancel(ctx,{inspectReplay=true}={}){
      const b=check(ctx), bound=current(b);
      if(!bound)return cancelView('acceptance_unresolved',null);
      // The companion table keeps the original positional insert compatible with a rollback binary.
      const start=atomic(()=>{
        const changed=db.prepare("INSERT OR IGNORE INTO outbound_a2a_cancellations(binding,state) VALUES(?,'cancel_unresolved')").run(b).changes;
        if(changed)db.prepare('INSERT INTO outbound_a2a_cancel_retries(binding,used) VALUES(?,0)').run(b);
        return changed;
      });
      if(!start)return inspectReplay?observeCancel(ctx,b,bound):savedCancel(db,b);
      return dispatchCancel(ctx,b,bound);
    }
  };
}

// Existing worker kinds are left untouched. Call only for an explicitly
// qualified owner-configured outbound adapter using its already admitted grant.
export function bindStoreA2aWorker({store,client,route,authorizeDestination,reconcileOperation,now}){
  const worker=route?.worker;
  if(!validId(worker)||typeof authorizeDestination!=='function')fail('a2a_route_unqualified');
  // The remote task continues after an answer, so this worker's questions stay in its claim (no park).
  store.inClaimQuestionWorkers?.add(worker);
  return createA2aWorkerAdapter({db:store.db,client,route,reconcileOperation,now,
    authorize(ctx){
      if(ctx.worker!==worker||authorizeDestination(ctx,route)!==true)return false;
      try{
        const lease=store.assertClaim(ctx.request_id,ctx.claim_id,ctx.subject,worker);
        store.assertWorkerConnection(ctx.request_id,ctx.claim_id,ctx.subject,worker,ctx.connection_id??null);
        return lease.epoch===ctx.epoch;
      }catch{return false;}
    },
    authorizeAnswer(ctx,id,text){
      const q=store.questions(ctx.request_id).find(item=>item.question_id===id&&item.epoch===ctx.epoch&&item.claim_id===ctx.claim_id);
      return !!q?.answered_at&&q.answer===text&&(q.purpose??'clarification')==='clarification';
    },
    consumeAnswer:(ctx,id)=>store.consumeAnswer(ctx.request_id,ctx.claim_id,id,ctx.subject,worker,null,ctx.connection_id??null),
    question:(ctx,id,text)=>store.askQuestion(ctx.request_id,ctx.claim_id,id,text,ctx.subject,worker,null,ctx.connection_id??null),
    finish:(ctx,text)=>store.finish(ctx.request_id,ctx.claim_id,'completed','Completed authorized remote work',text,
      ctx.subject,null,worker,null,null,ctx.connection_id??null),
  });
}
