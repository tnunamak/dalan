// A requester holds its own inbox position over HTTP: real Store, real server process, real owner socket.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {test} from 'node:test';
import {harness} from './fault-cancel-finish-e2e.mjs';
import {unseenAlerts} from '../src/owner-unseen.mjs';
import {PARKED_LIST_LIMIT} from '../src/w2-inbox-question.mjs';

const seal='/continuing/inbox', ackRoute='/continuing/inbox/ack';
const q=o=>new URLSearchParams(o).toString();

async function fixture(t) {
  const h=await harness('w2-inbox-route');
  t.after(()=>h.close());
  const id='req_'+randomBytes(8).toString('hex'), owner=randomBytes(32).toString('hex');
  let poison;
  mkdirSync(dirname(h.dbPath),{recursive:true,mode:0o700});
  // The HTTP submit does not yet seal a W2 return record, so the job and its history are seeded in the Store.
  const seed=(s,jobId)=>{
    const payload={schema_version:1,request_id:jobId,inputs:[],brief:'Fictional inbox route fixture',execution_scope:'read-only',expected_output:'fixture only'};
    const args=[payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,'dot','worker'];
    args[15]='fixture-submit';args[27]={kind:'owner-report',seconds:60,minimum_seconds:60};
    s.submit(...args);
  };
  const add=(s,jobId,kind)=>Number(s.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source) VALUES(?,?,?,'inert-fixture')")
    .run(jobId,kind,new Date().toISOString()).lastInsertRowid);
  h.inspect(s=>{seed(s,id);poison=add(s,id,'unknown-detached-v0');add(s,id,'accepted');add(s,id,'accepted');s.settlement.drain();}); // the seeded database carries the clock anchor a bridge that ran before keeps
  await h.start();
  const hdr={'x-owner-capability':owner};
  const page=(installation,extra={})=>h.admin(seal+'?'+q({id,installation_ref:installation,harness:'fixture-harness',limit:'1',...extra}),null,hdr);
  const ack=(body,headers=hdr)=>h.admin(ackRoute,{id,harness:'fixture-harness',...body},headers);
  const rows=table=>h.inspect(s=>s.db.prepare(`SELECT count(*) n FROM ${table}`).get().n);
  const insert=(jobId,kind)=>h.inspect(s=>add(s,jobId,kind));
  const seedJob=jobId=>h.inspect(s=>seed(s,jobId));
  return {h,id,owner,hdr,page,ack,rows,insert,seedJob,poison:Number(poison)};
}
const echo=(installation,p,kind)=>({installation_ref:installation,position:p.position,through:p.through,limit:p.limit,witness:p.witness,...(kind?{kind}:{})});

test('two installations keep independent positions over HTTP',async t=>{
  const f=await fixture(t);
  const first=await f.page('install-1');
  assert.equal(first.status,200,JSON.stringify(first));
  assert.equal(first.body.position,0);
  const done=await f.ack(echo('install-1',first.body));
  assert.equal(done.status,200,JSON.stringify(done));
  assert.equal(done.body.position,first.body.through);
  assert.equal((await f.page('install-1')).body.position,first.body.through);
  assert.equal((await f.page('install-2')).body.position,0,'a second installation starts at its own position');
  // No installation means no position: the route never falls back to a shared one.
  const missing=await f.h.admin(seal+'?'+q({id:f.id,harness:'fixture-harness'}),null,f.hdr);
  assert.equal(missing.status,400);
  assert.equal(f.rows('w2_inbox_positions'),1);
  await f.h.stop();await f.h.start(); // positions are durable
  assert.equal((await f.page('install-1')).body.position,first.body.through);
  f.h.beginPassedTeardown();
});

test('an ack from another binding is refused',async t=>{
  const f=await fixture(t);
  const mine=(await f.page('install-1')).body;
  for(const other of [{installation_ref:'install-2'},{harness:'second-harness'}]) {
    const refused=await f.ack({...echo('install-1',mine),...other});
    assert.equal(refused.status,400,JSON.stringify(refused));
    assert.match(refused.body.error,/w2_inbox_snapshot_changed/u);
  }
  const wrongOwner=await f.ack(echo('install-1',mine),{'x-owner-capability':randomBytes(32).toString('hex')});
  assert.equal(wrongOwner.status,400);
  assert.equal(wrongOwner.body.code,'owner_access_unavailable');
  const noOwner=await f.h.admin(seal+'?'+q({id:f.id,installation_ref:'install-1',harness:'fixture-harness'}),null,{});
  assert.equal(noOwner.status,400);
  assert.equal(f.rows('w2_inbox_positions'),0,'no refused acknowledgement moved a position');
  assert.equal((await f.page('install-1')).body.position,0);
  f.h.beginPassedTeardown();
});

