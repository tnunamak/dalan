import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {Store} from '../src/store.mjs';
import {createW2InboxPositions,PARKED_LIST_LIMIT} from '../src/w2-inbox-question.mjs';
import {unseenCounts} from '../src/owner-unseen.mjs';
import {attentionRoute,bindOwnerAttention} from '../src/owner-attention.mjs';
import {createW2Effects,ATTENTION_WINDOW_MS} from '../src/w2-effects.mjs';

const EPOCH=Date.UTC(2030,0,1);
const digest=body=>createHash('sha256').update(body).digest('hex');
const ACK=({position,through,limit,witness})=>({position,through,limit,witness});
const payload=(request_id,execution_scope='read-only')=>({schema_version:1,request_id,brief:'inert fixture',inputs:[],expected_output:'findings',execution_scope});
function fixture(t) {
  const clock={now:EPOCH};
  const s=new Store(':memory:',{now:()=>clock.now,settlement:{intervalMs:0}});
  t.after(()=>s.db.close());
  const submit=(id,{review=false,kind=null,scope='read-only',prior=null}={})=>{
    const p=payload(id,scope);
    return s.submit(p,{mode:'none'},null,'owner',review,null,'normal',kind?{task_kind:kind}:null,p,null,'dot',null,'host',null,null,null,null,null,null,null,null,prior?{prior_id:prior,prior_token:'owner'}:null,null,undefined,undefined,false,undefined,null,'owner-digest');
  };
  const claim=id=>s.claim(id,'fixture');
  const finish=(id,c=claim(id),outcome='completed')=>s.finish(id,c.claim_id,outcome,outcome==='blocked'?'reason: other, fixture':'fixture result','synthetic');
  return {s,clock,submit,claim,finish};
}

test('mixed standing and newly discovered poison shares one 64-item budget without dropping a ledger row',t=>{
  const {s}=fixture(t);
  const bad=s.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source,reason) VALUES(?,'completed',?,'fixture',NULL)");
  for(let i=0;i<64;i++)bad.run('fixture-expired-'+i,s.stamp());
  const prior=s.readOwnerInboxPage();
  assert.equal(prior.gaps.length,64);
  s.acknowledgeOwnerInboxPage(ACK(prior));
  for(let i=64;i<65;i++)bad.run('fixture-expired-'+i,s.stamp());
  const page=s.readOwnerInboxPage();
  assert.equal(page.gaps.length+(page.parked_effects??[]).length,PARKED_LIST_LIMIT);
  assert.equal(page.parked_total,65);
  assert.equal(page.parked_truncated,true);
  s.acknowledgeOwnerInboxPage(ACK(page));
  assert.equal(s.db.prepare("SELECT count(*) n FROM w2_inbox_dispositions WHERE disposition='parked'").get().n,65);
  assert.equal(unseenCounts(s.db,EPOCH).counts.held,0,'these events name no job, so no job is on hold; the page above lists them');
  assert.equal(s.db.prepare("SELECT count(*) n FROM w2_effects").get().n,0,'read and ACK never dispatch');
});

test('bounded carryover rotates past a poison-held head and lets independent work recover',t=>{
  const {s}=fixture(t);
  const scope={owner:'fixture',installation:'room',stream:'stream',filter:'*'};
  const a={sequence:1,eventId:'a',requestId:'old',kind:'notice',visible:false,held:'verification_pending'};
  const b={sequence:2,eventId:'b',requestId:'new',kind:'notice',visible:false,held:'verification_pending'};
  const c={sequence:3,eventId:'c',requestId:'other',kind:'notice'};
  const rows=[a,b,c];
  const api=createW2InboxPositions({db:s.db,authorize:()=>true,
    readRows:(_,{after,limit})=>rows.filter(r=>r.sequence>after).slice(0,limit),
    recheck:(_,{sequence})=>rows[sequence-1]});
  const read=()=>api.read(scope,{limit:1}),ack=p=>s.transaction(()=>api.acknowledge(scope,ACK(p)));
  ack(read());ack(read());
  assert.equal(read().events[0].eventId,'c','other job can pass held jobs');
  ack(read());
  delete b.held;delete b.visible;
  const head=read();assert.equal(head.held?.[0].request_id,'old');
  ack(head);assert.equal(ack(head).replayed,true);
  const recovered=read();
  assert.deepEqual(recovered.events.map(x=>x.eventId),['b']);
  ack(recovered);
  assert.equal(s.db.prepare("SELECT disposition FROM w2_inbox_dispositions WHERE event_id='a'").get().disposition,'held');
  assert.equal(s.db.prepare("SELECT disposition FROM w2_inbox_dispositions WHERE event_id='b'").get().disposition,'accepted');
});

