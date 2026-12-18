import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callerRoutes, callerRouteLines, shippedFacadeFingerprint } from '../src/caller-route-status.mjs';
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
  // Malformed records (missing route, missing qualification, not an object) are skipped, not
  // allowed to hide the usable routes behind 'unavailable'.
  fs.writeFileSync(path.join(dir, 'no-route.json'), JSON.stringify({ qualification: { state: 'not_run' } }));
  fs.writeFileSync(path.join(dir, 'no-qualification.json'), JSON.stringify({ route: { route_id: 'broken', product_surface: 'Broken' } }));
  fs.writeFileSync(path.join(dir, 'not-object.json'), 'null');
  const mixed = callerRoutes(dir);
  assert(Array.isArray(mixed) && mixed.length === 1 && mixed[0].route_id === 'codex-lane', 'malformed records skipped, usable route still listed');
  assert.deepEqual(callerRouteLines(mixed), ['Codex lane requester: qualified']);
  fs.writeFileSync(path.join(dir, 'broken.json'), '{');
  assert.equal(callerRoutes(dir), 'unavailable');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

// A qualified T3 record reads qualified only for the facade it pinned: any other facade build fails closed.
const t3dir = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'caller-routes-t3-'));
try {
  const rec = JSON.parse(fs.readFileSync(new URL('../qualification/routes/t3-child-worker-a.json', import.meta.url), 'utf8'));
  rec.qualification.state = 'passed_for_declared_scope';
  rec.pins.catalog_fingerprint = shippedFacadeFingerprint();
  assert.match(rec.pins.catalog_fingerprint, /^[0-9a-f]{64}$/);
  fs.writeFileSync(path.join(t3dir, 't3-child-worker-a.json'), JSON.stringify(rec));
  assert.equal(callerRoutes(t3dir)[0].qualified, true, 'the shipped facade hash qualifies');
  rec.pins.catalog_fingerprint = '0'.repeat(64);
  fs.writeFileSync(path.join(t3dir, 't3-child-worker-a.json'), JSON.stringify(rec));
  const [stale] = callerRoutes(t3dir);
  assert.equal(stale.qualified, false, 'another facade hash fails closed');
  assert.match(stale.reason, /another ACP facade build.*route wave/);
  delete rec.pins.catalog_fingerprint;
  fs.writeFileSync(path.join(t3dir, 't3-child-worker-a.json'), JSON.stringify(rec));
  assert.equal(callerRoutes(t3dir)[0].qualified, false, 'no pinned facade fails closed');
} finally { fs.rmSync(t3dir, { recursive: true, force: true }); }

assert.equal(callerRoutes(path.join(os.tmpdir(), 'no-such-route-dir-cs')), 'unavailable');
assert.deepEqual(callerRouteLines('unavailable'), ['Caller routes: unavailable']);

// An owner with no hosted worker sees no hosted-worker name; configuring one adds only that worker's routes.
const HOSTED_NAME = /\b(?:dots?|muse|chatgpt)\b|hosted (?:worker|connector)|Meta MCP/i;
for (const workers of [[], ['assistant'], ['assistant', 'reviewer']]) {
  const list = callerRoutes(undefined, { workers });
  assert.doesNotMatch(JSON.stringify(list), HOSTED_NAME, `workers ${workers.join(',') || 'none'}`);
  assert.doesNotMatch(callerRouteLines(list).join('\n'), HOSTED_NAME);
  assert(list.some(r => r.route_id === 'cli') && list.some(r => r.route_id === 'codex-lane'), 'other routes stay listed');
}
assert.deepEqual(callerRoutes(undefined, { workers: ['dot'] }).map(r => r.route_id).filter(id => /muse|t3-child|chatgpt/.test(id)).sort(), ['chatgpt-dots', 't3-child-worker-a']);
const ids = workers => callerRoutes(undefined, { workers }).map(r => r.route_id);
assert.deepEqual(ids(['muse']).filter(id => /muse|t3-child|chatgpt/.test(id)).sort(), ['muse-hosted', 't3-child-worker-b']);
assert.deepEqual(ids(['dot', 'muse']).length, shipped.length, 'both hosted workers configured lists every shipped route');

const text = formatStatusSummary({ by_worker: {}, caller_routes: shipped }, { home: '/h' });
assert.match(text, /Codex lane requester: unqualified — Unqualified/);
assert.doesNotMatch(formatStatusSummary({ by_worker: {} }, { home: '/h' }), /Caller routes|unqualified/);
console.log('caller-route-status-test ok');

const notice = formatStatusSummary({by_worker:{},w1:{enforced:false,notice:'paused\nforged row\u001b[31m'}},{home:'/h'});
assert.equal(notice.split('\n').some(line=>line.startsWith('forged row')),false);
assert.equal(notice.includes('\u001b'),false);
