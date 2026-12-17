#!/usr/bin/env node
// The coordinated route wave (target-architecture-v3:200): two requesters paired with two workers on ordinary scoped
// work. Each pairing runs the packet: submit, end turn, recover, a real clarification, restart and recovery.
//
//   --plan                      print the packet for every pairing; run nothing
//   --dry-run [--evidence F...] run the two existing fixtures (or read their evidence files), write fixture receipts
//                               and show that no route earns qualification from them
//   --ingest OBS.json --db DB   turn the observations of a sanctioned live wave into receipts, each bound to work and
//                               attempt ids read from the bridge database (read-only)
//   --probes [--route ID...]    run the source probes each route record cites for its capabilities (the four routes that
//                               name capabilities: t3-child-worker-a, t3-child-worker-b, mcp-stdio, cli). A probe is a hermetic
//                               test script; passing it is source evidence, never a live receipt
//   --live                      refused: the live wave runs once, after result-return wiring lands
//
// Records go to --out (default: a new directory under ~/.tmp). Committed records are never rewritten unless the
// caller names qualification/routes as --out.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {
  PACKET, SCENARIO_T_IDS, LIVE_STORE_METHOD, RESERVED_ROUTES, DIGEST, loadRouteRecords, receiptProblems, qualificationDecision, latestWaveReceipts, repoRoot,
} from '../../qualification/route-records.mjs';

const FIXTURES = ['scripts/t3-wake-fence-e2e.mjs', 'scripts/durability-e2e.mjs'];
const STEPS = {
  submit: 'requester submits ordinary scoped work to the paired worker',
  end_turn: 'requester ends its turn with the work outstanding',
  recover: 'a later requester turn recovers the pending question or result',
  clarification: 'the worker asks a real question and the requester answers it',
  restart_recovery: 'the bridge restarts mid-flight; work, question and result are intact afterwards',
};
const today = () => new Date().toISOString().slice(0, 10);

/** Every unreserved requester paired with the workers its record pins (a T3 child has one; the others have both). */
export function pairings(records) {
  return records.filter(r => r.route.role === 'requester' && !RESERVED_ROUTES[r.route.route_id])
    .flatMap(r => r.route.pairing.map(worker => ({requester: r.route.route_id, worker})));
}

export function wavePlan(records) {
  const via = id => records.find(r => r.route.route_id === id)?.route.input_stop_recovery.input;
  return pairings(records).map(({requester, worker}) => ({requester, worker, via: via(requester), steps: PACKET.map(s => ({scenario: s, do: STEPS[s]}))}));
}

const PROBE = /^scripts\/[\w.-]+\.mjs$/;
/** Probe scripts per route: the scripts a record cites as evidence for the capabilities it declares. */
export function probesFor(records, only = []) {
  return records.filter(r => r.capabilities.some(c => c.declared === 'yes') && (!only.length || only.includes(r.route.route_id)))
    .map(r => ({route: r.route.route_id, scripts: [...new Set(r.capabilities.flatMap(c => c.evidence_refs ?? []).filter(x => PROBE.test(x)))]}));
}

