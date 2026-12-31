// ACC-07: an explicit consumer is the caller's claim. A placeholder copied from a tool description, or another session's name,
// must never be stored as the reader of a job. Real work route with a recording bridge stub; no process is spawned.
import { maskText } from '../src/redaction.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolveExplicitConsumer,consumerPlaceholder,admissionConsumer} from '../src/consumer.mjs';
import {createRequesterWorkRoute,callTool,handleFrame} from '../src/mcp-stdio.mjs';

const SESSION='11111111-2222-4333-8444-555555555555', OTHER='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const DETECTED=`session:claude:${SESSION}`;
const brief=id=>({schema_version:1,inputs:[],request_id:id,brief:'read the fixture and report',expected_output:'one result',execution_scope:'read-only'});

function withEnv(env,fn) {
  const keys=['CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID','DALAN_CONSUMER'], prior=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  for(const k of keys)delete process.env[k];
  Object.assign(process.env,env);
  return Promise.resolve().then(fn).finally(()=>{for(const k of keys){if(prior[k]===undefined)delete process.env[k];else process.env[k]=prior[k];}});
}
function recorder() {
  const seen=[];
  const call=async(route,{method,payload})=>{
    seen.push({route,method,payload});
    if(route==='/submit')return {subagent_id:payload.subagent_id,request_id:payload.assignment.request_id,status:'queued',duplicate:false};
    if(route.startsWith('/subagent'))return {subagent_id:decodeURIComponent(/id=([^&]*)/.exec(route)[1]),work:[]};
    return {request_id:'x',status:'queued'};
  };
  return {seen,route:createRequesterWorkRoute({call,credential:()=>'owner-tok',savedOwnerCredential:()=>'owner-tok'}),
    submitted:()=>seen.find(s=>s.route==='/submit')?.payload};
}
const invoke=(r,name,args)=>handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},{requesterWork:r});
const offer=(r,id,consumer)=>invoke(r,'dalan_work_offer',{assignment:brief(id),...(consumer===undefined?{}:{consumer}),action:'read the result',return_to:'none'});

test('a placeholder consumer with a detected session stores the real session',async()=>{
  for(const placeholder of ['session:claude:current','session:claude:ID','session:claude:id','session:claude:self','session:claude:this','session:claude:me','session:claude:<session id>','session:claude:']) {
    await withEnv({CLAUDE_CODE_SESSION_ID:SESSION},async()=>{
      const r=recorder(), id='req_acc07_'+Math.abs([...placeholder].reduce((h,c)=>h*31+c.charCodeAt(0)|0,7));
      await offer(r.route,id,placeholder);
      assert.equal(r.submitted()?.consumer,DETECTED,placeholder);
    });
  }
});

test('a placeholder consumer with no detected session is refused as invalid_consumer and nothing is sent',async()=>{
  await withEnv({},async()=>{
    const r=recorder();
    const res=await offer(r.route,'req_acc07_none','session:claude:current');
    assert.match(JSON.stringify(res),/invalid_consumer/,JSON.stringify(res));
    assert.equal(r.submitted(),undefined);
    const sub=await callTool('dalan_submit',{assignment:brief('req_acc07_sub'),consumer:'session:claude:current',action:'read it'});
    assert.match(JSON.stringify(sub),/invalid_consumer/);
    assert.deepEqual(resolveExplicitConsumer(undefined,{}),undefined);
    assert.throws(()=>resolveExplicitConsumer('session:claude:current',{}),{code:'invalid_consumer'});
  });
});

test('another session of the same kind is replaced by the detected one; a different kind with no session is kept',async()=>{
  await withEnv({CLAUDE_CODE_SESSION_ID:SESSION},async()=>{
    const r=recorder();
    await offer(r.route,'req_acc07_other',`session:claude:${OTHER}`);
    assert.equal(r.submitted()?.consumer,DETECTED);
    assert.equal(resolveExplicitConsumer(`session:codex:${OTHER}`,{CLAUDE_CODE_SESSION_ID:SESSION}),`session:codex:${OTHER}`);
  });
});

test('M-471 a placeholder of another kind never becomes the detected session',()=>{
  // t3:/subagent: placeholders, and a session placeholder of the other harness, name a different kind of
  // reader: refused as invalid_consumer instead of silently storing this process's session.
  for(const p of ['t3:THREAD','t3:<thread>','subagent:HANDLE','session:codex:current','session:codex:id'])
    assert.throws(()=>resolveExplicitConsumer(p,{CLAUDE_CODE_SESSION_ID:SESSION}),{code:'invalid_consumer'},p);
  assert.equal(resolveExplicitConsumer('session:claude:current',{CLAUDE_CODE_SESSION_ID:SESSION}),DETECTED,'same kind still stands in');
});


