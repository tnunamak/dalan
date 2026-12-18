import assert from 'node:assert/strict';
import {test} from 'node:test';
import {continuingPage} from '../src/continuing-events.mjs';
import {Store} from '../src/store.mjs';
import {createRequesterWorkRoute,handleFrame} from '../src/mcp-stdio.mjs';

const handle='sg_'+'b'.repeat(43), owner='fixture-owner-token', worker='dot', delivery={mode:'none'};
const assignment=(request_id,brief='Choose Cedar.')=>({request_id,schema_version:1,brief,inputs:[],expected_output:'One label',execution_scope:'read-only'});
const submit=(store,id,{overlap,follows,revises}={})=>{
  const a=assignment(id), scope={id:handle,overlap};
  const grant=store.checkSubagentSubmission(id,owner,scope,[follows?.prior_id,revises?.prior_id]);
  return store.submit(a,delivery,null,owner,false,null,'normal',null,a,null,worker,null,'none',...Array(2).fill(undefined),revises?id:null,...Array(5).fill(undefined),revises??null,follows??null,undefined,scope);
};
const count=store=>store.db.prepare('SELECT COUNT(*) n FROM assignments').get().n;
const fresh=t=>{const store=new Store(':memory:');t.after(()=>store.db.close());return store;};

test('a second new offer on a handle with an open offer is refused and stores nothing',t=>{
  const store=fresh(t); submit(store,'overlap-first-01');
  const before=count(store);
  assert.throws(()=>submit(store,'overlap-second-1'),e=>e.code==='subagent_offer_unresolved'&&e.unresolved_request_id==='overlap-first-01'&&e.remedies.join()==='wait,stop,overlap');
  assert.equal(count(store),before);
  assert.equal(store.hasAssignment('overlap-second-1'),false);
});
test('explicit overlap admits the new job and its queued event shows overlap',t=>{
  const store=fresh(t); submit(store,'overlap-first-01');
  submit(store,'overlap-second-1',{overlap:true});
  assert.equal(store.hasAssignment('overlap-second-1'),true);
  const row=store.db.prepare("SELECT reason FROM continuing_events WHERE request_id=? AND kind='queued'").get('overlap-second-1');
  assert.equal(row.reason,'overlap');
  assert.equal(store.db.prepare("SELECT reason FROM continuing_events WHERE request_id=? AND kind='queued'").get('overlap-first-01').reason,null);
  assert.equal(continuingPage(store.db,'overlap-second-1').events.find(e=>e.kind==='queued').overlap,true);
  assert.equal(continuingPage(store.db,'overlap-first-01').events.find(e=>e.kind==='queued').overlap,undefined);
});
test('a correction of the open job and a follow-up of a finished one are admitted',t=>{
  const store=fresh(t); submit(store,'overlap-first-01');
  submit(store,'overlap-fix-0001',{revises:{prior_id:'overlap-first-01',prior_token:owner,withdraw_prior:true,require_active_prior:true}});
  assert.equal(store.hasAssignment('overlap-fix-0001'),true);
  const held=store.claim('overlap-fix-0001','fixture-worker');
  store.finish('overlap-fix-0001',held.claim_id,'completed','Done','Done.');
  submit(store,'overlap-follow-1',{follows:{prior_id:'overlap-fix-0001',prior_token:owner}});
  assert.equal(store.hasAssignment('overlap-follow-1'),true);
});
test('finished or withdrawn prior work never blocks',t=>{
  const store=fresh(t); submit(store,'overlap-first-01');
  const held=store.claim('overlap-first-01','fixture-worker');
  store.finish('overlap-first-01',held.claim_id,'completed','Done','Done.');
  submit(store,'overlap-second-1');
  store.cancel('overlap-second-1');
  submit(store,'overlap-third-01');
  assert.equal(store.hasAssignment('overlap-third-01'),true);
});
test('exact replay of the first request id returns the original receipt',t=>{
  const store=fresh(t); const first=submit(store,'overlap-first-01');
  const replay=submit(store,'overlap-first-01');
  assert.equal(replay.request_id,first.request_id);
  assert.equal(replay.duplicate,true);
  assert.equal(count(store),1);
});
test('dalan_work_offer carries overlap and reports the typed refusal',async t=>{
  const store=fresh(t); submit(store,'overlap-first-01');
  const route=createRequesterWorkRoute({credential:()=>owner,call:async(path,o)=>{
    if(path.startsWith('/subagent?'))return store.subagentHistory(handle,o.token,0);
    assert.equal(path,'/submit');
    const p=o.payload, scope={id:p.subagent_id,overlap:p.overlap};
    try {
      const grant=store.checkSubagentSubmission(p.assignment.request_id,p.owner_token,scope,[]);
      const r=store.submit(p.assignment,delivery,null,p.owner_token,false,null,'normal',null,p.assignment,null,grant.binding.target_worker,null,'none',null,null,p.command_key,null,null,null,null,null,null,null,undefined,scope);
      return {...r,...store.continuingAttribution(p.assignment.request_id)};
    } catch(e) {
      if(e.code==='subagent_offer_unresolved') throw Object.assign(new Error(e.message),{kind:'http',http_status:409,code:e.code,unresolved_request_id:e.unresolved_request_id,remedies:e.remedies});
      throw e;
    }
  }});
  const offer=(id,extra={})=>handleFrame({jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'dalan_work_offer',
    arguments:{subagent_id:handle,assignment:assignment(id),...extra}}},{requesterWork:route});
  const refused=(await offer('overlap-second-1')).result;
  assert.equal(refused.isError,true);
  assert.equal(refused.structuredContent.code,'subagent_offer_unresolved');
  assert.equal(refused.structuredContent.unresolved_request_id,'overlap-first-01');
  assert.equal(store.hasAssignment('overlap-second-1'),false);
  const ok=(await offer('overlap-second-1',{overlap:true})).result;
  assert.equal(ok.isError,undefined);
  assert.equal(store.hasAssignment('overlap-second-1'),true);
});
test('a follow-up of a finished job still needs a choice when a sibling is open',t=>{
  const store=fresh(t); submit(store,'overlap-first-01');
  const held=store.claim('overlap-first-01','fixture-worker');
  store.finish('overlap-first-01',held.claim_id,'completed','Done','Done.');
  submit(store,'overlap-sibling1');
  const follows={prior_id:'overlap-first-01',prior_token:owner};
  assert.throws(()=>submit(store,'overlap-follow-1',{follows}),
    e=>e.code==='subagent_offer_unresolved'&&e.unresolved_request_id==='overlap-sibling1');
  assert.equal(store.hasAssignment('overlap-follow-1'),false);
  submit(store,'overlap-follow-1',{follows,overlap:true});
  assert.equal(store.hasAssignment('overlap-follow-1'),true);
});
