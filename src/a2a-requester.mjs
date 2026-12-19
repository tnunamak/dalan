import {createHash,createHmac} from 'node:crypto';
import {transient} from './admin-http-client.mjs';
import {TaskState} from '@a2a-js/sdk';
import {A2AError,TaskNotFoundError,TaskNotCancelableError,UnsupportedOperationError,RequestMalformedError} from '@a2a-js/sdk/errors';
import {JsonRpcTransportHandler,ServerCallContext} from '@a2a-js/sdk/server';
import {LegacyJsonRpcTransportHandler} from '@a2a-js/sdk/compat/v0_3/server';
const hash=text=>createHash('sha256').update(text).digest('hex');
const allowedId=/^[A-Za-z0-9_.:-]{1,128}$/;
const invalid=()=>new RequestMalformedError('A single bounded text message and stable message ID are required.');
const unsupported=()=>new UnsupportedOperationError('Only text submission, task status, and cancellation are supported.');

// Operator-selected startup approval for the optional requester-only route.
const APPROVAL_MAX_MS=24*60*60*1000;
const exact = (x,max=256) => typeof x==='string'&&x.length>0&&x.length<=max&&
  x.trim()===x&&!/[\x00-\x1f\x7f]/.test(x);
export function assertA2aRequesterConfig({builtin,worker,connection,target,workers,origin,installedOrigin,
  issuer,subject,clientId,expiresAt,expectedSubject,now=Date.now(),allowExpired=false}) {
  const refuse=()=>{throw Error('A2A requester requires separate exact HTTPS origin, principal, connection and unexpired approval, and a different configured worker');};
  let serving,authority;
  try { serving=new URL(origin);authority=new URL(issuer); } catch { refuse(); }
  const deadline=typeof expiresAt==='string'?Date.parse(expiresAt):NaN;
  if(!builtin||!exact(worker)||!exact(connection)||!exact(target)||worker===target||
    !workers?.workers?.has(worker)||!workers.workers.has(target)||!exact(subject)||!exact(clientId)||
    expectedSubject!==undefined&&subject!==expectedSubject||
    serving.protocol!=='https:'||origin!==serving.origin||origin!==installedOrigin||
    authority.origin!==origin||authority.username||authority.password||authority.search||authority.hash||
    !Number.isFinite(now)||!Number.isFinite(deadline)||deadline-now>APPROVAL_MAX_MS||(!allowExpired&&deadline<=now)||new Date(deadline).toISOString()!==expiresAt)refuse();
  return Object.freeze({worker,connection,target,origin,issuer,subject,clientId,expiresAt,deadline});
}

// Use only verified builtin principal facts, never a client/declaration name,
// the request body or an operator header. The approval cannot outlive its deadline.
export function permitsA2aRequester(profile,principal,{now,connectionIsLive,operation='submit'}={}) {
  if(!profile||!Number.isFinite(now)||!['read','submit','cancel'].includes(operation)||
    operation!=='read'&&now>=profile.deadline||principal?.builtin!==true||
    principal.issuer!==profile.issuer||principal.subject!==profile.subject||principal.client_id!==profile.clientId||
    principal.connection?.worker!==profile.worker||principal.connection_id!==profile.connection||
    typeof principal.scopes?.has!=='function'||!principal.scopes.has('dalan.read')||!principal.scopes.has('dalan.work'))return false;
  try { return connectionIsLive(profile.connection)===true; } catch { return false; }
}

