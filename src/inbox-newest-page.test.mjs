import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { withConsumer } from './test-support/fixture-consumer.mjs';

const worker='dot', base=Date.parse('2026-12-15T15:00:00Z');
const stamp=n=>new Date(base+n*1000).toISOString();
const id=n=>`fixture-message-${String(n).padStart(3,'0')}`;
const ids=(high,low)=>Array.from({length:high-low+1},(_,i)=>id(high-i));
const payload=request_id=>({schema_version:1,request_id,brief:'inbox page fixture',inputs:[],expected_output:'summary',execution_scope:'read-only'});
function fixture(t) {
  const root=mkdtempSync(path.join(os.tmpdir(),'dalan-inbox-newest-'));
  const store=new Store(path.join(root,'store.db'),{now:()=>base+100_000,capacity:8});
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  const insert=store.db.prepare("INSERT INTO messages(message_id,text,text_sha256,preview,status,created_at,target_worker) VALUES(?,?,?,?,'pending',?,?)");
  const add=(n,time=n)=>insert.run(id(n),'invented message','x'.repeat(64),'invented message',stamp(time),worker);
  const submit=request_id=>store.submit(...withConsumer(Store,[payload(request_id),{mode:'none'},'','owner',false,null,'normal',null,payload(request_id),null,worker],'owner-digest'));
  const poll=options=>{
    const inbox={};
    const rows=store.listPending(worker,{workerPoll:true,inbox,...options});
    return {rows,ids:rows.filter(r=>r.kind==='message').map(r=>r.request_id),total:inbox.unread};
  };
  return {store,add,submit,poll};
}

test('next plain poll shows newest fifty without a wake, exact total and older unread count',t=>{
  const {store,add,poll}=fixture(t);
  for(let n=1;n<=60;n++)add(n);
  assert.equal(poll().total,60);
  add(61);
  const page=poll();
  assert.deepEqual(page.ids,[...ids(61,13),id(1)],'the newest 49, and the oldest in the last place');
  assert.equal(page.total,61);
  assert.equal(page.total-page.ids.length,11);
  assert.deepEqual(store.listMessages(worker).map(row=>row.message_id),page.ids);
  assert.deepEqual(store.unreadByKind(worker),{message:61});
  assert.deepEqual(store.ownerTellReceipt({message_id:id(61)}).unread,{count:61,oldest_at:stamp(1)});
  // A completed read is represented here by its persisted row, with no send or wake.
  store.db.prepare("UPDATE messages SET status='acknowledged',acknowledged_at=? WHERE message_id=?").run(stamp(62),id(61));
  const next=poll();
  assert.deepEqual(next.ids,[...ids(60,12),id(1)]);
  assert.equal(next.total-next.ids.length,10);
});

test('while new messages keep coming, every old one is shown after the ones before it were read',t=>{
  const {store,add,poll}=fixture(t);
  const read=n=>store.db.prepare("UPDATE messages SET status='acknowledged',acknowledged_at=? WHERE message_id=?").run(stamp(99),id(n));
  for(let n=1;n<=55;n++)add(n);
  for(let oldest=1;oldest<=5;oldest++) {
    add(55+oldest);
    const page=poll();
    assert.equal(page.ids.length,50);
    assert.equal(new Set(page.ids).size,50,'no message twice');
    assert.equal(page.ids[0],id(55+oldest));
    assert.equal(page.ids.at(-1),id(oldest));
    read(oldest);
  }
});

test('same timestamp uses the same descending message id tie-break in both lists',t=>{
  const {store,add,poll}=fixture(t);
  add(2,1);add(1,1);add(3,1);
  assert.deepEqual(poll().ids,ids(3,1));
  assert.deepEqual(store.listMessages(worker).map(r=>r.message_id),ids(3,1));
});

test('reserve the newest and oldest unseen messages when jobs fill all fifty slots; keep job-only listings unchanged',t=>{
  const {store,add,submit,poll}=fixture(t);
  for(let n=1;n<=60;n++)add(n);
  for(let n=1;n<=51;n++)submit(`fixture-job-${String(n).padStart(3,'0')}`);
  const jobsOnly=store.listPending(worker,{workerPoll:true,withMessages:false});
  assert.equal(jobsOnly.length,50,'fixture has fifty visible jobs');
  const page=poll();
  assert.equal(page.rows.length,50);
  assert.deepEqual(page.rows.slice(0,48),jobsOnly.slice(0,48));
  assert.deepEqual(page.ids,[id(60),id(1)]);
  assert.equal(page.total,60);
  assert.equal(page.total-page.ids.length,58);
});

test('a message told again with the same words comes back to the first place',t=>{
  const {store,add,poll}=fixture(t);
  const text='please read the new pin first';
  const first=store.tell(text,worker).message_id;
  store.db.prepare('UPDATE messages SET created_at=? WHERE message_id=?').run(stamp(0),first);
  for(let n=1;n<=60;n++)add(n);
  assert.equal(poll().ids.at(-1),first,'the oldest of sixty-one has the last place');
  const again=store.tell(text,worker);
  assert.equal(again.message_id,first);
  assert.equal(again.coalesced,true);
  const page=poll();
  assert.equal(page.ids[0],first);
  assert.equal(page.total,61);
  assert.deepEqual(store.ownerTellReceipt(again).unread,{count:61,oldest_at:stamp(0)});
});

test('completed polls reach the whole inbox even before acknowledgements, with new instructions first',t=>{
  const {store,add,poll}=fixture(t);
  for(let i=1;i<=120;i++)add(i);
  const seen=new Set();
  const ask=()=>{
    const page=poll();
    store.recordListed(page.rows,0,worker);
    for(const message of page.ids)seen.add(message);
    return page;
  };
  assert.equal(ask().ids[0],id(120));
  add(121);
  const second=ask();
  assert.deepEqual(second.ids.slice(0,3),[id(121),id(71),id(70)]);
  assert.equal(ask().total,121);
  assert.equal(seen.size,121);
  assert.equal(store.unreadByKind(worker).message,121,'a listing is not a read');
});

test('the two spaces beside jobs rotate through unread messages, and a repeat comes first',t=>{
  const {store,submit,poll}=fixture(t);
  for(let n=1;n<=50;n++)submit('fixture-job-'+n);
  const sent=[1,2,3].map(n=>store.tell('new order '+n,worker).message_id);
  const ask=()=>{const page=poll();store.recordListed(page.rows,0,worker);return page.ids;};
  const first=ask(), second=ask();
  assert.deepEqual(new Set([...first,...second]),new Set(sent));
  store.tell('new order '+(sent.indexOf(first[0])+1),worker);
  assert.equal(ask()[0],first[0]);
});

test('new instructions lead each full poll while older unseen ones get a bounded turn',t=>{
  const {store,add,submit,poll}=fixture(t);
  for(let n=1;n<=50;n++)submit('fixture-busy-'+n);
  for(let n=1;n<=5;n++)add(n);
  const seen=new Set();
  for(let n=6;n<=10;n++) {
    add(n);
    const page=poll();
    assert.equal(page.rows.length,50);
    assert.equal(page.ids[0],id(n));
    page.ids.forEach(value=>seen.add(value));
    store.recordListed(page.rows,0,worker);
  }
  assert.equal(seen.size,10);
  assert.equal(store.unreadByKind(worker).message,10);
});
