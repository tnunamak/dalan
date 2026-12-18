// W2b: a slow bridge must not hide a finished result. Delays are scaled down (budget 300 ms, hard cap 900 ms) from the real 3 s / 6 s.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {RECENT_INBOX_ID_LIMIT,ensureRecentOwnerInboxIndexes,recentOwnerRequestIds} from './w2-owner-inbox.mjs';
import { readInboxPages, INBOX_READ_HARD_CAP_MS } from './inbox.mjs';
// A namespace import, so a name missing before W2b-73 fails its own test rather than the whole file.
import * as inbox from './inbox.mjs';

const BUDGET = 300, CAP = 900, FIRST_LATE = 450; // 450 ms is past the 300 ms budget, like 4.5 s past 3 s
const receipt = id => ({ id, token: 'cap-' + id });
const many = n => Array.from({ length: n }, (_, i) => receipt('req_' + i));
const stateFor = items => ({ states: items.map(i => ({ request_id: i.id, status: 'finished' })) });
const sleep = ms => new Promise(r => setTimeout(r, ms));
// delays[pageIndex] = ms before answering; null = never answers (until aborted).
const reader = delays => {
  let call = 0; const seen = [];
  const read = (items, timeoutMs, signal) => {
    const delay = delays[call++]; seen.push(timeoutMs);
    if (delay === null) return new Promise((_, reject) => { const stop = () => reject(new Error('abandoned')); signal?.addEventListener('abort', stop, { once: true }); setTimeout(stop, 4000).unref(); });
    return sleep(delay).then(() => stateFor(items));
  };
  return { read, seen };
};
const timed = async fn => { const t = performance.now(); const value = await fn(); return { value, ms: performance.now() - t }; };

test('the hard cap is a named constant under the hook kill', () => {
  assert.equal(INBOX_READ_HARD_CAP_MS, 6000);
  assert.ok(INBOX_READ_HARD_CAP_MS < 10000);
});

// W2b-73: the session-start notice judges its read from when the read began, not from process start, which
// includes Node start-up and imports. The whole-process ceiling (INBOX_READ_HARD_CAP_MS) still stops every path.
test('slow start-up and a fast read: the normal outcome, not timeout or slow', () => {
  const origin = INBOX_READ_HARD_CAP_MS - 300, now = origin + 100; // start-up took most of the ceiling; the read took 100 ms
  assert.equal(inbox.inboxNoticeOutcome({ nowMs: now, originMs: origin, ownedSize: 0 }), 'empty');
  assert.equal(inbox.inboxNoticeOutcome({ nowMs: now, originMs: origin, ownedSize: 2 }), 'read');
  // A fast read whose bookkeeping ends just past the ceiling: nothing new stays quiet, since the read was not slow.
  assert.deepEqual(inbox.noticeAfterRead([], { nowMs: INBOX_READ_HARD_CAP_MS + 50, originMs: INBOX_READ_HARD_CAP_MS - 100 }), { notice: null, items: [] });
});

test('a slow read: its own time past the read budget gives the timeout and slow notices', () => {
  const budget = inbox.INBOX_NOTICE_READ_BUDGET_MS;
  assert.ok(Number.isInteger(budget) && budget > 0 && budget < INBOX_READ_HARD_CAP_MS, 'the read budget is a named constant inside the ceiling');
  const origin = 200, now = origin + budget;
  assert.equal(inbox.inboxNoticeOutcome({ nowMs: now, originMs: origin, ownedSize: 0 }), 'timeout');
  assert.deepEqual(inbox.noticeAfterRead([], { nowMs: now, originMs: origin }), { notice: inbox.INBOX_SLOW_EMPTY_NOTICE, items: [] });
  assert.deepEqual(inbox.noticeAfterRead([], { nowMs: now - 1, originMs: origin }), { notice: null, items: [] });
});

test('the whole-process ceiling still stops every path', () => {
  assert.equal(inbox.inboxNoticeOutcome({ nowMs: INBOX_READ_HARD_CAP_MS, originMs: INBOX_READ_HARD_CAP_MS - 10, ownedSize: 0 }), 'timeout');
  assert.equal(typeof inbox.noticeReadDeadline, 'function', 'the notice read has a deadline helper');
  for (const origin of [0, 100, 2000, INBOX_READ_HARD_CAP_MS - 1, INBOX_READ_HARD_CAP_MS + 500])
    assert.ok(inbox.noticeReadDeadline(origin) <= INBOX_READ_HARD_CAP_MS, `the read for origin ${origin} never runs past the ceiling`);
  assert.equal(inbox.noticeReadDeadline(100), 100 + inbox.INBOX_NOTICE_READ_BUDGET_MS, 'a quick start gets the whole read budget');
  assert.equal(inbox.noticeReadDeadline(2000), INBOX_READ_HARD_CAP_MS, 'a slow start is cut at the ceiling');
});

