// A requester holds its own inbox position over HTTP: real Store, real server process, real owner socket.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {test} from 'node:test';
import {harness} from './fault-cancel-finish-e2e.mjs';

const seal='/continuing/inbox', ackRoute='/continuing/inbox/ack';
const q=o=>new URLSearchParams(o).toString();

async function fixture(t) {
  const h=await harness('w2-inbox-route');
  t.after(()=>h.close());
  const id='req_'+randomBytes(8).toString('hex'), owner=randomBytes(32).toString('hex');
  let poison;
  mkdirSync(dirname(h.dbPath),{recursive:true});
  // The HTTP submit does not yet seal a W2 return record, so the job and its history are seeded in the Store.
  h.inspect(s=>{
    const payload={schema_version:1,request_id:id,inputs:[],brief:'Fictional inbox route fixture',execution_scope:'read-only',expected_output:'fixture only'};
    const args=[payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,'dot','worker'];
    args[15]='fixture-submit';args[27]={kind:'owner-report',seconds:60,minimum_seconds:60};
    s.submit(...args);
    const add=kind=>s.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source) VALUES(?,?,?,'inert-fixture')")
      .run(id,kind,new Date().toISOString());
    poison=add('unknown-detached-v0').lastInsertRowid;add('accepted');add('accepted');
  });
  await h.start();
  const hdr={'x-owner-capability':owner};
  const page=(installation,extra={})=>h.admin(seal+'?'+q({id,installation_ref:installation,harness:'fixture-harness',limit:'1',...extra}),null,hdr);
  const ack=(body,headers=hdr)=>h.admin(ackRoute,{id,harness:'fixture-harness',...body},headers);
  const rows=table=>h.inspect(s=>s.db.prepare(`SELECT count(*) n FROM ${table}`).get().n);
  return {h,id,owner,hdr,page,ack,rows,poison:Number(poison)};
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
});

test('a bad source row is skipped with a durable reason and later items still page',async t=>{
  const f=await fixture(t);
  const walk=async()=>{
    const out={skipped:[],kinds:[]};
    for(let more=true,guard=0;more&&guard<20;guard++) {
      const p=(await f.page('install-1',{kind:'result_accepted'})).body;
      out.skipped.push(...p.skipped.map(x=>[x.sequence,x.reason]));out.kinds.push(...p.events.map(x=>x.kind));
      assert.equal((await f.ack(echo('install-1',p,'result_accepted'))).status,200);
      more=p.hasMore;
    }
    return out;
  };
  const first=await walk();
  assert.deepEqual(first.skipped,[[f.poison,'w2_inbox_unprojectable_event']]);
  assert.deepEqual(first.kinds,['result_accepted','result_accepted'],'items behind the bad row still page');
  // A fresh installation reads the same history and finds the same reason, after a restart.
  await f.h.stop();await f.h.start();
  const other=(await f.page('install-2',{kind:'result_accepted',limit:'64'})).body;
  assert.deepEqual(other.skipped.map(x=>[x.sequence,x.reason]),[[f.poison,'w2_inbox_unprojectable_event']]);
  assert.equal(other.events.length,2);
});

test('pages replay one job in its own event order and a receipt claiming unseen events is refused',async t=>{
  const f=await fixture(t);
  // Interleave more kinds after the fixture's rows so order is not trivially one kind.
  f.h.inspect(s=>{for(const kind of ['working','claimed','working','accepted'])
    s.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source) VALUES(?,?,?,'inert-fixture')").run(f.id,kind,new Date().toISOString());});
  const source=f.h.inspect(s=>s.db.prepare('SELECT seq FROM continuing_events WHERE request_id=? ORDER BY seq').all(f.id).map(r=>r.seq))
    .filter(seq=>seq!==f.poison);
  const first=(await f.page('install-1')).body;
  // A receipt that reaches past the page it echoes, or carries a changed witness, never moves the position.
  for(const forged of [{through:first.through+1},{witness:'0'.repeat(64)}]) {
    const refused=await f.ack({...echo('install-1',first),...forged});
    assert.equal(refused.status,400,JSON.stringify(refused));
    assert.equal((await f.page('install-1')).body.position,0,JSON.stringify(forged));
  }
  const seen=[];
  for(let p=first,guard=0;guard<20;guard++) {
    seen.push(...p.events.map(e=>e.sequence));
    assert.equal((await f.ack(echo('install-1',p))).status,200);
    if(!p.hasMore)break;
    p=(await f.page('install-1')).body;
  }
  assert.deepEqual(seen,source,'every shown event, in stored order, once');
});
