import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createA2aRequester,assertA2aRequesterConfig} from './a2a-requester.mjs';

const endpoint='https://fixture.invalid/a2a', a={issuer:'iss',subject:'owner-a',client_id:'fixture',connection_id:'a',worker:'requester'},
  b={...a,subject:'owner-b',connection_id:'b'};
const e=(method,params)=>({jsonrpc:'2.0',id:17,method,params});
const send=(id,text,contextId)=>e('message/send',{message:{messageId:id,role:'user',parts:[{kind:'text',text}],...(contextId?{contextId}:{})}});
function fixture(){
  const db=new DatabaseSync(':memory:'), jobs=new Map(), offers=[];let lose=false,revoked=false,getFailure=null;
  const admin=async (route,{token,payload})=>{
    if(route==='/submit'){
      const id=payload.assignment.request_id,old=jobs.get(id);
      if(old)assert.deepEqual(old.payload,payload);
      else{
        offers.push(id);
        jobs.set(id,{status:'queued',request_id:id,subagent_id:payload.subagent_id,payload,token});
      }
      if(lose){lose=false;throw Error('synthetic missed reply');}
      return {request_id:id,subagent_id:payload.subagent_id};
    }
    const id=payload?.id??new URL(route,endpoint).searchParams.get('id'),row=jobs.get(id);
    if(getFailure&&route.startsWith('/get'))throw getFailure;
    if(!row||row.token!==token)throw Error('inert denied');
    if(route==='/cancel')row.status='cancelled';
    return row;
  };
  const make=()=>createA2aRequester({db,endpoint,worker:'worker',credential:c=>'synthetic-cap-'+c,admin,
    authorize:p=>!!p&&!revoked&&['a','b'].includes(p.connection_id)});
  return {db,jobs,offers,make,lost:()=>{lose=true},revoke:()=>{revoked=true},failGets:error=>{getFailure=error}};
}
test('legacy SDK preserves task, context and result across lost reply and restart, denies foreign bindings',async()=>{
  const f=fixture();
  try{
    f.lost();
    let entry=f.make();
    const first=await entry.dispatch(send('stable-op','The inert request'),a);
    assert.equal(first.error,undefined,JSON.stringify(first));
    assert.equal(first.result.status.state,'submitted');
    const {id,contextId}=first.result;
    assert.equal(f.offers.length,1);
    entry=f.make();
    assert.equal((await entry.dispatch(send('stable-op','The inert request'),a)).result.id,id);
    assert.equal(f.offers.length,1);
    assert.ok((await entry.dispatch(send('stable-op','different intent'),a)).error);
    assert.equal(f.offers.length,1);
    assert.ok((await entry.dispatch(e('tasks/get',{id}),b)).error);
    assert.ok((await entry.dispatch(send('alien','no scope',contextId),b)).error);
    f.jobs.get(id).status='finished';
    f.jobs.get(id).report={late:0,outcome:'completed',receipt_id:'original-receipt',result:'exact evidence\r\n'};
    const completed=await entry.dispatch(e('tasks/get',{id}),a);
    assert.equal(completed.result.artifacts[0].parts[0].text,'exact evidence\r\n');
    assert.equal(completed.result.metadata.receipt_id,'original-receipt');
    const follow=await entry.dispatch(send('next-op','Follow on same context',contextId),a);
    assert.equal(follow.result.contextId,contextId);
    assert.notEqual(follow.result.id,id);
    assert.equal(f.jobs.get(follow.result.id).payload.follows.prior_id,id);
    const cancel=await entry.dispatch(e('tasks/cancel',{id:follow.result.id}),a);
    assert.equal(cancel.result.status.state,'canceled');
    assert.equal(cancel.result.metadata.compute_stopped,false);
    f.revoke();
    await assert.rejects(entry.dispatch(e('tasks/get',{id}),a));
  }finally{f.db.close();}
});
test('Gemini profile uses documented native bearer/card fields; v1 SDK sees same task and denies no principal',async()=>{
  const f=fixture();
  try{
    const profile=readFileSync(new URL('../integrations/harnesses/gemini/dalan.md',import.meta.url),'utf8').split('---')[1];
    assert.match(profile,/^kind: remote$/m);assert.match(profile,/^name: dalan$/m);
    assert.match(profile,/^agent_card_url: https:.*\/a2a\/agent-card$/m);
    assert.match(profile,/^  type: http\n  scheme: Bearer\n  token: \$DALAN_A2A_REQUESTER_BEARER$/m);
    const entry=f.make();
    assert.equal(entry.card().securitySchemes.bearer.scheme,'bearer');
    assert.equal(entry.card('1.0').supportedInterfaces[0].protocolVersion,'1.0');
    const legacy=await entry.dispatch(send('synthetic-op','Dalan fake deployment proof'),a);
    const v1=await entry.dispatch(e('GetTask',{id:legacy.result.id}),a,'1.0');
    assert.equal(v1.error,undefined,JSON.stringify(v1));
    assert.equal(v1.result.contextId,legacy.result.contextId);
    await assert.rejects(entry.dispatch(e('GetTask',{id:legacy.result.id}),null,'1.0'));
  }finally{f.db.close();}
});
test('initial unknown acceptance can later recover by GET without resubmitting',async()=>{
  const db=new DatabaseSync(':memory:');
  let saved, available=false, offers=0;
  try{
    const entry=createA2aRequester({db,endpoint,worker:'fixture',credential:c=>'synthetic-'+c,authorize:p=>p===a,
      admin:async(route,{payload})=>{
        if(route==='/submit'){
          offers++;
          saved={request_id:payload.assignment.request_id,subagent_id:payload.subagent_id,status:'queued'};
          throw Error('transport dropped reply');
        }
        if(!available)throw Error('read momentarily unavailable');
        return saved;
      }});
    const unknown=await entry.dispatch(send('original-operation','one initial offer'),a);
    assert.equal(unknown.result.metadata.acceptance,'unconfirmed');
    available=true;
    const known=await entry.dispatch(e('tasks/get',{id:unknown.result.id}),a);
    assert.equal(known.result.metadata.acceptance,undefined);
    assert.equal(known.result.contextId,unknown.result.contextId);
    assert.equal(offers,1);
  }finally{db.close();}
});

