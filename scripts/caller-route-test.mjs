#!/usr/bin/env node
// The successor gate reads the caller route the bridge recorded for the job, not a test variable and not the payload.
// Entry route -> caller id table, the store read, and the gate, end to end up to the one server line that composes them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.mjs';
import {REQUESTER_ROUTES as ENTRY_ROUTES} from '../src/requester-route.mjs';
import {callerRouteFor, callerRouteOfJob} from '../qualification/caller-route.mjs';
import {REQUESTER_ROUTES, loadRouteRecords} from '../qualification/route-records.mjs';
import {createSuccessorGate} from '../src/successor-gate.mjs';
import {writeRouteRecords} from '../src/test-support/route-records-fixture.mjs';

const root = process.env.DOT_BRIDGE_TEST_TMP || path.join(os.homedir(), '.tmp');
fs.mkdirSync(root, {recursive: true});
const dir = fs.mkdtempSync(path.join(root, 'caller-route-'));
const pass = message => console.log(`PASS ${message}`);

// The table: every entry route the bridge can stamp is accounted for, and the result is always a route-record caller or null.
assert.equal(callerRouteFor('cli', 'dot'), 'cli');
assert.equal(callerRouteFor('mcp_stdio', 'muse'), 'mcp-stdio');
assert.equal(callerRouteFor('t3_child', 'dot'), 't3-child-worker-a');
assert.equal(callerRouteFor('t3_child', 'muse'), 't3-child-worker-b');
assert.equal(callerRouteFor('t3_child', 'other-worker'), null);
for (const unpaired of ['work_offer', 'unlabelled', 'unrecorded', null, undefined, '', 'cli ', 'CLI', 'claude-code-terminal', 'toString', '__proto__'])
  assert.equal(callerRouteFor(unpaired, 'dot'), null, `${unpaired} is unpaired`);
for (const entry of ENTRY_ROUTES) {
  const caller = callerRouteFor(entry, 'dot');
  assert.ok(caller === null || REQUESTER_ROUTES.includes(caller), `${entry} maps to a route-record caller`);
}
pass('caller route table: entry route and target worker give a route-record caller or none');

// The store read and the gate: a job is offered a successor only through its own recorded entry route.
const store = new Store(path.join(dir, 'bridge.db'), {now: () => Date.parse('2026-12-15T18:00:00Z'), capacity: 4, resumeIdleMs: 0});
const submit = (id, route, worker = 'dot') => {
  store.submit({schema_version: 1, request_id: id, brief: 'caller route', inputs: [], expected_output: 'one line', execution_scope: 'read-only',
    // A body field that claims a route changes nothing: only the bridge's own stamp counts.
    requester_route: 'cli', route: 'cli'}, {mode: 'none'}, null, 'owner', false, null, 'normal', null, undefined, null, undefined, worker);
  if (route !== undefined) store.db.prepare('UPDATE assignments SET requester_route=? WHERE request_id=?').run(route, id);
};
try {
  for (const [id, route] of [['job-cli', 'cli'], ['job-mcp', 'mcp_stdio'], ['job-t3', 't3_child'], ['job-offer', 'work_offer'], ['job-unlabelled', 'unlabelled'], ['job-legacy', undefined]]) submit(id, route);
  const routeOf = id => callerRouteOfJob(x => store.jobRoute(x), id);
  assert.equal(store.jobRoute('no-such-job'), undefined);
  assert.equal(routeOf('no-such-job'), null);
  assert.equal(routeOf('job-cli'), 'cli');
  assert.equal(routeOf('job-mcp'), 'mcp-stdio');
  assert.equal(routeOf('job-t3'), 't3-child-worker-a');
  for (const id of ['job-offer', 'job-unlabelled', 'job-legacy']) assert.equal(routeOf(id), null, `${id} is unpaired, whatever its body claimed`);

  const gateFor = callers => createSuccessorGate({dir: new URL(`file://${writeRouteRecords(path.join(dir, `records-${callers.join('-') || 'none'}`), {callers})}/`)});
  const gate = gateFor(['cli']);
  assert.equal(gate.offered('dot', routeOf('job-cli')), true, 'a qualified pairing and the matching entry path is offered a successor');
  assert.equal(gate.offered('dot', routeOf('job-mcp')), false, 'the same worker, another entry path: none');
  assert.equal(gate.offered('dot', routeOf('job-t3')), false);
  for (const id of ['job-offer', 'job-unlabelled', 'job-legacy']) assert.equal(gate.offered('dot', routeOf(id)), false);
  assert.equal(gateFor(['t3-child-worker-a']).offered('dot', routeOf('job-t3')), true);
  assert.equal(gateFor([]).offered('dot', routeOf('job-cli')), false, 'no qualified pairing: none');
  assert.equal(gateFor(['mcp-stdio']).offered('dot', routeOf('job-cli')), false, 'another caller\'s qualification does not carry over');
  pass('store read and gate: the recorded entry route decides, the body never does');
} finally { store.close?.(); fs.rmSync(dir, {recursive: true, force: true}); }
console.log('PASS caller-route');