test('real explicit consumers are kept unchanged',async()=>{
  await withEnv({CLAUDE_CODE_SESSION_ID:SESSION},async()=>{
    for(const real of ['t3:thread-0a1b2c3d','owner-digest','steward','subagent:sg_'+'x'.repeat(22),DETECTED]) {
      const r=recorder();
      await offer(r.route,'req_acc07_'+real.replace(/\W/g,'').slice(0,20),real);
      assert.equal(r.submitted()?.consumer,real);
    }
  });
});

test('dalan_work_follow and dalan_work_recover resolve the consumer too',async()=>{
  await withEnv({CLAUDE_CODE_SESSION_ID:SESSION},async()=>{
    const r=recorder();
    await invoke(r.route,'dalan_work_recover',{request_id:'req_acc07_recover',consumer:'session:claude:current'});
    const get=r.seen.find(s=>s.route.startsWith('/get'));
    assert.ok(get,JSON.stringify(r.seen));
    const reader=decodeURIComponent(/reader=([^&]*)/.exec(get.route)[1]);
    assert.ok(reader.split(',').every(name=>name!=='session:claude:current'),reader);
    assert.ok(reader.split(',').includes(DETECTED));
    // Recovery keeps a real explicit reader from another session: it only picks which stored reader the read counts for.
    const kept=recorder();
    await invoke(kept.route,'dalan_work_recover',{request_id:'req_acc07_recover',consumer:'session:claude:the-session-that-asked'});
    const keptGet=kept.seen.find(s=>s.route.startsWith('/get'));
    assert.ok(decodeURIComponent(/reader=([^&]*)/.exec(keptGet.route)[1]).split(',').includes('session:claude:the-session-that-asked'));
  });
  await withEnv({},async()=>{
    const r=recorder();
    const res=await invoke(r.route,'dalan_work_recover',{request_id:'req_acc07_recover',consumer:'session:claude:current'});
    assert.match(JSON.stringify(res),/invalid_consumer/);
    assert.equal(r.seen.length,0);
  });
});

test('the placeholder test names placeholders and not real ids',()=>{
  for(const p of ['session:claude:current','session:claude:ID','t3:<thread>','session:codex:','t3:THREAD','subagent:HANDLE']) assert.ok(consumerPlaceholder(p),p);
  for(const p of [DETECTED,'t3:thread-0a1b2c3d','owner-digest','steward','subagent:sg_abc']) assert.ok(!consumerPlaceholder(p),p);
});

test('M-147 admission refuses a placeholder consumer sent from the CLI or HTTP as invalid_consumer, and keeps real names',()=>{
  // Each of these matches the name pattern, so before M-147 it was admitted.
  for(const p of ['session:claude:current','t3:THREAD','t3:thread','subagent:HANDLE','session:codex:id']) {
    assert.throws(()=>admissionConsumer(p,2),e=>e.code==='invalid_consumer'&&/placeholder/.test(e.message)&&e.fix.join(' ').includes('session, then claude, codex or opencode, then its ID'),p);
    // The filter for secrets takes a word after "session:" for one, so the help names no such form and arrives whole.
    assert.throws(()=>admissionConsumer(p,2),e=>maskText(e.fix.join(' '))===e.fix.join(' '),p);
  }
  assert.throws(()=>admissionConsumer('t3:<thread>',2),{code:'invalid_consumer'},'a malformed name stays refused');
  for(const real of [DETECTED,'t3:thread-0a1b2c3d','owner-digest','steward','subagent:sg_'+'x'.repeat(22)]) assert.equal(admissionConsumer(real,2),real);
});

test('a phrase that names nobody counts as left out, and a claimed name is still judged', () => {
  for (const phrase of ['current session', 'this session', 'the current agent session', 'my thread', 'current', 'self', '<session id>', 'None'])
    assert.equal(resolveExplicitConsumer(phrase, {}), undefined, phrase);
  for (const name of ['session:claude:current', 't3:<thread>', 'somebody else', 'codex'])
    assert.throws(() => resolveExplicitConsumer(name, {}), { code: 'invalid_consumer' }, name);
});
