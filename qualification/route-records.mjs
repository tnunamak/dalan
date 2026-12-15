// Route qualification records (target-architecture-v3, "Route records and live proof").
// A route starts unqualified. It is qualified only by named live receipts for every applicable scenario, each bound
// to work and attempt ids that exist in the bridge store. Fixture and source evidence is recorded, never credited.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {attemptRef} from '../src/continuing-events.mjs';
import {parseLineRef} from './citations.mjs';

// The host caller packages under integrations/harnesses (claude and codex map to claude-code-terminal and codex-lane).
// Each has a record that shows it unqualified and why (v3:337, v3:430). Like a reserved route, none is required of its
// partners, so the wave plans no pairing for it until the owner has a real run to record. No host is ever qualified here.
export const HOST_CALLER_ROUTES = {
  gemini: 'missing actor: no signed-in Gemini CLI actor exists (a paid API key only)',
  goose: 'missing receipt: no Goose caller run is recorded',
  amp: 'missing receipt: no Amp caller run is recorded',
  kiro: 'missing receipt: no Kiro caller run is recorded',
  factory: 'missing receipt: no Factory caller run is recorded',
  cursor: 'missing receipt: no Cursor caller run is recorded',
  copilot: 'missing receipt: no Copilot CLI caller run is recorded',
  opencode: 'observed, not qualified: the 2026-12-14 OpenCode v2.5.0 caller run passed load, offer and recover, and no qualification receipt exists',
  pi: 'observed, not qualified: the 2026-12-14 Pi 1.10.0 caller run passed load, offer and recover, and no qualification receipt exists',
};
export const ROUTE_IDS = ['chatgpt-dots', 'muse-hosted', 'claude-code-terminal', 'codex-lane',
  't3-child-worker-a', 't3-child-worker-b', 'mcp-stdio', 'cli', ...Object.keys(HOST_CALLER_ROUTES)];
export const WORKER_ROUTES = ['chatgpt-dots', 'muse-hosted'];
export const WORKER_NAMES = {'chatgpt-dots': 'dot', 'muse-hosted': 'muse'};
export const REQUESTER_ROUTES = ['claude-code-terminal', 'codex-lane', 't3-child-worker-a', 't3-child-worker-b', 'mcp-stdio', 'cli',
  ...Object.keys(HOST_CALLER_ROUTES)];
// A route that may not be run is not required of its partners: each caller pairing qualifies its own route
// (v3 Amendment 10). The reserved route itself stays unqualified, with this reason, until the owner allows a run.
export const RESERVED_ROUTES = {
  'codex-lane': 'no Codex caller run is allowed while Codex is reserved for other work (v3 Amendment 10); the Codex caller proof (v3:337) stays open until the owner allows one small Codex run',
  ...HOST_CALLER_ROUTES,
};
// The workers each requester route is paired with, pinned here so a record cannot shrink its own scope. A T3 child is
// the ACP facade bound to one worker (DOT_ACP_WORKER), so it pairs with that worker only.
export const REQUESTER_PAIRINGS = {
  'claude-code-terminal': WORKER_ROUTES, 'codex-lane': WORKER_ROUTES, 'mcp-stdio': WORKER_ROUTES, 'cli': WORKER_ROUTES,
  't3-child-worker-a': ['chatgpt-dots'], 't3-child-worker-b': ['muse-hosted'],
  ...Object.fromEntries(Object.keys(HOST_CALLER_ROUTES).map(host => [host, WORKER_ROUTES])),
};
/** The routes a route is paired with: a requester's pinned workers, or every unreserved requester that names the worker. */
export const partnersOf = (routeId, role) => role === 'worker'
  ? REQUESTER_ROUTES.filter(r => !RESERVED_ROUTES[r] && REQUESTER_PAIRINGS[r].includes(routeId)) : (REQUESTER_PAIRINGS[routeId] ?? []);
