// Route qualification records (target-architecture-v3, "Route records and live proof").
// A route starts unqualified. It is qualified only by named live receipts for every applicable scenario, each bound
// to work and attempt ids that exist in the bridge store. Fixture and source evidence is recorded, never credited.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {attemptRef} from '../src/continuing-events.mjs';

export const ROUTE_IDS = ['chatgpt-dots', 'muse-hosted', 'claude-code-terminal', 'codex-lane'];
export const WORKER_ROUTES = ['chatgpt-dots', 'muse-hosted'];
export const REQUESTER_ROUTES = ['claude-code-terminal', 'codex-lane'];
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
  // The scope is pinned here, not read from the record: a record cannot shrink its own packet or pairing.
  const required = [...PACKET, ...(route.activation_claimed ? ['activation'] : [])];
  if (JSON.stringify([...route.required_scenarios].sort()) !== JSON.stringify([...required].sort()))
    reasons.push(`required scenarios must be exactly ${required.join(', ')}`);
  const partners = route.role === 'worker' ? REQUESTER_ROUTES : WORKER_ROUTES;
  if (!ROUTE_IDS.includes(route.route_id) || (WORKER_ROUTES.includes(route.route_id) ? 'worker' : 'requester') !== route.role)
    reasons.push(`${route.route_id} is not a selected ${route.role} route`);
  if (JSON.stringify([...route.pairing].sort()) !== JSON.stringify([...partners].sort()))
    reasons.push(`pairing must be every ${route.role === 'worker' ? 'requester' : 'worker'} route: ${partners.join(', ')}`);
  if (!DIGEST.test(route.serving_release_id ?? '')) reasons.push('no exact serving release id');
  for (const scenario of required) {
    if (scenario === 'activation') continue;
    if (!live.some(r => r.scenario === scenario)) reasons.push(`no live receipt for ${scenario}`);
  }
  if (route.activation_claimed) {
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
  for (const partner of partners)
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
  'chatgpt-dots': /\bChatGPT\b|\bDots\b|\bDot\b|\bdots\b/,
  'muse-hosted': /\bMuse\b/i,
  'claude-code-terminal': /\bClaude[\s-]*Code\b|\bClaude\b(?![\s-]*(?:Desktop|Opus|Sonnet|Haiku|Fable|\d))/i,
  'codex-lane': /\bCodex\b/i,
};
const CLAIM = /\b(support(?:s|ed|ing)?|qualif(?:ied|ies|y))\b/gi;
const NEGATION = /\b(?:not|never|no|none|cannot|can't|isn't|aren't|wasn't|without|nor)\b|n't\b/i;

// Markdown and line wrapping must not hide a claim: drop emphasis marks, join wrapped lines, then split into clauses.
function clauses(markdown) {
  const text = markdown.replace(/[*_`~]/g, '').replace(/\r/g, '');
  const out = [];
  let offset = 0;
  for (const paragraph of text.split(/\n\s*\n/)) {
    const lineAt = text.slice(0, text.indexOf(paragraph, offset)).split('\n').length;
    offset = text.indexOf(paragraph, offset) + paragraph.length;
    const flat = paragraph.split('\n').map((l, i) => (i && /^\s*(?:[-+]|\d+\.)\s/.test(l) ? '\u0000' : ' ') + l.trim()).join('');
    for (const sentence of flat.split(/\u0000|(?<=[.!?])\s+/))
      for (const clause of sentence.split(/[;]/)) if (clause.trim()) out.push({line: lineAt, text: clause.trim()});
  }
  return out;
}

/**
 * Clauses of release notes that call a route supported or qualified while its record lacks the receipts. A route is
 * earned only if its record is marked qualified AND was re-read against a bridge database (opts.db): without one the
 * receipts are the issuer's word, so every claim fails closed.
 */
export function routeClaimViolations(markdown, records, opts = {}) {
  const earned = new Set(!opts.db ? [] : records.filter(r => r.qualification.state === 'passed_for_declared_scope' &&
    stateProblems(r, {...opts, records}).length === 0).map(r => r.route.route_id));
  const out = [];
  for (const {line, text} of clauses(markdown)) {
    for (const m of text.matchAll(CLAIM)) {
      if (NEGATION.test(text.slice(Math.max(0, m.index - 40), m.index))) continue;
      for (const [id, name] of Object.entries(ROUTE_NAMES))
        if (name.test(text) && !earned.has(id)) out.push({line, route: id, text: text.slice(0, 160)});
    }
  }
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
