import assert from 'node:assert/strict';
import { test } from 'node:test';
import { USE_COUNT_WINDOW_DAYS, useStateCounts } from '../src/owner-use.mjs';
import { Store } from '../src/store.mjs';
import { withConsumer } from '../src/test-support/fixture-consumer.mjs';
import { ensureRecentOwnerInboxIndexes } from '../src/w2-owner-inbox.mjs';

// The counts cover a window of days. Their cost must follow the window, not every finished job there ever was.
test('the counts of the window start at the reports of the window', t => {
  const DAY = 24 * 3600_000, end = Date.parse('2032-06-01T00:00:00.000Z');
  let now = end - (USE_COUNT_WINDOW_DAYS + 5) * DAY;
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.db.close());
  ensureRecentOwnerInboxIndexes(store.db); // as the service does at its start
  const finish = (id, read) => {
    const payload = { schema_version: 1, request_id: id, brief: 'Inert fixture.', inputs: [], expected_output: 'Result', execution_scope: 'read-only' };
    store.submit(...withConsumer(Store, [payload, { mode: 'none' }, '', 'owner'], 'owner-digest'));
    const claim = store.claim(id, 'dot', 'local-principal', 8);
    store.finish(id, claim.claim_id, 'completed', 'Done.', 'Done.', 'local-principal');
    if (read) store.recordConsumed(id, 'get', ['owner-digest']);
  };
  finish('window-before-1', true); finish('window-before-2', false);
  now = end - DAY;
  finish('window-inside-1', true); finish('window-inside-2', false); finish('window-inside-3', false);

  const seen = [], prepare = store.db.prepare;
  store.db.prepare = function (sql) { seen.push(sql); return prepare.call(this, sql); };
  const counts = useStateCounts(store.db, end);
  delete store.db.prepare;
  assert.deepEqual([counts.finished, counts.unread, counts.fetched], [3, 2, 1]);
  const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all('2032-05-02T00:00:00.000Z').map(row => row.detail);
  assert.match(plan[0], /^SEARCH r USING .*INDEX recent_owner_reports \(created_at>/);
  assert.ok(plan.some(line => /^SEARCH a USING INDEX sqlite_autoindex_assignments_1 \(request_id=/.test(line)), plan.join('\n'));
});