// What a requester route delivers in code today (v2:79 "advertise only the delivered ones"). A record may declare a
// subset, never a name outside its row. The routes of the first wave claim none: they qualify by receipts alone.
const ACP = ['submit_work', 'hold_turn_until_result', 'progress_relay', 'question_answer', 'cancel_work', 'resume_after_restart'];
const OWNER_API = ['submit_work', 'wait_for_result', 'read_result', 'question_answer', 'cancel_work', 'recover_unread', 'accept_result'];
// The adapter record each route is judged against (qualification/<id>.json). Pinned here so a record cannot rename its
// adapter to escape that adapter's cases. An adapter with no record file declares no case.
export const ROUTE_ADAPTER_IDS = {
  'chatgpt-dots': 'mcp', 'muse-hosted': 'mcp', 'claude-code-terminal': 'mcp', 'codex-lane': 'mcp', 'mcp-stdio': 'mcp',
  'cli': 'cli', 't3-child-worker-a': 't3-acp-facade', 't3-child-worker-b': 't3-acp-facade',
  ...Object.fromEntries(Object.keys(HOST_CALLER_ROUTES).map(host => [host, 'mcp'])),
};
export const ROUTE_CAPABILITIES = {
  't3-child-worker-a': ACP, 't3-child-worker-b': ACP, 'cli': OWNER_API, 'mcp-stdio': [...OWNER_API, 'native_tasks_delegate'],
};
// The packet scenarios whose live receipts can show a capability observed. A capability absent here (cancel, progress,
// waiting, accept, native tasks) has no packet scenario, so it can only stay not_tested until the packet covers it.
export const CAPABILITY_SCENARIOS = {
  submit_work: ['submit'], hold_turn_until_result: ['end_turn'], read_result: ['recover'], recover_unread: ['recover'],
  question_answer: ['clarification'], resume_after_restart: ['restart_recovery'],
};
// The v3 coordinated-wave packet, in the order the wave runs it.
export const PACKET = ['submit', 'end_turn', 'recover', 'clarification', 'restart_recovery'];
export const SCENARIOS = [...PACKET, 'activation'];
// The v3 scenario table (T1-T17) is silent on which T-ID each wave scenario exercises, so this map is the smallest
// default that names one. Each receipt carries its scenario's T-ID; a receipt with any other T-ID is refused.
export const SCENARIO_T_IDS = {submit: 'T1', end_turn: 'T5', recover: 'T9', clarification: 'T7', restart_recovery: 'T9', activation: 'T14'};
const T_ID = /^T([1-9]|1[0-7])$/;
export const LIVE_STORE_METHOD = 'bridge_db_readonly';
export const DIGEST = /^[a-f0-9]{64}$/;

export function loadRouteRecords(dir = new URL('./routes/', import.meta.url)) {
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
    .map(f => JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8')));
}

/** An adapter record, read from qualification/<adapter_id>.json; null when the adapter has no record. */
export function loadAdapterRecord(adapterId) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(adapterId ?? '')) return null;
  try { return JSON.parse(fs.readFileSync(new URL(`./${adapterId}.json`, import.meta.url), 'utf8')); } catch { return null; }
}

/**
 * The adapter-specific cases an adapter record declares (v3: "Run adapter-specific observation and refusal cases
 * against every selected route"). A capability declared "yes" is an observation case; one declared "no" is a refusal
 * case; "unknown" declares nothing, so it is no case.
 */
export function adapterCases(adapterRecord) {
  const kinds = {yes: 'observation', no: 'refusal'};
  return (adapterRecord?.capabilities ?? []).filter(c => kinds[c.declared]).map(c => ({capability: c.name, kind: kinds[c.declared]}))
    .sort((a, b) => a.capability.localeCompare(b.capability));
}

/** Work ids and attempt ids as the bridge exposes them: assignments.request_id and the continuing-event attempt ref. */
export function storeFacts(db, workId) {
  const work = db.prepare('SELECT request_id, target_worker FROM assignments WHERE request_id=?').get(workId);
  if (!work) return null;
  const attempts = db.prepare('SELECT DISTINCT claim_id, epoch FROM continuing_events WHERE request_id=?').all(workId)
    .map(r => attemptRef(workId, r.epoch, r.claim_id)).filter(Boolean);
  return {targetWorker: work.target_worker, attempts: new Set(attempts)};
}

const workerNameFor = routeId => WORKER_NAMES[routeId] ?? null;

// The fields a receipt may carry (contracts/adapter-qualification.schema.json, receipts.items). There is no field that
// replaces or supersedes another receipt: a wave is judged on its own receipts (see liveWaves).
export const RECEIPT_FIELDS = ['receipt_id', 'wave_id', 'serving_release_id', 'scenario', 'outcome_kind', 'outcome', 'issuer', 'issued_on', 'evidence_ref',
  'work_id', 'attempt_id', 'paired_route', 'wake_enabled', 'activated_run', 'store_binding', 'scenario_id', 'red_mutation', 'adapter_case'];

