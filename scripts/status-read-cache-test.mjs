#!/usr/bin/env node
// Status reads its counts over every finished job (use states, unread results per kind and per reader) at most once per window, on the Store's
// clock, and says when it computed them. Real Store with a fake clock; a spy on prepare counts the queries that run.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { attentionStatus } from '../src/owner-attention.mjs';

const MIN=60000, dir=mkdtempSync(join(tmpdir(),'dalan-status-read-cache-'));
let now=Date.parse('2026-12-01T00:00:00.000Z');
let elapsed=0; // what the Store measures as the time a count took
const s=new Store(join(dir,'cache.db'),{now:()=>now,elapsedMs:()=>elapsed,random:()=>0.5,capacity:2,limits:{intervalMs:10*60000,maxCount:3,silenceMs:20*60000,leaseMs:3600000,laneCapacity:2}});
const pass=message=>console.log(`PASS ${message}`);
const runs={use:0,unread:0};
const prepare=s.db.prepare.bind(s.db);
s.db.prepare=sql=>{ if(sql.includes('used_revision_unknown')) runs.use++; if(sql.includes('consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer')&&sql.includes('GROUP BY a.consumer')) runs.unread++; return prepare(sql); };
let n=0;
const finished=()=>{
  const id=`req_cache_${++n}`;
  s.submit({schema_version:1,request_id:id,brief:`cache ${id}`,inputs:[],expected_output:'one result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const claim=s.claim(id,'dot','subject_a',6);
  s.finish(id,claim.claim_id,'completed','done','result','subject_a');
  return id;
};
try {
  finished();
  assert.equal(s.statusCacheMs,MIN,'the default window is one minute');
  const first=s.status().use_states, firstUnread=s.statusUnreadStatus();
  assert.equal(first.finished,1);
  assert.equal(first.computed_at,new Date(now).toISOString());
  assert.equal(firstUnread.unconsumed_results_computed_at,new Date(now).toISOString());
  assert.deepEqual(runs,{use:1,unread:1});

  finished();
  now+=MIN-1;
  const again=s.status().use_states, againUnread=s.statusUnreadStatus();
  assert.deepEqual(runs,{use:1,unread:1},'a second status inside the window ran the counts again');
  assert.equal(again.finished,1,'inside the window status shows the counts it computed');
  assert.equal(again.computed_at,first.computed_at);
  assert.deepEqual(againUnread,firstUnread);
  assert.deepEqual(againUnread.unconsumed_by_reader,firstUnread.unconsumed_by_reader,'the per-reader view rides the same read');
  assert.equal(s.unreceiptedByReader(now).readers.reduce((x,r)=>x+r.count,0),2,'the plain per-reader call stays exact');
  runs.unread--;
  assert.equal(Object.values(s.unreceiptedResults(now)).reduce((x,v)=>x+v.count,0),2,'the plain call stays exact');
  runs.unread--;
  pass('two status reads inside the window run each count once and carry the same computed_at');

  now+=1;
  const later=s.status().use_states, laterUnread=s.statusUnreadStatus();
  assert.deepEqual(runs,{use:2,unread:2});
  assert.equal(later.finished,2,'after the window status shows the new finished job');
  assert.equal(later.computed_at,new Date(now).toISOString());
  assert.equal(Object.values(laterUnread.unconsumed_results).reduce((x,v)=>x+v.count,0),2);
  assert.equal(laterUnread.unconsumed_by_reader.readers.reduce((x,r)=>x+r.count,0),2);
  assert.equal(laterUnread.unconsumed_results_computed_at,new Date(now).toISOString());
  pass('after the window status computes afresh and moves computed_at');

  now-=10*MIN;
  assert.equal(s.status().use_states.computed_at,new Date(now).toISOString(),'a clock that stepped back reads afresh');
  assert.equal(runs.use,3);
  pass('a clock that steps back does not serve a count from the future');

  // A slow count is kept in proportion to what it took; a very slow one for 15 minutes and no longer.
  const slow=took=>at=>{elapsed+=took;return at;};
  for(const [took,keep] of [[100,MIN],[1200,10*MIN],[60000,15*MIN]]) {
    const key=`slow_${took}`,made=s.cachedStatusRead(key,slow(took)).computed_at;
    now+=keep-1;
    assert.equal(s.cachedStatusRead(key,slow(took)).computed_at,made,`a count of ${took} ms is kept until ${keep} ms`);
    now+=1;
    assert.equal(s.cachedStatusRead(key,slow(took)).computed_at,new Date(now).toISOString(),`and made again at ${keep} ms`);
  }
  pass('a slow count is kept longer, at most 15 minutes');

  // Counting blocked results is slow with a long history. A question that a worker asks meanwhile must show at once, and what else a
  // person decides within the window of a minute.
  const slowRead=(key,compute,options)=>s.cachedStatusRead(key,at=>{ elapsed+=1200; return compute(at); },options);
  const unseen=()=>attentionStatus(s.db,null,true,null,slowRead).unseen, counted=new Date(now).toISOString();
  assert.equal(unseen().counts.open_questions,0);
  const asked='req_cache_question';
  s.submit({schema_version:1,request_id:asked,brief:'ask',inputs:[],expected_output:'one result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const grant=s.claim(asked,'dot','subject_a',6); s.askQuestion(asked,grant.claim_id,'Q1','Which one?','subject_a');
  assert.equal(unseen().counts.open_questions,1,'an open question shows on the next status');
  assert.equal(unseen().total,1);
  // A blocked note is no old result either: it shows within the window of a minute, also when its count is slow.
  s.db.prepare('INSERT INTO progress(request_id,worker,note,created_at) VALUES(?,?,?,?)').run(asked,'dot','BLOCKED: no access',new Date(now).toISOString());
  now+=MIN;
  assert.equal(unseen().counts.blocked_notes,1,'a blocked note shows after a minute at the latest');
  now+=4*MIN;
  assert.equal(unseen().computed_at,counted,'the time shown is that of the oldest part');
  now+=5*MIN;
  assert.equal(unseen().computed_at,new Date(now).toISOString());
  pass('a slow count of old results never hides an open question');
} finally { s.db.close(); rmSync(dir,{recursive:true,force:true}); }
