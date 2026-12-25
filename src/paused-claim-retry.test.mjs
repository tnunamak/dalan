// store.mjs refused while paused before it looked for the grant the caller already holds.
// A person sees: a worker that lost the claim reply cannot get its claim back until the pause ends.
// Order: submit; claim(acquisition_id); reply lost; operator pauses; the same claim again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
const job = id => ({ schema_version: 1, request_id: id, brief: 'Synthetic fixture', inputs: [], expected_output: 'One line', execution_scope: 'read-only' });
test('an exact claim retry during a pause returns the grant already held', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-paused-retry-'));
  const store = new Store(path.join(dir, 'bridge.db'));
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  store.submit(job('req_b1_job'), { mode: 'none' }, null, 'owner');
  store.submit(job('req_b1_new'), { mode: 'none' }, null, 'owner');
  const claim = id => store.claim(id, 'run-a', 'local-principal', 8, null, 'dot', 'a1');
  const first = claim('req_b1_job'); assert.ok(first.claim_id);
  store.setPause('maintenance');
  assert.equal(claim('req_b1_job').claim_id, first.claim_id);
  assert.throws(() => claim('req_b1_new'), /^Error: bridge paused/);
});