/** Run each distinct probe once. Returns {script, status, routes}. Unit suffix keeps parallel runs from colliding. */
export function runProbes(plan, {timeout = 600_000, run = spawnSync} = {}) {
  const routesOf = new Map();
  for (const p of plan) for (const script of p.scripts) routesOf.set(script, [...(routesOf.get(script) ?? []), p.route]);
  const env = {...process.env, DALAN_HOST_CHECK_UNIT_SUFFIX: process.env.DALAN_HOST_CHECK_UNIT_SUFFIX ?? `route-probe-${process.pid}`};
  delete env.NODE_TEST_CONTEXT;
  return [...routesOf].map(([script, routes]) => {
    const result = run(process.execPath, [script], {cwd: repoRoot, encoding: 'utf8', timeout, env, maxBuffer: 32 * 1024 * 1024});
    return {script, routes, status: result.status, tail: result.status === 0 ? '' : `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-1500)};
  });
}

const emptyOutcome = 'not_run';
function kindOutcome(receipts, kind) {
  const of = receipts.filter(r => r.outcome_kind === kind);
  if (!of.length) return emptyOutcome;
  if (of.some(r => r.outcome === 'failed')) return 'failed';
  if (of.some(r => r.outcome === 'blocked')) return 'blocked';
  if (of.every(r => r.outcome === 'passed')) return 'passed';
  return 'inconclusive'; // an inconclusive or unknown outcome never reads as passed
}

/** Recompute the derived fields of a record from its receipts. A record never claims more than its receipts earn. */
export function settle(record, opts = {}) {
  const next = structuredClone(record), receipts = next.receipts;
  // Qualification is decided per wave: an earlier wave's failure stays in the receipts but does not stand for the route.
  // The live outcome is `passed` when a wave qualifies; otherwise it is the outcome of the latest live wave.
  const {qualified} = qualificationDecision(next, opts);
  next.route.outcomes = {source: kindOutcome(receipts, 'source'), fixture: kindOutcome(receipts, 'fixture'),
    live: qualified ? 'passed' : kindOutcome(latestWaveReceipts(receipts), 'live')};
  const live = next.route.outcomes.live;
  next.qualification.state = qualified ? 'passed_for_declared_scope' : live === 'failed' ? 'failed'
    : live === 'blocked' ? 'blocked' : live === 'inconclusive' ? 'inconclusive' : live === 'passed' ? 'partial' : 'not_run';
  next.qualification.evidence_level = live !== emptyOutcome ? 'live_host'
    : next.route.outcomes.fixture !== emptyOutcome ? 'actual_store_integration' : 'documentation';
  next.qualification.run_refs = [...new Set(receipts.map(r => r.evidence_ref))];
  return next;
}

function withDb(file, fn) {
  const db = new DatabaseSync(file, {readOnly: true});
  try { return fn(db); } finally { db.close(); }
}

/** Fixture receipts: real work and attempt ids from a fixture's own store, labelled fixture. They never qualify. */
export function fixtureReceipts(records, evidences, date = today()) {
  const out = new Map(records.map(r => [r.route.route_id, []]));
  const evidenceFor = scenario => evidences.find(e => e.scenarios[scenario]);
  for (const {requester, worker} of pairings(records)) {
    for (const scenario of PACKET) {
      const e = evidenceFor(scenario);
      if (!e) throw new Error(`no fixture covers ${scenario}`);
      const {work_id, attempt_id} = e.scenarios[scenario];
      for (const [self, partner] of [[requester, worker], [worker, requester]]) {
        const record = records.find(r => r.route.route_id === self);
        const receipt = {
          receipt_id: `${requester}+${worker}/${scenario}/fixture`, wave_id: 'fixture-dry-run', serving_release_id: null, scenario, outcome_kind: 'fixture', outcome: 'passed',
          issuer: `fixture:${e.fixture}`, issued_on: date, evidence_ref: `${e.fixture}#${scenario}`, work_id, attempt_id,
          paired_route: partner, wake_enabled: false, activated_run: null,
          // A fixture names its scenario but no red run: it never qualifies, so it owes no red mutation.
          scenario_id: SCENARIO_T_IDS[scenario], red_mutation: null, adapter_case: null,
          store_binding: {method: 'fixture_db_copy', verified_on: date},
        };
        const problems = withDb(e.db_copy, db => receiptProblems(record, receipt, {db, records}));
        if (problems.length) throw new Error(`fixture receipt refused: ${problems.join('; ')}`);
        out.get(self).push(receipt);
      }
    }
  }
  return out;
}

const OUTCOMES = ['passed', 'failed', 'blocked', 'inconclusive'];
const REQUIRED_RUN = ['requester', 'worker', 'scenario', 'work_id', 'outcome', 'evidence_ref'];
/** The serving release is a 64-hex digest, never a label: a record with anything else can never qualify. */
function releaseProblems(records, observation) {
  const label = 'the worker release id the serving bridge reports for that worker (src/worker-release-instructions.mjs, `worker_release`)';
  if (!DIGEST.test(observation.serving_release_id)) throw new Error(`serving_release_id must be a 64-hex digest (${label}), not ${JSON.stringify(observation.serving_release_id)}`);
  for (const [route, id] of Object.entries(observation.serving_release_ids ?? {})) {
    if (!records.some(r => r.route.route_id === route)) throw new Error(`serving_release_ids names unknown route ${route}`);
    if (!DIGEST.test(id)) throw new Error(`serving_release_ids.${route} must be a 64-hex digest (${label}), not ${JSON.stringify(id)}`);
  }
}

