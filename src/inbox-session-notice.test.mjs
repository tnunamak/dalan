import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {sessionNoticeConsumer} from './consumer.mjs';
import {buildInbox,formatNotice,sessionNoticeStates} from './inbox.mjs';
import {recentOwnerRequestIds,sessionNoticeOwnsRequest} from './w2-owner-inbox.mjs';

const session='595cb45e-a67f-4ec0-8c62-727ae9870028', consumer='session:claude:'+session;
const own='fixture-own-job';
const now=Date.parse('2026-12-18T12:00:00Z'), created=new Date(now).toISOString(), sinceMs=now-3600000;
function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE assignments(request_id TEXT PRIMARY KEY, status TEXT, consumer TEXT, created_at TEXT, cancelled_at TEXT);"
    +"CREATE TABLE reports(request_id TEXT, created_at TEXT);"
    +"CREATE TABLE progress(request_id TEXT, created_at TEXT,note TEXT);"
    +"CREATE TABLE notifications(request_id TEXT, created_at TEXT,held_kind TEXT,state TEXT);");
  return db;
}
test('startup only speaks for a typed harness identity, not an owner default or override',()=>{
  assert.equal(sessionNoticeConsumer({CLAUDE_CODE_SESSION_ID:session,DALAN_CONSUMER:'owner-digest'}),consumer);
  assert.equal(sessionNoticeConsumer({DALAN_CONSUMER:'owner-digest'}),null);
  assert.equal(sessionNoticeConsumer({CLAUDE_CODE_SESSION_ID:'current'}),null);
  assert.equal(sessionNoticeConsumer({}),null);
});
test('a fresh session has no startup notice before it owns any finished jobs',t=>{
  const db=fixture(t), slice=recentOwnerRequestIds(db,{sinceMs,consumer});
  assert.deepEqual(slice,{ids:[],more:false,consumer});
  assert.equal(formatNotice(buildInbox(sessionNoticeStates([],consumer),consumer).items),null);
});
test('its own explicitly scoped finished job appears, and owner listing is unchanged',t=>{
  const db=fixture(t);
  db.prepare("INSERT INTO assignments VALUES(?,'finished',?,?,NULL)").run(own,consumer,created);
  db.prepare('INSERT INTO reports VALUES(?,?)').run(own,created);
  assert.deepEqual(recentOwnerRequestIds(db,{sinceMs,consumer}).ids,[own]);
  assert.deepEqual(recentOwnerRequestIds(db,{sinceMs}).ids,[own]);
  assert.equal(sessionNoticeOwnsRequest(db,own,consumer),true);
  const row={request_id:own,status:'finished',inbox:{brief:'owned fixture',finished_at:created}};
  const unverified=buildInbox(sessionNoticeStates([row],consumer),consumer);
  assert.equal(formatNotice(unverified.items),null,'a row without the scoped readback cannot produce a notice');
  const verified=buildInbox(sessionNoticeStates([{...row,notice_consumer:consumer}],consumer),consumer);
  assert.deepEqual(verified.items.map(item=>item.request_id),[own]);
  assert.match(formatNotice(verified.items),/1 finished job.*fixture-own-job/);
});
test('more finished jobs than the cap page oldest-first, so none starve behind newer ones',t=>{
  const db=fixture(t);
  // Three finished jobs, cap 2: the first page must be the two oldest (not the two newest, which would
  // be re-fetched already-announced at every start while the oldest is never reached), and offset
  // paging must reach the rest.
  const jobs=[['fixture-oldest-job',now-300000],['fixture-middle-job',now-200000],['fixture-newest-job',now-100000]];
  for(const [id,at] of jobs) {
    const iso=new Date(at).toISOString();
    db.prepare("INSERT INTO assignments VALUES(?,'finished',?,?,NULL)").run(id,consumer,iso);
    db.prepare('INSERT INTO reports VALUES(?,?)').run(id,iso);
  }
  const first=recentOwnerRequestIds(db,{sinceMs,consumer,limit:2});
  assert.deepEqual(first.ids,['fixture-oldest-job','fixture-middle-job']);
  assert.equal(first.more,true);
  const second=recentOwnerRequestIds(db,{sinceMs,consumer,limit:2,offset:first.ids.length});
  assert.deepEqual(second.ids,['fixture-newest-job']);
  assert.equal(second.more,false);
});
