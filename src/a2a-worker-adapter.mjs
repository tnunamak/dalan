import {createHash} from 'node:crypto';
import {Role,TaskState} from '@a2a-js/sdk';
import {ClientFactory,JsonRpcTransportFactory,RestTransportFactory} from '@a2a-js/sdk/client';
import {continuingEvent} from './continuing-events.mjs';
const digest=x=>createHash('sha256').update(x).digest('hex');
const validId=x=>typeof x==='string'&&/^[-A-Za-z0-9_.:]{1,160}$/.test(x);
const tag='dev.dalan/operation';
const maxText=65536;
// bindStoreA2aWorker returns this for a question of another grant: no Store
// call ran, so nothing was consumed and the consumed ledger stays unmarked.
const consumeSkipped=Symbol('a2a_consume_skipped');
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

// The owner config supplies the authenticated client, approved destination and
// qualification, never the remote card/message. Existing claim authority is rechecked
// before external effects, after awaits, and by the supplied Store write callbacks.
export function createA2aWorkerAdapter({db,client,route,authorize,finish,question,authorizeAnswer=()=>true,consumeAnswer=()=>{},reconcileOperation,now=Date.now}){
  if(!validId(route?.id)||route?.qualified!==true||typeof authorize!=='function'||typeof finish!=='function'||typeof question!=='function')
    fail('a2a_route_unqualified');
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
    CREATE TABLE IF NOT EXISTS outbound_a2a_inputs(
      binding TEXT PRIMARY KEY, question_id TEXT NOT NULL, message_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outbound_a2a_consumed(
      scope_key TEXT PRIMARY KEY
    );`);
  // An answer records the remote message it answers; rows written before this column existed keep NULL.
  if(!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get('outbound_a2a_operations','message_id')){
    // Two adapters starting on one database may both find the column missing;
    // the later ALTER then meets the column the earlier one added.
    try{db.exec('ALTER TABLE outbound_a2a_operations ADD COLUMN message_id TEXT');}
    catch(error){if(!/duplicate column/i.test(String(error?.message)))throw error;}
  }
  // Such an answer learns the remote message it answered from its question's
  // inputs link while that link still exists: a later question replaces the
  // link (INSERT OR REPLACE in inspect) and the fact would be lost for good.
  // One guarded statement, so repeating it, or a second adapter running it at
  // the same time, changes nothing more.
  db.prepare(`UPDATE outbound_a2a_operations SET message_id=(SELECT i.message_id FROM outbound_a2a_inputs i
      JOIN outbound_a2a_bindings x ON x.binding=i.binding JOIN outbound_a2a_bindings y ON y.binding=outbound_a2a_operations.binding
      WHERE i.question_id=outbound_a2a_operations.question_id AND x.task_id=y.task_id AND x.context_id=y.context_id ORDER BY i.rowid DESC LIMIT 1)
    WHERE kind='answer' AND message_id IS NULL AND EXISTS(SELECT 1 FROM outbound_a2a_inputs i WHERE i.question_id=outbound_a2a_operations.question_id)`).run();
  const check=ctx=>{
    if(!validId(ctx?.request_id)||!validId(ctx.claim_id)||!Number.isSafeInteger(ctx.epoch)||ctx.epoch<1||
       !Number.isFinite(ctx.deadline_ms)||ctx.deadline_ms<=now()||ctx.destination_id!==route.id||
       authorize(ctx,route)!==true)fail('a2a_claim_or_destination_unavailable');
    return digest(JSON.stringify([route.id,ctx.request_id,ctx.claim_id,ctx.epoch]));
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
  const scopeKeyFor=(ctx,kind,questionId)=>digest(JSON.stringify([route.id,ctx.request_id,kind,questionId]));
  // One answer per remote input request: an answer is scoped by the remote
  // task and message it answers, so every binding of that remote task meets
  // the same record, whatever questions were asked after it.
  const answerScopeFor=(ctx,t,messageId)=>digest(JSON.stringify([route.id,ctx.request_id,'answer',t.task_id,t.context_id,messageId]));
  // An answer that learned its message keeps its old question scope until a
  // call of its own request moves it to the scope of that remote message (the
  // request id is known only per call). The move is guarded on the old scope
  // and on the new scope being free, so repeating it, or two adapters doing it
  // at once, changes nothing more.
  const moveLegacyAnswers=(ctx,t)=>{
    for(const o of db.prepare("SELECT o.op_id,o.scope_key,o.question_id,o.message_id FROM outbound_a2a_operations o JOIN outbound_a2a_bindings x ON x.binding=o.binding WHERE o.kind='answer' AND o.message_id IS NOT NULL AND x.task_id=? AND x.context_id=?").all(t.task_id,t.context_id)){
      if(o.scope_key!==scopeKeyFor(ctx,'answer',o.question_id))continue;
      const next=answerScopeFor(ctx,t,o.message_id);
      db.prepare('UPDATE outbound_a2a_operations SET scope_key=? WHERE op_id=? AND scope_key=? AND NOT EXISTS(SELECT 1 FROM outbound_a2a_operations WHERE scope_key=?)').run(next,o.op_id,o.scope_key,next);
    }
  };
  const priorOffer=ctx=>db.prepare('SELECT * FROM outbound_a2a_operations WHERE scope_key=?').get(scopeKeyFor(ctx,'offer',null));
  // Recover after reclaim: check(ctx) has already proved a valid current claim
  // on this route and request with the destination still approved, so the
  // job's original bound remote task (found by route+request scope, never by
  // a stale claim) becomes this claim's binding for inspect/answer/cancel.
  // This reconciles the original attempt; it never sends a second offer.
  // A binding that already exists must name the same remote task as the
  // original offer, and a finish sealed under any binding of that remote
  // task is this claim's finish too: one finish per remote task.
  const finishedFor=t=>db.prepare('SELECT finish_receipt FROM outbound_a2a_bindings WHERE task_id=? AND context_id=? AND finish_receipt IS NOT NULL ORDER BY rowid LIMIT 1')
    .get(t.task_id,t.context_id)?.finish_receipt??null;
  const adoptPrior=(ctx,b)=>{
    let bound=current(b);
    const prior=priorOffer(ctx);
    const original=prior?.status==='bound'&&validId(prior.task_id)&&validId(prior.context_id)?prior:null;
    if(!bound&&original){
      db.prepare('INSERT OR IGNORE INTO outbound_a2a_bindings(binding,task_id,context_id) VALUES(?,?,?)').run(b,original.task_id,original.context_id);
      bound=current(b);
    }
    if(bound&&original&&(bound.task_id!==original.task_id||bound.context_id!==original.context_id))fail('a2a_task_binding_conflict');
    if(bound&&!bound.finish_receipt){
      const sealed=finishedFor(bound);
      if(sealed){
        db.prepare('UPDATE outbound_a2a_bindings SET finish_receipt=COALESCE(finish_receipt,?) WHERE binding=?').run(sealed,b);
        bound=current(b);
      }
    }
    return bound;
  };
  // The owner answer is consumed once per question across every binding of
  // this route and request. Exactly once rests on the Store, not on this
  // ledger: Store.consumeAnswer is idempotent for one question (an ordinary
  // job returns duplicate, a protocol job throws answer_already_consumed, which
  // counts as done here). So the ledger is written only after the call
  // returns. A crash between the call and the mark repeats a call the Store
  // already absorbed, where marking first would lose the consume for good.
  // Replays in this process share the one call in flight.
  const consuming=new Map(),finishing=new Map(),cancelling=new Set();
  const consumeOnce=(ctx,questionId)=>{
    const key=scopeKeyFor(ctx,'consume',questionId);
    if(db.prepare('SELECT 1 FROM outbound_a2a_consumed WHERE scope_key=?').get(key))return;
    if(!consuming.has(key))consuming.set(key,(async()=>{
      let result;
      try{result=await consumeAnswer(ctx,questionId);}
      catch(error){if(error?.code!=='answer_already_consumed')throw error;}
      // A skipped question of another grant was not consumed, so it is not marked.
      if(result!==consumeSkipped)db.prepare('INSERT OR IGNORE INTO outbound_a2a_consumed(scope_key) VALUES(?)').run(key);
    })().finally(()=>consuming.delete(key)));
    return consuming.get(key);
  };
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
  async function send(ctx,kind,commandKey,text,questionId=null,messageId=null){
    const b=check(ctx);
    if(!validId(commandKey)||!bounded(text)||!text.trim())fail('a2a_invalid_operation');
    const task=adoptPrior(ctx,b);
    if(kind==='answer'&&!task)fail('a2a_task_not_bound');
    const intent=digest(JSON.stringify([kind,text,kind==='answer'?task.task_id:null]));
    const op='dln_'+digest(JSON.stringify([b,kind,commandKey])).slice(0,48);
    // Changing an operation key or reclaiming the local job cannot start a
    // second remote offer after an unresolved/accepted first attempt.
    // An answer is scoped by the remote message it answers, unless an answer
    // to this question was recorded before answers carried their message.
    if(kind==='answer')moveLegacyAnswers(ctx,task);
    const legacy=scopeKeyFor(ctx,kind,questionId);
    const scopeKey=kind==='answer'&&validId(messageId)&&!db.prepare('SELECT 1 FROM outbound_a2a_operations WHERE scope_key=?').get(legacy)
      ?answerScopeFor(ctx,task,messageId):legacy;
    const insert=db.prepare("INSERT OR IGNORE INTO outbound_a2a_operations(op_id,binding,kind,scope_key,intent_hash,status,question_id,message_id) VALUES(?,?,?,?,?,'uncertain',?,?)").run(op,b,kind,scopeKey,intent,questionId,kind==='answer'?messageId:null);
    const old=db.prepare('SELECT * FROM outbound_a2a_operations WHERE op_id=?').get(op);
    if(!old){
      // A reclaimed claim computes a new op id, but the scope gate found the
      // original operation: adopt it if bound, else stay unresolved on the
      // original operation id. Never send a second offer.
      const prior=db.prepare('SELECT * FROM outbound_a2a_operations WHERE scope_key=?').get(scopeKey);
      if(prior&&(prior.binding===b||prior.intent_hash!==intent))fail('a2a_operation_conflict');
      if(prior?.status==='bound'){adoptPrior(ctx,b);if(prior.question_id)await consumeOnce(ctx,prior.question_id);return {state:'accepted',operation_id:prior.op_id,task_id:prior.task_id,context_id:prior.context_id,replayed:true};}
      if(prior)return {state:'acceptance_unresolved',operation_id:prior.op_id};
      fail('a2a_operation_conflict');
    }
    if(old.intent_hash!==intent)fail('a2a_operation_conflict');
    if(!insert.changes){
      if(old.status==='bound'){if(old.question_id)await consumeOnce(ctx,old.question_id);return {state:'accepted',operation_id:op,task_id:old.task_id,context_id:old.context_id,replayed:true};}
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
    if(questionId)await consumeOnce(ctx,questionId);
    return {state:'accepted',operation_id:op,task_id:parsed.id,context_id:parsed.contextId,replayed:false};
  }
  async function recover(ctx,op){
    const b=check(ctx),old=db.prepare('SELECT * FROM outbound_a2a_operations WHERE op_id=?').get(op);
    // The operation must belong to this route and request; a valid current
    // claim (check above) may then recover it after a reclaim.
    const answered=old?.kind==='answer'&&validId(old.message_id)?current(old.binding):null;
    if(!old||(old.scope_key!==scopeKeyFor(ctx,old.kind,old.question_id)&&
       !(answered&&old.scope_key===answerScopeFor(ctx,answered,old.message_id))))fail('a2a_unknown_operation');
    if(old.status==='bound'){adoptPrior(ctx,b);if(old.question_id)await consumeOnce(ctx,old.question_id);return {state:'accepted',operation_id:op,task_id:old.task_id,context_id:old.context_id,replayed:true};}
    // Generic A2A does not require remote message deduplication or get-by-message.
    // Unknown therefore stays unknown without a qualified independent reconciler.
    if(route.reconcileQualified!==true||typeof reconcileOperation!=='function')return {state:'acceptance_unresolved',operation_id:op};
    const recovered=await reconcileOperation({operation_id:op,destination_id:route.id,signal:signalFor(ctx)});
    check(ctx);
    if(recovered?.operation_id!==op||!recovered.task)return {state:'acceptance_unresolved',operation_id:op};
    const found=recovered.task;
    if(!validId(found?.id)||!validId(found.contextId)||!state[found.status?.state])fail('a2a_invalid_task_receipt');
    // Another recovery may have bound this operation while ours waited:
    // the first binding stands and a different remote task is a conflict.
    const latest=db.prepare('SELECT * FROM outbound_a2a_operations WHERE op_id=?').get(op);
    if(latest.status!=='uncertain'){
      if(latest.status!=='bound'||latest.task_id!==found.id||latest.context_id!==found.contextId)fail('a2a_operation_conflict');
      adoptPrior(ctx,b);
      if(latest.question_id)await consumeOnce(ctx,latest.question_id);
      return {state:'accepted',operation_id:op,task_id:latest.task_id,context_id:latest.context_id,replayed:true};
    }
    adoptPrior(ctx,b);
    const task=taskBinding(b,found);
    if(!db.prepare("UPDATE outbound_a2a_operations SET status='bound',binding=?,task_id=?,context_id=? WHERE op_id=? AND status='uncertain'").run(b,task.id,task.contextId,op).changes)
      fail('a2a_operation_conflict');
    if(old.question_id)await consumeOnce(ctx,old.question_id);
    return {state:'accepted',operation_id:op,task_id:task.id,context_id:task.contextId,replayed:true};
  }
  async function inspect(ctx){
    const b=check(ctx),bound=adoptPrior(ctx,b);
    if(!bound)return {state:'acceptance_unresolved'};
    if(bound.finish_receipt)return {state:'completed',receipt_id:bound.finish_receipt,replayed:true};
    const task=await client.getTask({tenant:'',id:bound.task_id,historyLength:0},{signal:signalFor(ctx)});
    check(ctx);taskBinding(b,task);
    const status=state[task.status.state];
    if(status==='input_required'){
      const q=task.status.message?.messageId, text=textOnly(task.status.message?.parts);
      if(!validId(q)||!text)fail('a2a_unsupported_input_request');
      // One answer per remote input request. Once an answer to this remote
      // message went out under any binding of the task (bound or still
      // unresolved), a reclaim presents that original question again and the
      // owner is not asked again, so a second answer can only replay. A
      // question not yet answered is asked under the current grant with an id
      // of that grant: the Store ties a question to one grant and refuses an
      // answer to an earlier grant's question.
      // The answer's own record names the remote message, so it is found under
      // any binding however many later questions replaced the inputs row; an
      // answer recorded before answers carried their message is found as before.
      moveLegacyAnswers(ctx,bound);
      const sent=db.prepare("SELECT question_id FROM outbound_a2a_operations WHERE kind='answer' AND scope_key=?").get(answerScopeFor(ctx,bound,q))
        ??db.prepare("SELECT o.question_id FROM outbound_a2a_operations o JOIN outbound_a2a_inputs i ON i.question_id=o.question_id JOIN outbound_a2a_bindings x ON x.binding=i.binding WHERE o.kind='answer' AND x.task_id=? AND x.context_id=? AND i.message_id=? ORDER BY o.rowid LIMIT 1")
        .get(bound.task_id,bound.context_id,q);
      // An answer recorded before answers carried their message, whose message
      // could not be learned at start-up, may have answered this very message:
      // asking again could send a second answer, so the job stays unresolved.
      if(!sent&&db.prepare("SELECT o.question_id,o.scope_key FROM outbound_a2a_operations o JOIN outbound_a2a_bindings x ON x.binding=o.binding WHERE o.kind='answer' AND o.message_id IS NULL AND x.task_id=? AND x.context_id=?")
        .all(bound.task_id,bound.context_id).some(o=>o.scope_key===scopeKeyFor(ctx,'answer',o.question_id)))return {state:'acceptance_unresolved',reason:'a2a_legacy_answer_message_unknown'};
      const id=sent?.question_id??'a2a_'+digest(JSON.stringify([b,q])).slice(0,40);
      if(!sent){
        await question(ctx,id,text);
        check(ctx);
      }
      db.prepare('INSERT OR REPLACE INTO outbound_a2a_inputs VALUES(?,?,?)').run(b,id,q);
      return {state:status,question_id:id};
    }
    if(status==='completed'){
      const text=Array.isArray(task.artifacts)&&task.artifacts.length===1?textOnly(task.artifacts[0].parts):null;
      if(text===null)fail('a2a_unsupported_result');
      // Another binding of this remote task may have sealed the finish while
      // this inspect waited: return that receipt, never a second finish.
      const sealed=finishedFor(bound);
      if(sealed){
        db.prepare('UPDATE outbound_a2a_bindings SET finish_receipt=COALESCE(finish_receipt,?) WHERE binding=?').run(sealed,b);
        return {state:status,receipt_id:sealed,replayed:true};
      }
      // One finish per remote task: concurrent inspects in this process share
      // the finish in flight. After a crash before the cache write below, the
      // next inspect calls finish again and the Store returns the original
      // receipt for the same claim (pinned by a test), so no second report.
      const key=JSON.stringify([bound.task_id,bound.context_id]),leader=!finishing.has(key);
      if(leader)finishing.set(key,(async()=>{
        const received=await finish(ctx,text);
        if(!validId(received?.receipt_id)||received.result_authority!==true)fail('a2a_original_finish_not_authoritative');
        return received.receipt_id;
      })().finally(()=>finishing.delete(key)));
      const receipt=await finishing.get(key);
      // The finish callback is the atomic fenced Store write. A newer claim
      // cannot overwrite its original receipt, even if this cache write is lost.
      // The finish ends the claim, so check(ctx) is not repeated after it.
      db.prepare('UPDATE outbound_a2a_bindings SET finish_receipt=COALESCE(finish_receipt,?) WHERE binding=?').run(receipt,b);
      return {state:status,receipt_id:receipt,replayed:!leader};
    }
    return {state:status,compute_stopped:null};
  }
  return {
    offer:(ctx,key,brief)=>send(ctx,'offer',key,brief),
    async answer(ctx,key,questionId,text){
      // The question open on the remote task is the latest one recorded under
      // any binding of that task, so a question asked under an earlier claim
      // stays answerable after further reclaims.
      const b=check(ctx),bound=adoptPrior(ctx,b);
      const input=bound&&db.prepare('SELECT i.question_id,i.message_id FROM outbound_a2a_inputs i JOIN outbound_a2a_bindings x ON x.binding=i.binding WHERE x.task_id=? AND x.context_id=? ORDER BY i.rowid DESC LIMIT 1')
        .get(bound.task_id,bound.context_id);
      // An answer that already went out for this question is only replayed by send(), so it needs no new owner answer.
      const sent=input?.question_id===questionId&&db.prepare("SELECT 1 FROM outbound_a2a_operations WHERE kind='answer' AND question_id=? AND scope_key IN (?,?)")
        .get(questionId,scopeKeyFor(ctx,'answer',questionId),answerScopeFor(ctx,bound,input.message_id));
      if(input?.question_id!==questionId||(!sent&&authorizeAnswer(ctx,questionId,text)!==true))fail('a2a_question_binding_mismatch');
      return send(ctx,'answer',key,text,questionId,input.message_id);
    },
    recover,inspect,
    async cancel(ctx){
      const b=check(ctx), bound=adoptPrior(ctx,b);
      if(!bound)return {state:'acceptance_unresolved',compute_stopped:null};
      // One CancelTask per remote task across every binding: a reclaimed
      // claim reports the cancellation already started instead of resending.
      // A settled cancellation under any binding wins over unresolved ones.
      const seen=db.prepare("SELECT c.state FROM outbound_a2a_cancellations c JOIN outbound_a2a_bindings x ON x.binding=c.binding WHERE x.task_id=? AND x.context_id=? ORDER BY c.state<>'cancel_unresolved' DESC,c.binding=? DESC LIMIT 1")
        .get(bound.task_id,bound.context_id,b);
      if(seen&&seen.state!=='cancel_unresolved')return {state:seen.state,cancel_request_acknowledged:true,compute_stopped:null};
      // A cancel already in flight in this process for this remote task is not sent twice.
      const key=JSON.stringify([bound.task_id,bound.context_id]);
      if(cancelling.has(key))return {state:'cancel_unresolved',compute_stopped:null};
      cancelling.add(key);
      try{
        if(seen){
          // The earlier CancelTask may never have reached the remote. Look
          // first: a remote task that already stopped is recorded as it is and
          // gets no second CancelTask; otherwise CancelTask is sent again.
          const remote=await client.getTask({tenant:'',id:bound.task_id,historyLength:0},{signal:signalFor(ctx)});
          check(ctx);taskBinding(b,remote);
          const observed=state[remote.status.state];
          if(['canceled','completed','failed','rejected'].includes(observed)){
            db.prepare('INSERT OR REPLACE INTO outbound_a2a_cancellations VALUES(?,?)').run(b,observed);
            return {state:observed,compute_stopped:null};
          }
        }
        db.prepare("INSERT OR IGNORE INTO outbound_a2a_cancellations VALUES(?,'cancel_unresolved')").run(b);
        const task=await client.cancelTask({tenant:'',id:bound.task_id},{signal:signalFor(ctx)});
        check(ctx);taskBinding(b,task);
        const status=state[task.status.state];
        // An acknowledgement can precede the remote actually settling. Keep
        // nonterminal replies eligible for a read-before-retry on the next call.
        const cancellation=['canceled','completed','failed','rejected'].includes(status)?status:'cancel_unresolved';
        db.prepare('UPDATE outbound_a2a_cancellations SET state=? WHERE binding=?').run(cancellation,b);
        return {state:status,cancel_request_acknowledged:true,compute_stopped:null};
      }
      catch(error){if(error?.code?.startsWith('a2a_'))throw error;return {state:'cancel_unresolved',compute_stopped:null};}
      finally{cancelling.delete(key);}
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
    // A newer grant cannot consume an earlier grant's question (the Store
    // refuses it as stale), and that question does not hold this grant's finish.
    consumeAnswer(ctx,id){
      const q=store.questions(ctx.request_id).find(item=>item.question_id===id);
      if(q&&(q.claim_id!==ctx.claim_id||q.epoch!==ctx.epoch))return consumeSkipped;
      return store.consumeAnswer(ctx.request_id,ctx.claim_id,id,ctx.subject,worker,null,ctx.connection_id??null);
    },
    question:(ctx,id,text)=>store.askQuestion(ctx.request_id,ctx.claim_id,id,text,ctx.subject,worker,null,ctx.connection_id??null),
    finish:(ctx,text)=>store.finish(ctx.request_id,ctx.claim_id,'completed','Completed authorized remote work',text,
      ctx.subject,null,worker,null,null,ctx.connection_id??null),
  });
}