/** Live receipts from the observations of the sanctioned wave, each re-read from the bridge database. */
export function liveReceipts(records, observation, db) {
  for (const key of ['wave_id', 'issuer', 'observed_on', 'serving_release_id', 'runs'])
    if (observation[key] == null) throw new Error(`observation file lacks ${key}`);
  if (/^fixture/i.test(observation.issuer)) throw new Error('a fixture issuer cannot issue live receipts');
  releaseProblems(records, observation);
  const planned = new Set(pairings(records).map(p => `${p.requester}+${p.worker}`));
  const scenarioByWork = new Map();
  const out = new Map(records.map(r => [r.route.route_id, []]));
  for (const [i, run] of observation.runs.entries()) {
    if (!OUTCOMES.includes(run.outcome)) throw new Error(`run ${i}: outcome must be one of ${OUTCOMES.join(', ')}, not ${run.outcome}`);
    for (const key of run.outcome === 'passed' ? [...REQUIRED_RUN, 'red_mutation'] : REQUIRED_RUN) if (run[key] == null) throw new Error(`run ${i} lacks ${key}`);
    if (!PACKET.includes(run.scenario) && run.scenario !== 'activation') throw new Error(`run ${i}: unknown scenario ${run.scenario}`);
    for (const route of [run.requester, run.worker]) if (!records.some(r => r.route.route_id === route)) throw new Error(`run ${i}: unknown route ${route}`);
    if (!planned.has(`${run.requester}+${run.worker}`))
      throw new Error(`run ${i}: not a planned pairing: ${run.requester} + ${run.worker} (route-wave.mjs --plan lists the pairings: a requester route, then the worker it is paired with)`);
    // One job cannot back two packet scenarios. The activation run is the submitted work woken again, so it shares the submit job.
    if (run.scenario !== 'activation') {
      const seen = scenarioByWork.get(run.work_id);
      if (seen && seen.scenario !== run.scenario)
        throw new Error(`run ${i}: work ${run.work_id} is cited for more than one scenario (${seen.scenario} in run ${seen.run}, ${run.scenario} in run ${i}); each scenario needs its own job`);
      if (!seen) scenarioByWork.set(run.work_id, {scenario: run.scenario, run: i});
    }
    const sides = [[run.requester, run.worker], [run.worker, run.requester]].map(([self, partner]) => {
      const record = records.find(r => r.route.route_id === self);
      if (!record) throw new Error(`run ${i}: unknown route ${self}`);
      return {self, partner, record};
    });
    // A run for an adapter case belongs to the routes whose adapter declares that case.
    const takers = run.adapter_case == null ? sides : sides.filter(s => (s.record.route.adapter_cases ?? []).some(c => c.capability === run.adapter_case));
    if (!takers.length) throw new Error(`run ${i}: adapter case ${run.adapter_case} is listed by neither route`);
    const red = run.red_mutation;
    const redMutation = red == null ? null : {...red, scenario_id: red.scenario_id ?? SCENARIO_T_IDS[run.scenario]};
    for (const {self, partner, record} of takers) {
      const receipt = {
        receipt_id: `${observation.wave_id}/${run.requester}+${run.worker}/${run.scenario}${run.adapter_case == null ? '' : `/${run.adapter_case}`}`,
        wave_id: observation.wave_id, serving_release_id: observation.serving_release_ids?.[self] ?? observation.serving_release_id, scenario: run.scenario,
        outcome_kind: 'live', outcome: run.outcome, issuer: observation.issuer, issued_on: observation.observed_on,
        evidence_ref: run.evidence_ref, work_id: run.work_id, attempt_id: run.attempt_id ?? null, paired_route: partner,
        wake_enabled: run.wake_enabled === true, activated_run: run.activated_run ?? null,
        scenario_id: run.scenario_id ?? SCENARIO_T_IDS[run.scenario], red_mutation: redMutation, adapter_case: run.adapter_case ?? null,
        store_binding: {method: LIVE_STORE_METHOD, verified_on: today()},
      };
      const problems = receiptProblems(record, receipt, {db, records});
      if (problems.length) throw new Error(`live receipt refused: ${problems.join('; ')}`);
      out.get(self).push(receipt);
    }
  }
  return out;
}