test('only the first exact named reader of a completed answer earns policy acceptance, never review or build',t=>{
  const {s,submit,finish}=fixture(t);
  for(const [id,options,outcome] of [
    ['answer',{}],['review-flag',{review:true}],['review-meta',{kind:'audit-review'}],
    ['build-meta',{kind:'build'}],['implementation',{scope:'implementation'}],['blocked',{},'blocked'],['explicit',{}],
  ]) {
    submit(id,options);
    finish(id,undefined,outcome);
  }
  assert.equal(s.receiveResult('answer',['steward'],'get'),null);
  assert.equal(s.latestDecision('answer'),null);
  assert.equal(s.receiveResult('answer',['owner-digest'],'get').consumer,'owner-digest');
  assert.equal(s.latestDecision('answer').actor_kind,'policy');
  assert.equal(s.receiveResult('answer',['owner-digest'],'get'),null);
  for(const id of ['review-flag','review-meta','build-meta','implementation','blocked']){
    assert.ok(s.receiveResult(id,['owner-digest'],'get'),id);
    assert.equal(s.latestDecision(id),null,id);
  }
  s.decide('explicit','not_useful');
  s.receiveResult('explicit',['owner-digest'],'get');
  assert.equal(s.latestDecision('explicit').decision,'not_useful');
  s.decide('answer','not_useful');
  assert.equal(s.latestDecision('answer').decision,'not_useful','explicit owner decision overrides the policy row');
  assert.equal(s.db.prepare("SELECT count(*) n FROM continuing_events WHERE kind='requester_use'").get().n,0);
});

test('an answered question and self-cancelled job cannot overtake a later result; another cancellation remains actionable',t=>{
  const {s,submit,claim,finish}=fixture(t);
  const id='answered-job';
  submit(id);const first=claim(id);
  s.askQuestion(id,first.claim_id,'q1','fixture question','local-principal');
  const before=s.readOwnerInboxPage();
  assert.ok(before.events.some(e=>e.requestId===id&&e.kind==='question_open'));
  s.releaseWorkerClaim(id,first.claim_id,first.epoch,'fixture ended');
  s.answerQuestion(id,'q1','fixture answer',{key:'answer'});
  const second=claim(id);
  s.consumeAnswer(id,second.claim_id,'q1');
  finish(id,second);
  submit('cancelled-self');s.cancel('cancelled-self','fixture');
  submit('cancelled-other');s.transaction(()=>s.cancelInTransaction('cancelled-other','fixture','system'));
  assert.throws(()=>s.acknowledgeOwnerInboxPage(ACK(before)),/snapshot_changed/);
  const after=s.readOwnerInboxPage();
  assert.deepEqual(after.events.map(e=>[e.requestId,e.kind]),[[id,'completed'],['cancelled-other','cancelled']]);
  s.acknowledgeOwnerInboxPage(ACK(after));
  assert.equal(s.db.prepare("SELECT disposition FROM w2_inbox_dispositions WHERE request_id=? ORDER BY seq LIMIT 1").get(id).disposition,'suppressed');
  assert.equal(s.consumptionFor(id).length,0);
});

test('a stale notification is refused for its own job and cannot fence another job',t=>{
  const {s,submit,claim,finish}=fixture(t);
  const id='superseded-first',other='independent-other';
  submit(id);finish(id);
  const event=job=>{
    const existing=s.db.prepare("SELECT id FROM notifications WHERE request_id=? AND body IS NULL AND kind IN ('wait','t3')").get(job);
    if(existing)return existing.id;
    const id='evt-'+job;
    s.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at) VALUES(?,?,?,?)").run(id,'wait',job,s.stamp());
    return id;
  };
  const prior=event(id);
  assert.equal(s.w2OccurrenceCurrent(id,prior),true);
  submit('superseding-next',{prior:id});finish('superseding-next');
  submit(other);finish(other);
  const independent=event(other);
  assert.equal(s.w2OccurrenceCurrent(id,prior),false);
  assert.equal(s.w2OccurrenceCurrent(other,independent),true);
  assert.ok(!s.readOwnerInboxPage().events.some(e=>e.requestId===id),'superseded delivery event is not actionable');
  assert.ok(s.get(id).report,'original evidence remains readable');
  assert.equal(s.db.prepare("SELECT count(*) n FROM w2_attempts").get().n,0);
});

test('attention reroute needs approved new binding and exact rejected state; does not renew window',t=>{
  const {s,clock}=fixture(t);
  const e=createW2Effects({db:s.db,clock:()=>clock.now,rootOf:id=>id,readyOf:()=>clock.now,gates:{check:()=>null}});
  const reserve=(id,thread,revision=0)=>s.transaction(()=>e.reserve({owner:'owner',requestId:'',eventId:id,kind:'attention',route:attentionRoute(thread),
    revision,caller:'receiver',bodyDigest:digest(id),cost:0}));
  bindOwnerAttention(s.db,e,'old');
  e.bind({owner:'owner',kind:'attention',route:attentionRoute('unselected'),enabled:true,maxUnitCost:0});
  const failed=reserve('known','old'), timeout=reserve('timeout','old');
  const expired=reserve('expired','old');
  for(const [r,state] of [[failed,'rejected_before_accept'],[timeout,'uncertain'],[expired,'rejected_before_accept']]){
    assert.equal(e.markSending(r.effectKey),true);
    e.transition(r.effectKey,'sending',state,'synthetic');
  }
  assert.equal(reserve('known','unselected',1).reason,'occurrence_route_switch_refused');
  bindOwnerAttention(s.db,e,'new');
  clock.now+=1000;
  const moved=reserve('known','new',1);
  assert.equal(moved.state,'reserved');
  assert.equal(moved.expiresMs,failed.expiresMs);
  assert.equal(reserve('timeout','new',1).reason,'occurrence_route_switch_refused');
  clock.now+=ATTENTION_WINDOW_MS;
  assert.equal(reserve('expired','new',1).reason,'retry_window_expired');
});