test('a first page that answers after budgetMs is still returned; the silent page is named', async () => {
  const { read } = reader([FIRST_LATE, null]);
  const { value, ms } = await timed(() => readInboxPages(many(501), read, { budgetMs: BUDGET, hardCapMs: CAP }));
  assert.equal(value.states.length, 500);
  assert.deepEqual(value.partial_read, { failed_pages: [2], unresolved_receipts: 1 });
  assert.equal(value.error, undefined);
  assert.ok(ms >= FIRST_LATE - 20 && ms < FIRST_LATE + BUDGET + 200, `ended after ${Math.round(ms)} ms`);
});

test('after the first page answers the read ends budgetMs later, not at the hard cap', async () => {
  const { read } = reader([20, 20, null]);
  const { value, ms } = await timed(() => readInboxPages(many(1001), read, { budgetMs: BUDGET, hardCapMs: CAP }));
  assert.equal(value.states.length, 1000);
  assert.deepEqual(value.partial_read, { failed_pages: [3], unresolved_receipts: 1 });
  assert.ok(ms >= BUDGET - 20 && ms < CAP - 150, `ended after ${Math.round(ms)} ms`);
});

test('when no page ever answers the read ends at the hard cap with an error', async () => {
  const { read, seen } = reader([null]);
  const { value, ms } = await timed(() => readInboxPages(many(3), read, { budgetMs: BUDGET, hardCapMs: CAP }));
  assert.deepEqual(value.states, []);
  assert.ok(value.error, 'a silent bridge is an error, not an empty inbox');
  assert.ok(ms >= CAP - 20 && ms < CAP + 300, `ended after ${Math.round(ms)} ms`);
  assert.ok(seen[0] <= CAP, 'the per-page timeout is the time left to the hard cap');
});

test('the recovery caller short budget still ends quickly', async () => {
  const { read } = reader([null]);
  const { value, ms } = await timed(() => readInboxPages(many(3), read, { budgetMs: 100, hardCapMs: 100 }));
  assert.ok(value.error);
  assert.ok(ms < 400, `ended after ${Math.round(ms)} ms`);
});

test('the cap can count from an origin already in the past', async () => {
  const { read } = reader([null]);
  const { ms } = await timed(() => readInboxPages(many(1), read, { budgetMs: BUDGET, hardCapMs: CAP, originMs: performance.now() - (CAP - 150) }));
  assert.ok(ms < 400, `ended after ${Math.round(ms)} ms`);
});