export function applyMeta(record, observation) {
  const meta = observation.routes?.[record.route.route_id];
  const next = structuredClone(record);
  next.route.serving_release_id = observation.serving_release_ids?.[record.route.route_id] ?? observation.serving_release_id;
  next.observed_on = observation.observed_on;
  if (observation.dalan_commit) next.pins.dalan_commit = observation.dalan_commit;
  if (meta) {
    for (const key of ['requester_ref', 'worker_host_ref', 'catalog_fingerprint'])
      if (meta[key] !== undefined) next.pins[key] = meta[key];
    for (const key of ['client_version', 'client_source_pin', 'mcp_revision', 'feature_flags', 'auth_mode', 'adapter_version'])
      if (meta[key] !== undefined) next.route[key] = meta[key];
    // Observation metadata without activation cannot waive a declared push requirement.
    if (meta.activation && (meta.activation.claimed === true || !next.route.activation_claimed)) {
      next.route.activation_claimed = meta.activation.claimed === true;
      next.route.activation_mechanism = meta.activation.mechanism ?? null;
      next.route.activation_target = meta.activation.target ?? null;
      next.activation = meta.activation.claimed ? meta.activation.kind : (next.activation === 'poll' ? 'poll' : 'unknown');
      if (meta.activation.claimed && !next.route.required_scenarios.includes('activation')) next.route.required_scenarios.push('activation');
    }
  }
  return next;
}

export function mergeReceipts(record, receipts) {
  // Receipts are append-only: a later wave cannot replace a failed receipt by reusing its id.
  const next = structuredClone(record);
  const seen = new Map();
  for (const r of receipts) {
    if (seen.has(r.receipt_id) && JSON.stringify(seen.get(r.receipt_id)) !== JSON.stringify(r)) throw new Error(`receipt ${r.receipt_id} appears twice with different content`);
    seen.set(r.receipt_id, r);
    const old = next.receipts.find(x => x.receipt_id === r.receipt_id);
    if (old && JSON.stringify(old) !== JSON.stringify(r)) throw new Error(`receipt ${r.receipt_id} already exists with different content`);
  }
  next.receipts = [...next.receipts, ...receipts.filter(r => !next.receipts.some(x => x.receipt_id === r.receipt_id))];
  return next;
}

function write(dir, records) {
  fs.mkdirSync(dir, {recursive: true});
  for (const r of records) fs.writeFileSync(path.join(dir, `${r.route.route_id}.json`), JSON.stringify(r, null, 2) + '\n');
}

function runFixtures(dir) {
  fs.mkdirSync(dir, {recursive: true});
  return FIXTURES.map((fixture, i) => {
    const out = path.join(dir, `evidence-${i}.json`);
    const env = {...process.env, DALAN_FIXTURE_EVIDENCE_OUT: out};
    delete env.NODE_TEST_CONTEXT; // a fixture is a plain script even when a test runner started this one
    const run = spawnSync(process.execPath, [fixture], {cwd: repoRoot, encoding: 'utf8', timeout: 480_000, env});
    if (run.status !== 0) throw new Error(`${fixture} failed:\n${run.stdout.slice(-2000)}\n${run.stderr.slice(-2000)}`);
    return JSON.parse(fs.readFileSync(out, 'utf8'));
  });
}

