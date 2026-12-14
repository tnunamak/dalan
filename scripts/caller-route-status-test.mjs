import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callerRoutes, callerRouteLines } from '../src/caller-route-status.mjs';
import { formatStatusSummary } from '../src/status-summary.mjs';

const shipped = callerRoutes();
// Each caller pairing qualifies its own route: one entry per shipped route record, none merged or dropped.
const recordFiles = fs.readdirSync(new URL('../qualification/routes/', import.meta.url)).filter(f => f.endsWith('.json'));
assert(Array.isArray(shipped) && shipped.length === recordFiles.length && shipped.length > 0);
assert.equal(new Set(shipped.map(r => r.route_id)).size, shipped.length, 'one status entry per route');
const codex = shipped.find(r => r.route_id === 'codex-lane');
assert.equal(codex.qualified, false);
assert.equal(codex.state, 'not_run');
assert.match(codex.reason, /^Unqualified/);
assert.equal(codex.observed_on, '2026-12-14');
assert(callerRouteLines(shipped).includes(`Codex lane requester: unqualified — ${codex.reason}`));

const dir = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'caller-routes-'));
try {
  const rec = JSON.parse(fs.readFileSync(new URL('../qualification/routes/codex-lane.json', import.meta.url), 'utf8'));
  rec.qualification.state = 'passed_for_declared_scope'; rec.limits = [];
  fs.writeFileSync(path.join(dir, 'codex-lane.json'), JSON.stringify(rec));
  const [q] = callerRoutes(dir);
  assert.equal(q.qualified, true);
  assert.equal(q.reason, null);
  assert.deepEqual(callerRouteLines([q]), ['Codex lane requester: qualified']);
  fs.writeFileSync(path.join(dir, 'broken.json'), '{');
  assert.equal(callerRoutes(dir), 'unavailable');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

assert.equal(callerRoutes(path.join(os.tmpdir(), 'no-such-route-dir-cs')), 'unavailable');
assert.deepEqual(callerRouteLines('unavailable'), ['Caller routes: unavailable']);

const text = formatStatusSummary({ by_worker: {}, caller_routes: shipped }, { home: '/h' });
assert.match(text, /Codex lane requester: unqualified — Unqualified/);
assert.doesNotMatch(formatStatusSummary({ by_worker: {} }, { home: '/h' }), /Caller routes|unqualified/);
console.log('caller-route-status-test ok');