/** Problems that make one receipt unusable as evidence. Store checks run only when a store is supplied. */
export function receiptProblems(record, receipt, {db = null, records = []} = {}) {
  const out = [], tag = `${record.route.route_id}/${receipt.receipt_id}`;
  for (const key of Object.keys(receipt)) if (!RECEIPT_FIELDS.includes(key)) out.push(`${tag}: unknown field ${key}`);
  if (typeof receipt.wave_id !== 'string' || !receipt.wave_id.trim()) out.push(`${tag}: needs a wave id`);
  if (receipt.outcome_kind === 'live' ? !DIGEST.test(receipt.serving_release_id ?? '') : !(receipt.serving_release_id === null || DIGEST.test(receipt.serving_release_id ?? '')))
    out.push(`${tag}: ${receipt.outcome_kind} receipt needs ${receipt.outcome_kind === 'live' ? 'the exact serving release id' : 'a serving release id that is a digest or null'}`);
  if (!SCENARIOS.includes(receipt.scenario)) out.push(`${tag}: unknown scenario ${receipt.scenario}`);
  const tId = SCENARIO_T_IDS[receipt.scenario];
  if (!T_ID.test(receipt.scenario_id ?? '') || (tId && receipt.scenario_id !== tId))
    out.push(`${tag}: scenario_id must be ${tId ?? 'a T-ID'} for ${receipt.scenario}, not ${receipt.scenario_id ?? 'missing'}`);
  const red = receipt.red_mutation;
  // A result that did not pass has no red run to show: it records a gap, and it still blocks qualification.
  if (red != null || (receipt.outcome_kind === 'live' && receipt.outcome === 'passed')) {
    if (!red || typeof red.description !== 'string' || !red.description.trim() || typeof red.evidence_ref !== 'string' || !red.evidence_ref.trim())
      out.push(`${tag}: ${receipt.outcome_kind} receipt needs a red mutation with a description and the evidence_ref of its red run`);
    else if (red.evidence_ref === receipt.evidence_ref)
      out.push(`${tag}: the red run must be recorded apart from the passing run (same evidence_ref)`);
    if (red != null && (!T_ID.test(red.scenario_id ?? '') || red.scenario_id !== receipt.scenario_id))
      out.push(`${tag}: red mutation scenario_id must match receipt scenario_id ${receipt.scenario_id ?? 'missing'}`);
  }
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
      if (receipt.outcome_kind === 'live' && receipt.outcome === 'passed' && receipt.scenario === 'clarification' &&
          !db.prepare('SELECT 1 FROM job_questions WHERE request_id=? AND answer IS NOT NULL').get(receipt.work_id))
        out.push(`${tag}: work ${receipt.work_id} has no answered question in the bridge database`);
      if (receipt.outcome_kind === 'live') {
        const expected = record.route.role === 'worker' ? workerNameFor(record.route.route_id) : workerNameFor(receipt.paired_route);
        if (!expected || facts.targetWorker !== expected)
          out.push(`${tag}: work ${receipt.work_id} targets worker "${facts.targetWorker}", not "${expected}"`);
      }
    }
  }
  return out;
}

const isLive = r => r.outcome_kind === 'live';
// Passing live evidence: a fixture issuer never counts, whatever the receipt says.
const passedLive = r => isLive(r) && r.outcome === 'passed' && !/^fixture/i.test(r.issuer);
const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The live receipts grouped by wave, oldest first. A wave is the receipts that share a wave_id (one run of the packet);
 * its date is the latest issued_on among them. Waves order by date, then wave id. There is no field that replaces a
 * receipt: every receipt stays in its wave, and each wave is judged on its own.
 */
export function liveWaves(receipts) {
  const groups = new Map();
  for (const r of receipts ?? []) if (isLive(r)) {
    const id = String(r.wave_id ?? '');
    (groups.get(id) ?? groups.set(id, []).get(id)).push(r);
  }
  return [...groups].map(([id, list]) => ({id, date: list.map(r => String(r.issued_on)).sort().at(-1), receipts: list}))
    .sort((a, b) => byKey(a.date, b.date) || byKey(a.id, b.id));
}

/** The live receipts of the latest wave: what the route's `live` outcome reports when no wave qualifies. */
export const latestWaveReceipts = receipts => liveWaves(receipts).at(-1)?.receipts ?? [];

/**
 * What one wave lacks, as reasons; an empty list means the wave qualifies on its own. A failed, blocked or inconclusive
 * receipt in the wave blocks that wave. `partners` are the opposite-role routes the packet must cover; `required` the
 * scenarios; `cases` the adapter cases (none for a pairing check, which also skips the declared-case check).
 */
