import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {sessionNoticeConsumer} from './consumer.mjs';
import {buildInbox,formatNotice,scanSessionInboxNotice,sessionNoticeStates,noticeWindowMs} from './inbox.mjs';
import {recentOwnerRequestIds,sessionNoticeOwnsRequest} from './w2-owner-inbox.mjs';

const session='595cb45e-a67f-4ec0-8c62-727ae9870028', consumer='session:claude:'+session;
const own='fixture-own-job';
const now=Date.parse('2026-12-18T12:00:00Z'), created=new Date(now).toISOString(), sinceMs=now-3600000;
function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE assignments(request_id TEXT PRIMARY KEY, status TEXT, consumer TEXT, created_at TEXT, cancelled_at TEXT, owner_read_at TEXT, target_worker TEXT NOT NULL DEFAULT 'dot');"
    +"CREATE TABLE lifecycle_events(request_id TEXT,type TEXT);"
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
  db.prepare("INSERT INTO assignments(request_id,status,consumer,created_at,cancelled_at,owner_read_at,target_worker) VALUES(?,'finished',?,?,NULL,NULL,'dot')").run(own,consumer,created);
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
  // be re-fetched already-announced at every start while the oldest is never reached), and a cursor
  // must reach the rest without relying on the previous number of unread rows.
  const jobs=[['fixture-oldest-job',now-300000],['fixture-middle-job',now-200000],['fixture-newest-job',now-100000]];
  for(const [id,at] of jobs) {
    const iso=new Date(at).toISOString();
    db.prepare("INSERT INTO assignments(request_id,status,consumer,created_at,cancelled_at,owner_read_at,target_worker) VALUES(?,'finished',?,?,NULL,NULL,'dot')").run(id,consumer,iso);
    db.prepare('INSERT INTO reports VALUES(?,?)').run(id,iso);
  }
  const first=recentOwnerRequestIds(db,{sinceMs,consumer,limit:2});
  assert.deepEqual(first.ids,['fixture-oldest-job','fixture-middle-job']);
  assert.equal(first.more,true);
  assert.throws(()=>recentOwnerRequestIds(db,{sinceMs,consumer,limit:2,offset:first.ids.length}),
    {code:'inbox_pagination_restart_required'});
  db.prepare("INSERT INTO lifecycle_events VALUES('fixture-oldest-job','consumed')").run();
  const second=recentOwnerRequestIds(db,{sinceMs,consumer,limit:2,after:first.next_cursor});
  assert.deepEqual(second.ids,['fixture-newest-job']);
  assert.equal(second.more,false);
});

test('startup scans past a full page of announced jobs and does not read consumed jobs or walk native receipts again',async t=>{
  const db=fixture(t);
  const noticeDir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-scoped-notice-'));
  t.after(()=>fs.rmSync(noticeDir,{recursive:true,force:true}));
  const jobs=[], finish=(id,at)=>{
    db.prepare("INSERT INTO assignments(request_id,status,consumer,created_at,cancelled_at,owner_read_at,target_worker) VALUES(?,'finished',?,?,NULL,NULL,'dot')").run(id,consumer,at);
    db.prepare('INSERT INTO reports VALUES(?,?)').run(id,at);
    jobs.push({id});
  };
  const oldTime=new Date(now-noticeWindowMs+1).toISOString();
  for(let i=0;i<1000;i++){
    const id='fixture-announced-'+String(i).padStart(4,'0');
    finish(id,oldTime);
    fs.closeSync(fs.openSync(path.join(noticeDir,id),'wx'));
  }
  finish('fixture-already-read',created);
  db.prepare("INSERT INTO lifecycle_events VALUES('fixture-already-read','consumed')").run();
  finish(own,created);
  // Read another row after page one, and add a newer report to a row on the
  // first page. Neither mutation should shift the fresh job behind an offset.
  const cutoffs=[], requested=[];
  let walks=0, clock=now;
  const result=await scanSessionInboxNotice({consumer,noticeDir,wallNow:()=>clock,
    readRecentWindow:(cutoff,_deadline,scope,offset,after)=>{
      cutoffs.push(cutoff);
      if(cutoffs.length===2){
        db.prepare("INSERT INTO lifecycle_events VALUES('fixture-announced-0000','consumed')").run();
        db.prepare("INSERT INTO reports VALUES('fixture-announced-0001',?)").run(new Date(now+1).toISOString());
      }
      const page=recentOwnerRequestIds(db,{sinceMs:cutoff,consumer:scope,offset,after});
      clock+=20;
      return {...page,ids:new Set(page.ids),receipts:[]};
    },
    nativeInboxReceipts:()=>{walks++; return jobs;},
    readPage:async items=>{
      requested.push(...items.map(i=>i.id));
      return {states:items.map(({id})=>({request_id:id,status:'finished',notice_consumer:consumer,
        inbox:{brief:'fixture only',finished_at:created,consumed:id==='fixture-already-read'}}))};
    }});
  assert.deepEqual(result.items.map(i=>i.request_id),[own]);
  assert.deepEqual(cutoffs,[now-noticeWindowMs,now-noticeWindowMs]);
  assert.equal(walks,1);
  assert.deepEqual(requested,[own]);
});

test('legacy incomplete scoped pages ask for restart without requesting a live offset',async()=>{
  const requests=[];
  const result=await scanSessionInboxNotice({consumer,noticeDir:'/synthetic-notice',wallNow:()=>now,monotonicNow:()=>0,
    readRecentWindow:(_cutoff,_deadline,scope,offset,after)=>{
      requests.push([scope,offset,after]);
      return offset===0?{ids:new Set([own]),receipts:[],more:true}:{ids:new Set(),receipts:[],more:false};
    },
    nativeInboxReceipts:()=>[],readPage:()=>assert.fail('no ownership evidence'),
  });
  assert.deepEqual(requests,[[consumer,0,null]]);
  assert.equal(result.code,'inbox_pagination_restart_required');
  assert.match(result.notice,/could not finish paging/);
  assert.deepEqual(result.items,[]);
});

test('nonadvancing keyset cursor does not certify unread remainder',async()=>{
  const requests=[], cursor={at:created,id:own};
  const result=await scanSessionInboxNotice({consumer,noticeDir:'/synthetic-notice',wallNow:()=>now,monotonicNow:()=>0,
    readRecentWindow:(_cutoff,_deadline,scope,offset,after)=>{
      requests.push([scope,offset,after]);
      return {ids:new Set([own]),receipts:[],more:true,next_cursor:cursor};
    },
    nativeInboxReceipts:()=>[],readPage:()=>assert.fail('no ownership evidence'),
  });
  assert.deepEqual(requests,[[consumer,0,null],[consumer,0,cursor]]);
  assert.equal(result.code,'inbox_pagination_restart_required');
  assert.deepEqual(result.items,[]);
});
