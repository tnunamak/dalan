// What a sender is told about its own earlier results with the reply to a new job, and what `dalan status` counts as unread.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorkOwner, migrateWorkOwner } from './work-owner.mjs';
import { openResultsNote } from './open-results.mjs';
import { Store } from './store.mjs';
import { fileAsStale } from './test-support/filed-as-stale.mjs';

const DAY = 86400000, t0 = Date.parse('2026-10-20T00:00:00.000Z'), id = n => `req_${n}_aaaaaaaa`;
function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-results-'));
  const w = { now: t0 };
  w.store = new Store(path.join(dir, 'bridge.db'), { now: () => w.now });
  migrateWorkOwner(w.store.db, w.now); // createWorkOwner does this in the service
  t.after(() => { w.store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  w.add = (n, daysAgo, consumer = 'agent:mine') => {
    const at = new Date(w.now - daysAgo * DAY).toISOString(), { db } = w.store;
    db.prepare("INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,source,task_kind,target_worker,consumer) VALUES(?,'{}','h','','','finished',?,'agent','review','dot',?)").run(id(n), at, consumer);
    db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)").run(id(n), `claim_${n}`, `report_00000000-0000-0000-0000-${String(n).padStart(12, '0')}`, at);
  };
  w.note = (consumer = 'agent:mine') => openResultsNote(w.store, consumer);
  return w;
}

test('a sender hears how many of its own results wait, and the oldest, until it has decided them', t => {
  const w = world(t);
  w.add(1, 3); w.add(2, 1); w.add(3, 0.1); w.add(4, 2, 'agent:other'); w.add(5, 5); w.store.decide(id(5), 'accepted');
  const said = w.note();
  assert.deepEqual([said.waiting, said.oldest], [2, id(1)], 'not the fresh one, another sender\'s or a decided one');
  assert.match(said.note, /^2 earlier results of yours still wait .*the oldest is req_1_aaaaaaaa\. The Dalan inbox lists them\.$/);
  assert.equal(w.note().waiting, 2, 'they wait until something is said about them');
  w.store.decide(id(1), 'applied'); w.store.decide(id(2), 'not_useful');
  assert.equal(w.note(), null);
});

test('a result that an older version filed as stale still waits, but not one that was corrected', t => {
  const w = world(t);
  w.add(1, 8); w.add(2, 20); w.add(3, 9); w.add(4, 1);
  w.store.db.prepare('INSERT INTO job_revisions(request_id,prior_id,input_revision,at) VALUES(?,?,?,?)').run(id(4), id(3), 1, new Date(w.now).toISOString());
  assert.equal(fileAsStale(w.store).length, 2);
  assert.deepEqual([w.note().waiting, w.note().oldest], [3, id(2)]);
  w.store.db.prepare("UPDATE assignments SET status='cancelled' WHERE request_id=?").run(id(4));
  assert.equal(w.note().waiting, 3, 'its correction was cancelled, so it counts again');
  w.now += 12 * DAY;
  assert.deepEqual([w.note().waiting, w.note().oldest], [2, id(3)], 'after 30 days a job is not named here any more');
});

test('a result that an older version filed and somebody read is not said to wait', t => {
  const w = world(t);
  w.add(1, 8); w.add(2, 9);
  assert.equal(fileAsStale(w.store).length, 2);
  w.store.recordConsumed(id(1), 'get', ['agent:mine']);
  assert.deepEqual([w.note().waiting, w.note().oldest], [1, id(2)]);
});

test('a result that somebody marked as read, or whose job is deleted, is not said to wait', t => {
  const w = world(t);
  w.add(1, 3); w.add(2, 4); w.add(3, 5);
  w.store.workOwner = createWorkOwner({ store: w.store, visit: async () => null });
  w.store.markInboxRead(id(3), 'inbox-mark-read');
  assert.deepEqual([w.note().waiting, w.note().oldest], [2, id(2)]);
  w.store.db.prepare("INSERT INTO job_deletions(request_id,deleted_at,status_before) VALUES(?,?,'finished')").run(id(2), new Date(w.now).toISOString());
  assert.deepEqual([w.note().waiting, w.note().oldest], [1, id(1)]);
});

test('names that stand for no one in particular are told nothing', t => {
  const w = world(t);
  w.add(1, 2, 'owner-digest'); w.add(2, 2, 'unnamed-legacy');
  assert.deepEqual([w.note('owner-digest'), w.note('unnamed-legacy'), w.note(undefined)], [null, null, null]);
});

test('status counts what an older version filed as unread, except results of jobs from before a job named a reader', t => {
  const w = world(t);
  w.add(1, 2); w.add(2, 8); w.add(3, 9, 'unnamed-legacy'); w.add(4, 10, 'unnamed-legacy');
  assert.equal(fileAsStale(w.store).length, 3);
  w.store.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source,reason) VALUES(?,'consumed',?,'owner','live','get')").run(id(4), new Date(w.now).toISOString());
  const { unconsumed_results, unread_without_reader } = w.store.statusUnreadStatus();
  assert.deepEqual([unconsumed_results.agent.count, unconsumed_results['unnamed-legacy'], unread_without_reader], [2, undefined, 1]);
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
  assert.deepEqual(fileAsStale(w.store), [id(1)]);
  assert.equal(w.store.heldWakes(), 0, 'the status does not ask anybody to look at it');
  assert.deepEqual({ ...held() }, { state: 'pending', held_kind: 't3' });
  const file = w.store.db.prepare('PRAGMA database_list').all().find(r => r.name === 'main').file;
  w.store.db.close();
  w.store = new Store(file, { now: () => w.now });
  assert.deepEqual({ ...held() }, { state: 'pending', held_kind: 't3' }, 'also after a start');
  w.store.decide(id(1), 'not_useful');
  assert.equal(held().state, 'suppressed', 'a person\'s later decision settles it');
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
