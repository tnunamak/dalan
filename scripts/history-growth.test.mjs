import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { fill } from './history-growth.mjs';

// The filled home must be one that Dalan itself accepts, or its times say nothing.
test('a filled home opens as a normal one, with the copied jobs whole', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-growth-')), home = path.join(root, 'home');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const made = await fill(home, 750, { settleMs: 1000 });
  assert.equal(made.jobs, 750);
  const store = new Store(path.join(home, '.local/share/dot-bridge/bridge.db'));
  t.after(() => store.db.close());
  const one = sql => store.db.prepare(sql).get().n;
  assert.equal(one('SELECT count(*) n FROM assignments'), 750);
  assert.equal(one("SELECT count(*) n FROM assignments WHERE status NOT IN ('finished','cancelled')"), 0);
  assert.equal(one("SELECT sum(count) n FROM status_assignment_counts"), 750);
  assert.equal(one('SELECT count(*) n FROM start_deadlines WHERE closed_at IS NULL'), 0);
  assert.equal(one("SELECT count(*) n FROM assignments a WHERE status='finished' AND NOT EXISTS(SELECT 1 FROM reports r JOIN claims c USING(request_id,claim_id) WHERE r.request_id=a.request_id)"), 0);
  assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  // Job 260 is a copy, job 510 went through the Store.
  for (const id of ['growth-job-00000260', 'growth-job-00000510']) {
    const job = store.get(id);
    assert.equal(job.request_id, id);
    assert.ok(['finished', 'cancelled'].includes(job.status));
  }
  assert.equal(fs.readdirSync(path.join(home, '.local/share/dot-bridge/receipts')).filter(name => name.endsWith('.json')).length, 750);
});

test('the first-start fixture can make an exact number of finished and unread jobs', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-growth-exact-')), home = path.join(root, 'home');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const made = await fill(home, 500, { unread: 25, settleMs: 1000 });
  assert.equal(made.finished, 500);
  assert.equal(made.unread, 25);
  const store = new Store(path.join(home, '.local/share/dot-bridge/bridge.db'));
  try {
    assert.equal(store.db.prepare("SELECT count(*) n FROM assignments WHERE status='finished'").get().n, 500);
    assert.equal(store.db.prepare("SELECT count(*) n FROM assignments a WHERE status='finished' AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)").get().n, 25);
  } finally { store.db.close(); }
});
