// What a sender is told about its own earlier results with the reply to a new job, and the two counts for `dalan status`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decisionCounts, openResultsNote } from './open-results.mjs';
import { formatStatusScreen, formatStatusSummary } from './status-summary.mjs';
import { Store } from './store.mjs';

const DAY = 86400000, t0 = Date.parse('2026-10-20T00:00:00.000Z'), id = n => `req_${n}_aaaaaaaa`;
function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-results-'));
  const w = { now: t0 };
  w.store = new Store(path.join(dir, 'bridge.db'), { now: () => w.now });
  t.after(() => { w.store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  w.add = (n, daysAgo, consumer = 'agent:mine') => {
    const at = new Date(w.now - daysAgo * DAY).toISOString(), { db } = w.store;
    db.prepare("INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,source,task_kind,target_worker,consumer) VALUES(?,'{}','h','','','finished',?,'agent','review','dot',?)").run(id(n), at, consumer);
    db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)").run(id(n), `claim_${n}`, `report_00000000-0000-0000-0000-${String(n).padStart(12, '0')}`, at);
  };
  w.note = (consumer = 'agent:mine') => openResultsNote(w.store, consumer, 7);
  return w;
}

test('a sender hears how many of its own results wait, and the oldest, until it has decided them', t => {
  const w = world(t);
  w.add(1, 3); w.add(2, 1); w.add(3, 0.1); w.add(4, 2, 'agent:other'); w.add(5, 5); w.store.decide(id(5), 'accepted');
  const said = w.note();
  assert.deepEqual([said.waiting, said.oldest, said.went_stale], [2, id(1), 0], 'not the fresh one, another sender\'s or a decided one');
  assert.match(said.note, /^2 earlier results of yours still wait .*the oldest is req_1_aaaaaaaa\. The Dalan inbox lists them\.$/);
  assert.equal(w.note().waiting, 2, 'they wait until something is said about them');
  w.store.decide(id(1), 'applied'); w.store.decide(id(2), 'not_useful');
  assert.equal(w.note(), null);
});

test('a result that went stale is named to its sender once, and another sender never hears of it', t => {
  const w = world(t);
  for (const n of [1, 2, 3, 4]) w.add(n, 8);
  w.add(5, 8, 'agent:other');
  assert.equal(w.store.sweepStaleDecisions(7, { now: w.now }).length, 5);
  const said = w.note();
  assert.deepEqual([said.waiting, said.went_stale, said.went_stale_ids], [0, 4, [id(1), id(2), id(3)]]);
  assert.match(said.note, /^4 results of yours went more than 7 days without a decision, so Dalan filed them as stale: .* and 1 more\. You can still decide them/);
  assert.equal(w.note(), null, 'said once');
  w.add(6, 7.5); w.store.sweepStaleDecisions(7, { now: w.now });
  assert.deepEqual(w.note().went_stale_ids, [id(6)], 'only what is new');
  assert.deepEqual(w.note('agent:other').went_stale_ids, [id(5)]);
});

test('a stale result is named however late the sweep filed it or its sender came back, but not one that was corrected', t => {
  const w = world(t);
  w.add(1, 8); w.add(2, 20); w.add(3, 9); w.add(4, 9); w.add(5, 1); w.add(6, 1);
  const revise = (prior, next, status) => {
    w.store.db.prepare('UPDATE assignments SET status=? WHERE request_id=?').run(status, id(next));
    w.store.db.prepare('INSERT INTO job_revisions(request_id,prior_id,input_revision,at) VALUES(?,?,?,?)').run(id(next), id(prior), 1, new Date(w.now).toISOString());
  };
  revise(3, 5, 'queued'); revise(4, 6, 'cancelled');
  w.store.sweepStaleDecisions(7, { now: w.now });
  assert.equal(decisionCounts(w.store.db, 7, w.now).filed_as_stale, 3, 'the corrected one is closed');
  w.now += 10 * DAY;
  assert.deepEqual(w.note().went_stale_ids.toSorted(), [id(1), id(2), id(4)]);
  assert.equal(w.note(), null);
  w.store.db.prepare("UPDATE assignments SET status='cancelled' WHERE request_id=?").run(id(5));
  w.store.sweepStaleDecisions(7, { now: w.now });
  assert.deepEqual(w.note().went_stale_ids, [id(3)], 'its correction was cancelled, so it counts again');
});

test('names that stand for no one in particular are told nothing', t => {
  const w = world(t);
  w.add(1, 2, 'owner-digest'); w.add(2, 2, 'unnamed-legacy');
  assert.deepEqual([w.note('owner-digest'), w.note('unnamed-legacy'), w.note(undefined)], [null, null, null]);
});