function waveReasons(record, wave, {partners, required, cases, checkCases, activationClaimed, opts}) {
  const route = record.route, out = [];
  for (const r of wave) out.push(...receiptProblems(record, r, opts));
  for (const r of wave) if (r.outcome !== 'passed') out.push(`${route.route_id}/${r.receipt_id}: live outcome ${r.outcome}`);
  for (const r of wave) if (r.adapter_case != null && !cases.some(c => c.capability === r.adapter_case) && checkCases)
    out.push(`${route.route_id}/${r.receipt_id}: adapter case ${r.adapter_case} is not declared by the ${record.adapter_id} adapter`);
  const releases = new Set(wave.map(r => r.serving_release_id));
  if (releases.size > 1) out.push(`receipts of one wave name more than one serving release: ${[...releases].join(', ')}`);
  const live = wave.filter(passedLive);
  // A receipt for an adapter case is its own evidence: it never stands in for a packet scenario.
  const packetLive = live.filter(r => r.adapter_case == null);
  for (const c of cases) if (!live.some(r => r.adapter_case === c.capability)) out.push(`no live receipt for adapter ${c.kind} case ${c.capability}`);
  // The packet runs for every pairing: each scenario needs a live receipt with each opposite-role route.
  for (const partner of partners) for (const scenario of required)
    if (scenario !== 'activation' && !packetLive.some(r => r.scenario === scenario && r.paired_route === partner)) out.push(`no live receipt for ${scenario} paired with ${partner}`);
  // One job cannot stand in for several scenarios: each scenario needs its own run of work. The activation run is the
  // submitted work woken again, so it shares the submit job.
  const scenariosByWork = new Map();
  for (const r of live) if (r.scenario !== 'activation') (scenariosByWork.get(r.work_id) ?? scenariosByWork.set(r.work_id, new Set()).get(r.work_id)).add(r.scenario);
  for (const [work, set] of scenariosByWork) if (set.size > 1) out.push(`work ${work} is cited for more than one scenario (${[...set].join(', ')})`);
  if (activationClaimed) {
    const submits = new Set(packetLive.filter(r => r.scenario === 'submit').map(r => r.work_id));
    const activated = packetLive.filter(r => r.scenario === 'activation' && r.wake_enabled === true && r.activated_run);
    if (!activated.length) out.push('activation is claimed with no live activated-run receipt (polling or fixture evidence gives no activation credit)');
    for (const r of activated) {
      const a = r.activated_run;
      if (a.work_id !== r.work_id || !submits.has(a.work_id)) out.push(`${route.route_id}/${r.receipt_id}: activated run is not bound to the original submitted work`);
      if (a.target !== route.activation_target) out.push(`${route.route_id}/${r.receipt_id}: activated target "${a.target}" differs from "${route.activation_target}"`);
      if (a.attempt_id !== r.attempt_id) out.push(`${route.route_id}/${r.receipt_id}: activated run attempt differs from the receipt attempt`);
    }
  }
  return out;
}

/**
 * Judge the live waves of one receipt list. A route qualifies if at least one wave qualifies on its own; when waves
 * differ, the LATEST qualifying wave decides (by date, then wave id), and the route's serving release must equal that
 * wave's. Every other wave that does not qualify is listed as `history:` and never blocks. With no qualifying wave the
 * latest wave's gaps are the blocking reasons. Returns {blocking, history}.
 */
function judgeWaves(route, receipts, judge) {
  const waves = liveWaves(receipts);
  const judged = (waves.length ? waves : [{id: '', receipts: []}]).map(w => ({...w, reasons: judge(w.receipts)}));
  const qualifying = judged.filter(w => !w.reasons.length);
  const chosen = qualifying.at(-1) ?? judged.at(-1);
  const blocking = [...chosen.reasons];
  if (!chosen.receipts.length) blocking.push('no live receipt in any wave');
  if (qualifying.length && chosen.receipts.length && route.serving_release_id !== chosen.receipts[0].serving_release_id)
    blocking.push(`route ${route.route_id} serving release ${route.serving_release_id} differs from the serving release ${chosen.receipts[0].serving_release_id} of its latest qualifying wave ${chosen.id}`);
  const history = judged.filter(w => w !== chosen).flatMap(w => w.reasons.map(x => `history: wave ${w.id}: ${x}`));
  return {blocking, history};
}

/**
 * Decide whether a route may be called qualified, per wave. Returns {qualified, reasons}. Every blocking reason is a
 * missing or mismatched piece of evidence in the deciding wave; reasons that start with `history:` come from other waves,
 * stay on record and do not block.
 */
