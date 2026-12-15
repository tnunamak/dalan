// v3:337 and v3:430: every host caller package Dalan ships a helper for has a route record, and an unobserved host is
// visibly unqualified in `dalan status` with its reason ("missing actor" or "missing receipt"). No host is qualified.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { callerRoutes, callerRouteLines } from '../src/caller-route-status.mjs';
import { formatStatusSummary } from '../src/status-summary.mjs';
import { ROUTE_IDS, loadRouteRecords, qualificationDecision, stateProblems } from '../qualification/route-records.mjs';

const root = new URL('../', import.meta.url);
// claude and codex map to claude-code-terminal and codex-lane; shared is not a host.
const hosts = fs.readdirSync(new URL('integrations/harnesses/', root), { withFileTypes: true })
  .filter(e => e.isDirectory() && !['claude', 'codex', 'shared'].includes(e.name)).map(e => e.name).sort();
const EXPECTED = {
  gemini: /^Unqualified: missing actor\b/, goose: /^Unqualified: missing receipt\b/, amp: /^Unqualified: missing receipt\b/,
  kiro: /^Unqualified: missing receipt\b/, factory: /^Unqualified: missing receipt\b/, cursor: /^Unqualified: missing receipt\b/,
  copilot: /^Unqualified: missing receipt\b/, opencode: /^Unqualified: observed, not qualified\b/, pi: /^Unqualified: observed, not qualified\b/,
};
const records = loadRouteRecords();
const ajv = new Ajv({ allErrors: true }); addFormats(ajv);
const validate = ajv.compile(JSON.parse(fs.readFileSync(new URL('contracts/adapter-qualification.schema.json', root), 'utf8')));

test('the host list under integrations/harnesses is the one this test expects', () => {
  assert.deepEqual(hosts, Object.keys(EXPECTED).sort());
});

test('every host caller package has a valid, unqualified route record with its reason', () => {
  for (const host of hosts) {
    const record = records.find(r => r.route.route_id === host);
    assert(record, `${host}: no route record`);
    assert(ROUTE_IDS.includes(host));
    assert(validate(record), `${host}: ${JSON.stringify(validate.errors)}`);
    assert.deepEqual(stateProblems(record), [], host);
    assert.equal(qualificationDecision(record).qualified, false, host);
    assert.notEqual(record.qualification.state, 'passed_for_declared_scope', host);
    assert.deepEqual(record.receipts, [], `${host}: no receipt is recorded`);
    assert.match(record.limits[0], EXPECTED[host], host);
  }
});

test('status prints each host as unqualified with its reason, and none as qualified', () => {
  const routes = callerRoutes();
  const lines = callerRouteLines(routes);
  for (const host of hosts) {
    const route = routes.find(r => r.route_id === host);
    assert(route, `${host}: not in status`);
    assert.equal(route.qualified, false);
    assert(route.reason && route.reason.length > 10, `${host}: empty reason`);
    assert(lines.includes(`${route.product_surface}: unqualified — ${route.reason}`), host);
  }
  assert.match(callerRoutes().find(r => r.route_id === 'gemini').reason, /missing actor/);
  assert.match(formatStatusSummary({ by_worker: {}, caller_routes: routes }, { home: '/h' }), /Gemini CLI caller: unqualified — Unqualified: missing actor/);
});

test('OpenCode and Pi record the 12-14 caller runs as observed, not qualified', () => {
  for (const [host, run] of [['opencode', 'cs53-opencode-qual-1214'], ['pi', 'cs53-pi-qual-1214']]) {
    const record = records.find(r => r.route.route_id === host);
    assert(record.qualification.run_refs.some(ref => ref.includes(run)), host);
    assert.equal(record.qualification.state, 'not_run');
  }
});