// The pre-restart check receives the facts the builtin issuer will emit,
// not the subject or issuer claimed in the requester configuration.
export function assertInstalledA2aRequester(profile,{issuer,account,worker,connection,now}){
  const principal={builtin:true,issuer,subject:account,client_id:connection?.client_id,
    connection_id:connection?.connection_id,connection:{worker},scopes:new Set(String(connection?.scopes??'').split(/\s+/))};
  if(!permitsA2aRequester(profile,principal,{now,connectionIsLive:id=>id===connection?.connection_id}))
    throw Error('The installed issuer, subject, client and scopes do not match the approved requester profile');
}
// A previously paired requester connection must not become a performer if
// its requester feature is later disabled. A distinct fresh worker pairing
// has its own connection ID and is still checked normally.
export function loadRequesterOnlyConnections(db,profile=null) {
  if(profile){
    db.exec('CREATE TABLE IF NOT EXISTS a2a_requester_only_connections(connection_id TEXT PRIMARY KEY) STRICT');
    db.prepare('INSERT OR IGNORE INTO a2a_requester_only_connections VALUES(?)').run(profile.connection);
  }
  return new Set(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='a2a_requester_only_connections'").get()
    ? db.prepare('SELECT connection_id FROM a2a_requester_only_connections').all().map(row=>row.connection_id)
    : []);
}

// The profile identity is stable when approval is renewed. The 0.9.90
// receipt is recognized only by the exact original stored task/handle
// through the ordinary owner checker, never as a general fallback token.
export function requesterOwnerCredentials({profile,secret,legacySecret,ownsTask,ownsContext}) {
  const mac=(key,domain,input)=>createHmac('sha256',key).update(domain).update(input).digest('hex');
  const credential=context=>mac(secret,'dalan:a2a-requester-owner:v3\0',
    JSON.stringify([profile.origin,profile.issuer,profile.subject,profile.clientId,profile.worker,
      profile.connection,profile.target,context]));
  const select=(context,owns)=>{
    const stable=credential(context);
    if(owns(stable))return stable;
    const legacy=mac(legacySecret,'a2a-requester-owner:',context);
    return owns(legacy)?legacy:null;
  };
  return {credential,existingCredential:row=>select(row.context_id,token=>ownsTask(row,token)),
    contextCredential:context=>select(context,token=>ownsContext(context,token))};
}

// Optional configuration cannot stop the bridge. Capture a validated
// requester-only connection before secret loading or route construction.
export function configureA2aRequester({db,settings,config,build}) {
  let requesterOnly=null,requesterConnections=loadRequesterOnlyConnections(db);
  const disabled=code=>({requester:null,requesterOnly,requesterConnections,state:'disabled',code});
  if(!Object.values(settings).some(Boolean))return disabled('a2a_requester_not_configured');
  if(!settings.worker||!settings.connection||!settings.target)return disabled('a2a_requester_config_incomplete');
  try {requesterOnly=assertA2aRequesterConfig({...settings,...config,allowExpired:true});}
  catch {return disabled('a2a_requester_config_invalid');}
  requesterConnections=loadRequesterOnlyConnections(db,requesterOnly);
  try {
    const requester=build(requesterOnly);
    return {requester,requesterOnly,requesterConnections,...(config.now>=requesterOnly.deadline
      ?{state:'recovery_only',code:'a2a_requester_approval_expired'}:{state:'ready',code:null})};
  }catch{return disabled('a2a_requester_startup_unavailable');}
}

