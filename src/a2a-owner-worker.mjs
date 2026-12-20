import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Role} from '@a2a-js/sdk';
import {bindStoreA2aWorker,createApprovedA2aClient,hasBoundA2aTask,readBoundA2aCancel} from './a2a-worker-adapter.mjs';

const fail=code=>{throw Object.assign(Error(code),{code});};
const validId=x=>typeof x==='string'&&/^[-A-Za-z0-9_.:]{1,160}$/.test(x);
const taskView=payload=>JSON.stringify({
  schema_version:payload.schema_version,request_id:payload.request_id,brief:payload.brief,
  ...(payload.title!==undefined?{title:payload.title}:{}),inputs:payload.inputs??[],
  execution_scope:payload.execution_scope,scope_paths:payload.scope_paths??[],
  ...(payload.read_paths!==undefined?{read_paths:payload.read_paths}:{}),
  ...(payload.read_list!==undefined?{read_list:payload.read_list}:{}),
  expected_output:payload.expected_output,
});
// The one parser for the outbound route file. The bridge calls it at startup and the offline check calls it before a
// restart, so a file that passes the check is a file the bridge will accept.
export function loadA2aOwnerConfig({file,token,workers}) {
  if(!path.isAbsolute(file))throw Error('A2A worker needs an absolute private config path and built-in authorization');
  const info=fs.lstatSync(file);
  if(!info.isFile()||(info.mode&0o777)!==0o600||info.size>1048576||(process.getuid&&info.uid!==process.getuid()))
    throw Error('A2A worker config must be a local owned mode-0600 regular file');
  const config=JSON.parse(fs.readFileSync(file,'utf8'));
  if(!token||!workers.workers.has(config.worker))throw Error('A2A worker configuration or authentication is missing');
  return config;
}
const stable=text=>createHash('sha256').update(text).digest('hex').slice(0,40);