test('paging and acking never enqueue a notification',async t=>{
  const f=await fixture(t);
  const before=f.rows('notifications'), events=f.rows('continuing_events');
  for(let i=0;i<3;i++) {
    const p=(await f.page('install-1')).body;
    assert.equal((await f.ack(echo('install-1',p))).status,200);
  }
  assert.equal((await f.page('install-1')).body.hasMore,false);
  assert.equal(f.rows('notifications'),before);
  assert.equal(f.rows('continuing_events'),events);
  f.h.beginPassedTeardown();
});

// Walk one installation to the end, acknowledging every page; returns everything each page showed.
async function walk(f,installation,extra={}) {
  const out={pages:[],events:[],skipped:[],gaps:[]};
  for(let guard=0;;guard++) {
    assert(guard<64,'the walk ends');
    const p=(await f.page(installation,extra)).body;
    out.pages.push(p);out.events.push(...p.events);out.skipped.push(...p.skipped);out.gaps.push(...(p.gaps??[]));
    assert.equal((await f.ack(echo(installation,p,extra.kind))).status,200);
    if(!p.hasMore)return out;
  }
}

test('a bad source row is parked with a durable reason and later items still page',async t=>{
  const f=await fixture(t);
  const first=await walk(f,'install-1',{kind:'result_accepted'});
  assert.deepEqual(first.skipped,[],'a bad row is never just passed over');
  assert.deepEqual(first.events.map(e=>e.kind),['result_accepted','result_accepted'],'items behind the bad row still page');
  assert(first.gaps.some(g=>g.sequence===f.poison&&g.reason==='w2_inbox_unprojectable_event'&&!g.standing));
  assert.equal(f.h.inspect(s=>s.db.prepare("SELECT count(*) n FROM w2_inbox_dispositions WHERE seq=? AND disposition='parked' AND reason='w2_inbox_unprojectable_event'").get(f.poison).n),1);
  assert.equal(f.h.inspect(s=>s.db.prepare("SELECT count(*) n FROM w2_inbox_dispositions WHERE seq=? AND disposition='accepted'").get(f.poison).n),0,'bad input is never accepted');
  // After a restart the installation that acknowledged past it still sees it parked, with its reason.
  await f.h.stop();await f.h.start();
  const again=(await f.page('install-1',{kind:'result_accepted'})).body;
  assert.deepEqual(again.events,[]);
  assert.deepEqual(again.gaps.map(g=>[g.sequence,g.reason,g.standing]),[[f.poison,'w2_inbox_unprojectable_event',true]]);
  // A fresh installation reads the same history and finds the same reason.
  const other=(await f.page('install-2',{kind:'result_accepted',limit:'64'})).body;
  assert.deepEqual(other.gaps.map(g=>[g.sequence,g.reason]),[[f.poison,'w2_inbox_unprojectable_event']]);
  assert.equal(other.events.length,2);
  f.h.beginPassedTeardown();
});

