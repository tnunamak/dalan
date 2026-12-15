import {createHash} from 'node:crypto';
import {ROOT_CONTEXT,SpanKind,SpanStatusCode,trace} from '@opentelemetry/api';
import {gateTracer} from './telemetry-gate.mjs';
const id=/^[-\w:.]{1,160}$/;
const allowedOutcomes=new Set(['completed','blocked','failed','refused','finished','delivered','uncertain','expired','late','cleaned','cleanup_failed','evicted']);
const hash=(type,value)=>typeof value==='string'&&id.test(value)?createHash('sha256').update(type+'\0'+value).digest('hex').slice(0,32):null;
const phaseKinds={job:SpanKind.INTERNAL,attempt:SpanKind.INTERNAL,run:SpanKind.CLIENT,delivery:SpanKind.PRODUCER,refusal:SpanKind.INTERNAL,cleanup:SpanKind.INTERNAL};
export function createBridgeTelemetry({tracer:rawTracer=trace.getTracer('dalan.bridge'),spanContext=trace,now=Date.now,max=2000}={}){
  const tracer=gateTracer(rawTracer); // the allow-list gate: nothing reaches a tracer except through it
  const jobs=new Map(),attempts=new Map();
  const protect=fn=>{try{return fn();}catch{return undefined;}};
  function close(span,outcome,at=now()){
    if(!span)return;
    const name=allowedOutcomes.has(outcome)?outcome:'uncertain';
    protect(()=>span.setAttribute('dalan.phase.outcome',name));
    if(['failed','refused','cleanup_failed'].includes(name))protect(()=>span.setStatus({code:SpanStatusCode.ERROR}));
    protect(()=>span.end(at));
  }
  function create(phase,jobId,{attempt,run,delivery,at,parent,source}={}){
    const key=hash('job',jobId);
    if(!key)return null;
    const attributes={'dalan.job.correlation':key,'dalan.phase.kind':phase};
    for(const [k,v] of Object.entries({attempt,run,delivery})){
      const correlation=hash(k,v);if(correlation)attributes['dalan.'+k+'.correlation']=correlation;
    }
    if(phase==='run'){
      attributes['gen_ai.operation.name']='invoke_agent';
      attributes['dalan.evidence.source']=source==='worker_reported'?'worker_reported':'unobserved';
    }
    if(phase==='refusal')attributes['error.type']='bridge_refusal';
    const opts={kind:phaseKinds[phase],attributes,startTime:Number.isFinite(at)?Math.min(at,now()):now()};
    return protect(()=>tracer.startSpan(phase==='run'?'invoke_agent dalan worker':'dalan '+phase,opts,
      parent?spanContext.setSpan(ROOT_CONTEXT,parent):ROOT_CONTEXT))??null;
  }
  function remember(map,key,value){
    map.set(key,value);
    while(map.size>max){
      const [first,r]=map.entries().next().value;
      map.delete(first);if(!r.closed)close(r.span,'evicted');
    }
  }
  function job(key,createdAt){
    if(!hash('job',key))return null;
    const found=jobs.get(key);
    if(found)return found.span;
    const entry={span:create('job',key,{at:Date.parse(createdAt)}),closed:false};
    remember(jobs,key,entry);
    return entry.span;
  }
  return {
    claim({requestId,claimId,createdAt}){
      const old=attempts.get(requestId);
      if(old?.claimId===claimId)return;
      if(old)close(old.span,'expired');
      const parent=job(requestId,createdAt);
      remember(attempts,requestId,{claimId,span:create('attempt',requestId,{attempt:claimId,parent})});
    },
    expire(requestId){
      const old=attempts.get(requestId);
      if(old){close(old.span,'expired');attempts.delete(requestId);}
    },
    refuse(requestId,tool){
      if(tool!=='claim'&&tool!=='finish')return;
      const parent=tool==='finish'?attempts.get(requestId)?.span??job(requestId):job(requestId);
      close(create('refusal',requestId,{parent}),'refused');
    },
    finish({requestId,claimId,receipt,outcome,session}){
      if(!receipt||receipt.duplicate||receipt.deferred)return;
      const old=attempts.get(requestId),target=old?.claimId===claimId?old.span:null;
      const root=job(requestId);
      if(receipt.late){
        close(create('attempt',requestId,{attempt:claimId,parent:root}),'late');
        return; // A late result cannot end a newer attempt.
      }
      if(!receipt.result_authority)return;
      if(session){
        const start=Date.parse(session.started_at),end=Date.parse(session.ended_at);
        if(Number.isFinite(start)&&Number.isFinite(end)&&start<=end)
          close(create('run',requestId,{attempt:claimId,run:claimId,at:start,parent:target??root,source:'worker_reported'}),outcome,Math.min(end,now()));
      }
      if(target){close(target,outcome);attempts.delete(requestId);}
      const info=jobs.get(requestId);
      if(info&&!info.closed){info.closed=true;close(root,outcome);}
    },
    delivery({requestId,eventId,attemptAt,endAt,outcome}){
      const span=create('delivery',requestId,{delivery:eventId,at:attemptAt,parent:job(requestId)});
      close(span,outcome,endAt);
    },
    cleanup({requestId,startedAt,outcome}){
      close(create('cleanup',requestId,{at:startedAt,parent:jobs.get(requestId)?.span}),outcome);
    }
  };
}
