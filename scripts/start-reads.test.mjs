// What Dalan does over every finished job at a start, and for the first status after it, reads no job text and no report text.
// With 50,000 jobs those texts were more than a gigabyte, read from the disk while the owner waited.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {unreceiptedResults} from '../src/consumption.mjs';
import {UNSEEN_SQL} from '../src/owner-unseen.mjs';
import {backfillOrdinaryRetention} from '../src/ordinary-retention.mjs';

const payload=id=>({schema_version:1,request_id:id,brief:'A small job',inputs:[],expected_output:'one result',execution_scope:'read-only'});
function filled(t) {
  const store=new Store(':memory:'); t.after(()=>store.db.close());
  const claim=id=>{store.submit(payload(id),{mode:'none'},null,'owner');return store.claim(id,'dot','subject',6);};
  for(const id of ['req_done_1','req_done_2','req_done_3']) store.finish(id,claim(id).claim_id,id==='req_done_3'?'blocked':'completed','done','result','subject');
  claim('req_running');
  store.submit(payload('req_waiting'),{mode:'none'},null,'owner');
  return store;
}
// Every statement `run` sends, with its plan.
function plansOf(db,run) {
  const seen=[],prepare=db.prepare;
  db.prepare=function(sql){seen.push(sql);return prepare.call(this,sql);};
  try { run(); } finally { delete db.prepare; }
  return seen.filter(sql=>/^\s*(SELECT|UPDATE)/.test(sql)).map(sql=>({sql,plan:db.prepare('EXPLAIN QUERY PLAN '+sql).all(...Array(sql.split('?').length-1).fill('')).map(row=>row.detail)}));
}

test('the passes over finished jobs read only indexes of assignments and reports',t=>{
  const store=filled(t),{db}=store;
  for(const [name,run] of [['unread results',()=>unreceiptedResults(db,Date.now())],['retention floors',()=>backfillOrdinaryRetention(store)]]) {
    const pass=plansOf(db,run).find(({sql})=>/FROM assignments a INDEXED BY/.test(sql));
    assert.ok(pass,name);
    for(const table of ['a','r']) assert.ok(pass.plan.some(line=>new RegExp(`^SEARCH ${table} USING COVERING INDEX`).test(line)),`${name}: ${pass.plan.join('\n')}`);
  }
  const blocked=db.prepare('EXPLAIN QUERY PLAN '+UNSEEN_SQL.blocked_results).all().map(row=>row.detail);
  assert.ok(blocked.some(line=>line==='SCAN r USING COVERING INDEX reports_when'),blocked.join('\n'));
});

test('a start withdraws each question that could still go out for a finished job, and no other',t=>{
  const store=filled(t),{db}=store;
  db.exec('DELETE FROM notifications');
  const columns=db.prepare('PRAGMA table_info(notifications)').all();
  let made=0;
  for(const job of ['req_done_1','req_running','req_waiting']) for(const kind of ['blocker','wait','event','watch'])
    for(const state of ['pending','failed','sending','sent','quiet','suppressed']) for(const body of ['a question',null]) for(const id of [`evt_${++made}`,`evt_refused_${made}`]) {
      const row={id,request_id:job,kind,state,body,next_at:0};
      for(const c of columns) if(c.notnull&&c.dflt_value===null&&row[c.name]===undefined) row[c.name]=/INT|REAL/i.test(c.type)?0:'x';
      const names=Object.keys(row); db.prepare(`INSERT INTO notifications(${names}) VALUES(${names.map(()=>'?')})`).run(...Object.values(row));
    }
  const states=()=>db.prepare('SELECT id,state,last_error FROM notifications ORDER BY id').all().map(row=>({...row}));
  // The statement of 0.9.140, which started at the jobs.
  db.exec('SAVEPOINT before');
  db.exec(`UPDATE notifications SET state='suppressed',last_error='result superseded question' WHERE (kind='blocker' OR kind='wait' AND body IS NOT NULL)
    AND state IN ('pending','failed') AND id NOT GLOB 'evt_refused_*' AND request_id IN (SELECT request_id FROM assignments WHERE status='finished')`);
  const expected=states();
  db.exec('ROLLBACK TO before; RELEASE before');
  assert.notDeepEqual(states(),expected);
  store.suppressFinishedQuestions();
  assert.deepEqual(states(),expected);
  assert.equal(expected.filter(row=>row.last_error==='result superseded question').length,6); // 2 states: blocker with and without a text, wait with one
  const [pass]=plansOf(db,()=>store.suppressFinishedQuestions());
  assert.match(pass.plan[0],/^SEARCH notifications USING INDEX notifications_due \(state=\?\)/,pass.plan.join('\n'));
});