export function qualificationDecision(record, opts = {}) {
  const route = record.route, reasons = [];
  const receipts = record.receipts ?? [];
  // Receipts that are not live (source, fixture) carry no wave: a bad one is a problem of the record.
  for (const r of receipts) if (!isLive(r)) reasons.push(...receiptProblems(record, r, opts));
  // The scope is pinned here, not read from the record: a record cannot shrink its own packet or pairing.
  if (!Array.isArray(route.required_scenarios) || !Array.isArray(route.pairing)) return {qualified: false, reasons: [...reasons, 'record lacks required_scenarios or pairing']};
  const required = [...PACKET, ...(route.activation_claimed ? ['activation'] : [])];
  if (JSON.stringify([...route.required_scenarios].sort()) !== JSON.stringify([...required].sort()))
    reasons.push(`required scenarios must be exactly ${required.join(', ')}`);
  if (route.role === 'worker' && route.worker_name !== workerNameFor(route.route_id)) reasons.push(`worker_name must be ${workerNameFor(route.route_id)}`);
  // Adapter cases are pinned the same way: the adapter record decides them, the route record only lists them.
  const adapter = (opts.adapters ?? {})[record.adapter_id] ?? loadAdapterRecord(record.adapter_id);
  const cases = adapterCases(adapter), listed = route.adapter_cases;
  const show = list => list.length ? list.map(c => `${c.capability} (${c.kind})`).join(', ') : 'none';
  if (record.adapter_id !== ROUTE_ADAPTER_IDS[route.route_id]) reasons.push(`adapter_id must be ${ROUTE_ADAPTER_IDS[route.route_id]}`);
  else if (!Array.isArray(listed)) reasons.push('record lacks adapter_cases');
  else if (JSON.stringify([...listed].sort((a, b) => String(a?.capability).localeCompare(String(b?.capability)))) !== JSON.stringify(cases))
    reasons.push(`adapter_cases must be exactly the cases the ${record.adapter_id} adapter declares: ${show(cases)}`);
  for (const r of receipts) if (!isLive(r) && r.adapter_case != null && !cases.some(c => c.capability === r.adapter_case))
    reasons.push(`${route.route_id}/${r.receipt_id}: adapter case ${r.adapter_case} is not declared by the ${record.adapter_id} adapter`);
  const partners = partnersOf(route.route_id, route.role);
  if (RESERVED_ROUTES[route.route_id]) reasons.push(`reserved: ${RESERVED_ROUTES[route.route_id]}`);
  if (!ROUTE_IDS.includes(route.route_id) || (WORKER_ROUTES.includes(route.route_id) ? 'worker' : 'requester') !== route.role)
    reasons.push(`${route.route_id} is not a selected ${route.role} route`);
  if (JSON.stringify([...route.pairing].sort()) !== JSON.stringify([...partners].sort()))
    reasons.push(route.role === 'worker' ? `pairing must be every unreserved requester route that names this worker: ${partners.join(', ')}`
      : `pairing must be exactly the pinned worker routes: ${partners.join(', ')}`);
  if (!DIGEST.test(route.serving_release_id ?? '')) reasons.push('no exact serving release id');
  if (route.activation_claimed) {
    if (record.activation === 'poll') reasons.push('a poll-only route cannot claim activation');
  } else if (!['unknown', 'manual', 'poll'].includes(record.activation)) {
    reasons.push('record names an activation mechanism but does not claim activation');
  }
  const {blocking, history} = judgeWaves(route, receipts, wave => waveReasons(record, wave, {partners, required, cases, checkCases: true, activationClaimed: route.activation_claimed, opts}));
  const blockers = [...reasons, ...blocking];
  return {qualified: blockers.length === 0, reasons: [...blockers, ...history]};
}

/**
 * A route record declares only what its route delivers, and observes it only through live receipts. Names come from the
 * route's row in ROUTE_CAPABILITIES; a declared capability cites a source line and a probe script that exist; a capability
 * is `passed` only when every paired route has a live passing receipt for a packet scenario that shows it.
 */