test('startup rule: built-in auth, a pinned connection, and a separate configured target', () => {
  const workers={workers:new Map([['client',{}],['inbound',{}]])},ok={builtin:true,worker:'client',connection:'c1',target:'inbound',workers};
  assertA2aRequesterConfig(ok);
  for(const bad of [{builtin:false},{connection:''},{target:'client'},{target:'missing'},{worker:'missing'}])
    assert.throws(()=>assertA2aRequesterConfig({...ok,...bad}),/A2A requester requires/);
});

test('an admitted task keeps its ID through a bridge 5xx, and an open worker question reads as input-required',async()=>{
  const f=fixture();
  try{
    const entry=f.make();
    const {id}=(await entry.dispatch(send('op-5xx','The inert request'),a)).result;
    f.failGets(Object.assign(Error('synthetic bridge fault'),{kind:'http',http_status:503}));
    const unavailable=await entry.dispatch(e('tasks/get',{id}),a);
    assert.equal(unavailable.error,undefined,JSON.stringify(unavailable));
    assert.equal(unavailable.result.id,id);
    assert.equal(unavailable.result.metadata.status_unavailable,true);
    f.failGets(Object.assign(Error('synthetic refusal'),{kind:'http',http_status:403}));
    assert.ok((await entry.dispatch(e('tasks/get',{id}),a)).error,'a refusal is still not-found');
    f.failGets(null);
    const job=f.jobs.get(id);
    job.status='claimed';
    job.lifecycle_events=[{type:'working',reason:null},{type:'waiting',reason:'question:ask:q1'}];
    assert.equal((await entry.dispatch(e('tasks/get',{id}),a)).result.status.state,'input-required');
    job.lifecycle_events.push({type:'waiting',reason:'question:answer:q1'},{type:'working',reason:'question:consume:q1'});
    assert.equal((await entry.dispatch(e('tasks/get',{id}),a)).result.status.state,'working');
  }finally{f.db.close();}
});

test('A2A task status only settles the exact question, including after adapter restart',async()=>{
  const f=fixture();
  try{
    let entry=f.make();
    const {id,contextId}=(await entry.dispatch(send('question-scope','One inert assignment'),a)).result;
    const job=f.jobs.get(id);
    job.status='claimed';
    job.lifecycle_events=[
      {type:'waiting',reason:'question:ask:q-prior'},
      {type:'waiting',reason:'question:ask:q'},
      {type:'waiting',reason:'question:answer:q-prior'},
      {type:'working',reason:'question:consume:q-prior'},
      {type:'working',reason:'question:consume:q:other'},
    ];
    entry=f.make();
    for(const [method,version,status] of [['tasks/get',undefined,'input-required'],['GetTask','1.0','TASK_STATE_INPUT_REQUIRED']]){
      const reply=await entry.dispatch(e(method,{id}),a,version);
      assert.equal(reply.result.id,id);
      assert.equal(reply.result.contextId,contextId);
      assert.equal(reply.result.status.state,status);
      assert.equal(reply.result.metadata.reason,'worker_question');
    }
    job.lifecycle_events.push({type:'waiting',reason:'question:answer:q'});
    assert.equal((await entry.dispatch(e('tasks/get',{id}),a)).result.status.state,'working');
    job.lifecycle_events=[
      {type:'waiting',reason:'question:ask:q'},
      {type:'waiting',reason:'question:ask:q-newer'},
      {type:'working',reason:'question:consume:q-newer'},
    ];
    assert.equal((await entry.dispatch(e('tasks/get',{id}),a)).result.status.state,'input-required');
    assert.equal(f.offers.length,1);
  }finally{f.db.close();}
});