test('pages replay one job in its own event order, apart from another job, and a forged read mark is refused',async t=>{
  const f=await fixture(t);
  const second='req_'+randomBytes(8).toString('hex');
  f.seedJob(second);
  // Interleave the two jobs' rows so one job's page cannot be right by accident.
  const expected=new Map();
  for(const [kind,shown] of [['working','progress'],['claimed','accepted'],['requester_use','requester_use'],['provider_timeout','provider_timeout'],
    ['credential_revoked','credential_revoked'],['publication_evidence','publication_evidence'],['working','progress'],['accepted','result_accepted']]) {
    f.insert(second,'working');
    expected.set(f.insert(f.id,kind),shown);
  }
  const source=f.h.inspect(s=>s.db.prepare('SELECT seq FROM continuing_events WHERE request_id=? ORDER BY seq').all(f.id).map(r=>r.seq))
    .filter(seq=>seq!==f.poison);
  const first=(await f.page('install-1')).body;
  assert.equal(first.events.length+(first.gaps?.length??0),1,'limit 1 shows one row');
  // A mark that reaches past the page it echoes, or carries a changed witness, never moves the position.
  for(const forged of [{through:first.through+1},{witness:'0'.repeat(64)}]) {
    const refused=await f.ack({...echo('install-1',first),...forged});
    assert.equal(refused.status,400,JSON.stringify(refused));
    assert.match(refused.body.error,/w2_inbox_snapshot_changed/u);
    assert.equal(f.rows('w2_inbox_positions'),0,JSON.stringify(forged));
    assert.equal(f.rows('w2_inbox_dispositions'),0,JSON.stringify(forged));
  }
  const all=await walk(f,'install-1');
  for(const p of all.pages)assert(p.events.length<=1,'no page shows more than its limit');
  assert.equal(all.pages.at(-1).hasMore,false);
  assert.deepEqual(all.events.map(e=>e.sequence),source,'every shown event of this job, in stored order, once');
  assert.equal(new Set(all.events.map(e=>e.eventId)).size,all.events.length);
  for(const [seq,kind] of expected)assert.equal(all.events.find(e=>e.sequence===seq)?.kind,kind,'kind of '+seq);
  // A second installation sees the same events with the same identities.
  const again=await walk(f,'install-2',{limit:'64'});
  assert.deepEqual(again.events,all.events);
  // A fact kind can be the filter, and then only that fact shows.
  const facts=await walk(f,'install-3',{kind:'provider_timeout'});
  assert.deepEqual(facts.events.map(e=>e.kind),['provider_timeout']);
  f.h.beginPassedTeardown();
});

test('every parked row stays listed at page size 1, and a job-scoped parked event is not an owner count',async t=>{
  const f=await fixture(t);
  const later=f.insert(f.id,'unknown-detached-v1');
  f.insert(f.id,'accepted');
  const parkedAt=p=>(p.gaps??[]).filter(g=>g.standing).map(g=>g.sequence).sort((a,b)=>a-b);
  await walk(f,'install-1');
  const after=(await f.page('install-1')).body;
  assert.deepEqual(parkedAt(after),[f.poison,later],'both parked rows, not only the newest');
  assert.equal(after.parked_truncated,undefined);
  assert.equal(after.hasMore,false);
  await walk(f,'install-2');
  await walk(f,'install-2',{kind:'result_accepted'});
  assert.equal(f.h.inspect(s=>s.db.prepare("SELECT count(*) n FROM w2_inbox_dispositions WHERE disposition='parked'").get().n),6,'three readers each parked both rows');
  // M-356: the owner's held count covers the active owner-inbox scope only; these rows are in a job's own scope (scope_request set),
  // so they stay listed here but are not counted for the owner (once-per-event counting is in owner-unseen-alerts-test).
  assert.equal(f.h.inspect(s=>unseenAlerts(s.db).counts.held),0,'a job-scoped parked event is not an owner-inbox count');
  f.h.beginPassedTeardown();
});

test('past the parked bound a page lists the oldest parked rows in order and says the list is cut',async t=>{
  const f=await fixture(t);
  const extra=f.h.inspect(s=>Array.from({length:PARKED_LIST_LIMIT},(_,i)=>Number(s.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source) VALUES(?,?,?,'inert-fixture')")
    .run(f.id,'unknown-bulk-'+i,new Date().toISOString()).lastInsertRowid)));
  await walk(f,'install-1',{limit:'64'});
  const p=(await f.page('install-1',{limit:'64'})).body;
  const listed=p.gaps.filter(g=>g.standing).map(g=>g.sequence);
  assert.deepEqual(listed,[f.poison,...extra].slice(0,PARKED_LIST_LIMIT),'oldest first, in sequence order');
  assert.equal(p.parked_truncated,true);
  assert.equal(f.rows('w2_inbox_dispositions')>PARKED_LIST_LIMIT,true,'every parked row is kept in the ledger');
  assert.equal(f.h.inspect(s=>unseenAlerts(s.db).counts.held),0,'job-scoped parked rows are not counted for the owner (M-356)');
  f.h.beginPassedTeardown();
});