export function capabilityProblems(record, {root = repoRoot} = {}) {
  const id = record.route.route_id, allowed = ROUTE_CAPABILITIES[id] ?? [], out = [];
  const live = (record.receipts ?? []).filter(r => r.outcome_kind === 'live' && r.outcome === 'passed' && !/^fixture/i.test(r.issuer));
  const names = record.capabilities.map(c => c.name);
  if (new Set(names).size !== names.length) out.push(`${id}: duplicate capability names`);
  for (const c of record.capabilities) {
    const tag = `${id}/${c.name}`;
    if (!allowed.length) {
      if (c.declared !== 'unknown' || c.observed !== 'not_tested') out.push(`${tag}: this route declares no capabilities; it qualifies by receipts`);
      continue;
    }
    if (!allowed.includes(c.name)) { out.push(`${tag}: not a capability this route delivers`); continue; }
    if (c.declared !== 'yes') out.push(`${tag}: list only delivered capabilities (declared must be yes)`);
    if (!['not_tested', 'passed'].includes(c.observed)) out.push(`${tag}: observed must be not_tested or passed, not ${c.observed}`);
    const refs = c.evidence_refs ?? [];
    const lines = refs.filter(r => parseLineRef(r)), probes = refs.filter(r => /^scripts\/[\w.-]+\.mjs$/.test(r));
    if (!lines.length) out.push(`${tag}: cites no source line (path:line)`);
    if (!probes.length) out.push(`${tag}: cites no probe script`);
    for (const ref of lines) {
      const {file, from, to} = parseLineRef(ref);
      let text = null;
      try { text = fs.readFileSync(path.join(root, file), 'utf8').split('\n'); } catch { /* reported below */ }
      // The hash and the exact text are checked by citations.mjs; this only asks for a real line of source.
      if (!text || !(from >= 1 && to >= from && to <= text.length) || !text[from - 1].trim()) out.push(`${tag}: ${ref} does not point at a line of source`);
    }
    for (const probe of probes) if (!fs.existsSync(path.join(root, probe))) out.push(`${tag}: probe ${probe} does not exist`);
    if (c.observed === 'passed') {
      const scenarios = CAPABILITY_SCENARIOS[c.name] ?? [];
      if (!scenarios.length) out.push(`${tag}: no packet scenario shows this capability, so it cannot be passed`);
      for (const scenario of scenarios) for (const partner of partnersOf(id, 'requester'))
        if (!live.some(r => r.scenario === scenario && r.paired_route === partner))
          out.push(`${tag}: passed without a live ${scenario} receipt paired with ${partner}`);
    }
  }
  return out;
}

/**
 * Whether one worker route is qualified for one caller route, per wave: some wave has, for that caller, a live, passing,
 * non-fixture receipt for every packet scenario (and the activated-run receipt when the route claims activation) with no
 * failed, blocked or inconclusive live receipt for that caller in the wave, and every receipt passes the same receipt
 * checks as the whole-route decision. The latest qualifying wave decides and its serving release must equal the route's.
 * Other callers' evidence neither adds to nor subtracts from this pairing; other waves are `history:` and never block.
 * Returns {qualified, reasons}.
 */
export function pairingQualified(record, partnerRoute, opts = {}) {
  const route = record.route, reasons = [];
  if (route.role !== 'worker' || !WORKER_ROUTES.includes(route.route_id)) return {qualified: false, reasons: [`${route.route_id} is not a selected worker route`]};
  if (!REQUESTER_ROUTES.includes(partnerRoute)) return {qualified: false, reasons: [`${partnerRoute} is not a selected requester route`]};
  if (RESERVED_ROUTES[partnerRoute]) return {qualified: false, reasons: [`reserved: ${RESERVED_ROUTES[partnerRoute]}`]};
  if (!DIGEST.test(route.serving_release_id ?? '')) reasons.push('no exact serving release id');
  if (route.worker_name !== workerNameFor(route.route_id)) reasons.push(`worker_name must be ${workerNameFor(route.route_id)}`);
  if (route.activation_claimed && record.activation === 'poll') reasons.push('a poll-only route cannot claim activation');
  const receipts = (record.receipts ?? []).filter(r => r.paired_route === partnerRoute);
  for (const r of receipts) if (!isLive(r)) reasons.push(...receiptProblems(record, r, opts));
  const {blocking, history} = judgeWaves(route, receipts, wave => waveReasons(record, wave,
    {partners: [partnerRoute], required: PACKET, cases: [], checkCases: false, activationClaimed: route.activation_claimed === true, opts}));
  const blockers = [...reasons, ...blocking];
  return {qualified: blockers.length === 0, reasons: [...blockers, ...history]};
}

/** The stored state must equal the decision: no record may claim more (or less) than its receipts earn. */
export function stateProblems(record, opts = {}) {
  const out = capabilityProblems(record);
  const {qualified, reasons} = qualificationDecision(record, opts);
  const claimed = record.qualification.state === 'passed_for_declared_scope';
  if (claimed && !qualified) out.push(`${record.route.route_id} is marked qualified without its receipts: ${reasons.join('; ')}`);
  if (!claimed && qualified) out.push(`${record.route.route_id} has complete receipts but is not marked qualified`);
  return out;
}