export function dryRun({records = loadRouteRecords(), evidences, outDir}) {
  // A route a live wave already qualified keeps its record as committed: fixture receipts never merge with live ones.
  const live = new Set(records.filter(r => qualificationDecision(r).qualified).map(r => r.route.route_id));
  const receipts = fixtureReceipts(records, evidences);
  const settled = records.map(r => live.has(r.route.route_id) ? r : settle(mergeReceipts(r, receipts.get(r.route.route_id))));
  const decisions = settled.map(r => ({route: r.route.route_id, ...qualificationDecision(r)}));
  const credited = decisions.filter(d => d.qualified && !live.has(d.route));
  assert.equal(credited.length, 0, `fixture evidence qualified ${credited.map(d => d.route)}`);
  if (outDir) write(outDir, settled);
  return {records: settled, decisions};
}

export function ingest({records = loadRouteRecords(), observation, dbFile, outDir, adapters}) {
  return withDb(dbFile, db => {
    const receipts = liveReceipts(records, observation, db);
    const settled = records.map(r => settle(mergeReceipts(applyMeta(r, observation), receipts.get(r.route.route_id)), {db, records, adapters}));
    if (outDir) write(outDir, settled);
    return {records: settled, decisions: settled.map(r => ({route: r.route.route_id, ...qualificationDecision(r, {db, records, adapters})}))};
  });
}

function arg(name) { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1]; }
function list(name) {
  const i = process.argv.indexOf(name);
  if (i < 0) return [];
  const rest = process.argv.slice(i + 1), end = rest.findIndex(a => a.startsWith('--'));
  return end < 0 ? rest : rest.slice(0, end);
}
function outDirFor(label) {
  const given = arg('--out');
  if (given) return path.resolve(given);
  fs.mkdirSync(path.join(os.homedir(), '.tmp'), {recursive: true});
  return fs.mkdtempSync(path.join(os.homedir(), '.tmp', `route-wave-${label}-`));
}
function show({decisions}, outDir) {
  for (const d of decisions) console.log(`${d.qualified ? 'QUALIFIED  ' : 'unqualified'} ${d.route}${d.qualified ? '' : `: ${d.reasons.length} reason(s), first: ${d.reasons[0]}`}`);
  console.log(`records written to ${outDir}`);
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) {
  if (process.argv.includes('--live')) {
    console.error('refused: the live wave runs once, after the result-return wiring lands. Use --plan to read the packet, then --ingest to record its observations.');
    process.exit(3);
  }
  if (process.argv.includes('--plan')) {
    for (const p of wavePlan(loadRouteRecords())) {
      console.log(`${p.requester} + ${p.worker}${p.via ? `  (via ${p.via})` : ''}`);
      for (const s of p.steps) console.log(`  ${s.scenario}: ${s.do}`);
    }
  } else if (process.argv.includes('--probes')) {
    const results = runProbes(probesFor(loadRouteRecords(), list('--route')));
    for (const r of results) console.log(`${r.status === 0 ? 'PASS' : 'FAIL'} ${r.script} (${r.routes.join(', ')})${r.status === 0 ? '' : `\n${r.tail}`}`);
    console.log('probes are source evidence: they qualify no route. The live wave is still owed.');
    process.exit(results.every(r => r.status === 0) ? 0 : 1);
  } else if (process.argv.includes('--dry-run')) {
    const outDir = outDirFor('dry');
    const given = list('--evidence');
    const evidences = given.length ? given.map(f => JSON.parse(fs.readFileSync(f, 'utf8'))) : runFixtures(path.join(outDir, 'evidence'));
    show(dryRun({evidences, outDir}), outDir);
    console.log('dry run: fixture evidence recorded; no route qualified by it. Routes without a live wave still owe one.');
  } else if (arg('--ingest')) {
    const dbFile = arg('--db');
    if (!dbFile) { console.error('--ingest needs --db BRIDGE_DB (read only)'); process.exit(2); }
    const outDir = outDirFor('live');
    show(ingest({observation: JSON.parse(fs.readFileSync(arg('--ingest'), 'utf8')), dbFile, outDir}), outDir);
  } else {
    console.error('usage: route-wave.mjs --plan | --probes [--route ID...] | --dry-run [--evidence FILE...] [--out DIR] | --ingest OBS.json --db DB [--out DIR]');
    process.exit(2);
  }
}