test('status counts results without a decision and results filed as stale apart', t => {
  const w = world(t);
  w.add(1, 2); w.add(2, 8); w.add(3, 9); w.add(4, 0.05);
  w.store.sweepStaleDecisions(7, { now: w.now });
  assert.deepEqual(decisionCounts(w.store.db, 7, w.now), { undecided: 1, unread: 1, fresh_unread: 1, oldest_finished_at: new Date(t0 - 2 * DAY).toISOString(), filed_as_stale: 2, window_days: 7 });
  const status = { workers: [], ...w.store.statusUnreadStatus() };
  assert.equal(status.result_decisions.filed_as_stale, 2);
  const words = /1 result without a decision, 1 of them unread \(and 2 filed as stale in 7 days\)/, at = { home: '/h', now: w.now };
  assert.match(formatStatusScreen(status, at), words);
  assert.match(formatStatusSummary(status, at), words);
  w.store.decide(id(1), 'accepted');
  assert.doesNotMatch(formatStatusScreen(status, at), /finished result.*nobody has read/, 'no duplicate unread phrase');
  assert.doesNotMatch(formatStatusSummary(status, at), /Unread results by reader/, 'no duplicate unread line');
  const decided = { ...status, result_decisions: decisionCounts(w.store.db, 7, w.now) };
  assert.doesNotMatch(formatStatusScreen(decided, at), /without a decision/, 'a stale one does not wait for anybody');
  assert.match(formatStatusSummary(decided, at), /0 results without a decision \(and 2 filed/);
});

test('a decision retires held result notices without marking a named receipt, and old ones settle on open', t => {
  const w = world(t);
  w.add(1, 2); w.add(2, 2);
  const hold = (key, n) => w.store.db.prepare("INSERT INTO notifications(id,kind,request_id,state,held_kind,created_at) VALUES(?,'wait',?,'pending','t3',?)").run(key,id(n),new Date(w.now).toISOString());
  const read = key => w.store.db.prepare('SELECT state,held_kind,last_error FROM notifications WHERE id=?').get(key);
  hold('decision-held',1); hold('open-held',2);
  w.store.decide(id(1),'not_useful');
  assert.deepEqual({...read('decision-held')},{state:'suppressed',held_kind:null,last_error:'decision recorded'});
  assert.equal(read('open-held').held_kind,'t3');
  assert.equal(w.store.db.prepare('SELECT count(*) n FROM consumption_receipts WHERE request_id=?').get(id(1)).n,0);
  hold('legacy-held',1);
  const file=w.store.db.prepare('PRAGMA database_list').all().find(r=>r.name==='main').file;
  w.store.db.close();
  w.store=new Store(file,{now:()=>w.now});
  assert.deepEqual({...read('legacy-held')},{state:'suppressed',held_kind:null,last_error:'decision recorded'});
  assert.equal(read('open-held').held_kind,'t3');
});

test('the filing as stale says that nobody decided, so a held notice stays deliverable', t => {
  const w = world(t);
  w.add(1, 8);
  w.store.db.prepare("INSERT INTO notifications(id,kind,request_id,state,held_kind,created_at) VALUES('held-old','wait',?,'pending','t3',?)").run(id(1), new Date(w.now).toISOString());
  const held = () => w.store.db.prepare("SELECT state,held_kind FROM notifications WHERE id='held-old'").get();
  assert.equal(w.store.heldWakes(), 1);
  assert.deepEqual(w.store.sweepStaleDecisions(7, { now: w.now }), [id(1)]);
  assert.equal(w.store.heldWakes(), 0, 'the status does not ask anybody to look at it');
  assert.deepEqual({ ...held() }, { state: 'pending', held_kind: 't3' });
  const file = w.store.db.prepare('PRAGMA database_list').all().find(r => r.name === 'main').file;
  w.store.db.close();
  w.store = new Store(file, { now: () => w.now });
  assert.deepEqual({ ...held() }, { state: 'pending', held_kind: 't3' }, 'also after a start');
  w.store.decide(id(1), 'not_useful');
  assert.equal(held().state, 'suppressed', 'a person\'s later decision settles it');
});

test('a result of the last three hours is shown as unread before it counts as undecided', t => {
  const w = world(t);
  w.add(1, 0.04); w.add(2, 0.04);
  const status = { workers: [], ...w.store.statusUnreadStatus() }, at = { home: '/h', now: w.now };
  assert.equal(status.result_decisions.undecided, 0);
  assert.match(formatStatusScreen(status, at), /2 finished results nobody has read/);
  assert.match(formatStatusSummary(status, at), /Unread results by reader/);
  w.add(3, 2);
  const mixed = { workers: [], ...w.store.statusUnreadStatus() };
  mixed.unconsumed_results = { agent: { count: 99 } }; // older cache may have many more results
  mixed.result_decisions = decisionCounts(w.store.db, 7, w.now);
  assert.equal(mixed.result_decisions.fresh_unread,2);
  for (const text of [formatStatusScreen(mixed, at), formatStatusSummary(mixed, at)]) {
    assert.match(text, /1 result without a decision, 1 of them unread; 2 other unread/);
    assert.doesNotMatch(text, /newer unread|98 other unread/);
  }
});

test('a corrected result that nobody read is not unread: its correction counts', t => {
  const w = world(t);
  w.add(1, 2); w.add(2, 1);
  const n = () => w.store.statusUnreadStatus().unconsumed_results.agent?.count;
  assert.equal(n(), 2);
  w.now += 120_000; // past the time that the count is kept
  w.store.db.prepare("INSERT INTO job_revisions(request_id,prior_id,at) VALUES(?,?,?)").run(id(2), id(1), new Date(w.now).toISOString());
  assert.equal(n(), 1);
});
