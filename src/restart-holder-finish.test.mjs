// A person sees: just after Dalan restarts, a worker's finished result is refused, and the advice in the refusal is refused too.
// Order: a job whose worker holds a write tool is claimed; its lease ends while Dalan is down; Dalan starts; the worker sends its result.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { LEGACY_PROFILE } from './workers.mjs';
import { scratchDir } from './test-support/scratch.mjs';

const home = scratchDir('dalan-restart-finish-'), MIN = 60000, HOUR = 3600000;
const limits = { intervalMs: 10 * MIN, maxCount: 3, silenceMs: 20 * MIN, leaseMs: HOUR, laneCapacity: 2, rewakeMs: 90000, rewakeWindowMs: 2 * HOUR,
  breakSilenceMs: 20 * MIN, breakProbeMs: 30 * MIN, maxClaimsPerHour: 30, maxToolCallsPerHour: 330, maxResponseBytesPerHour: 2500000 };
for (const restart of [false, true])
test(`the worker can deliver its result after its lease ended (${restart ? 'Dalan restarted' : 'control: no restart'})`, () => {
  const clock = { now: Date.parse('2026-12-15T00:00:00.000Z') }, file = join(home, `s${restart}.db`);
  const open = () => new Store(file, { now: () => clock.now, capacity: 2, limits, workers: LEGACY_PROFILE });
  const attempt = run => { try { run(); return null; } catch (e) { return e.message; } };
  let s = open();
  s.submit({ schema_version: 1, request_id: 'job', brief: 'b', inputs: [], expected_output: 'findings', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner');
  s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES('fixture_publish','fixture tool','{}','write',?,?,1,?)")
    .run(JSON.stringify({ kind: 'command' }), '0'.repeat(64), s.stamp());
  s.db.prepare("INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES('fixture_publish','dot',?,NULL,NULL)").run(s.stamp());
  const claim = () => s.claim('job', 'dot', 'local-principal', 2, null, 'dot', 'acq');
  const finish = () => s.finish('job', granted.claim_id, 'completed', 'done', 'the result', 'local-principal', null, 'dot');
  const granted = claim();
  if (restart) s.db.close();
  clock.now += HOUR + MIN;
  if (restart) s = open();
  s.sweepStaleLeases();
  const refused = attempt(finish);
  if (refused) {
    console.log('# finish ->', refused);
    console.log('# claim again, as told ->', attempt(claim));
    clock.now += HOUR + MIN;
    console.log('# the same finish an hour later ->', attempt(finish) ?? 'accepted');
  }
  assert.equal(refused, null);
});