export function createA2aOwnerWorker({store,config,authenticatedFetch,connectionLive,now=Date.now}) {
  if(!config)return null;
  const endpoint=new URL(config.endpoint);
  if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||
    // The two historical built-in pull-worker names stay reserved: one is the legacy default worker, and an A2A route must not shadow either.
    !validId(config.worker)||config.worker==='dot'||config.worker==='muse'||
    !validId(config.connection_id)||!validId(config.subject)||typeof connectionLive!=='function')fail('a2a_route_unqualified');
  const supported=(config.card?.supportedInterfaces??[]).filter(row=>row.url===endpoint.href&&row.protocolBinding==='JSONRPC'&&row.protocolVersion==='1.0');
  if(!supported.length||config.card?.capabilities?.pushNotifications===true)fail('a2a_route_unqualified');
  const route={id:'a2a_'+stable(JSON.stringify([endpoint.href,config.worker,config.subject,config.connection_id])),worker:config.worker,qualified:true};
  let clientPromise;
  function authorizeDestination(ctx) {
    if(connectionLive(config.connection_id,config.worker)!==true)return false;
    const row=store.db.prepare('SELECT payload,execution,target_worker,status,cancelled_at FROM assignments WHERE request_id=?').get(ctx.request_id);
    if(!row||row.target_worker!==config.worker||row.execution!=='worker'||row.status!=='claimed'||row.cancelled_at!==null)return false;
    const approval=store.destinationApproval(ctx.request_id);
    if(!approval||approval.snapshot?.declaration?.provider!==endpoint.href||approval.revision!==ctx.destination_revision)return false;
    const current=store.destinationSnapshot(config.worker,row.execution,JSON.parse(row.payload),{required:true});
    return current?.revision===approval.revision&&current.policy?.allowed===true;
  }
  let binding;
  function exactContext(requestId,active) {
    const claim=store.db.prepare("SELECT * FROM claims WHERE request_id=?").get(requestId);
    if(!claim||(active&&claim.state!=='active')||claim.subject!==config.subject||claim.worker!==config.worker||claim.connection_id!==config.connection_id)
      return null;
    return {request_id:requestId,claim_id:claim.claim_id,epoch:claim.epoch,destination_id:route.id,
      destination_revision:claim.destination_revision,deadline_ms:active?store.leaseDeadlineClockMs(claim):null,
      subject:config.subject,worker:config.worker,connection_id:config.connection_id};
  }
  async function ownerWorkerStep({requestId,ownerCapability,action,operationId,questionId,inspectCancelReplay=true}) {
    store.owner(requestId,ownerCapability);
    // Existing per-job disclosure approval and a live current grant are
    // required before the configured SDK can make any outbound call.
    const ctx=exactContext(requestId,true);
    if(!ctx)fail('a2a_claim_or_destination_unavailable');
    if(!authorizeDestination(ctx))fail('a2a_claim_or_destination_unavailable');
    clientPromise??=createApprovedA2aClient({...config.card,supportedInterfaces:supported},{endpoint:endpoint.href,authenticatedFetch});
    const client=await clientPromise;
    // Recovery after a lost reply: ask the same approved endpoint to list its
    // tasks and adopt only the single task whose recorded history carries this
    // exact operation id (as message id or operation tag). No match, several
    // matches, or a peer that cannot list tasks leaves acceptance unresolved;
    // recovery never sends another SendMessage, so it cannot duplicate work.
    const reconcileOperation=async({operation_id,signal})=>{
      const matches=new Map();let pageToken='';
      for(let page=0;page<10;page++){
        let listed;
        try{listed=await client.listTasks({tenant:'',pageSize:100,pageToken,historyLength:100,includeArtifacts:false},{signal});}
        catch{return null;}
        for(const task of listed?.tasks??[]){
          const history=task?.history??[];
          const hit=history.some(m=>m?.role===Role.ROLE_USER&&(m?.messageId===operation_id||m?.metadata?.['dev.dalan/operation']===operation_id));
          if(hit){if(!matches.has(task.id))matches.set(task.id,task);}
          else if(history.length>=100)return null;
        }
        pageToken=listed?.nextPageToken??'';
        if(!pageToken)break;
        if(page===9)return null;
      }
      return matches.size===1?{operation_id,task:[...matches.values()][0]}:null;
    };
    binding??=bindStoreA2aWorker({store,client,route:{...route,reconcileQualified:true},authorizeDestination,reconcileOperation,now});
    switch(action){
      case 'offer':{
        const raw=store.db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(requestId);
        return binding.offer(ctx,'offer',taskView(JSON.parse(raw.payload)));
      }
      case 'inspect':return binding.inspect(ctx);
      case 'recover':return binding.recover(ctx,operationId);
      case 'answer':{
        const q=store.questions(requestId).find(row=>row.question_id===questionId&&row.epoch===ctx.epoch&&row.claim_id===ctx.claim_id);
        if(!q?.answered_at||typeof q.answer!=='string'||(q.purpose??'clarification')!=='clarification')fail('a2a_question_binding_mismatch');
        return binding.answer(ctx,'answer_'+stable(questionId),questionId,q.answer);
      }
      case 'cancel':return binding.cancel(ctx,{inspectReplay:inspectCancelReplay});
      default:fail('a2a_invalid_action');
    }
  }
  ownerWorkerStep.cancelBeforeWithdrawal=async({requestId,ownerCapability})=>{
    const ctx=exactContext(requestId,true);
    if(!ctx||!hasBoundA2aTask(store.db,route.id,ctx))return null;
    // Only the existing ordinary owner withdrawal invokes this, with its
    // exact active claim still valid. No new offer, inspect or automatic loop.
    return ownerWorkerStep({requestId,ownerCapability,action:'cancel',inspectCancelReplay:false});
  };
  ownerWorkerStep.readCancellation=requestId=>{
    const ctx=exactContext(requestId,false);
    return ctx?readBoundA2aCancel(store.db,route.id,ctx):null;
  };
  return ownerWorkerStep;
}