export function createA2aRequester({db,endpoint,worker,authorize,credential,existingCredential,contextCredential,admin,redact=x=>x,recoveryRefusal=()=>null,continueAccepted=(_payload,_stillPending,send)=>send()}) {
  const recoveryReply=Symbol('qualified recovery refusal');
  const recoveryMessage='New work is paused while Dalan verifies its recovery point. Retry the same request after the indicated delay.';
  const recoveryError=(ctx,delay)=>{
    const seconds=Number.isSafeInteger(delay)?Math.max(1,Math.min(900,delay)):1;
    ctx.state.set(recoveryReply,{reason:'RECOVERY_POINT_UNVERIFIED',domain:'dalan',
      metadata:{code:'recovery_point_unverified',request_certainty:'declined',retry_after_seconds:String(seconds)}});
    return new A2AError({message:recoveryMessage});
  };
  const uri=new URL(endpoint);
  if(uri.protocol!=='https:'||uri.username||uri.password||uri.search||uri.hash)throw Error('A2A requester endpoint must be canonical HTTPS');
  const cardFields={name:'Dalan',description:'Offer scoped text work and retrieve its original durable result.',version:'1',
    capabilities:{streaming:false,pushNotifications:false},
    defaultInputModes:['text/plain'],defaultOutputModes:['text/plain'],
    skills:[{id:'dalan',name:'Dalan',description:'Scoped text assignments with durable receipts.',tags:['delegation']}]};
  const card={...cardFields,supportedInterfaces:[{url:uri.href,protocolBinding:'JSONRPC',protocolVersion:'1.0'}],
    securitySchemes:{bearer:{scheme:{$case:'httpAuthSecurityScheme',value:{scheme:'bearer'}}}},
    securityRequirements:[{schemes:{bearer:{list:[]}}}]};
  const legacyCard={...cardFields,url:uri.href,preferredTransport:'JSONRPC',protocolVersion:'0.3.0',
    securitySchemes:{bearer:{type:'http',scheme:'bearer'}},security:[{bearer:[]}]};
  db.exec(`CREATE TABLE IF NOT EXISTS inbound_a2a_contexts(
    context_id TEXT PRIMARY KEY, principal_key TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS inbound_a2a_tasks(
    task_id TEXT PRIMARY KEY, context_id TEXT NOT NULL, principal_key TEXT NOT NULL,
    op_key TEXT NOT NULL, intent_hash TEXT NOT NULL, prior_task TEXT, submitted INTEGER NOT NULL DEFAULT 0,
    UNIQUE(principal_key,op_key)
  );`);
  const actor=ctx=>ctx.state.get('verifiedPrincipal');
  const allowed=(p,operation='read')=>authorize(p,operation)===true;
  const principalKey=p=>hash(JSON.stringify([p.issuer,p.subject,p.client_id,p.connection_id,p.worker]));
  function ownerKey(ctx){
    const p=actor(ctx);if(!allowed(p))throw new TaskNotFoundError();
    return principalKey(p);
  }
  function task(key,id){
    if(typeof id!=='string'||!allowedId.test(id))throw new TaskNotFoundError();
    const row=db.prepare('SELECT * FROM inbound_a2a_tasks WHERE task_id=? AND principal_key=?').get(id,key);
    if(!row)throw new TaskNotFoundError();
    return row;
  }
  const contextOwner=(key,id)=>{
    if(!db.prepare('SELECT 1 FROM inbound_a2a_contexts WHERE context_id=? AND principal_key=?').get(id,key))throw new TaskNotFoundError();
  };
  const token=row=>existingCredential?existingCredential(row):credential(row.context_id);
  const view=(row,state,report=null,meta={})=>{
    const result=report?redact(report.result):null;
    return {id:row.task_id,contextId:row.context_id,status:{state},artifacts:report?
      [{artifactId:report.receipt_id,parts:[{content:{$case:'text',value:result}}]}]:[],
      metadata:{...meta,...(report?{receipt_id:report.receipt_id,result_redacted:result!==report.result}:{})}};
  };
  async function inspect(row){
    let got;
    try{
      const owner=token(row);
      if(!owner)throw new TaskNotFoundError();
      got=await admin('/get?id='+encodeURIComponent(row.task_id)+'&peek=1',{token:owner});
    }
    catch(error){
      if(!row.submitted)return view(row,TaskState.TASK_STATE_SUBMITTED,null,{acceptance:'unconfirmed'});
      // Preserve the admitted task ID when only its latest status is unavailable.
      if(transient(error))return view(row,TaskState.TASK_STATE_SUBMITTED,null,{acceptance:'confirmed',status_unavailable:true});
      throw new TaskNotFoundError();
    }
    if(got.request_id!==row.task_id||got.subagent_id!==row.context_id)throw new TaskNotFoundError();
    if(!row.submitted)db.prepare('UPDATE inbound_a2a_tasks SET submitted=1 WHERE task_id=?').run(row.task_id);
    const events=Array.isArray(got.lifecycle_events)?got.lifecycle_events:[];
    const sandbox=got.sandbox_stop&&typeof got.sandbox_stop==='object'?got.sandbox_stop:null;
    // /get's compute_stopped is always false, so derive it: a cancelled task with no host
    // sandboxes left, none unverified, and either a sandbox-stop reason other than
    // 'not_cancelled' or no active claim has no compute running.
    const computeStopped=got.compute_stopped===true||(got.status==='cancelled'&&sandbox?.host_sandboxes===0&&
      (!Array.isArray(sandbox.unverified)||sandbox.unverified.length===0)&&
      (sandbox.reason!=='not_cancelled'||!got.claim||got.claim.state!=='active'));
    if(got.status==='cancelled')return view(row,TaskState.TASK_STATE_CANCELED,null,{
      compute_stopped:computeStopped,cancellation_reason:got.cancelled_reason==='expired'?'expired':'cancelled'});
    if(got.status==='finished'){
      const rep=got.report;
      if(!rep||rep.late||typeof rep.result!=='string'||typeof rep.receipt_id!=='string')return view(row,TaskState.TASK_STATE_FAILED);
      return view(row,rep.outcome==='completed'?TaskState.TASK_STATE_COMPLETED:TaskState.TASK_STATE_FAILED,rep);
    }
    // /get returns the raw assignment status; 'blocker' and 'worker_break' are /wait statuses
    // only. Scan all lifecycle events for the newest 'waiting' question:ask:<id> with no later
    // answer/consumption event for that id; later unrelated events do not answer it, so it need
    // not be the last event.
    let question=false;
    const settled=new Set();
    for(let i=events.length-1;i>=0;i--){
      const e=events[i],reason=typeof e?.reason==='string'?e.reason:'';
      if(e?.type==='waiting'&&reason.startsWith('question:answer:'))
        settled.add(reason.slice('question:answer:'.length));
      else if(e?.type==='working'&&reason.startsWith('question:consume:'))
        settled.add(reason.slice('question:consume:'.length));
      else if(e?.type==='waiting'&&reason.startsWith('question:ask:')){
        const id=reason.slice('question:ask:'.length);
        if(id&&!settled.has(id)){question=true;break;}
      }
    }
    if(got.status==='claimed'&&question)
      return view(row,TaskState.TASK_STATE_INPUT_REQUIRED,null,{reason:'worker_question'});
    // A worker break surfaces from worker_break_notices, or a worker_break lifecycle event with
    // no later claim; a notice predating the current active claim is historical, not current.
    const notices=Array.isArray(got.worker_break_notices)?got.worker_break_notices:[];
    const noticeAt=notices.length?Date.parse(notices.at(-1)?.at??notices.at(-1)?.created_at??''):NaN;
    const claimAt=Date.parse(got.claim?.claimed_at??'');
    const lastIndexOf=pred=>{for(let i=events.length-1;i>=0;i--)if(pred(events[i]))return i;return -1;};
    const breakEvent=lastIndexOf(e=>/worker_break/.test(`${e?.type??''} ${e?.reason??''}`));
    const claimedEvent=lastIndexOf(e=>e?.type==='claimed');
    const onBreak=(notices.length>0&&(got.status!=='claimed'||!got.claim||got.claim.state!=='active'||
        !Number.isFinite(noticeAt)||!Number.isFinite(claimAt)||noticeAt>=claimAt))||
      (breakEvent>=0&&breakEvent>claimedEvent);
    if(onBreak)return view(row,TaskState.TASK_STATE_INPUT_REQUIRED,null,
      {reason:'worker_break',...(computeStopped?{compute_stopped:true}:{})});
    return view(row,got.status==='claimed'?TaskState.TASK_STATE_WORKING:TaskState.TASK_STATE_SUBMITTED);
  }
  async function inspectFor(ctx,row){
    if(!allowed(actor(ctx)))throw new TaskNotFoundError();
    const result=await inspect(row);
    if(!allowed(actor(ctx)))throw new TaskNotFoundError();
    return result;
  }
  const handler={
    getAgentCard:async()=>card,
    getAuthenticatedExtendedAgentCard:async()=>{throw unsupported()},
    async sendMessage(params,ctx){
      const key=ownerKey(ctx),msg=params.message??{},op=msg.messageId;
      const part=msg.parts?.[0]?.content, text=part?.$case==='text'?part.value:null;
      if(typeof op!=='string'||!allowedId.test(op)||msg.parts?.length!==1||typeof text!=='string'||
        !text.trim()||text.includes('\0')||Buffer.byteLength(text)>8192||msg.taskId||msg.referenceTaskIds?.length)throw invalid();
      const requested=msg.contextId||null;
      if(requested&&(typeof requested!=='string'||!/^sg_[A-Za-z0-9_-]{22,80}$/.test(requested)))throw new TaskNotFoundError();
      const contextId=requested??'sg_'+hash(JSON.stringify([key,op,'context']));
      const taskId='a2a_'+hash(JSON.stringify([key,op,'task'])).slice(0,40);
      const digest=hash(JSON.stringify([requested,text,worker]));
      let existing=db.prepare('SELECT * FROM inbound_a2a_tasks WHERE principal_key=? AND op_key=?').get(key,op);
      if(existing&&existing.intent_hash!==digest)throw invalid();
      if(!existing){
        if(!allowed(actor(ctx),'submit'))throw new TaskNotFoundError();
        let prior=null;
        if(requested){
          contextOwner(key,contextId);
          prior=db.prepare('SELECT * FROM inbound_a2a_tasks WHERE context_id=? AND principal_key=? ORDER BY rowid DESC LIMIT 1').get(contextId,key);
          if(!prior?.submitted|| (await inspectFor(ctx,prior)).status.state!==TaskState.TASK_STATE_COMPLETED)throw unsupported();
          // Inspect awaited an authority boundary. Recheck the exact latest task.
          const latest=db.prepare('SELECT task_id FROM inbound_a2a_tasks WHERE context_id=? AND principal_key=? ORDER BY rowid DESC LIMIT 1').get(contextId,key);
          if(latest?.task_id!==prior.task_id)throw unsupported();
          if(!allowed(actor(ctx),'submit'))throw new TaskNotFoundError();
        }
        const refusal=recoveryRefusal();
        if(refusal?.code==='recovery_point_unverified')throw recoveryError(ctx,refusal.retry_after_seconds);
        if(refusal)throw new A2AError({message:'New work is temporarily unavailable.'});
        if(!requested)db.prepare('INSERT OR IGNORE INTO inbound_a2a_contexts VALUES(?,?)').run(contextId,key);
        db.prepare('INSERT OR IGNORE INTO inbound_a2a_tasks(task_id,context_id,principal_key,op_key,intent_hash,prior_task) VALUES(?,?,?,?,?,?)')
          .run(taskId,contextId,key,op,digest,prior?.task_id??null);
        existing=task(key,taskId);
        if(existing.intent_hash!==digest||!allowed(actor(ctx),'submit'))throw invalid();
      }
      if(!existing.submitted){
        // A known committed retry is readback even if an earlier reply
        // was lost or approval has since expired. Never submit it again.
        if(!allowed(actor(ctx),'submit')||existingCredential?.(existing))return inspectFor(ctx,existing);
        const owner=credential(existing.context_id);
        const prior=existing.prior_task?task(key,existing.prior_task):null;
        const priorToken=prior?token(prior):null;
        const subagentOwner=prior?contextCredential?contextCredential(existing.context_id):priorToken:null;
        if(prior&&(!priorToken||!subagentOwner))throw new TaskNotFoundError();
        if(!allowed(actor(ctx),'submit'))throw new TaskNotFoundError();
        let admitted;
        const payload={owner_token:owner,subagent_id:existing.context_id,consumer:`subagent:${existing.context_id}`,action:'return the result to the A2A client that sent the task',
          command_key:existing.task_id,worker,execution:'worker',delivery:'none',
          assignment:{schema_version:1,request_id:existing.task_id,brief:text,inputs:[],scope_paths:[],
            execution_scope:'read-only',expected_output:'A text result.'},
          ...(existing.prior_task?{follows:{prior_id:existing.prior_task,prior_token:priorToken}}:{})};
        const stillPending=()=>{
          const row=task(key,taskId);
          return !!row&&!row.submitted&&row.intent_hash===digest&&allowed(actor(ctx));
        };
        try {
          admitted=await continueAccepted(payload,stillPending,acceptedRecoveryReplay=>
            admin('/submit',{method:'POST',token:owner,subagentOwner,payload,acceptedRecoveryReplay}));
        } catch(e){
          if(e.kind==='http'&&e.http_status===503&&e.code==='recovery_point_unverified'&&e.request_certainty==='declined')
            throw recoveryError(ctx,e.retry_after_seconds);
          if(e.kind==='http'&&e.request_certainty==='declined')throw invalid();
          // A lost reply may have been a commit. Verify the exact original
          // receipt/handle before selecting a state; never create another task.
          if(!allowed(actor(ctx)))throw new TaskNotFoundError();
          try { admitted=await admin('/get?id='+encodeURIComponent(existing.task_id)+'&peek=1',{token:owner}); } catch {}
        }
        if(!allowed(actor(ctx)))throw new TaskNotFoundError();
        if(admitted?.request_id===existing.task_id&&admitted.subagent_id===existing.context_id){
          db.prepare('UPDATE inbound_a2a_tasks SET submitted=1 WHERE task_id=?').run(existing.task_id);
          existing=task(key,existing.task_id);
        }
      }
      return inspectFor(ctx,existing);
    },
    async getTask(params,ctx){return inspectFor(ctx,task(ownerKey(ctx),params.id));},
    async cancelTask(params,ctx){
      const row=task(ownerKey(ctx),params.id);
      if(!row.submitted||!allowed(actor(ctx),'cancel'))throw new TaskNotCancelableError();
      try{
        const owner=token(row);
        if(!owner)throw new TaskNotCancelableError();
        await admin('/cancel',{method:'POST',token:owner,payload:{id:row.task_id}});
      }
      catch{throw new TaskNotCancelableError();}
      if(!allowed(actor(ctx)))throw new TaskNotFoundError();
      return inspectFor(ctx,row);
    },
    sendMessageStream:async function*(){throw unsupported()},
    resubscribe:async function*(){throw unsupported()},
    listTasks:async()=>{throw unsupported()},
    createTaskPushNotificationConfig:async()=>{throw unsupported()},
    getTaskPushNotificationConfig:async()=>{throw unsupported()},
    listTaskPushNotificationConfigs:async()=>{throw unsupported()},
    deleteTaskPushNotificationConfig:async()=>{throw unsupported()},
  };
  const v1=new JsonRpcTransportHandler(handler), legacy=new LegacyJsonRpcTransportHandler(handler);
  return {allowed,card:version=>version==='1.0'?card:legacyCard,async dispatch(body,principal,version){
    if(!allowed(principal))throw new TaskNotFoundError();
    if(version!==undefined&&!['1.0','0.3','0.3.0'].includes(version))throw unsupported();
    const legacyMode=version!=='1.0';
    const context=new ServerCallContext({requestedVersion:legacyMode?'0.3':'1.0',state:new Map([['verifiedPrincipal',principal]])});
    const response=await (legacyMode?legacy:v1).handle(body,context);
    // The compatibility SDK does not preserve generic A2A error metadata.
    // Only this call's qualified internal signal may supply fixed public data.
    const recovery=context.state.get(recoveryReply);
    return response?.error&&recovery?{...response,error:{code:response.error.code,message:recoveryMessage,data:[recovery]}}:response;
  }};
}
