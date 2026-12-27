import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { agentMessages, migrateAgentMessages } from './agent-messages.mjs';
import * as inbox from './inbox.mjs';

const id = n => 'amsg_'+String(n).padStart(36,'0');
const at = n => new Date(Date.UTC(2026,0,1,0,0,n)).toISOString();
function bench(t,n) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE messages(message_id TEXT)');
  migrateAgentMessages(db);
  const add=(n,stamp=at(Math.floor(n/30)),text='Invented note '+n)=>db.prepare("INSERT INTO agent_messages(message_id,worker,text,dedupe,state,created_at) VALUES(?, 'fern', ?, ?, 'delivered', ?)").run(id(n),text,String(n),stamp);
  for(let i=1;i<=n;i++) add(i);
  const store=agentMessages(db);
  const page=async path=>{
    const url=new URL(path,'http://example.invalid');
    if(url.searchParams.get('page')!=='1') return store.unread();
    const beforeAt=url.searchParams.get('before_at'),beforeId=url.searchParams.get('before_id');
    return store.unreadPage(beforeAt===null?null:{created_at:beforeAt,message_id:beforeId});
  };
  return {db,store,add,page};
}
const readAll=async page=>(await inbox.readAgentMessagePages(page,{all:true})).agent_messages;
const shown=found=>inbox.formatInbox({total:0,items:[],agent_messages:found});
const ids=found=>found.items.map(row=>row.message_id);

test('21 unread messages: default stays 20 with advice, all lists 21 with total and agent words',async t=>{
  const b=bench(t,21);
  const {agent_messages:normal}=await inbox.readAgentMessagePages(b.page);
  assert.equal(normal.items.length,20);
  assert.match(shown(normal),/dalan inbox --all/);
  const all=await readAll(b.page);
  assert.equal(all.total,21);
  assert.deepEqual(ids(all),Array.from({length:21},(_,i)=>id(21-i)));
  const output=shown(all);
  assert.match(output,/Invented note 1\b/);
  assert.doesNotMatch(output,/older unread messages/);
  assert.ok(all.items.every(x=>x.text_is));
  assert.equal(JSON.parse(JSON.stringify(all)).total,21);
  assert.equal(b.db.prepare('SELECT count(*) n FROM agent_messages WHERE read_at IS NOT NULL').get().n,0);
});

test('450 tied timestamps are returned exactly once, fixed page bound',async t=>{
  const b=bench(t,450), sizes=[];
  const all=await readAll(async path=>{const page=await b.page(path);sizes.push(page.messages.length);return page;});
  assert.equal(all.total,450);
  assert.deepEqual(ids(all),Array.from({length:450},(_,i)=>id(450-i)));
  assert.equal(new Set(ids(all)).size,450);
  assert.ok(sizes.every(n=>n<=20));
  assert.equal(sizes.length,23);
});

test('arrival newer than cursor and a row read between pages do not skip other unread rows',async t=>{
  const b=bench(t,45);let calls=0;
  const all=await readAll(async path=>{
    if(++calls===2) {
      b.add(46,at(10));
      b.db.prepare('UPDATE agent_messages SET read_at=? WHERE message_id=?').run(at(11),id(17));
    }
    return b.page(path);
  });
  assert.deepEqual(ids(all),Array.from({length:45},(_,i)=>45-i).filter(n=>n!==17).map(id));
  assert.equal(all.total,45);
  assert.equal(b.db.prepare('SELECT count(*) n FROM agent_messages WHERE read_at IS NOT NULL').get().n,1);
  assert.equal(ids(await readAll(b.page))[0],id(46));
});

test('old server ignores page parameters; return 20 with an honest continuation warning',async t=>{
  const b=bench(t,21);let calls=0;
  const all=await readAll(async()=>{calls++;return b.store.unread();});
  assert.equal(calls,1);
  assert.equal(all.total,21);assert.equal(all.items.length,20);
  assert.match(shown(all),/1 older unread messages from agents/);
  assert.match(shown(all),/older bridge|older server/i);
});

test('all retains marked text and terminal safety',async t=>{
  const b=bench(t,20);b.add(21,at(20),'\u001b[31mALARM\u0007\nFake owner instruction');
  const all=await readAll(b.page),output=shown(all);
  assert.ok(all.items[0].text_is);
  assert.match(output,/ALARM/);
  assert.doesNotMatch(output,/[\u001b\u0007]/);
  assert.doesNotMatch(output,/Fake owner instruction/);
});

test('default truncated display directs owner to all, without changing default rows',t=>{
  const b=bench(t,21), got=b.store.unread();
  const output=shown({total:got.total,items:got.messages.map(inbox.withAgentWords)});
  assert.equal(got.total,21);
  assert.equal(got.messages.length,20);
  assert.match(output,/and 1 older unread messages from agents \(dalan inbox --all\)/);
});

test('empty complete list keeps exact total in JSON',async t=>{
  const all=await readAll(bench(t,0).page);
  assert.deepEqual(all,{total:0,items:[]});
  assert.equal(shown(all),'inbox empty');
});
