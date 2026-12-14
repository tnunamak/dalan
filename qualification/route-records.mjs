// Route qualification records (target-architecture-v3, "Route records and live proof").
// A route starts unqualified. It is qualified only by named live receipts for every applicable scenario, each bound
// to work and attempt ids that exist in the bridge store. Fixture and source evidence is recorded, never credited.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {attemptRef} from '../src/continuing-events.mjs';

export const ROUTE_IDS = ['chatgpt-dots', 'muse-hosted', 'claude-code-terminal', 'codex-lane'];
// The v3 coordinated-wave packet, in the order the wave runs it.
export const PACKET = ['submit', 'end_turn', 'recover', 'clarification', 'restart_recovery'];
export const SCENARIOS = [...PACKET, 'activation'];
export const LIVE_STORE_METHOD = 'bridge_db_readonly';
const DIGEST = /^[a-f0-9]{64}$/;

export function loadRouteRecords(dir = new URL('./routes/', import.meta.url)) {
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
    .map(f => JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8')));
}

/** Work ids and attempt ids as the bridge exposes them: assignments.request_id and the continuing-event attempt ref. */
export function storeFacts(db, workId) {
  const work = db.prepare('SELECT request_id, target_worker FROM assignments WHERE request_id=?').get(workId);
  if (!work) return null;
  const attempts = db.prepare('SELECT DISTINCT claim_id, epoch FROM continuing_events WHERE request_id=?').all(workId)
    .map(r => attemptRef(workId, r.epoch, r.claim_id)).filter(Boolean);
  return {targetWorker: work.target_worker, attempts: new Set(attempts)};
}

function workerNameFor(records, routeId) {
  return records.find(r => r.route?.route_id === routeId)?.route.worker_name ?? null;
}

/** Problems that make one receipt unusable as evidence. Store checks run only when a store is supplied. */
export function receiptProblems(record, receipt, {db = null, records = []} = {}) {
  const out = [], tag = `${record.route.route_id}/${receipt.receipt_id}`;
  if (!SCENARIOS.includes(receipt.scenario)) out.push(`${tag}: unknown scenario ${receipt.scenario}`);
  if (receipt.scenario !== 'submit' && receipt.attempt_id == null) out.push(`${tag}: ${receipt.scenario} needs an attempt id`);
  const stamp = receipt.store_binding;
  if (!stamp) out.push(`${tag}: no store binding`);
  if (receipt.outcome_kind === 'live' && stamp && stamp.method !== LIVE_STORE_METHOD)
    out.push(`${tag}: live evidence must be bound to the bridge database, not ${stamp.method}`);
  if (db) {
    const facts = storeFacts(db, receipt.work_id);
    if (!facts) out.push(`${tag}: work id ${receipt.work_id} is not in the bridge database`);
    else {
      if (receipt.attempt_id != null && !facts.attempts.has(receipt.attempt_id))
        out.push(`${tag}: attempt id ${receipt.attempt_id} does not belong to work ${receipt.work_id}`);
      if (receipt.outcome_kind === 'live') {
        const expected = record.route.role === 'worker' ? record.route.worker_name
          : workerNameFor(records, receipt.paired_route);
        if (!expected || facts.targetWorker !== expected)
          out.push(`${tag}: work ${receipt.work_id} targets worker "${facts.targetWorker}", not "${expected}"`);
      }
    }
  }
  return out;
}

/**
 * Decide whether a route may be called qualified. Returns {qualified, reasons}. Every reason is a missing or
 * mismatched piece of evidence; a route with any reason stays unqualified.
 */
export function qualificationDecision(record, opts = {}) {
  const route = record.route, reasons = [];
  const receipts = record.receipts ?? [];
  for (const r of receipts) reasons.push(...receiptProblems(record, r, opts));
  const live = receipts.filter(r => r.outcome_kind === 'live' && r.outcome === 'passed' && !/^fixture/i.test(r.issuer));
  // A failed, blocked or inconclusive live receipt is not outweighed by a passing one for another pairing.
  for (const r of receipts) if (r.outcome_kind === 'live' && r.outcome !== 'passed') reasons.push(`${route.route_id}/${r.receipt_id}: live outcome ${r.outcome}`);
  const required = route.required_scenarios;
  if (!DIGEST.test(route.serving_release_id ?? '')) reasons.push('no exact serving release id');
  for (const scenario of required) {
    if (scenario === 'activation') continue;
    if (!live.some(r => r.scenario === scenario)) reasons.push(`no live receipt for ${scenario}`);
  }
  if (route.activation_claimed) {
    if (!required.includes('activation')) reasons.push('activation is claimed but not a required scenario');
    const submits = new Set(live.filter(r => r.scenario === 'submit').map(r => r.work_id));
    const activated = live.filter(r => r.scenario === 'activation' && r.wake_enabled === true && r.activated_run);
    if (!activated.length) reasons.push('activation is claimed with no live activated-run receipt (polling or fixture evidence gives no activation credit)');
    for (const r of activated) {
      const a = r.activated_run;
      if (a.work_id !== r.work_id || !submits.has(a.work_id)) reasons.push(`${route.route_id}/${r.receipt_id}: activated run is not bound to the original submitted work`);
      if (a.target !== route.activation_target) reasons.push(`${route.route_id}/${r.receipt_id}: activated target "${a.target}" differs from "${route.activation_target}"`);
      if (a.attempt_id !== r.attempt_id) reasons.push(`${route.route_id}/${r.receipt_id}: activated run attempt differs from the receipt attempt`);
    }
  } else if (record.activation !== 'unknown' && record.activation !== 'manual') {
    reasons.push('record names an activation mechanism but does not claim activation');
  }
  for (const partner of route.pairing)
    if (!live.some(r => r.paired_route === partner)) reasons.push(`no live receipt paired with ${partner}`);
  return {qualified: reasons.length === 0, reasons};
}

/** The stored state must equal the decision: no record may claim more (or less) than its receipts earn. */
export function stateProblems(record, opts = {}) {
  const {qualified, reasons} = qualificationDecision(record, opts);
  const claimed = record.qualification.state === 'passed_for_declared_scope';
  if (claimed && !qualified) return [`${record.route.route_id} is marked qualified without its receipts: ${reasons.join('; ')}`];
  if (!claimed && qualified) return [`${record.route.route_id} has complete receipts but is not marked qualified`];
  return [];
}

export const sha256 = value => createHash('sha256').update(value).digest('hex');

// ---- release notes -------------------------------------------------------------------------------------------
const ROUTE_NAMES = {
  'chatgpt-dots': /\bDots?\b/,
  'muse-hosted': /\bMuse\b/i,
  'claude-code-terminal': /\bClaude Code\b/i,
  'codex-lane': /\bCodex\b/i,
};
const CLAIM = /\b(supported|qualified)\b/gi;
const NEGATED = /(\bnot|\bnever|\bno longer|\bnot yet|\bun)\s*$/i;

/** Lines of release notes that call a route supported or qualified while its record lacks the receipts. */
export function routeClaimViolations(markdown, records, opts = {}) {
  const earned = new Set(records.filter(r => stateProblems(r, opts).length === 0 &&
    r.qualification.state === 'passed_for_declared_scope').map(r => r.route.route_id));
  const out = [];
  markdown.split(/\r?\n/).forEach((line, i) => {
    for (const m of line.matchAll(CLAIM)) {
      if (NEGATED.test(line.slice(0, m.index))) continue;
      for (const [id, name] of Object.entries(ROUTE_NAMES))
        if (name.test(line) && !earned.has(id))
          out.push({line: i + 1, route: id, text: line.trim().slice(0, 160)});
    }
  });
  return out;
}

/** The section of CHANGELOG.md for one version, or null. */
export function changelogSection(markdown, version) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex(l => l.trim() === `## ${version}`);
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

export const repoRoot = path.resolve(new URL('..', import.meta.url).pathname);