// ---- old parity rows ------------------------------------------------------------------------------------------
// v3 ("Broad host behaviors claimed by old parity rows require a route record"). v2 section 1.1 rows 1, 3, 4, 5, 6, 7
// and 11 each claim a behavior of a named host (T3, Claude Code, Codex): the call, the wake on result and on question,
// steering, cancel, live progress and recovery. v3 does not list the rows, so this constant is the smallest default.
export const HOST_PARITY_ROWS = [1, 3, 4, 5, 6, 7, 11];

/** Rows of the v2 parity table (markdown) that claim a host behavior without a route record or an "unqualified" mark. */
export function parityRowProblems(markdown) {
  const out = [];
  const start = markdown.indexOf('### 1.1 Parity table');
  if (start < 0) return ['no "1.1 Parity table" section'];
  const section = markdown.slice(start).split(/\n#{2,3} /)[0].split('\n');
  const rows = new Map();
  for (const line of section) {
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map(c => c.trim());
    if (cells.length >= 6 && /^\d+$/.test(cells[0])) rows.set(Number(cells[0]), cells);
  }
  for (const n of HOST_PARITY_ROWS) {
    const cells = rows.get(n);
    if (!cells) { out.push(`parity row ${n} is missing from the table`); continue; }
    const [, property, , , kind, claim] = cells;
    if (!/\b(?:V2|NATIVE)\b/.test(kind)) continue; // the row claims nothing
    const cited = ROUTE_IDS.some(id => claim.includes(`\`${id}\``));
    if (!cited && !/\bunqualified\b/i.test(claim)) out.push(`parity row ${n} (${property}) claims a host behavior with no route record id and no "unqualified" mark`);
  }
  return out;
}

export const sha256 = value => createHash('sha256').update(value).digest('hex');

// ---- release notes -------------------------------------------------------------------------------------------
export const ROUTE_NAMES = {
  'chatgpt-dots': /\bChat[\s-]?GPT\b|\bDots\b|\bDot\b(?!-)|\bdots\b/i,
  'muse-hosted': /\bMuse\b/i,
  'claude-code-terminal': /\bClaude[\s-]*Code\b|\bClaude\b(?![\s-]*(?:Desktop|Opus|Sonnet|Haiku|Fable|\d))/i,
  'codex-lane': /\bCodex\b/i,
  // T3 Code runs a child task through the ACP facade bound to one hosted worker (route records t3-child-worker-a/-b).
  // A note that says T3 without naming the worker applies to both records; one that names Dots or Muse, to that one.
  't3-child-worker-a': /^(?=[\s\S]*(?:\bT3\b|\bACP\s+facade\b|\bdot-acp-agent\b))(?:(?=[\s\S]*\b(?:Chat[\s-]?GPT|Dots?)\b)|(?![\s\S]*\bMuse\b))/i,
  't3-child-worker-b': /^(?=[\s\S]*(?:\bT3\b|\bACP\s+facade\b|\bdot-acp-agent\b))(?:(?=[\s\S]*\bMuse\b)|(?![\s\S]*\b(?:Chat[\s-]?GPT|Dots?)\b))/i,
  // The command line requester and the MCP stdio server. "Gemini CLI" and the like stay with their own surface.
  'cli': /\b(?:the|our|Dalan(?:'s)?)\s+(?:Dalan\s+)?(?:CLI|command[\s-]line)\b(?!\s+(?:flags?|options?|arguments?|switch(?:es)?|parameters?|output|help|completions?))|\bdot-worker\b(?!\s+(?:protocol|flags?|options?))/i,
  'mcp-stdio': /\bMCP[\s-]+stdio\b|\bdalan\s+mcp\b/i,
};
// v3:284: other surfaces (Cursor, Devin, other Claude and Codex modes, ChatGPT surfaces, the Muse gadget) stay unqualified
// for this release unless a named route gets its own record. A host caller record shows it unqualified, so any present
// claim about one still fails.
// The list: every requester client `dalan setup` knows (src/requester-client-profile.mjs) that has no route record,
// the surfaces v3:284 names and the hosts of v3 Rv3-A (v3:416). A test keeps the setup clients in this list.
export const UNRECORDED_SURFACES = {
  'cursor': /\bCursor\b/, 'claude-desktop': /\bClaude[\s-]*Desktop\b|\bclaude\.ai\b/i, 'vscode-copilot': /\bCopilot\b|\bVS[\s-]?Code\b/i,
  'zed': /\bZed\b/, 'windsurf': /\bWindsurf\b|\bCascade\b/, 'gemini-cli': /\bGemini\b/i, 'opencode': /\bOpen[\s-]?Code\b/i,
  'devin': /\bDevin\b/i, 'muse-gadget': /\bMuse[\s-]+gadget\b/i, 'goose': /\bGoose\b/, 'kiro': /\bKiro\b/i, 'factory': /\bFactory\b/,
  'amp': /\bAmp\b/, 'pi': /\bPi\b/,
};
// "Works with", "is ready for", "is available on" and "runs on" say the same thing without the word "supported".
const CLAIM = /\b(support(?:s|ed|ing)?|qualif(?:ied|ies|y)|works?\s+(?:well\s+)?(?:with|on)|(?:is|are)\s+(?:now\s+)?(?:ready\s+for|available\s+(?:on|for))|(?:now\s+)?runs?\s+(?:on|with))\b/gi;
// A modal right before the claim word ("may be supported") hedges it; "is supported" and "are now supported" do not.
const HEDGED = /\b(?:(?:may|might|could)(?:\s+(?:also|well))?(?:\s+be)?|can\s+be)\s+(?:\w+ly\s+)?$/i;
const NEGATION = /\b(?:not|never|no|none|cannot|can't|isn't|aren't|wasn't|without|nor)\b|n't\b/i;
// Not a present claim: future, conditional or a question.
const NOT_PRESENT = /^(?:when|once|if|until|after)\b|\b(?:will|would|planned|plans? to|soon|upcoming)\b|\?/i;
export const NO_DB_HINT = "the release check has no bridge database; a qualified claim can only be released after the route's receipts are re-read from the bridge: set DALAN_BRIDGE_DB";
const CONTINUES = /^(?:and|as well|so|also|too|plus)\b/i;

// Markdown and line wrapping must not hide a claim: drop emphasis marks, join wrapped lines, split into clauses at
// sentence ends, semicolons, commas and "but". A clause that opens with "and/so/also" continues the one before it.
function clauses(markdown) {
  const text = markdown.replace(/[*_`~]/g, '').replace(/\r/g, '');
  const out = [];
  let offset = 0;
  for (const paragraph of text.split(/\n\s*\n/)) {
    const at = text.indexOf(paragraph, offset);
    const lineAt = text.slice(0, at).split('\n').length;
    offset = at + paragraph.length;
    const flat = paragraph.split('\n').map((l, i) => (i && /^\s*(?:[-+]|\d+\.)\s/.test(l) ? '\u0000' : ' ') + l.trim()).join('');
    for (const sentence of flat.split(/\u0000|(?<=[.!?])\s+/)) {
      let current = null;
      for (const part of sentence.split(/\s*[;,]\s*|\s+but\s+/i).map(x => x.trim()).filter(Boolean)) {
        if (current && CONTINUES.test(part)) current.text += ' ' + part;
        else { current = {line: lineAt, text: part}; out.push(current); }
      }
    }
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
  const qualifiedIds = new Set(records.filter(r => r.qualification.state === 'passed_for_declared_scope').map(r => r.route.route_id));
  const out = [];
  for (const {line, text} of clauses(markdown)) {
    if (NOT_PRESENT.test(text)) continue;
    for (const m of text.matchAll(CLAIM)) {
      const before = text.slice(Math.max(0, m.index - 40), m.index).replace(/not only/gi, ''), after = text.slice(m.index + m[0].length, m.index + m[0].length + 14);
      if (HEDGED.test(text.slice(0, m.index)) || NEGATION.test(before) || /^\W*(?:is|are)?\s*(?:not|never)\b/i.test(after)) continue;
      // "supported", "qualified", "works with", "runs on" and "ready for" judge the surfaces on either side of them. The active
      // "supports" judges only what follows: "The CLI now supports --json" is a feature line, "Dalan supports the CLI" is a claim.
      const scope = /^support(?:s|ing)$/i.test(m[0]) ? text.slice(m.index + m[0].length) : text;
      for (const [id, name] of Object.entries(ROUTE_NAMES))
        if (name.test(scope) && !earned.has(id)) out.push({line, route: id, text: text.slice(0, 160), ...(!opts.db && qualifiedIds.has(id) ? {hint: NO_DB_HINT} : {})});
      for (const [id, name] of Object.entries(UNRECORDED_SURFACES))
        if (name.test(scope)) out.push({line, route: `unrecorded:${id}`, text: text.slice(0, 160),
          message: `calls ${id} supported or qualified, but it has no qualified route record (v3:284: other surfaces stay unqualified)`});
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
