// Store-level tests of the spaced pickup digest (src/pickup-digest.mjs): injected clock, fake owner-attention sender, no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { parseWorkers } from '../src/workers.mjs';
import { checkAlerts } from '../src/alerts.mjs';
import { attentionEventId,attentionRoute,bindOwnerAttention,ownerAttention } from '../src/owner-attention.mjs';
import { runPickupDigests, classifyDisposition, DIGEST_CHUNK_IDS, DIGEST_CHUNK_BYTES, DIGEST_SPACING_MS } from '../src/pickup-digest.mjs';
import {formatStatusScreen,formatStatusSummary} from '../src/status-summary.mjs';

process.env.DALAN_ALERTS_FILE=join(tmpdir(),'pickup-digest-test-no-alerts.env');
const S=1000, MIN=60*S, BOUND=3_600_000, origin=Date.parse('2026-12-15T08:00:00Z');

// A fake owner attention ledger: an accepted key replays as accepted and is never delivered twice.
function fakeSender() {
  const s={calls:[],accepted:new Map(),mode:()=>'ok',during:null};
  s.send=async(_title,text,key,options)=>{
    assert.deepEqual(options,{routine:true},'the page about waiting jobs leaves places for real faults');
    s.calls.push({key,text});
    if(s.accepted.has(key)) return {ok:true,disposition:'host_accepted'};
    const mode=s.mode(key,text);
    if(s.during) await s.during(key);
    if(mode==='ok') {s.accepted.set(key,text);return {ok:true,disposition:'host_accepted'};}
    if(mode==='accept_then_throw') {s.accepted.set(key,text);throw new Error('crash after accept');}
    if(mode==='throw') throw new Error('sender failed');
    return {ok:false,disposition:mode};
  };
  s.pages=(re=/./)=>[...s.accepted.entries()].filter(([,text])=>re.test(text)).map(([key,text])=>({key,text,ids:(text.match(/Waiting at \S+: (.*?)\. Inspect/)?.[1]??'').split(', ').filter(Boolean)}));
  return s;
}

