import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ROOT_CONTEXT,trace} from '@opentelemetry/api';
import {createBridgeTelemetry} from './bridge-telemetry.mjs';
import {createPhaseTrace} from './phase-trace.mjs';

test('exact trace parentage and allowlisted attributes through refusal, late finish, delivery and cleanup',()=>{
  const rows=[];
  let now=2000;
  const tracer={startSpan(name,options,context){
    const line={name,options,parent:trace.getSpan(context)?.index??null,end:null,attrs:{},index:rows.length};
    assert(context===ROOT_CONTEXT||line.parent!==null);
    rows.push(line);
    return {...line,setAttribute:(k,v)=>line.attrs[k]=v,setStatus:s=>line.status=s,end:time=>line.end=time};
  }};
  const x=createBridgeTelemetry({tracer,now:()=>now}),p=createPhaseTrace({log:()=>{},now:()=>now,telemetry:x});
  const marker='UNIQUE_FORBIDDEN_FIXTURE';
  const requestId='fixture_request',a='fixture_attempt_one',b='fixture_attempt_two';
  p.wake({item:{id:'fixture_notice',request_id:requestId,created_at:new Date(1800).toISOString(),body:marker,url:marker},worker:'dot',attemptAt:1900,ackMs:100,status:200,state:'delivered'});
  p.claimed({requestId,worker:'dot',subject:marker,claimId:a,handoff:false,createdAt:new Date(1800).toISOString()});
  x.refuse(requestId,'finish');
  p.expired(requestId);
  now+=200;
  p.claimed({requestId,worker:'dot',subject:marker,claimId:b,handoff:false,createdAt:new Date(1800).toISOString()});
  x.finish({requestId,claimId:a,receipt:{late:true},outcome:'completed',result:marker});
  assert.equal(rows[4].end,null,'late old finish cannot end newer attempt');
  now+=300;
  x.finish({requestId,claimId:b,receipt:{result_authority:true},outcome:'completed',
    session:{started_at:new Date(2250).toISOString(),ended_at:new Date(2450).toISOString(),prompt:marker}});
  x.cleanup({requestId,startedAt:2490,outcome:'cleaned',path:marker});
  assert.deepEqual(rows.map(r=>[r.name,r.parent,r.attrs['dalan.phase.outcome']]),[
    ['dalan job',null,'completed'],['dalan delivery',0,'delivered'],['dalan attempt',0,'expired'],
    ['dalan refusal',2,'refused'],['dalan attempt',0,'completed'],['dalan attempt',0,'late'],
    ['invoke_agent dalan worker',4,'completed'],['dalan cleanup',0,'cleaned'],
  ]);
  assert.equal(rows[6].options.attributes['gen_ai.operation.name'],'invoke_agent');
  assert.equal(rows[6].options.attributes['dalan.evidence.source'],'worker_reported');
  assert.equal(rows[6].end-rows[6].options.startTime,200);
  const exported=JSON.stringify(rows);
  assert.doesNotMatch(exported,new RegExp(marker+'|fixture_request|fixture_attempt_one|fixture_notice'));
});
test('broken exporter and privacy adapter cannot change phase outcome',()=>{
  const logs=[];
  const fail=()=>{throw Error('exporter failure');};
  const tracer={startSpan(name){
    if(name==='dalan job')return {setAttribute:fail,setStatus:fail,end:fail};
    return fail();
  }};
  const x=createBridgeTelemetry({tracer,now:()=>2000,max:2});
  const p=createPhaseTrace({log:item=>logs.push(item.kind),now:()=>2000,telemetry:x});
  assert.doesNotThrow(()=>p.claimed({requestId:'fixture1',worker:'dot',subject:'a',claimId:'fixture_a',handoff:false,createdAt:new Date(1900).toISOString()}));
  assert.doesNotThrow(()=>x.finish({requestId:'fixture1',claimId:'fixture_a',receipt:{result_authority:true},outcome:'completed'}));
  assert.doesNotThrow(()=>p.expired('fixture1'));
  assert(logs.includes('claim_phase'));
});
