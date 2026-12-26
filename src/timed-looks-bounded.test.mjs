// Looks that run on a timer or with every status must not read the whole history on the thread that answers everybody.
// Each test takes the statements that the look really sends and asks SQLite how it reads them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { ensureRecentOwnerInboxIndexes } from './w2-owner-inbox.mjs';
import { workerResultsAlerts } from './worker-results.mjs';

const DAY=86400000, iso=ms=>new Date(ms).toISOString();
function watched(t) {
  const store=new Store(':memory:'); t.after(()=>store.db.close()); ensureRecentOwnerInboxIndexes(store.db); // as the service does at its start
  const sent=[], prepare=store.db.prepare.bind(store.db);
  store.db.prepare=sql=>{ sent.push(sql); return prepare(sql); };
  const plan=part=>{
    const found=sent.filter(sql=>sql.includes(part)); assert.equal(found.length,1,`one statement with ${part}`);
    return prepare('EXPLAIN QUERY PLAN '+found[0]).all().map(row=>row.detail);
  };
  return {store,sent,plan,prepare};
}

test('the look for results that nobody decided on starts from the reports and opens a job last',t=>{
  const {store,plan}=watched(t);
  store.sweepStaleDecisions(7);
  const steps=plan('SELECT r.request_id FROM reports r').filter(step=>/^(SCAN|SEARCH) [ra]\b/.test(step));
  assert.match(steps[0],/^SEARCH r USING COVERING INDEX recent_owner_reports/);
  assert.match(steps[1],/^SEARCH a .*request_id=\?/);
});

test('the counts of repeated wake-ups read only the wake-ups of the last day',t=>{
  const {store,plan}=watched(t);
  store.ordinaryRewakeStatus();
  for(const part of ['SELECT n.state,count(*) n FROM assignment_reannouncements','SELECT created_at,claim_at FROM'])
    assert.ok(plan(part).some(step=>/^SEARCH n USING INDEX notifications_wake_latest .*created_at>\?/.test(step)),plan(part).join('\n'));
});

test('the notices of results that expire soon do not fetch the results that expire later',t=>{
  const {store,prepare}=watched(t), now=store.nowMs();
  const job=prepare("INSERT INTO assignments(request_id,payload_hash,payload,created_at,status,thread_id,environment_id,target_worker) VALUES(?,?,'{}',?,'finished','','','dot')");
  const kept=prepare('INSERT INTO w2_return_binding(request_id,seconds,minimum_seconds) VALUES(?,?,?)'), ended=prepare("INSERT INTO w2_return_terminal(request_id,outcome,occurred_ms) VALUES(?,'completed',?)");
  for(let i=0;i<40;i++) {
    const id=`result-${i}`, at=now-(i<3?25:1)*DAY;
    job.run(id,id,iso(at)); kept.run(id,30*86400,30*86400); ended.run(id,at);
  }
  let rows=null; const watchedPrepare=store.db.prepare;
  store.db.prepare=sql=>{ const statement=watchedPrepare(sql); if(!sql.includes('FROM w2_return_terminal t')) return statement; return {all:(...values)=>rows=statement.all(...values)}; };
  store.sweepW2ExpiryNotices();
  assert.equal(rows.length,3);
});

test('with a long history the workers\' results are read on the history thread, and here only when that fails',async t=>{
  const {store,sent}=watched(t), here=()=>sent.filter(sql=>sql.includes('result_outcome')).length, asked=[];
  store.hasLongHistory=()=>true;
  store.historyThread={read:async(name,at)=>{ asked.push(name); return {at,value:[]}; }};
  await workerResultsAlerts(store,async()=>true);
  assert.deepEqual(asked,['worker_results']); assert.equal(here(),0);
  store.db.prepare('DELETE FROM alert_cursors').run();
  store.historyThread={read:async()=>{ throw new Error('no answer'); }};
  await workerResultsAlerts(store,async()=>true);
  assert.equal(here(),1);
});