function fixture(t,{file}={}) {
  const root=mkdtempSync(join(tmpdir(),'dalan-pickup-digest-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let now=origin;
  const path=file??join(root,'bridge.db');
  const open=()=>{
    // Fair claim order pages a worker only for work its claim would grant, so every worker the fixture names is a real one.
    const store=new Store(path,{now:()=>now,workers:parseWorkers({workers:{dot:{},first:{},other:{}}},{builtin:true})});
    store.deadlineCapacity=()=>({state:'known',free_lanes:2});
    store.allDeadlineLanesStarted=()=>false;
    return store;
  };
  const h={root,path,store:open(),sender:fakeSender(),n:0,
    advance:ms=>{now+=ms;},setNow:v=>{now=v;},nowMs:()=>now,at:()=>new Date(now).toISOString(),
    reopen:()=>{h.store.db.close();h.store=open();}};
  t.after(()=>{try{h.store.db.close();}catch{}});
  h.add=(count,worker='dot',prefix='job')=>{
    const ids=[];
    for(let i=0;i<count;i++) {
      const id=`${prefix}-${worker}-${++h.n}`;
      const job={schema_version:1,request_id:id,brief:'fixture waiting job',inputs:[],expected_output:'fixture',execution_scope:'read-only'};
      h.store.submit(job,{mode:'none'},null,'owner',false,null,'normal',null,job,null,worker);
      h.store.db.prepare('INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES(?,?,?,?,?,?)')
        .run(id,worker,'wake-'+id,'known',h.at(),BOUND);
      ids.push(id);
    }
    return ids;
  };
  h.sweep=()=>h.store.sweepDispatchDeadlines();
  h.digest=()=>{h.sweep();return runPickupDigests(h.store,h.sender.send);};
  // One minute passes, then the alert pass runs.
  h.tick=async(n=1)=>{for(let i=0;i<n;i++){h.advance(MIN);await h.digest();}};
  h.rows=(where='1=1')=>h.store.db.prepare(`SELECT e.*,p.worker FROM pickup_notice_episodes e JOIN pickup_deadlines p ON p.id=e.pickup_id WHERE ${where} ORDER BY e.opened_at,e.pickup_id,e.stage`).all();
  h.attempts=()=>h.store.db.prepare('SELECT * FROM pickup_digest_attempts ORDER BY id').all();
  h.grant=id=>h.store.deadlines.claim({requestId:id,claimId:'c-'+id,worker:'dot',at:h.at(),bound:BOUND,observable:true});
  h.view=(worker='dot')=>h.store.status().by_worker[worker]?.pickup_digest??{};
  return h;
}
const stage180=/pickup_stall 180s/;

test('a verified full worker does not page a pending pickup digest, and resumes on a free place',async t=>{
  const h=fixture(t); h.add(2);
  h.advance(181*S); h.sweep();
  assert.equal(h.rows().length,2,'a valid prior stall is retained');
  h.store.deadlineCapacity=()=>({state:'known',free_lanes:0,lane_capacity:2});
  h.store.allDeadlineLanesStarted=()=>true;
  await h.digest();
  assert.equal(h.sender.pages(stage180).length,0,'no pickup page when every place is held');
  h.store.deadlineCapacity=()=>({state:'known',free_lanes:1,lane_capacity:2});
  h.store.allDeadlineLanesStarted=()=>false;
  await h.digest();
  assert.equal(h.sender.pages(stage180).length,1,'the previously eligible wait was not lost');
});

test('status reads background jobs waiting their turn, not a missed pickup, while the worker is full',t=>{
  const h=fixture(t); const ids=h.add(2);
  for(const id of ids) h.store.db.prepare("UPDATE assignments SET priority='background' WHERE request_id=?").run(id);
  h.store.allDeadlineLanesStarted=worker=>worker==='dot';
  const pickup=h.store.status().by_worker.dot.pickup;
  assert.equal(pickup.waiting_turn,2); assert.equal(pickup.capacity_full,true);
  const status={oldest_queue_age_ms:20*MIN,by_worker:{dot:{counts:[{status:'queued',count:2},{status:'claimed',count:2}],last_call_at:new Date(origin-2*MIN).toISOString(),pickup,start:{}}}};
  const opts={home:'/fixture',now:origin};
  assert.match(formatStatusScreen(status,opts),/2 (waiting|queued) \(oldest 20 min; 2 background, waiting their turn\)/);
  assert.doesNotMatch(formatStatusScreen(status,opts),/not come for work/);
  status.by_worker.dot.last_call_at=new Date(origin-20*MIN).toISOString();
  assert.match(formatStatusScreen(status,opts),/not come for work/,'a silent worker that holds every place is not healthy');
  assert.match(formatStatusSummary(status,opts),/2 (waiting|queued) \(oldest 20 min; 2 background, waiting their turn\)/);
});

test('5 jobs cross 180 s in one tick: one page naming all 5, exactly those 5 rows marked',async t=>{
  const h=fixture(t);
  const ids=h.add(5);
  await h.tick(4);
  const pages=h.sender.pages(stage180);
  assert.equal(pages.length,1,'one page, not one per row');
  assert.deepEqual(pages[0].ids.sort(),[...ids].sort());
  assert.equal(h.rows("e.stage='180s' AND e.alerted_at IS NOT NULL").length,5);
  assert.equal(h.rows("e.stage='180s' AND e.alerted_at IS NULL").length,0);
});

test('3 more jobs cross 2 minutes later: no page until 10 minutes after the first, then one page naming exactly those 3',async t=>{
  const h=fixture(t);
  h.add(5);
  await h.tick(4);
  const firstAt=Date.parse(h.store.db.prepare("SELECT last_paged_at FROM pickup_digest WHERE stage='180s'").get().last_paged_at);
  assert.equal(h.sender.pages(stage180).length,1);
  const more=h.add(3);
  while(h.nowMs()<firstAt+DIGEST_SPACING_MS-MIN){await h.tick();}
  assert.equal(h.sender.pages(stage180).length,1,'spacing holds the second page back');
  await h.tick(2);
  const pages=h.sender.pages(stage180);
  assert.equal(pages.length,2);
  assert.deepEqual(pages[1].ids.sort(),[...more].sort());
});

test('130 waiting jobs: 4 pages of at most 40 ids and 3500 bytes, every id printed exactly once, rows marked only as their page settles',async t=>{
  const h=fixture(t);
  const ids=h.add(130);
  // A chunk's rows are unmarked until that chunk settles: observe the count while each send is in flight.
  const markedDuringSend=[];
  h.sender.during=async()=>{markedDuringSend.push(h.rows("e.stage='180s' AND e.alerted_at IS NOT NULL").length);};
  await h.tick(4);
  const pages=h.sender.pages(stage180);
  assert.equal(pages.length,4);
  assert.deepEqual(markedDuringSend,[0,40,80,120],'no member marked before its own chunk settles');
  const printed=pages.flatMap(p=>p.ids);
  assert.equal(printed.length,130);
  assert.deepEqual([...new Set(printed)].sort(),[...ids].sort(),'every id exactly once, no "+K more"');
  for(const p of pages) {assert.ok(p.ids.length<=DIGEST_CHUNK_IDS);assert.ok(Buffer.byteLength(p.text)<=DIGEST_CHUNK_BYTES);assert.doesNotMatch(p.text,/\+\d+ more/);}
  assert.equal(h.rows("e.stage='180s' AND e.alerted_at IS NULL").length,0);
});

test('a sender that rejects oversize text does not wedge a group with long ids',async t=>{
  const h=fixture(t);
  h.add(60,'dot','x'.repeat(200));
  h.sender.mode=(_key,text)=>Buffer.byteLength(text)>DIGEST_CHUNK_BYTES?'rejected_before_accept':'ok';
  await h.tick(4);
  assert.equal(h.sender.pages(stage180).flatMap(p=>p.ids).length,60);
  assert.ok(h.sender.pages(stage180).length>=2,'long ids split by bytes before the id count');
  assert.equal(h.attempts().filter(a=>a.state==='pending').length,0);
});

test('a job crosses and is granted before its group is due: not paged, and the readback counts it (D2)',async t=>{
  const h=fixture(t);
  h.add(2);
  await h.tick(4);
  assert.equal(h.sender.pages(stage180).length,1);
  const [late]=h.add(1);
  await h.tick(4);
  h.grant(late);
  await h.tick(1);
  assert.equal(h.view()['180s'].unpaged_closed_24h,1);
  while(h.nowMs()<origin+20*MIN) await h.tick();
  assert.ok(h.sender.pages(stage180).every(p=>!p.ids.includes(late)),'the granted job is never named');
  assert.equal(h.sender.pages(stage180).length,1);
});

test('a job that closed after the first digest never appears as still waiting in a later digest',async t=>{
  const h=fixture(t);
  const first=h.add(2);
  await h.tick(4);
  h.grant(first[0]);
  const next=h.add(1);
  while(h.nowMs()<origin+20*MIN) await h.tick();
  const pages=h.sender.pages(stage180);
  assert.equal(pages.length,2);
  assert.deepEqual(pages[1].ids,next);
});

test('a stall resolves fully, then 4 minutes later a new job crosses: it pages on that tick, without waiting for the spacing',async t=>{
  const h=fixture(t);
  const first=h.add(2);
  await h.tick(4);
  for(const id of first) h.grant(id);
  await h.tick(4);
  const fresh=h.add(1);
  await h.tick(2);
  assert.equal(h.sender.pages(stage180).length,1,'not yet crossed');
  const before=h.sender.pages(stage180).length;
  await h.tick(1);
  const pages=h.sender.pages(stage180);
  assert.equal(pages.length,before+1,'paged on the first tick it crossed');
  assert.deepEqual(pages[pages.length-1].ids,fresh);
  assert.ok(h.nowMs()-Date.parse(h.store.db.prepare("SELECT last_paged_at FROM pickup_digest WHERE stage='180s'").get().last_paged_at)<DIGEST_SPACING_MS);
});

test('a row opens during an awaited send: it is not marked and pages in the next attempt',async t=>{
  const h=fixture(t);
  h.add(2);
  h.advance(181*S);
  let late;
  h.sender.during=async()=>{h.sender.during=null;late=h.add(1);h.advance(181*S);h.sweep();};
  await h.digest();
  const lateRow=h.rows(`e.request_id='${late[0]}' AND e.stage='180s'`)[0];
  assert.ok(lateRow,'the row opened during the send');
  assert.equal(lateRow.alerted_at,null,'not marked: it was not printed');
  while(h.sender.pages(stage180).length<2&&h.nowMs()<origin+40*MIN) await h.tick();
  assert.deepEqual(h.sender.pages(stage180)[1].ids,late);
});

test('no channel, then a channel appears: the same attempt id is sent once, nothing marked before',async t=>{
  const h=fixture(t);
  h.add(3);
  h.sender.mode=()=>'no_channel';
  await h.tick(6);
  assert.equal(h.rows("e.alerted_at IS NOT NULL").length,0);
  const pending=h.attempts().filter(a=>a.stage==='180s');
  assert.equal(pending.length,1,'one attempt, retried');
  assert.equal(pending[0].state,'pending');
  h.sender.mode=()=>'ok';
  await h.tick(1);
  const settled=h.attempts().filter(a=>a.stage==='180s');
  assert.equal(settled.length,1);
  assert.equal(settled[0].state,'sent');
  assert.equal(h.sender.pages(stage180).length,1);
  assert.equal(h.sender.pages(stage180)[0].key,`alert:pickup-digest:${settled[0].id}`);
});

test('uncertain disposition: members marked, attempt uncertain, the key is never sent again, later rows get a new id',async t=>{
  const h=fixture(t);
  const ids=h.add(2);
  h.sender.mode=()=>'uncertain';
  await h.tick(4);
  const [attempt]=h.attempts().filter(a=>a.stage==='180s');
  assert.equal(attempt.state,'uncertain');
  assert.equal(h.rows("e.stage='180s' AND e.alerted_at IS NOT NULL").length,ids.length);
  h.sender.mode=()=>'ok';
  h.add(1);
  await h.tick(12);
  const key=`alert:pickup-digest:${attempt.id}`;
  assert.equal(h.sender.calls.filter(c=>c.key===key).length,1,'the uncertain key is sent exactly once');
  const later=h.attempts().filter(a=>a.stage==='180s').at(-1);
  assert.ok(later.id>attempt.id);
  assert.equal(later.state,'sent');
  assert.equal(h.view()['180s'].uncertain_attempts_24h,1);
});

test('crash after the host accepted, before settle: the replay settles it and exactly one page is delivered',async t=>{
  const h=fixture(t);
  h.add(3);
  h.sender.mode=()=>'accept_then_throw';
  await h.tick(3);
  assert.equal(h.attempts().find(a=>a.stage==='180s').state,'pending','a thrown send leaves the attempt pending');
  assert.equal(h.rows("e.alerted_at IS NOT NULL").length,0);
  await h.tick(1);
  assert.equal(h.attempts().find(a=>a.stage==='180s').state,'sent');
  assert.equal(h.rows("e.stage='180s' AND e.alerted_at IS NOT NULL").length,3);
  assert.equal(h.sender.accepted.size,1,'one delivery');
});

test('retention reuses rowids but attempt ids never repeat (AUTOINCREMENT)',async t=>{
  const h=fixture(t);
  h.add(1);
  await h.tick(4);
  const first=h.attempts()[0].id;
  h.store.db.prepare("UPDATE pickup_digest_attempts SET settled_at='2000-01-01T00:00:00.000Z'").run();
  await h.digest();
  assert.equal(h.attempts().filter(a=>a.id===first).length,0,'old settled attempt deleted');
  h.add(1);
  await h.tick(14);
  assert.ok(h.attempts().every(a=>a.id>first),'a deleted id is never reissued');
});

test('two workers, and two stages on one worker, page separately',async t=>{
  const h=fixture(t);
  h.add(2,'dot');
  h.add(2,'other');
  await h.tick(7);
  const pages=h.sender.pages();
  const key=p=>`${/on worker (\w+)/.exec(p.text)[1]}:${/pickup_stall (\w+)/.exec(p.text)[1]}`;
  assert.deepEqual(pages.map(key).sort(),['dot:180s','dot:360s','other:180s','other:360s']);
});

test('clock moves back past last_paged_at: the group is due; the page re-bases last_paged_at so the next new row waits (A4)',async t=>{
  const h=fixture(t);
  h.add(1);
  await h.tick(4);
  const paged=Date.parse(h.store.db.prepare("SELECT last_paged_at FROM pickup_digest WHERE stage='180s'").get().last_paged_at);
  h.add(1);
  h.advance(181*S);h.sweep();
  h.setNow(paged-5*MIN);
  // The new row's notice opened at a later time stamp; the stored stamp is ahead of the clock.
  h.store.db.prepare("UPDATE pickup_notice_episodes SET opened_at=? WHERE alerted_at IS NULL").run(h.at());
  await runPickupDigests(h.store,h.sender.send);
  assert.equal(h.sender.pages(stage180).length,2,'paged at once on a clock that went back');
  assert.equal(h.store.db.prepare("SELECT last_paged_at FROM pickup_digest WHERE stage='180s'").get().last_paged_at,h.at());
  const after=h.add(1);
  h.store.db.prepare("INSERT INTO pickup_notice_episodes(pickup_id,request_id,audience,family,stage,episode,reason,opened_at,last_seen_at) SELECT id,request_id,'owner','pickup','180s',1,'r',?,? FROM pickup_deadlines WHERE request_id=?").run(h.at(),h.at(),after[0]);
  h.advance(2*MIN);
  await runPickupDigests(h.store,h.sender.send);
  assert.equal(h.sender.pages(stage180).length,2,'the next new row waits out the spacing');
});

test('an unparseable last_paged_at makes the group due',async t=>{
  const h=fixture(t);
  h.add(1);
  await h.tick(4);
  h.add(1);
  await h.tick(4);
  assert.equal(h.sender.pages(stage180).length,1,'spacing holds');
  h.store.db.prepare("UPDATE pickup_digest SET last_paged_at='not a time'").run();
  await h.tick(1);
  assert.equal(h.sender.pages(stage180).length,2);
});

test('more than 200 open pickup rows: the page says "at least"',async t=>{
  const h=fixture(t);
  h.add(201);
  await h.tick(4);
  const texts=h.sender.pages(stage180).map(p=>p.text);
  assert.ok(texts.length>0);
  assert.ok(texts.every(text=>/at least \d+ jobs waiting/.test(text)),'every page of a capped scan says "at least"');
});

test('one group send throws: the other groups still page in that tick',async t=>{
  const h=fixture(t);
  h.add(2,'first');
  h.add(2,'other');
  h.sender.mode=(_key,text)=>/worker first /.test(text)?'throw':'ok';
  await h.tick(4);
  assert.equal(h.sender.pages(/worker other /).length,1);
  assert.equal(h.sender.pages(/worker first /).length,0);
  h.sender.mode=()=>'ok';
  await h.tick(1);
  assert.equal(h.sender.pages(/worker first /).length,1,'the failed group retried the same attempt');
});

test('checkAlerts: a legacy boolean sender pages the digest once and sends no per-row page',async t=>{
  const h=fixture(t);
  h.add(2);
  h.advance(181*S);
  const keys=[];
  const logs=[];
  await checkAlerts(h.store,e=>logs.push(e),{alert:async(_t,_m,key)=>{keys.push(key);return true;}});
  await checkAlerts(h.store,e=>logs.push(e),{alert:async(_t,_m,key)=>{keys.push(key);return true;}});
  assert.equal(keys.filter(k=>k.startsWith('alert:pickup-digest:')).length,1);
  assert.equal(keys.filter(k=>k.startsWith('alert:pickup:')).length,0,'no per-row pages');
});

test('migration from a schema without the digest tables, with existing unsent rows: the first tick sends one digest per group naming them',async t=>{
  const h=fixture(t);
  const ids=h.add(3);
  h.advance(181*S);h.sweep();
  assert.equal(h.rows("e.alerted_at IS NULL").length,3);
  h.store.db.exec('DROP TABLE pickup_digest;DROP TABLE pickup_digest_attempts;DROP INDEX pickup_notice_unsent;');
  h.reopen();
  await h.digest();
  const pages=h.sender.pages(stage180);
  assert.equal(pages.length,1);
  assert.deepEqual(pages[0].ids.sort(),[...ids].sort());
});

test('disposition map: every value owner attention can return settles by one principle',()=>{
  const sent=['host_accepted','turn_started','used'].map(disposition=>({ok:true,disposition}));
  for(const r of sent) assert.equal(classifyDisposition(r),'sent');
  for(const d of ['uncertain','uncertain:x','sending','sending:x','reserved','reserved:x','not_sending'])
    assert.equal(classifyDisposition({ok:false,disposition:d}),'uncertain',d);
  for(const d of ['no_channel','rejected_before_accept','suppressed','suppressed:attention_cap_owner','suppressed:attention_cap_binding','suppressed:attention_cap_chain','suppressed:suppressed:attention_cap_owner','inbox_only:no_binding','refused:retry_backoff','unconfirmed'])
    assert.equal(classifyDisposition({ok:false,disposition:d}),'retry',d);
  for(const d of ['suppressed:other','suppressed:suppressed:other','held','held:inbox_only:quiet_hours','expired','retired','refused:occurrence_conflict','refused:retry_attempts_exhausted','refused:retry_window_expired'])
    assert.equal(classifyDisposition({ok:false,disposition:d}),'abandon',d);
});

test('a non-cap suppression abandons the attempt unmarked; once sendable, a fresh attempt pages the open rows exactly once',async t=>{
  const h=fixture(t);
  const ids=h.add(2);
  h.sender.mode=()=>'suppressed:binding_disabled';
  await h.tick(4);
  const [first]=h.attempts().filter(a=>a.stage==='180s');
  assert.equal(first.state,'abandoned');
  assert.equal(h.rows("e.alerted_at IS NOT NULL").length,0,'abandoned without marking');
  h.sender.mode=()=>'ok';
  await h.tick(10);
  const pages=h.sender.pages(stage180);
  assert.equal(pages.length,1);
  assert.deepEqual(pages[0].ids.sort(),[...ids].sort());
  assert.notEqual(pages[0].key,`alert:pickup-digest:${first.id}`);
  assert.equal(h.rows("e.stage='180s' AND e.alerted_at IS NULL").length,0);
});

test('a held page (quiet hours) is tried at most once per 10 minutes, not on every tick',async t=>{
  const h=fixture(t);
  h.add(2);
  h.sender.mode=()=>'held:inbox_only:quiet_hours';
  await h.tick(4);
  const before=h.attempts().filter(a=>a.stage==='180s').length;
  assert.equal(before,1,'one attempt by the first due tick');
  await h.tick(8);
  assert.equal(h.attempts().filter(a=>a.stage==='180s').length,1,'no new attempt inside the spacing');
  await h.tick(3);
  assert.equal(h.attempts().filter(a=>a.stage==='180s').length,2,'the next try after the spacing');
  assert.equal(h.rows("e.alerted_at IS NOT NULL").length,0,'a held page marks nothing');
});

// The real owner-attention path formats a ledger refusal as `${state}:${reason}`, and a cap reason already starts with the state.
test('a first cap suppression through real owner attention settles as retry, a quiet-hours hold as abandon',async t=>{
  const h=fixture(t);
  const ledgerRefusal={state:'suppressed',reason:'suppressed:attention_cap_owner'};
  const effects={reserve:()=>ledgerRefusal,markSending:()=>true,transition:()=>{}};
  const attention=ownerAttention({db:h.store.db,threadId:'owner-thread',send:async()=>({accepted:true}),log:()=>{},
    sanitize:(title,message)=>({title,message}),effects});
  assert.equal(classifyDisposition(await attention.alertResult('Dalan attention','page','alert:pickup-digest:1')),'retry');
  ledgerRefusal.state='held';ledgerRefusal.reason='inbox_only:quiet_hours';
  assert.equal(classifyDisposition(await attention.alertResult('Dalan attention','page','alert:pickup-digest:2')),'abandon');
});

test('a cap suppression retries the same key and marks only when it sends',async t=>{
  const h=fixture(t);
  h.add(2);
  h.sender.mode=()=>'suppressed:attention_cap_owner';
  await h.tick(6);
  assert.equal(h.attempts().filter(a=>a.stage==='180s').length,1);
  assert.equal(h.rows("e.alerted_at IS NOT NULL").length,0);
  h.sender.mode=()=>'ok';
  await h.tick(1);
  assert.equal(h.rows("e.stage='180s' AND e.alerted_at IS NOT NULL").length,2);
});

test('a crash during the send (sender result lost as sending) marks the members once and never resends the key',async t=>{
  const h=fixture(t);
  h.add(2);
  h.sender.mode=()=>'sending';
  await h.tick(4);
  const [a]=h.attempts().filter(x=>x.stage==='180s');
  assert.equal(a.state,'uncertain');
  h.sender.mode=()=>'ok';
  const more=h.add(1);
  await h.tick(14);
  assert.equal(h.sender.calls.filter(c=>c.key===`alert:pickup-digest:${a.id}`).length,1);
  assert.ok(h.sender.pages(stage180).some(p=>p.ids.includes(more[0])),'later rows still page');
});

test('A3: a pending attempt whose members all closed is abandoned without sending or marking',async t=>{
  const h=fixture(t);
  const ids=h.add(2);
  h.sender.mode=()=>'no_channel';
  await h.tick(4);
  for(const id of ids) h.grant(id);
  h.sender.calls.length=0;
  h.sender.mode=()=>'ok';
  await h.tick(1);
  assert.equal(h.sender.calls.length,0,'nothing sent for a closed stall');
  assert.equal(h.attempts().find(a=>a.stage==='180s').state,'abandoned');
});

// The daily limit holds the first page back; the jobs change; a restart follows and the limit has room again.
async function heldBack(t,count,change) {
  const h=fixture(t);
  const ids=h.add(count);
  h.sender.mode=()=>'suppressed:attention_cap_binding';
  await h.tick(4);
  assert.equal(h.sender.accepted.size,0);
  await change(h,ids);
  h.advance(24*60*MIN);h.reopen();
  h.sender.mode=()=>'ok';
  await h.tick(1);
  return {h,ids};
}
test('a held-back page is not sent when its jobs no longer wait, also when their notices stayed open',async t=>{
  const {h}=await heldBack(t,3,(h,[first,...others])=>{
    h.grant(first);
    const close=h.store.db.prepare("UPDATE pickup_deadlines SET closed_at=?,closed_reason='not_eligible' WHERE request_id=?");
    for(const id of others) close.run(h.at(),id);
    assert.ok(h.rows('e.closed_at IS NULL').length,'the notices themselves are still open');
  });
  assert.deepEqual(h.sender.pages(),[]);
});
test('a held-back page of which a part still holds names only that part, with its present time and number',async t=>{
  const {h,ids}=await heldBack(t,DIGEST_CHUNK_IDS+5,(h,ids)=>{for(const id of ids.slice(2)) h.grant(id);});
  const pages=h.sender.pages(stage180);
  assert.equal(pages.length,1);
  assert.deepEqual(pages[0].ids,ids.slice(0,2));
  assert.match(pages[0].text,new RegExp(`: 2 jobs waiting .*Waiting at ${h.at()}`));
  await h.tick(3);
  assert.equal(h.sender.pages(stage180).length,1,'told once');
});
test('a held-back page whose jobs all still wait goes out under its first key',async t=>{
  const {h,ids}=await heldBack(t,2,()=>{});
  assert.deepEqual(h.sender.pages(stage180).map(p=>p.ids),[ids]);
  assert.equal(h.attempts().filter(a=>a.stage==='180s').length,1);
});

test('a held-back page that may have arrived before a crash is not told again under another key',async t=>{
  const h=fixture(t),ids=h.add(3);
  h.sender.mode=()=>'suppressed:attention_cap_binding';
  await h.tick(4);
  h.advance(24*60*MIN);
  h.sender.mode=()=>'accept_then_throw';
  h.sender.during=()=>{h.sender.during=null;h.grant(ids[0]);};
  await h.tick(1);
  h.reopen();h.sender.mode=()=>'ok';
  await h.tick(3);
  assert.deepEqual(h.sender.pages(stage180).map(p=>p.ids),[ids],'one page, although a job was picked up while it was sent');
});
test('the held-back pages of one group are dropped together or not at all',async t=>{
  let failed=false;
  const {h,ids}=await heldBack(t,DIGEST_CHUNK_IDS+5,(h,ids)=>{
    h.grant(ids[0]);
    const pages=h.attempts().filter(a=>a.stage==='180s');
    assert.equal(pages.length,2);
    // The process ends between the first page and the second.
    h.store.db.exec(`CREATE TRIGGER cut BEFORE UPDATE OF state ON pickup_digest_attempts WHEN OLD.id=${pages[1].id} BEGIN SELECT RAISE(ABORT,'cut off'); END`);
    const tick=h.tick;
    h.tick=async n=>{
      await assert.rejects(tick(n),/cut off/);failed=true;
      assert.deepEqual(h.attempts().filter(a=>a.stage==='180s').map(a=>a.state),['pending','pending']);
      h.store.db.exec('DROP TRIGGER cut');h.tick=tick;await tick(1);
    };
  });
  assert.ok(failed);
  assert.deepEqual(h.sender.pages(stage180).flatMap(p=>p.ids).sort(),ids.slice(1).sort());
});

test('A5: a notice whose pickup row is gone is shown as orphan_unsent and never silently dropped',async t=>{
  const h=fixture(t);
  const [id]=h.add(1);
  h.add(1,'dot','keep');
  h.advance(181*S);h.sweep();
  h.store.db.prepare('DELETE FROM pickup_deadlines WHERE request_id=?').run(id);
  assert.equal(h.view()['180s'].orphan_unsent,1);
  await h.digest();
  assert.ok(h.sender.pages(stage180).every(p=>!p.ids.includes(id)));
  assert.equal(h.view()['180s'].orphan_unsent,1,'still visible after the tick');
});

test('readback and fields expose the digest state',async t=>{
  const h=fixture(t);
  h.add(2);
  h.sender.mode=()=>'no_channel';
  await h.tick(4);
  let view=h.view()['180s'];
  assert.equal(view.open_unsent,2);
  assert.equal(view.pending_attempt.disposition,'no_channel');
  h.sender.mode=()=>'ok';
  await h.tick(1);
  view=h.view()['180s'];
  assert.equal(view.pending_attempt,null);
  assert.ok(view.last_paged_at);
  const item=h.store.status().by_worker.dot.pickup.items[0];
  assert.ok(item.notice_episodes.every(e=>'alerted_at' in e));
});


test('composed passive status leaves pickup and landing maintenance to explicit writers',t=>{
  const h=fixture(t,{file:':memory:'});
  h.add(1);
  h.advance(4*MIN);
  let landingCalls=0;
  h.store.settleDelegatedLanding=()=>{landingCalls++;};
  const changes=()=>h.store.db.prepare('SELECT total_changes() n').get().n;
  const before=changes();
  h.store.status();
  assert.equal(h.rows().length,0);
  assert.equal(landingCalls,0);
  assert.equal(changes(),before);
  h.sweep();
  assert.ok(h.rows().length>0);
});

test('composed passive status projects stale worker evidence without changing its persisted mode',t=>{
  const h=fixture(t,{file:':memory:'});
  const db=h.store.db;
  db.prepare("INSERT INTO worker_modes(worker,evidenced_mode,evidence,since) VALUES('dot','poll','previous fixture evidence',?)").run(h.at());
  const before=db.prepare("SELECT * FROM worker_modes WHERE worker='dot'").get();
  const seen=h.store.status().by_worker.dot.wake_mode;
  assert.equal(seen.evidenced_mode,'unknown');
  assert.equal(seen.since,null);
  assert.deepEqual(db.prepare("SELECT * FROM worker_modes WHERE worker='dot'").get(),before);
});

test('composed dry-run T3 rows use no slots and do not hide a same-job webhook or another destination',t=>{
  const h=fixture(t,{file:':memory:'});
  const [t3,other]=h.add(2);
  const db=h.store.db;
  db.prepare("UPDATE assignments SET delivery='t3:fixture-thread' WHERE request_id=?").run(t3);
  db.prepare("UPDATE assignments SET delivery='resume:fixture:session' WHERE request_id=?").run(other);
  const add=db.prepare("INSERT INTO notifications(id,request_id,kind,state,next_at,created_at) VALUES(?,?,?,'pending',?,'2020-01-01')");
  for(let i=0;i<10;i++)add.run('fixture-state-'+i,t3,'blocker',0);
  add.run('fixture-worker-event',t3,'event',1);
  add.run('fixture-other-owner',other,'blocker',2);
  h.store.settleDelegatedLanding=()=>{}; // Do not run any external evidence or maintenance in selection proof.
  assert.equal(h.store.due().length,10);
  const before=db.prepare('SELECT total_changes() n FROM notifications').get().n;
  assert.deepEqual(h.store.due({t3DryRun:true}).map(row=>row.id),['fixture-worker-event','fixture-other-owner']);
  assert.equal(db.prepare('SELECT total_changes() n FROM notifications').get().n,before);
});
function pausedAttentionFixture(h,send,paused) {
  const {db,w2Effects:effects}=h.store, threadId='inert-owner';
  h.store.transaction(()=>bindOwnerAttention(db,effects,threadId));
  return ownerAttention({db,threadId,effects,paused,send,log:()=>{},
    transact:fn=>h.store.inTransaction(fn),sanitize:(title,message)=>({title,message})});
}

test('composed pause: a fresh pickup digest retains one key and is accepted only once after resume',async t=>{
  const h=fixture(t),calls=[],keys=[];
  let paused=true;
  const a=pausedAttentionFixture(h,args=>{calls.push(args);return {accepted:true};},()=>paused);
  const pass=()=>runPickupDigests(h.store,(title,text,key)=>{keys.push(key);return a.alertResult(title,text,key);});
  h.add(1);h.advance(181*S);h.sweep();
  await pass();
  const [held]=h.attempts();
  assert.equal(held.state,'pending');
  assert.equal(held.disposition,'delivery_paused');
  assert.equal(h.store.db.prepare("SELECT count(*) n FROM w2_effects WHERE action_kind='attention'").get().n,0);
  await pass();
  assert.deepEqual(h.attempts().map(row=>[row.id,row.state]),[[held.id,'pending']]);
  assert.equal(calls.length,0);
  paused=false;
  await pass(); await pass();
  assert.deepEqual(h.attempts().map(row=>[row.id,row.state]),[[held.id,'sent']]);
  assert.equal(new Set(keys).size,1);
  assert.equal(calls.length,1);
  assert.equal(h.rows("e.alerted_at IS NOT NULL").length,1);
});

for(const recorded of ['reserved','sending','uncertain']){
  test('composed pause: pickup recovery preserves the recorded '+recorded+' disposition without resending',async t=>{
    const h=fixture(t),calls=[];
    let paused=false;
    const transport=args=>{calls.push(args);return undefined;}; // no acceptance receipt
    let a=pausedAttentionFixture(h,transport,()=>paused);
    h.add(1);h.advance(181*S);h.sweep();
    await runPickupDigests(h.store,async(title,text,key)=>{
      if(recorded==='uncertain'){
        assert.equal((await a.alertResult(title,text,key)).disposition,'uncertain');
      } else {
        const eventId=attentionEventId(key);
        const item=h.store.transaction(()=>h.store.w2Effects.reserve({owner:'owner',requestId:'',eventId,kind:'attention',
          route:attentionRoute('inert-owner'),caller:'receiver',bodyDigest:createHash('sha256').update(eventId).digest('hex'),cost:0}));
        assert.equal(item.state,'reserved');
        if(recorded==='sending')assert.ok(h.store.w2Effects.markSending(item.effectKey));
      }
      throw new Error('fixture interrupt before pickup settlement');
    });
    const [pending]=h.attempts();
    assert.equal(pending.state,'pending');
    const effects=()=>h.store.db.prepare("SELECT effect_key,state FROM w2_effects WHERE action_kind='attention'").all();
    const before=effects(); assert.equal(before[0].state,recorded);
    h.reopen(); paused=true;
    a=pausedAttentionFixture(h,transport,()=>paused);
    const pass=()=>runPickupDigests(h.store,a.alertResult);
    await pass();
    assert.deepEqual(h.attempts().map(row=>[row.id,row.state,row.disposition]),[[pending.id,'uncertain',recorded]]);
    assert.deepEqual(effects(),before,'pause never changes or replaces the prior W2 frame');
    paused=false; await pass();
    assert.equal(h.attempts().length,1,'there is no new attempt after resuming');
    assert.equal(calls.length,recorded==='uncertain'?1:0);
  });
}