test('startup inbox uses indexed recent windows without changing the owner result', () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT,created_at TEXT,cancelled_at TEXT,target_worker TEXT);
      CREATE TABLE reports(request_id TEXT PRIMARY KEY,created_at TEXT,result TEXT);
      CREATE TABLE progress(id INTEGER PRIMARY KEY,request_id TEXT,note TEXT,created_at TEXT);
      CREATE INDEX progress_request ON progress(request_id,id);
      CREATE TABLE notifications(request_id TEXT,created_at TEXT,held_kind TEXT,state TEXT);
      CREATE TABLE policy_work_orders(request_id TEXT PRIMARY KEY,created_at TEXT,cancelled_at TEXT);
      CREATE TABLE lifecycle_events(request_id TEXT,at TEXT,reason TEXT);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
        INSERT INTO assignments(request_id,status,created_at,cancelled_at,target_worker) SELECT 'job-'||i,'finished','2025-01-01T00:00:00.000Z',NULL,'dot' FROM n;
      INSERT INTO reports(request_id,created_at,result) SELECT request_id,created_at,printf('%256s','fixture') FROM assignments;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4)
        INSERT INTO progress(request_id,note,created_at)
        SELECT request_id,printf('%256s','historical progress'),created_at FROM assignments CROSS JOIN n;
      INSERT INTO lifecycle_events(request_id,at,reason) SELECT request_id,created_at,note FROM progress;
      INSERT INTO assignments(request_id,status,created_at,cancelled_at,target_worker) VALUES
        ('old-open','queued','2025-01-02T00:00:00.000Z',NULL,'dot'),
        ('now-cancelled','cancelled','2025-01-01T00:00:00.000Z','2026-01-03T00:00:00.000Z','dot');
      INSERT INTO progress(request_id,note,created_at) VALUES
        ('old-open','question: owner action','2025-01-02T00:00:00.000Z'),
        ('now-progress','recent progress','2026-01-04T00:00:00.000Z');
      INSERT INTO reports(request_id,created_at,result) VALUES('now-report','2026-01-05T00:00:00.000Z','fixture result');
      INSERT INTO notifications(request_id,created_at,held_kind,state) VALUES('old-held','2025-01-03T00:00:00.000Z','wake','quiet');
      INSERT INTO policy_work_orders(request_id,created_at,cancelled_at) VALUES('now-order-cancel','2025-01-04T00:00:00.000Z','2026-01-05T00:00:00.000Z');
    `);
    const sinceMs=Date.parse('2026-01-02T00:00:00.000Z');
    let plan;
    const observed={prepare(sql){
      const q=db.prepare(sql);
      if(!sql.startsWith('SELECT request_id,at,open_q,rn'))return q;
      return {all(...args){plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail);return q.all(...args);}};
    }};
    const before=recentOwnerRequestIds(observed,{sinceMs});
    const measure=()=>{const t0=performance.now();for(let i=0;i<7;i++)recentOwnerRequestIds(db,{sinceMs});return performance.now()-t0;};
    const baselineMs=measure();
    assert(plan.some(line=>line==='SCAN reports'),'fixture must start with a report scan');
    ensureRecentOwnerInboxIndexes(db);
    const after=recentOwnerRequestIds(observed,{sinceMs});
    const indexedMs=measure();
    console.log('owner inbox 7 reads ms: baseline '+baselineMs.toFixed(1)+', indexed '+indexedMs.toFixed(1));
    assert.deepEqual(after,before);
    assert.deepEqual(new Set(after.ids),new Set(['now-report','now-progress','now-cancelled','now-order-cancel','old-open','old-held']));
    assert.equal(recentOwnerRequestIds(db,{sinceMs,limit:2}).more,true);
    for(const index of ['recent_owner_reports','recent_owner_progress','recent_owner_cancellations','recent_owner_open','recent_owner_policy_created','recent_owner_policy_cancelled']) {
      assert(plan.some(line=>line.includes(index)),`missing ${index} in bounded inbox plan: ${plan.join('; ')}`);
    }
    assert(!plan.some(line=>line.includes('lifecycle_events')));
  } finally {db.close();}
});

test('an old open question is not cut by newer recent ids filling the bound', () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT,created_at TEXT,cancelled_at TEXT,target_worker TEXT);
      CREATE TABLE reports(request_id TEXT PRIMARY KEY,created_at TEXT);
      CREATE TABLE progress(id INTEGER PRIMARY KEY,request_id TEXT,note TEXT,created_at TEXT);
      CREATE TABLE notifications(request_id TEXT,created_at TEXT,held_kind TEXT,state TEXT);
      INSERT INTO assignments(request_id,status,created_at,cancelled_at,target_worker) VALUES('old-question','queued','2025-01-01T00:00:00.000Z',NULL,'dot');
      INSERT INTO progress(request_id,note,created_at) VALUES('old-question','QUESTION: still waiting','2025-01-01T00:00:00.000Z');
      INSERT INTO reports VALUES
        ('new-1','2026-01-03T00:00:00.000Z'),('new-2','2026-01-02T00:00:00.000Z'),('new-3','2026-01-01T00:00:00.000Z');
    `);
    const sinceMs=Date.parse('2026-01-01T00:00:00.000Z');
    const page=recentOwnerRequestIds(db,{sinceMs,limit:2});
    assert.ok(page.ids.includes('old-question'),'open question has no age limit, even past the bound');
    assert.deepEqual(page.ids.filter(id=>id.startsWith('new-')),['new-1','new-2'],'recent ids still fill the bound newest-first');
    assert.equal(page.more,true,'the cut recent id is still reported');
  } finally {db.close();}
});

test('open questions are bounded too, and a cut says so (R-038)', () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT,created_at TEXT,cancelled_at TEXT,target_worker TEXT);
      CREATE TABLE reports(request_id TEXT PRIMARY KEY,created_at TEXT);
      CREATE TABLE progress(id INTEGER PRIMARY KEY,request_id TEXT,note TEXT,created_at TEXT);
      CREATE TABLE notifications(request_id TEXT,created_at TEXT,held_kind TEXT,state TEXT);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${RECENT_INBOX_ID_LIMIT+5})
        INSERT INTO assignments(request_id,status,created_at,cancelled_at,target_worker) SELECT 'q-'||i,'queued',printf('2025-01-01T00:%02d:%02d.000Z',i/60%60,i%60),NULL,'dot' FROM n;
      INSERT INTO progress(request_id,note,created_at) SELECT request_id,'BLOCKED: need an answer',created_at FROM assignments;
    `);
    const page=recentOwnerRequestIds(db,{sinceMs:Date.parse('2026-01-01T00:00:00.000Z'),limit:2});
    assert.equal(page.ids.length,RECENT_INBOX_ID_LIMIT,'the question partition is capped, whatever the caller limit');
    assert.equal(page.more,true);
    assert.equal(page.more_questions,true);
  } finally {db.close();}
});
