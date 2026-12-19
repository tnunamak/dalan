#!/usr/bin/env node
// Route qualification: receipts bind to work and attempt ids in the bridge store, fixture and polling-only evidence
// earns nothing, the wave script writes valid records from the real fixtures, and release notes cannot claim a route
// without its receipts.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {Store, loadRedeliveryLimits} from '../src/store.mjs';
import {parseWorkers} from '../src/workers.mjs';
import {
  ROUTE_IDS, PACKET, SCENARIO_T_IDS, HOST_PARITY_ROWS, ROUTE_CAPABILITIES, REQUESTER_PAIRINGS, loadRouteRecords, capabilityProblems, qualificationDecision, stateProblems, routeClaimViolations, changelogSection,
  adapterCases, loadAdapterRecord, parityRowProblems, ROUTE_NAMES, UNRECORDED_SURFACES, RESERVED_ROUTES, pairingQualified,
} from '../qualification/route-records.mjs';
import {ingest as ingestObserved, pairings, wavePlan, mergeReceipts, liveReceipts, probesFor, runProbes, settle} from './live-trial/route-wave.mjs';
import {checkRelease} from './check-release-route-claims.mjs';
import {citationHash, checkCitations, rewriteCitations} from '../qualification/citations.mjs';
import {REQUESTER_CLIENTS} from '../src/requester-client-profile.mjs';
import {canonicalDigest} from './comparison-freeze.mjs';
import {comparisonResult} from './comparison-analyze.mjs';
import {fixtureManifest,fixtureEvidence} from './lib/comparison-test-fixture.mjs';

const root = new URL('..', import.meta.url);
const ajv = new Ajv({allErrors: true}); addFormats(ajv);
const validate = ajv.compile(JSON.parse(fs.readFileSync(new URL('contracts/adapter-qualification.schema.json', root), 'utf8')));
// The committed T3 child records carry the 2026-12-17 live wave. Fixture waves start from those routes as they were
// before it (scripts/fixtures/route-records-prewave), so a fixture receipt never merges with a live one.
const committedRecords = loadRouteRecords();
const LIVE_QUALIFIED = ['t3-child-worker-a', 't3-child-worker-b'];
const prewave = id => JSON.parse(fs.readFileSync(new URL(`fixtures/route-records-prewave/${id}.json`, import.meta.url), 'utf8'));
const records = committedRecords.map(r => LIVE_QUALIFIED.includes(r.route.route_id) ? prewave(r.route.route_id) : r);
// Generic packet fixtures omit activation. Production assertions below use the committed declarations.
const fixtureRecords = structuredClone(records);
const fixtureDot = fixtureRecords.find(r => r.route.route_id === 'chatgpt-dots');
Object.assign(fixtureDot.route, {activation_claimed: false, activation_mechanism: null, activation_target: null, required_scenarios: [...PACKET]});
fixtureDot.activation = 'unknown';
const ingest = options => ingestObserved({records: fixtureRecords, ...options});
const workerOf = Object.fromEntries(records.filter(r => r.route.role === 'worker').map(r => [r.route.route_id, r.route.worker_name]));
const RELEASE = 'a'.repeat(64);
const payload = id => ({schema_version: 1, request_id: id, brief: 'Synthetic route case', inputs: [], execution_scope: 'read-only', expected_output: 'text'});

fs.mkdirSync(path.join(os.homedir(), '.tmp'), {recursive: true});
const scratch = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'route-qualification-'));
const dbFile = path.join(scratch, 'bridge.db');
// A real store holding one claimed job per pairing and scenario, as a live wave would leave behind.
const owner = 'fixture-owner', runs = [];
{
  const workers = parseWorkers({workers: {dot: {}, muse: {}}, default_execution: 'worker'}, {builtin: true});
  // Each fixture job stays claimed, so the worker job limit must cover every pairing and scenario.
  const store = new Store(dbFile, {workers, capacity: 64, limits: {...loadRedeliveryLimits(path.join(scratch, 'no-limits.json')), laneCapacity: 64}, destinationProfile: () => workers});
  for (const {requester, worker} of pairings(records)) {
    for (const scenario of PACKET) {
      const id = `req_${requester}_${worker}_${scenario}`.replaceAll('-', '_');
      store.submit(payload(id), {mode: 'none'}, null, owner, false, null, 'normal', null, payload(id), null, workerOf[worker]);
      store.claim(id, 'cli', `fixture-worker-${runs.length}`, 64, null, workerOf[worker]);
      if (scenario === 'clarification') {
        const claim = store.db.prepare('SELECT claim_id FROM claims WHERE request_id=?').get(id).claim_id;
        const subject = `fixture-worker-${runs.length}`;
        store.askQuestion(id, claim, `q_${runs.length}`, 'Which branch should this use?', subject, workerOf[worker]);
        store.answerQuestion(id, `q_${runs.length}`, 'Use main.', null, null);
      }
      const attempt = store.continuingEvents(id, owner).events.find(e => e.attempt_id)?.attempt_id;
      assert(attempt, `no attempt id for ${id}`);
      runs.push({requester, worker, scenario, work_id: id, attempt_id: attempt, outcome: 'passed', evidence_ref: `wave-log#${id}`, wake_enabled: false,
        red_mutation: {description: `${scenario} case run with the broken path restored`, evidence_ref: `wave-log#${id}-red`}});
    }
  }
  store.db.close();
}
const observation = (over = {}) => ({
  wave_id: 'wave-fixture', issuer: 'wave-operator', observed_on: '2026-12-14', serving_release_id: RELEASE, runs,
  routes: Object.fromEntries(ROUTE_IDS.map(id => [id, {client_version: '1.2.3', mcp_revision: '2025-11-25', auth_mode: 'fixture', catalog_fingerprint: 'c'.repeat(64),
    requester_ref: 'fixture requester', worker_host_ref: 'fixture worker host', activation: {claimed: false}}])), ...over,
});
const open = fn => { const db = new DatabaseSync(dbFile, {readOnly: true}); try { return fn(db); } finally { db.close(); } };
const qualifiedRecords = () => ingest({observation: observation(), dbFile}).records;
const byId = (recs, id) => recs.find(r => r.route.route_id === id);

test('committed route records are valid, one per selected route, and unqualified', () => {
  assert.deepEqual(records.map(r => r.route.route_id).sort(), [...ROUTE_IDS].sort());
  for (const r of records) {
    assert(validate(r), JSON.stringify(validate.errors));
    assert.equal(r.qualification.state, 'not_run');
    assert.deepEqual(r.receipts, []);
    assert.equal(r.route.serving_release_id, null);
    assert.deepEqual(stateProblems(r), []);
    assert(!qualificationDecision(r).qualified);
  }
  // v3:192-197 pairs both requesters with both workers; Amendment 10 leaves out the reserved Codex caller. The four parity
  // routes add one worker each for a T3 child (the facade is bound to one worker) and both workers for stdio MCP and the CLI.
  assert.equal(pairings(records).length, 8, 'Codex caller runs are reserved (Amendment 10)');
  assert.equal(wavePlan(records)[0].steps.length, PACKET.length);
});

test('committed Dots requires T14 and committed Muse stays poll-only', () => {
  const dots = byId(records, 'chatgpt-dots'), muse = byId(records, 'muse-hosted');
  assert.equal(dots.activation, 'native_endpoint');
  assert.equal(dots.route.activation_claimed, true);
  assert.deepEqual(dots.route.required_scenarios, [...PACKET, 'activation']);
  assert.match(qualificationDecision(dots).reasons.join(), /no live activated-run receipt/);
  assert.equal(muse.activation, 'poll');
  assert.equal(muse.route.activation_claimed, false);
  assert.deepEqual(muse.route.required_scenarios, PACKET);
  assert.doesNotMatch(qualificationDecision(muse).reasons.join(), /activation mechanism|activated-run receipt/);

  const wave = ingestObserved({records, observation: observation(), dbFile});
  assert.equal(byId(wave.records, 'chatgpt-dots').route.activation_claimed, true);
  assert.equal(wave.decisions.find(d => d.route === 'chatgpt-dots').qualified, false);
  assert.equal(byId(wave.records, 'muse-hosted').activation, 'poll');
});

test('a complete live wave bound to the store qualifies every route, and the records validate', () => {
  const out = ingest({observation: observation(), dbFile});
  for (const r of out.records) assert(validate(r), JSON.stringify(validate.errors));
  for (const r of out.records.filter(r => !RESERVED_ROUTES[r.route.route_id])) {
    assert.equal(r.qualification.state, 'passed_for_declared_scope');
    assert.equal(r.qualification.evidence_level, 'live_host');
    assert.equal(r.route.outcomes.live, 'passed');
  }
  assert.deepEqual(out.decisions.filter(d => d.qualified).map(d => d.route).sort(), [...ROUTE_IDS].filter(id => !RESERVED_ROUTES[id]).sort());
  // The Codex caller stays visibly unqualified, with the reason a reader understands.
  assert.match(out.decisions.find(d => d.route === 'codex-lane').reasons[0], /^reserved: no Codex caller run is allowed/);
  // The same records stay qualified when the store is read again, and without a store (structural check).
  open(db => assert.deepEqual(out.records.flatMap(r => stateProblems(r, {db, records: out.records})), []));
  assert.deepEqual(out.records.flatMap(r => stateProblems(r)), []);
});

test('a receipt whose work or attempt is not in the bridge database is refused', () => {
  const missingWork = observation({runs: [{...runs[0], work_id: 'req_not_in_store'}]});
  assert.throws(() => ingest({observation: missingWork, dbFile}), /not in the bridge database/);
  const wrongAttempt = observation({runs: [{...runs[0], attempt_id: runs[1].attempt_id}]});
  assert.throws(() => ingest({observation: wrongAttempt, dbFile}), /does not belong to work/);
  const noAttempt = observation({runs: [{...runs[1], attempt_id: null}]});
  assert.throws(() => ingest({observation: noAttempt, dbFile}), /needs an attempt id/);
});

test('live work must target the route\'s own worker', () => {
  const [first] = runs.filter(r => r.worker === 'muse-hosted');
  const swapped = observation({runs: [{...first, worker: 'chatgpt-dots'}]});
  assert.throws(() => ingest({observation: swapped, dbFile}), /targets worker "muse", not "dot"/);
});

test('a fixture issuer or a fixture store binding cannot make a live receipt', () => {
  assert.throws(() => ingest({observation: observation({issuer: 'fixture:scripts/t3-wake-fence-e2e.mjs'}), dbFile}), /fixture issuer/);
  const live = qualifiedRecords();
  const forged = structuredClone(byId(live, 'claude-code-terminal'));
  for (const r of forged.receipts) r.store_binding.method = 'fixture_db_copy';
  assert(!qualificationDecision(forged).qualified);
  assert.match(qualificationDecision(forged).reasons.join(), /bound to the bridge database, not fixture_db_copy/);
  const fixtureIssuer = structuredClone(byId(live, 'claude-code-terminal'));
  for (const r of fixtureIssuer.receipts) r.issuer = 'fixture:x';
  assert.match(qualificationDecision(fixtureIssuer).reasons.join(), /no live receipt for submit/);
});

test('every applicable scenario and every pairing needs a live receipt', () => {
  for (const scenario of PACKET) {
    const partial = observation({runs: runs.filter(r => r.scenario !== scenario)});
    const out = ingest({observation: partial, dbFile});
    for (const r of out.records) {
      assert.notEqual(r.qualification.state, 'passed_for_declared_scope');
      assert.match(qualificationDecision(r).reasons.join(), new RegExp(`no live receipt for ${scenario}`));
    }
  }
  const noMuse = ingest({observation: observation({runs: runs.filter(r => r.worker !== 'muse-hosted')}), dbFile});
  assert.match(qualificationDecision(byId(noMuse.records, 'claude-code-terminal')).reasons.join(), /no live receipt for submit paired with muse-hosted/);
  const failed = runs.map((r, i) => i === 0 ? {...r, outcome: 'failed'} : r);
  assert.equal(byId(ingest({observation: observation({runs: failed}), dbFile}).records, 'claude-code-terminal').qualification.state, 'failed');
});

const PROBE = {...loadAdapterRecord('mcp'), capabilities: [
  {name: 'identified_questions', declared: 'yes', observed: 'passed', required: false},
  {name: 'lan_denied', declared: 'no', observed: 'passed', required: false},
  {name: 'private_loopback', declared: 'unknown', observed: 'not_tested', required: false}]};
const probed = {mcp: PROBE};
// A case run is a run of its pairing's submit job, named for the adapter capability it exercises.
const caseRun = (cap, pair = {requester: 'claude-code-terminal', worker: 'muse-hosted'}) => ({...runs.find(r => r.scenario === 'submit' && r.requester === pair.requester && r.worker === pair.worker), adapter_case: cap});

test('every receipt carries its scenario T-ID, and a live receipt carries a red mutation', () => {
  assert.deepEqual(SCENARIO_T_IDS, {submit: 'T1', end_turn: 'T5', recover: 'T9', clarification: 'T7', restart_recovery: 'T9', activation: 'T14'});
  assert.deepEqual(Object.keys(SCENARIO_T_IDS).sort(), [...PACKET, 'activation'].sort());
  const live = qualifiedRecords();
  for (const r of live) for (const x of r.receipts) {
    assert.equal(x.scenario_id, SCENARIO_T_IDS[x.scenario]);
    assert(x.red_mutation.description && x.red_mutation.evidence_ref);
    assert.equal(x.red_mutation.scenario_id, x.scenario_id);
  }
  const edit = (id, fn) => { const r = structuredClone(byId(live, id)); fn(r.receipts[0]); return qualificationDecision(r).reasons.join(); };
  assert.match(edit('muse-hosted', x => { delete x.red_mutation; }), /needs a red mutation/);
  assert.match(edit('muse-hosted', x => { x.red_mutation = null; }), /needs a red mutation/);
  assert.match(edit('muse-hosted', x => { x.red_mutation.description = ' '; }), /needs a red mutation/);
  assert.match(edit('muse-hosted', x => { x.red_mutation.evidence_ref = ''; }), /needs a red mutation/);
  assert.match(edit('muse-hosted', x => { x.red_mutation.evidence_ref = x.evidence_ref; }), /red run must be recorded apart/);
  assert.match(edit('muse-hosted', x => { delete x.scenario_id; }), /scenario_id must be T1 for submit, not missing/);
  assert.match(edit('muse-hosted', x => { x.scenario_id = 'T5'; }), /scenario_id must be T1 for submit, not T5/);
  assert.match(edit('muse-hosted', x => { x.scenario_id = 'T18'; }), /scenario_id must be T1/);
  assert.match(edit('muse-hosted', x => { delete x.red_mutation.scenario_id; }), /red mutation scenario_id must match/);
  assert.match(edit('muse-hosted', x => { x.red_mutation.scenario_id = 'T5'; }), /red mutation scenario_id must match/);
  const dropped = structuredClone(byId(live, 'muse-hosted')); delete dropped.receipts[0].red_mutation;
  assert.equal(validate(dropped), false, 'the schema also requires a red mutation on a live receipt');
  const badId = structuredClone(byId(live, 'muse-hosted')); badId.receipts[0].scenario_id = 'T18';
  assert.equal(validate(badId), false);
  // The ingest refuses a run that names no red mutation, and carries a named one into the receipt.
  assert.throws(() => ingest({observation: observation({runs: [{...runs[0], red_mutation: undefined}]}), dbFile}), /lacks red_mutation/);
  // A result that did not pass records a gap without a red run or an answered question, and it keeps the route unqualified.
  const blocked = runs.map(r => r.scenario === 'clarification' && r.worker === 'muse-hosted' ? {...r, outcome: 'blocked', red_mutation: undefined} : r);
  const gap = ingest({observation: observation({runs: blocked}), dbFile});
  assert.equal(gap.records.find(r => r.route.route_id === 'muse-hosted').route.outcomes.live, 'blocked');
  assert(!gap.decisions.find(d => d.route === 'muse-hosted').qualified);
  for (const r of gap.records) { assert(validate(r), JSON.stringify(validate.errors)); assert.deepEqual(stateProblems(r), []); }
  // An unknown or oddly cased outcome is refused at ingest, and never reads as passed.
  const {outcome: _outcome, ...missing} = runs[0];
  for (const run of [missing, ...[null, 1, ['passed'], 'Passed', 'PASSED', ' passed', 'passed '].map(outcome => ({...runs[0], outcome}))]) {
    assert.throws(() => ingest({observation: observation({runs: [run]}), dbFile}),
      /outcome must be one of passed, failed, blocked, inconclusive/);
  }
  assert.throws(() => ingest({observation: observation({runs: [{...runs[0], red_mutation: {description: 'x', evidence_ref: runs[0].evidence_ref}}]}), dbFile}), /red run must be recorded apart/);
  assert.throws(() => ingest({observation: observation({runs: [{...runs[0], scenario_id: 'T5'}]}), dbFile}), /scenario_id must be T1 for submit/);
  const stamped = {...runs[0].red_mutation, scenario_id: SCENARIO_T_IDS[runs[0].scenario]};
  assert.deepEqual(byId(live, 'claude-code-terminal').receipts.find(x => x.work_id === runs[0].work_id).red_mutation, stamped);
  const wrongRed = {...runs[0], red_mutation: {...stamped, scenario_id: 'T5'}};
  assert.throws(() => ingest({observation: observation({runs: [wrongRed]}), dbFile}), /red mutation scenario_id must match/);
});

test('route outcomes include every live receipt and cannot qualify a mixed run', () => {
  const live = byId(qualifiedRecords(), 'claude-code-terminal');
  const passed = live.receipts.find(r => r.outcome_kind === 'live' && r.outcome === 'passed');
  assert.ok(passed);
  for (const [outcomes, expected] of [
    [[], 'not_run'], [['passed'], 'passed'], [['passed', 'blocked'], 'blocked'],
    [['passed', 'failed'], 'failed'], [['passed', 'inconclusive'], 'inconclusive'],
  ]) {
    const receipts = outcomes.map((outcome, i) => ({...passed, outcome, receipt_id: `mix-${i}`}));
    const record = settle({...live, receipts});
    assert.equal(record.route.outcomes.live, expected);
  }
  // Start from the complete evidence set so missing receipts cannot explain the refusal.
  assert.equal(qualificationDecision(live).qualified, true);
  for (const outcome of ['blocked', 'failed', 'inconclusive']) {
    const receipts = live.receipts.map(r => r.receipt_id === passed.receipt_id ? {...r, outcome} : r);
    const mixed = settle({...live, receipts});
    assert.equal(mixed.route.outcomes.live, outcome);
    assert.equal(mixed.qualification.state, outcome);
    const verdict = qualificationDecision(mixed);
    assert.equal(verdict.qualified, false);
    assert.ok(verdict.reasons.some(reason => reason.endsWith(`live outcome ${outcome}`)));
  }
});

test('adapter cases come from the adapter record and are pinned in code', () => {
  assert.deepEqual(adapterCases(loadAdapterRecord('mcp')), [], 'the mcp adapter declares no case yet, so its routes list none');
  assert.deepEqual(adapterCases(PROBE), [{capability: 'identified_questions', kind: 'observation'}, {capability: 'lan_denied', kind: 'refusal'}]);
  const live = qualifiedRecords();
  const pinned = id => { const r = structuredClone(byId(live, id)); r.route.adapter_cases = adapterCases(PROBE); return r; };
  const reasons = (r, extra = []) => qualificationDecision({...r, receipts: [...r.receipts, ...extra]}, {adapters: probed}).reasons.join();
  const share = (r, cap, over = {}) => ({...r.receipts[0], receipt_id: `case/${cap}`, adapter_case: cap, ...over});
  const route = pinned('muse-hosted');
  // Each declared case needs its own passing live receipt on the route.
  assert.match(reasons(route), /no live receipt for adapter observation case identified_questions/);
  assert.match(reasons(route), /no live receipt for adapter refusal case lan_denied/);
  const both = [share(route, 'identified_questions'), share(route, 'lan_denied')];
  assert.equal(reasons(route, both), '');
  for (const bad of [{outcome: 'failed'}, {outcome_kind: 'fixture', issuer: 'fixture:x'}, {outcome: 'blocked'}]) {
    const r = reasons(route, [share(route, 'identified_questions'), share(route, 'lan_denied', bad)]);
    assert.match(r, /no live receipt for adapter refusal case lan_denied/, JSON.stringify(bad));
  }
  // A case receipt does not stand in for a packet scenario, and a packet receipt does not stand in for a case.
  const onlyCases = {...route, receipts: both.map(x => ({...x, paired_route: 'codex-lane'}))};
  assert.match(qualificationDecision(onlyCases, {adapters: probed}).reasons.join(), /no live receipt for submit paired with claude-code-terminal/);
  // The record cannot shrink, extend or rename its own case list.
  const shrunk = structuredClone(route); shrunk.route.adapter_cases = [];
  assert.match(reasons(shrunk, both), /adapter_cases must be exactly the cases the mcp adapter declares: identified_questions \(observation\), lan_denied \(refusal\)/);
  const renamed = structuredClone(route); renamed.route.adapter_cases[1].kind = 'observation';
  assert.match(reasons(renamed, both), /adapter_cases must be exactly/);
  const padded = structuredClone(route); padded.route.adapter_cases.push({capability: 'private_loopback', kind: 'observation'});
  assert.match(reasons(padded, both), /adapter_cases must be exactly/);
  const missing = structuredClone(route); delete missing.route.adapter_cases;
  assert.match(reasons(missing, both), /record lacks adapter_cases/);
  // The committed records list the cases of the committed adapter record: none today. A record cannot rename its adapter.
  assert.match(qualificationDecision(byId(live, 'muse-hosted'), {adapters: probed}).reasons.join(), /adapter_cases must be exactly/);
  const unknownAdapter = structuredClone(byId(live, 'muse-hosted')); unknownAdapter.adapter_id = 'no-such-adapter';
  assert.match(qualificationDecision(unknownAdapter).reasons.join(), /adapter_id must be mcp/);
  assert.deepEqual(adapterCases(loadAdapterRecord('t3-acp-facade')), [], 'an adapter with no record file declares no case');
  // A receipt that names a case the adapter does not declare is refused.
  assert.match(qualificationDecision(byId(live, 'chatgpt-dots')).reasons.join(), /^$/);
  assert.match(qualificationDecision({...byId(live, 'chatgpt-dots'), receipts: [...byId(live, 'chatgpt-dots').receipts, {...byId(live, 'chatgpt-dots').receipts[0], receipt_id: 'x', adapter_case: 'lan_denied'}]}).reasons.join(), /adapter case lan_denied is not declared by the mcp adapter/);
});

test('the ingest sends a case run only to the routes that list the case, and a qualified record keeps its case receipts', () => {
  const withCases = records.map(r => { const c = structuredClone(r); c.route.adapter_cases = adapterCases(PROBE); return c; });
  const cases = ['identified_questions', 'lan_denied'].map(cap => caseRun(cap));
  const more = ['identified_questions', 'lan_denied'].map(cap => caseRun(cap, {requester: 'claude-code-terminal', worker: 'chatgpt-dots'}));
  const out = ingest({records: withCases, observation: observation({runs: [...runs, ...cases, ...more]}), dbFile, adapters: probed});
  // Case runs borrow a job from the submit run of their pairing, so those pairings now cite two receipts for one job.
  const ran = ['claude-code-terminal', 'muse-hosted', 'chatgpt-dots'];
  for (const r of out.records.filter(r => ran.includes(r.route.route_id))) assert(r.receipts.some(x => x.adapter_case === 'lan_denied'), r.route.route_id);
  for (const r of out.records.filter(r => !ran.includes(r.route.route_id))) assert(!r.receipts.some(x => x.adapter_case), r.route.route_id);
  const none = ingest({records: withCases, observation: observation({runs}), dbFile, adapters: probed});
  for (const r of none.records.filter(r => ran.includes(r.route.route_id))) assert.match(qualificationDecision(r, {adapters: probed}).reasons.join(), /no live receipt for adapter observation case identified_questions/);
  assert.throws(() => ingest({records, observation: observation({runs: [...runs, caseRun('lan_denied')]}), dbFile}), /listed by neither route/);
});

test('every host behavior claimed by an old parity row cites a route record or says unqualified', () => {
  const v2 = fs.readFileSync(new URL('docs/design/target-architecture-v2.md', root), 'utf8');
  assert.deepEqual(parityRowProblems(v2), []);
  assert.deepEqual(HOST_PARITY_ROWS, [1, 3, 4, 5, 6, 7, 11]);
  // Red: strip the mark from a row, and the lint names that row.
  const row = n => v2.split('\n').find(l => l.startsWith(`| ${n} | `));
  const bareRow = n => row(n).replace(/ Unqualified: no route record[^|]*/, '');
  for (const n of HOST_PARITY_ROWS) {
    const bare = v2.replace(row(n), bareRow(n));
    assert.notEqual(bare, v2);
    assert.match(parityRowProblems(bare).join(), new RegExp(`parity row ${n} \\(`));
    assert.equal(parityRowProblems(bare).length, 1, 'only the stripped row is named');
    // A route record id is as good as the unqualified mark; an unknown id is not.
    const withCell = text => v2.replace(row(n), bareRow(n).replace(/\|\s*$/, `${text} |`));
    assert.deepEqual(parityRowProblems(withCell(' Route record `codex-lane`.')), [], `row ${n} cited`);
    assert.deepEqual(parityRowProblems(withCell(' Unqualified.')), [], `row ${n} marked`);
    assert.equal(parityRowProblems(withCell(' Route record `cursor-lane`.')).length, 1, `row ${n} with an unknown id`);
  }
  assert.match(parityRowProblems('# no table').join(), /no "1.1 Parity table"/);
  assert.match(parityRowProblems('### 1.1 Parity table\n\n| # | a | b | c | d | e |\n|---|---|---|---|---|---|\n| 1 | x | y | z | V2 | yes |\n').join(), /parity row 3 is missing/);
});

test('a missing exact serving release leaves a route unqualified', () => {
  // Ingest refuses a label at the door (see the observation checks below); a record that still lacks a digest stays unqualified.
  for (const r of qualifiedRecords().filter(r => r.route.route_id !== 'codex-lane')) {
    const bare = structuredClone(r); bare.route.serving_release_id = 'unknown';
    assert.match(qualificationDecision(bare).reasons.join(), /no exact serving release id/);
  }
});

const activationRuns = (over = {}) => runs.filter(r => r.scenario === 'submit').map(r => ({
  ...r, scenario: 'activation', wake_enabled: true,
  activated_run: {work_id: r.work_id, attempt_id: r.attempt_id, target: 't3:thread-1'}, ...over,
}));
const claimed = (target = 't3:thread-1') => Object.fromEntries(ROUTE_IDS.map(id => [id,
  {catalog_fingerprint: 'c'.repeat(64), activation: {claimed: true, mechanism: 'T3 thread wake', target, kind: 'native_endpoint'}}]));
test('a route that claims activation needs a live activated run bound to the original work and target', () => {
  // Polling and recovery evidence alone gives no activation credit (v3:188).
  const polling = ingest({observation: observation({routes: claimed()}), dbFile});
  for (const r of polling.records) {
    assert.notEqual(r.qualification.state, 'passed_for_declared_scope');
    assert.match(qualificationDecision(r).reasons.join(), /no live activated-run receipt/);
  }
  // A wake-disabled receipt is not an activated run even if it names one.
  const quiet = ingest({observation: observation({routes: claimed(), runs: [...runs, ...activationRuns({wake_enabled: false})]}), dbFile});
  assert(quiet.records.every(r => !qualificationDecision(r).qualified));
  const earned = ingest({observation: observation({routes: claimed(), runs: [...runs, ...activationRuns()]}), dbFile});
  assert(earned.decisions.filter(d => !RESERVED_ROUTES[d.route]).every(d => d.qualified), JSON.stringify(earned.decisions));
  for (const r of earned.records) { assert(validate(r), JSON.stringify(validate.errors)); assert.equal(r.activation, 'native_endpoint'); }
  // The activated run must be on the original submitted work and the claimed target.
  const wrongTarget = ingest({observation: observation({routes: claimed('t3:other'), runs: [...runs, ...activationRuns()]}), dbFile});
  assert.match(qualificationDecision(byId(wrongTarget.records, 'chatgpt-dots')).reasons.join(), /differs from "t3:other"/);
  const otherWork = activationRuns().map((r, i, all) => ({...r, activated_run: {...r.activated_run, work_id: all[(i + 1) % all.length].work_id}}));
  const rebound = ingest({observation: observation({routes: claimed(), runs: [...runs, ...otherWork]}), dbFile});
  assert(rebound.records.every(r => !qualificationDecision(r).qualified));
});

test('a record cannot be marked qualified ahead of its receipts, or hold receipts without being marked', () => {
  const live = qualifiedRecords();
  const stripped = structuredClone(byId(live, 'muse-hosted')); stripped.receipts = [];
  assert.match(stateProblems(stripped).join(), /marked qualified without its receipts/);
  const unmarked = structuredClone(byId(live, 'muse-hosted')); unmarked.qualification.state = 'partial';
  assert.match(stateProblems(unmarked).join(), /complete receipts but is not marked qualified/);
  const ahead = structuredClone(records[0]); ahead.qualification.state = 'passed_for_declared_scope';
  assert.equal(validate(ahead), false, 'the schema also requires a serving release and a live outcome');
  // A receipt altered after the fact no longer matches the store.
  const tampered = structuredClone(byId(live, 'muse-hosted')); tampered.receipts[0].work_id = 'req_other';
  open(db => assert.match(stateProblems(tampered, {db, records: live}).join(), /not in the bridge database/));
});

const PARITY = ['t3-child-worker-a', 't3-child-worker-b', 'mcp-stdio', 'cli'];
test('the four parity routes declare only delivered capabilities, each with a source line and a probe, none observed', () => {
  for (const id of PARITY) {
    const r = byId(records, id);
    assert(validate(r), JSON.stringify(validate.errors));
    assert.deepEqual(r.capabilities.map(c => c.name).sort(), [...ROUTE_CAPABILITIES[id]].sort());
    for (const c of r.capabilities) { assert.equal(c.declared, 'yes'); assert.equal(c.observed, 'not_tested'); }
    assert.deepEqual(capabilityProblems(r), []);
    assert.deepEqual(r.route.pairing, REQUESTER_PAIRINGS[id]);
  }
  // A facade is bound to one worker; a worker's pairing lists every requester that names it.
  assert.deepEqual(byId(records, 't3-child-worker-a').route.pairing, ['chatgpt-dots']);
  assert(byId(records, 'muse-hosted').route.pairing.includes('t3-child-worker-b'));
  assert(!byId(records, 'muse-hosted').route.pairing.includes('t3-child-worker-a'));
  // The codex lane stays visibly unqualified and claims nothing.
  assert.equal(byId(records, 'codex-lane').qualification.state, 'not_run');
});

test('a record that claims a capability without a receipt is refused', () => {
  const cli = () => structuredClone(byId(records, 'cli'));
  const named = c => c.capabilities.find(x => x.name === 'submit_work');
  const passed = cli(); named(passed).observed = 'passed';
  assert.match(stateProblems(passed).join(), /submit_work: passed without a live submit receipt/);
  const noScenario = cli(); noScenario.capabilities.find(x => x.name === 'cancel_work').observed = 'passed';
  assert.match(stateProblems(noScenario).join(), /no packet scenario shows this capability/);
  const extra = cli(); extra.capabilities.push({name: 'activation_wake', declared: 'yes', observed: 'not_tested', required: false, evidence_refs: []});
  assert.match(stateProblems(extra).join(), /not a capability this route delivers/);
  const noEvidence = cli(); named(noEvidence).evidence_refs = [];
  assert.match(stateProblems(noEvidence).join(), /cites no source line.*|cites no probe script/);
  const badLine = cli(); named(badLine).evidence_refs = ['bin/dot-worker.mjs:999999', 'scripts/wait-e2e.mjs'];
  assert.match(stateProblems(badLine).join(), /does not point at a line of source/);
  const ghost = cli(); named(ghost).evidence_refs = ['bin/dot-worker.mjs:756', 'scripts/no-such-probe.mjs'];
  assert.match(stateProblems(ghost).join(), /does not exist/);
  const unknownDeclared = structuredClone(byId(records, 'codex-lane')); unknownDeclared.capabilities[0].declared = 'yes';
  assert.match(stateProblems(unknownDeclared).join(), /declares no capabilities/);
  // With real live receipts for every pairing the capability may be passed; a fixture-only receipt does not count.
  const live = qualifiedRecords(), earned = structuredClone(byId(live, 'cli')); named(earned).observed = 'passed';
  assert.deepEqual(stateProblems(earned), []);
  const fixtureOnly = structuredClone(earned);
  for (const r of fixtureOnly.receipts) { r.outcome_kind = 'fixture'; r.issuer = 'fixture:x'; }
  assert.match(capabilityProblems(fixtureOnly).join(), /passed without a live submit receipt/);
});

test('the wave plans the four parity routes and can run their probes', () => {
  const plan = wavePlan(records);
  for (const id of PARITY) assert(plan.some(p => p.requester === id && p.via), id);
  const probes = probesFor(records);
  assert.deepEqual(probes.map(p => p.route).sort(), [...PARITY].sort());
  for (const p of probes) assert(p.scripts.length > 0 && p.scripts.every(x => fs.existsSync(new URL(x, root))), p.route);
  assert.deepEqual(probesFor(records, ['cli']).map(p => p.route), ['cli']);
  const seen = [];
  const results = runProbes(probes, {run: (cmd, argv, o) => { seen.push(argv[0]); assert(o.env.DALAN_HOST_CHECK_UNIT_SUFFIX); return {status: argv[0].includes('wait-e2e') ? 1 : 0, stdout: 'x', stderr: 'boom'}; }});
  assert.equal(new Set(seen).size, seen.length, 'each distinct probe runs once');
  assert.equal(results.find(r => r.script === 'scripts/wait-e2e.mjs').status, 1);
  assert.deepEqual(results.find(r => r.script === 'scripts/acp-e2e.mjs').routes.sort(), ['t3-child-worker-a', 't3-child-worker-b']);
});

test('the wave script refuses --live and prints the packet', () => {
  const run = args => spawnSync(process.execPath, ['scripts/live-trial/route-wave.mjs', ...args], {cwd: root, encoding: 'utf8'});
  const live = run(['--live']);
  assert.equal(live.status, 3);
  assert.match(live.stderr, /after the result-return wiring lands/);
  const plan = run(['--plan']);
  assert.equal(plan.status, 0);
  for (const step of PACKET) assert(plan.stdout.includes(`${step}:`));
});

test('dry run against the existing fixtures writes valid fixture receipts and qualifies nothing', {timeout: 900_000}, () => {
  const out = path.join(scratch, 'dry');
  const run = spawnSync(process.execPath, ['scripts/live-trial/route-wave.mjs', '--dry-run', '--out', out],
    {cwd: root, encoding: 'utf8', timeout: 900_000, maxBuffer: 16 * 1024 * 1024});
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /no route qualified by it/);
  const written = loadRouteRecords(new URL(`file://${out}/`));
  assert.deepEqual(written.map(r => r.route.route_id).sort(), [...ROUTE_IDS].sort());
  for (const r of written) {
    assert(validate(r), JSON.stringify(validate.errors));
    if (LIVE_QUALIFIED.includes(r.route.route_id)) { // a live-qualified record is left as committed, with no fixture receipt
      assert.deepEqual(r, byId(committedRecords, r.route.route_id));
      assert(r.receipts.every(x => x.outcome_kind === 'live'));
      continue;
    }
    const reserved = Boolean(RESERVED_ROUTES[r.route.route_id]); // no fixture or live run is made for a reserved caller (Codex, hosts)
    assert.equal(r.route.outcomes.fixture, reserved ? 'not_run' : 'passed');
    assert.equal(r.route.outcomes.live, 'not_run');
    assert.equal(r.qualification.state, 'not_run');
    assert.equal(r.qualification.evidence_level, reserved ? 'documentation' : 'actual_store_integration');
    for (const x of r.receipts) { assert.equal(x.scenario_id, SCENARIO_T_IDS[x.scenario]); assert.equal(x.red_mutation, null); assert.equal(x.adapter_case, null); }
    assert.equal(r.receipts.length, reserved ? 0 : PACKET.length * r.route.pairing.length);
    assert(r.receipts.every(x => x.outcome_kind === 'fixture' && x.issuer.startsWith('fixture:') && x.store_binding.method === 'fixture_db_copy'));
    if (r.receipts.length) assert.deepEqual(new Set(r.receipts.map(x => x.paired_route)), new Set(r.route.pairing));
    assert.deepEqual(stateProblems(r), []);
    assert(!qualificationDecision(r).qualified);
  }
  // The fixtures carried a distinct fixture per scenario, so the receipts name more than one run of work.
  assert(new Set(byId(written, 'chatgpt-dots').receipts.map(x => x.work_id)).size > 1);
});

test('required scope is pinned in code, not read from the record', () => {
  const live = qualifiedRecords();
  const shrunk = structuredClone(byId(live, 'muse-hosted'));
  shrunk.route.required_scenarios = ['submit']; shrunk.route.pairing = ['codex-lane'];
  assert.match(qualificationDecision(shrunk).reasons.join(), /required scenarios must be exactly/);
  assert.match(qualificationDecision(shrunk).reasons.join(), /pairing must be every unreserved requester route/);
  const dodge = structuredClone(byId(live, 'muse-hosted')); dodge.route.required_scenarios = ['activation'];
  assert(!qualificationDecision(dodge).qualified);
  const wrongRole = structuredClone(byId(live, 'muse-hosted')); wrongRole.route.role = 'requester';
  assert.match(qualificationDecision(wrongRole).reasons.join(), /not a selected requester route/);
});

test('worker names are pinned, and one job cannot stand in for several scenarios', () => {
  const live = qualifiedRecords();
  const relabelled = structuredClone(byId(live, 'muse-hosted')); relabelled.route.worker_name = 'dot';
  assert.match(qualificationDecision(relabelled).reasons.join(), /worker_name must be muse/);
  const clar = Object.fromEntries(runs.filter(r => r.scenario === 'clarification').map(r => [`${r.requester}+${r.worker}`, r]));
  const oneJob = observation({runs: runs.map(r => ({...r, work_id: clar[`${r.requester}+${r.worker}`].work_id, attempt_id: clar[`${r.requester}+${r.worker}`].attempt_id}))});
  // Ingest refuses the file before it writes a record (F4); the whole-route decision still catches a record built by hand.
  assert.throws(() => ingest({observation: oneJob, dbFile}), /cited for more than one scenario/);
  for (const r of qualifiedRecords().filter(r => !RESERVED_ROUTES[r.route.route_id])) {
    const reused = structuredClone(r);
    const [a, b] = ['submit', 'recover'].map(s => reused.receipts.find(x => x.scenario === s && x.paired_route === r.receipts[0].paired_route));
    b.work_id = a.work_id;
    assert.match(qualificationDecision(reused).reasons.join(), /cited for more than one scenario/);
  }
  const lonely = runs.find(r => r.scenario === 'submit');
  assert.throws(() => ingest({observation: observation({runs: [{...lonely, scenario: 'clarification'}]}), dbFile}), /no answered question/);
  const dup = liveReceipts(records, observation(), new DatabaseSync(dbFile, {readOnly: true})).get('claude-code-terminal');
  assert.throws(() => mergeReceipts(records.find(r => r.route.route_id === 'claude-code-terminal'), [...dup, {...dup[0], outcome: 'failed'}]), /appears twice/);
});

test('a live receipt cannot be replaced by a later wave reusing its id', () => {
  const failed = ingest({observation: observation({runs: runs.map((r, i) => i === 0 ? {...r, outcome: 'failed'} : r)}), dbFile}).records;
  const record = byId(failed, 'claude-code-terminal');
  const original = record.receipts.find(r => r.outcome_kind === 'live' && r.outcome === 'failed');
  assert.ok(original);
  assert.throws(
    () => mergeReceipts(record, [{...original, outcome: 'passed'}]),
    {message: `receipt ${original.receipt_id} already exists with different content`},
  );
  assert.equal(record.receipts.find(r => r.receipt_id === original.receipt_id).outcome, 'failed');
});

test('release notes cannot call a route supported or qualified without receipts', () => {
  const none = records, live = qualifiedRecords();
  const say = (text, recs, db) => routeClaimViolations(text, recs, {db}).map(v => v.route).sort();
  assert.deepEqual(say('Claude Code is supported through MCP Tasks.', none), ['claude-code-terminal']);
  assert.deepEqual(say('The Muse worker is now qualified.', none), ['muse-hosted']);
  assert.deepEqual(say('Codex lanes are supported, and so are ChatGPT Dots.', none), ['chatgpt-dots', 'codex-lane']);
  // Wording that is easy to miss.
  for (const [text, route] of [
    ['ChatGPT is supported.', 'chatgpt-dots'], ['dots are supported', 'chatgpt-dots'], ['Claude is supported', 'claude-code-terminal'],
    ['Claude-Code is supported', 'claude-code-terminal'], ['**Claude** **Code** is supported', 'claude-code-terminal'],
    ['Claude Code is\nsupported', 'claude-code-terminal'], ['We support Claude Code', 'claude-code-terminal'],
    ['Claude Code support ships', 'claude-code-terminal'], ['Muse is now fully qualified', 'muse-hosted']])
    assert.deepEqual(say(text, none), [route], text);
  // Denials and other products pass.
  for (const text of ['Claude Code is not supported yet.', 'Codex stays unqualified for this release.', 'Cursor is not supported.',
    'Muse is not supported; Cursor is not either.', 'No route is supported, including Muse.', 'Claude Desktop stays unqualified.', 'Muse is unsupported.',
    'Cursor pagination now returns 50 rows.'])
    assert.deepEqual(say(text, none), [], text);
  // v3:284: a surface with no route record stays unqualified, so any present claim about it fails.
  for (const [text, routes] of [
    ['Cursor is supported.', ['unrecorded:cursor']], ['Claude Desktop is supported.', ['unrecorded:claude-desktop']],
    ['Devin is now qualified.', ['unrecorded:devin']], ['The Muse gadget is supported.', ['muse-hosted', 'unrecorded:muse-gadget']],
    ['Cursor is supported; Muse is not.', ['unrecorded:cursor']], ['We support Gemini CLI and VS Code Copilot.', ['unrecorded:gemini-cli', 'unrecorded:vscode-copilot']]])
    assert.deepEqual(say(text, none), routes, text);
  // Every client `dalan setup` knows is either a recorded route or an unrecorded surface the gate names.
  for (const client of REQUESTER_CLIENTS) {
    const recorded = Object.values(ROUTE_NAMES).some(p => p.test(client.name));
    assert(recorded || UNRECORDED_SURFACES[client.id]?.test(client.name), `setup client ${client.id} is neither a route nor in UNRECORDED_SURFACES`);
  }
  for (const [text, routes] of [
    ['No regressions, Muse is now supported.', ['muse-hosted']], ['Cursor is not supported, but Muse is supported.', ['muse-hosted']],
    ['Codex lanes are not only supported but qualified.', ['codex-lane']], ['Muse is supported if configured.', ['muse-hosted']],
    ['Chat GPT is supported.', ['chatgpt-dots']], ['chatgpt is supported.', ['chatgpt-dots']]])
    assert.deepEqual(say(text, none), routes, text);
  for (const text of ['Muse support is not yet available.', 'Support for Muse is planned.', 'When Muse is qualified, we will say so.',
    'Muse will be supported soon.', 'Is Muse supported?', 'Muse is supported, Codex is not.', 'Connecting the dots, support for exports improved.'])
    assert.deepEqual(say(text, none), text === 'Muse is supported, Codex is not.' ? ['muse-hosted'] : [], text);
  // A route marked qualified is believed only when its receipts are re-read from a bridge database.
  open(db => assert.deepEqual(say('Claude Code is supported.', live, db), []));
  assert.deepEqual(say('Claude Code is supported.', live), ['claude-code-terminal'], 'no database: fail closed');
  const oneStripped = live.map(r => r.route.route_id === 'claude-code-terminal' ? {...r, receipts: []} : r);
  open(db => assert.deepEqual(say('Claude Code is supported.', oneStripped, db), ['claude-code-terminal']));
  const fabricated = structuredClone(byId(live, 'muse-hosted'));
  fabricated.receipts = [{...fabricated.receipts[0], work_id: 'does-not-exist'}];
  open(db => assert.deepEqual(say('Muse is supported.', [fabricated], db), ['muse-hosted']));
  assert.match(changelogSection('# C\n\n## 1.0\nA\n\n## 0.9\nB\n', '1.0'), /^## 1\.0\nA/);
  assert.equal(changelogSection('# C\n## 0.9\nB', '1.0'), null);
});

test('release notes about the T3, command line and MCP routes need receipts too (C1)', () => {
  const say = text => routeClaimViolations(text, records).map(v => v.route).sort();
  const both = ['t3-child-worker-a', 't3-child-worker-b'];
  for (const text of ['T3 is qualified.', 'T3 Code child tasks are now supported.', 'The ACP facade is supported.', 'We support the T3 child worker.'])
    assert.deepEqual(say(text), both, text);
  // A note that names the worker applies to that route only.
  assert.deepEqual(say('The T3 child with Muse is supported.'), ['muse-hosted', 't3-child-worker-b']);
  assert.deepEqual(say('T3 Code child tasks to the Dots worker are supported.'), ['chatgpt-dots', 't3-child-worker-a']);
  for (const text of ['The CLI is supported.', 'The Dalan CLI is now qualified.', 'dot-worker is supported.', 'We support the command line.'])
    assert.deepEqual(say(text), ['cli'], text);
  for (const text of ['MCP stdio is supported.', 'We now support dalan mcp.'])
    assert.deepEqual(say(text), ['mcp-stdio'], text);
  // Other products' CLIs, MCP Tasks and denials stay quiet or keep their own route.
  assert.deepEqual(say('Gemini CLI is supported.'), ['unrecorded:gemini-cli']);
  assert.deepEqual(say('Claude Code is supported through MCP Tasks.'), ['claude-code-terminal']);
  for (const text of ['The CLI is not supported yet.', 'T3 stays unqualified.', 'MCP stdio is not qualified.', 'The CLI prints a clearer error.'])
    assert.deepEqual(say(text), [], text);
  // A feature line that only names a surface is not a route claim (0.9.86 notes: every release mentions the CLI).
  for (const text of ['The CLI now supports --json output.', 'Added support for the command line flag --quiet.', 'Dalan supports the dot-worker protocol.',
    'New `dalan inbox --notice` shows finished jobs.', 'The CLI now supports `--wait` for long jobs.'])
    assert.deepEqual(say(text), [], text);
  // The same surface as the thing that is supported or works is still a claim.
  assert.deepEqual(say('Dalan supports the CLI.'), ['cli']);
});

test('implicit support wording is a claim when it names a route or surface (C2)', () => {
  const say = text => routeClaimViolations(text, records).map(v => v.route).sort();
  assert.deepEqual(say('Muse works with the CLI.'), ['cli', 'muse-hosted']);
  for (const [text, route] of [['Muse now works with Claude Code.', ['claude-code-terminal', 'muse-hosted']], ['Dalan now works on Cursor.', ['unrecorded:cursor']],
    ['Codex is ready for Dalan.', ['codex-lane']], ['Dalan is available on Cursor.', ['unrecorded:cursor']], ['Dalan is now available for Muse.', ['muse-hosted']],
    ['Dalan now runs on Devin.', ['unrecorded:devin']], ['Dalan now runs with Codex.', ['codex-lane']]])
    assert.deepEqual(say(text), route, text);
  for (const text of ['Dalan now works with larger briefs.', 'The release is available on npm.', 'The page is ready for review.',
    'Muse will work with the CLI soon.', 'When Muse works with Cursor, we will say so.', 'Muse does not work with the CLI.', 'Is Cursor ready for Dalan?'])
    assert.deepEqual(say(text), [], text);
});

test('hedged wording is not a present claim but a plain claim still is (C3)', () => {
  const say = text => routeClaimViolations(text, records).map(v => v.route);
  for (const text of ['Muse may be supported.', 'Muse might be supported later.', 'Muse could be supported.', 'Muse can be supported through MCP.', 'Cursor may be qualified.'])
    assert.deepEqual(say(text), [], text);
  assert.deepEqual(say('Muse is supported.'), ['muse-hosted']);
  assert.deepEqual(say('Muse and Codex are now supported.').sort(), ['codex-lane', 'muse-hosted']);
  assert.deepEqual(say('Codex lanes are now supported and may be slow.'), ['codex-lane']);
});

test('without a bridge database the failure says what to do (C4)', () => {
  const live = qualifiedRecords();
  const noDb = routeClaimViolations('Claude Code is supported.', live);
  assert.match(noDb[0].hint, /the release check has no bridge database; a qualified claim can only be released after the route's receipts are re-read from the bridge: set DALAN_BRIDGE_DB/);
  assert.equal(routeClaimViolations('Muse is supported.', records)[0].hint, undefined, 'a route that is not marked qualified needs no database hint');
  const note = path.join(scratch, 'qualified.md');
  fs.writeFileSync(note, 'Claude Code is supported.\n');
  const cli = spawnSync(process.execPath, ['scripts/check-release-route-claims.mjs', note], {cwd: root, encoding: 'utf8'});
  assert.equal(cli.status, 1);
  assert.doesNotMatch(cli.stderr, /DALAN_BRIDGE_DB/, 'the repository records are not marked qualified, so no hint');
  assert.match(fs.readFileSync(new URL('qualification/README.md', root), 'utf8'), /no bridge database/);
});

test('a note that claims better capacity needs independently verified installed evidence, and an offline comparison file is not that (C5)', () => {
  const dir = fs.mkdtempSync(path.join(scratch, 'cmp-'));
  fs.mkdirSync(path.join(dir, 'qualification/comparison'), {recursive: true});
  const manifest=fixtureManifest(), evidence=fixtureEvidence(manifest);
  fs.writeFileSync(path.join(dir,'qualification/comparison/manifest.json'),JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir,'qualification/comparison/evidence.json'),JSON.stringify(evidence));
  fs.writeFileSync(path.join(dir,'qualification/comparison/result.json'),
    JSON.stringify(comparisonResult(manifest,evidence,canonicalDigest(manifest),'evidence.json').seal));
  const check = text => { const f = path.join(dir, 'notes.md'); fs.writeFileSync(f, text); return checkRelease({files: [f], root: dir}); };
  // Row fxl-v3-comparison-gates-d (fa23d6170): offline study arithmetic never proves an installed claim, so even a note that cites a
  // sealed passing comparison, or a missing one, is refused with the same code; a note that makes no claim passes.
  const codes = text => check(text).map(v => v.code);
  assert.deepEqual(codes('- Dalan finishes more jobs.\n'), ['installed_comparison_evidence_unverified']);
  assert.deepEqual(codes('- Results come back faster.\n'), ['installed_comparison_evidence_unverified']);
  assert.deepEqual(codes('- Dalan finishes more jobs (qualification/comparison/result.json).\n'), ['installed_comparison_evidence_unverified']);
  assert.deepEqual(codes('- Dalan finishes more jobs (qualification/comparison/missing.json).\n'), ['installed_comparison_evidence_unverified']);
  assert.deepEqual(check('- Fixes a typo in the status message.\n'), []);
});

test('the release gate fails when the version has no changelog section or the database cannot be opened', () => {
  assert.match(checkRelease({version: '0.0.0-none'})[0].text, /no section for version/);
  assert.match(checkRelease({dbFile: path.join(scratch, 'missing.db')})[0].text, /cannot open the bridge database/);
});

test('the release gate passes on this repository\'s current notes and fails on a claim', () => {
  assert.deepEqual(checkRelease(), []);
  const note = path.join(scratch, 'notes.md');
  fs.writeFileSync(note, 'Release 9.9\n\nClaude Code is fully supported.\n');
  const found = checkRelease({files: [note]});
  assert.equal(found.length, 1);
  const cli = spawnSync(process.execPath, ['scripts/check-release-route-claims.mjs', note], {cwd: root, encoding: 'utf8'});
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /without its receipts/);
  const publish = fs.readFileSync(new URL('scripts/publish-dalan.sh', root), 'utf8');
  assert(publish.includes('node scripts/check-release-route-claims.mjs'), 'the publish script must run the route-claim gate');
});


test.after(() => fs.rmSync(scratch, {recursive: true, force: true}));

// ---- wave readiness fixes (F1, F2a, F3, F4, F6) ------------------------------------------------------------------------
test('pairingQualified and qualificationDecision agree on a wave with an activation receipt', () => {
  const wave = ingest({observation: observation({routes: claimed(), runs: [...runs, ...activationRuns()]}), dbFile});
  const workers = wave.records.filter(r => r.route.role === 'worker');
  assert.equal(workers.length, 2);
  for (const r of workers) {
    assert(r.receipts.some(x => x.scenario === 'activation'), `${r.route.route_id} holds an activation receipt`);
    for (const partner of r.route.pairing) assert.deepEqual(pairingQualified(r, partner), {qualified: true, reasons: []}, `${r.route.route_id}+${partner}: ${pairingQualified(r, partner).reasons}`);
    assert.equal(qualificationDecision(r).qualified, true, qualificationDecision(r).reasons.join());
  }
  // The one-job rule still holds for packet scenarios.
  const dots = structuredClone(byId(wave.records, 'chatgpt-dots'));
  const [a, b] = ['submit', 'recover'].map(s => dots.receipts.find(x => x.scenario === s && x.paired_route === 'claude-code-terminal'));
  b.work_id = a.work_id;
  assert.equal(pairingQualified(dots, 'claude-code-terminal').qualified, false);
  assert.equal(qualificationDecision(dots).qualified, false);
});

test('ingest refuses a serving release that is not a 64-hex digest, and takes a per-route map', () => {
  for (const bad of ['0.9.84', 'unknown', 'A'.repeat(64), 'a'.repeat(63)])
    assert.throws(() => ingest({observation: observation({serving_release_id: bad}), dbFile}), /serving_release_id must be a 64-hex digest/, bad);
  assert.throws(() => ingest({observation: observation({serving_release_ids: {'muse-hosted': '0.9.84'}}), dbFile}), /serving_release_ids\.muse-hosted must be a 64-hex digest/);
  assert.throws(() => ingest({observation: observation({serving_release_ids: {'no-such-route': 'b'.repeat(64)}}), dbFile}), /serving_release_ids names unknown route no-such-route/);
  const out = ingest({observation: observation({serving_release_ids: {'muse-hosted': 'b'.repeat(64)}}), dbFile});
  assert.equal(byId(out.records, 'muse-hosted').route.serving_release_id, 'b'.repeat(64));
  assert.equal(byId(out.records, 'chatgpt-dots').route.serving_release_id, RELEASE, 'the single id stays the default');
  assert.equal(byId(out.records, 'claude-code-terminal').route.serving_release_id, RELEASE);
});

test('the README counts and example observation match the code, and the example is accepted by ingest', () => {
  const readme = fs.readFileSync(new URL('qualification/README.md', root), 'utf8');
  const planned = pairings(records).length;
  assert.equal(planned, 8);
  assert.equal(planned * PACKET.length, 40);
  assert.match(readme, /8 pairings x 5 scenarios = 40 runs/);
  assert.doesNotMatch(readme, /four requester\/worker pairings|the wave is ten pairings|make ten runs|ten pairings/);
  const text = readme.match(/### Observation file for `--ingest`[\s\S]*?```json\n([\s\S]*?)\n```/)[1];
  const example = JSON.parse(text.replaceAll('<64 hex>', 'd'.repeat(64)).replaceAll('<40 hex>', 'e'.repeat(40)));
  // The placeholders for the bridge ids stand for real rows: bind each example run to a job the scratch bridge holds.
  const real = id => runs.find(r => r.requester === id.requester && r.worker === id.worker && r.scenario === id.scenario);
  example.runs = example.runs.map(r => ({...r, work_id: real(r).work_id, attempt_id: real(r).attempt_id}));
  assert(example.runs.length > 0);
  const out = ingest({observation: example, dbFile});
  assert.equal(byId(out.records, 'claude-code-terminal').receipts.length, example.runs.length);
  assert.equal(byId(out.records, 'muse-hosted').route.serving_release_id, example.serving_release_ids['muse-hosted']);
  assert.match(readme, /serving_release_ids/);
  assert.match(readme, /worker_release/);
});

test('one job cannot back two packet scenarios in an observation, and ingest says which', () => {
  const [submit, recover] = ['submit', 'recover'].map(s => runs.find(r => r.scenario === s && r.requester === 'claude-code-terminal' && r.worker === 'muse-hosted'));
  const reused = {...recover, work_id: submit.work_id, attempt_id: submit.attempt_id};
  assert.throws(() => ingest({observation: observation({runs: [submit, reused]}), dbFile}), err =>
    /cited for more than one scenario/.test(err.message) && err.message.includes(submit.work_id) && /submit/.test(err.message) && /recover/.test(err.message));
  // The same work in the activation run is the required shape, not a conflict.
  assert.doesNotThrow(() => ingest({observation: observation({routes: claimed(), runs: [...runs, ...activationRuns()]}), dbFile}));
  // The same scenario, cited twice (an adapter case borrowing the submit job), is no conflict either.
  assert.doesNotThrow(() => ingest({observation: observation({runs: [submit, {...submit, adapter_case: null}]}), dbFile}));
});

test('ingest refuses a run whose requester and worker are not one of the planned pairings', () => {
  const base = runs.find(r => r.scenario === 'submit' && r.requester === 'claude-code-terminal' && r.worker === 'muse-hosted');
  const refuses = (run, pattern) => assert.throws(() => ingest({observation: observation({runs: [run]}), dbFile}), pattern);
  refuses({...base, requester: 'codex-lane'}, /not a planned pairing: codex-lane \+ muse-hosted/);
  refuses({...base, requester: 'muse-hosted', worker: 'claude-code-terminal'}, /not a planned pairing: muse-hosted \+ claude-code-terminal/);
  refuses({...base, requester: 't3-child-worker-a'}, /not a planned pairing: t3-child-worker-a \+ muse-hosted/);
  refuses({...base, requester: 'cli', worker: 'mcp-stdio'}, /not a planned pairing: cli \+ mcp-stdio/);
  for (const {requester, worker} of pairings(records)) assert(runs.some(r => r.requester === requester && r.worker === worker));
});

// ---- qualification is decided per wave (no supersede field) ------------------------------------------------------------
// Wave 1 fails its first job (a harness flake); wave 2 re-runs everything under a new wave id and passes.
const WAVE2 = 'wave-fixture-2';
const failFirst = list => list.map((r, i) => i === 0 ? {...r, outcome: 'failed'} : r);
const wave1Failed = () => ingest({observation: observation({runs: failFirst(runs)}), dbFile}).records;
const secondWave = (first, over = {}) => ingest({records: first, observation: observation({wave_id: WAVE2, observed_on: '2026-12-15', ...over}), dbFile});
const failedPair = {requester: runs[0].requester, worker: runs[0].worker};
const reasonsOf = (rec, partner) => (partner ? pairingQualified(rec, partner) : qualificationDecision(rec)).reasons.join('\n');

test('receipts carry their wave id and the serving release of their route', () => {
  const out = ingest({observation: observation({serving_release_ids: {'muse-hosted': 'b'.repeat(64)}}), dbFile}).records;
  for (const r of out) for (const x of r.receipts) {
    assert.equal(x.wave_id, 'wave-fixture');
    assert.equal(x.serving_release_id, r.route.serving_release_id, `${r.route.route_id}/${x.receipt_id}`);
    assert(x.receipt_id.startsWith('wave-fixture/'));
  }
  assert.equal(byId(out, 'muse-hosted').receipts[0].serving_release_id, 'b'.repeat(64));
  assert.equal(byId(out, 'claude-code-terminal').receipts[0].serving_release_id, RELEASE);
  for (const r of out) assert(validate(r), JSON.stringify(validate.errors));
  const bare = structuredClone(byId(out, 'muse-hosted')); delete bare.receipts[0].wave_id;
  assert.equal(validate(bare), false, 'the schema requires a wave id');
  const noRelease = structuredClone(byId(out, 'muse-hosted')); delete noRelease.receipts[0].serving_release_id;
  assert.equal(validate(noRelease), false, 'the schema requires a serving release field');
  assert.match(qualificationDecision(bare).reasons.join(), /needs a wave id/);
});

test('(a) a later wave that passes everything qualifies the route, and the earlier failure stays on record as history', () => {
  const first = wave1Failed();
  assert.equal(byId(first, failedPair.requester).qualification.state, 'failed');
  const out = secondWave(first);
  for (const id of ROUTE_IDS.filter(id => !RESERVED_ROUTES[id])) {
    const r = byId(out.records, id), d = out.decisions.find(d => d.route === id);
    assert.equal(d.qualified, true, `${id}: ${d.reasons}`);
    assert.equal(r.qualification.state, 'passed_for_declared_scope');
    assert.equal(r.route.outcomes.live, 'passed');
    assert(validate(r), JSON.stringify(validate.errors));
    open(db => assert.deepEqual(stateProblems(r, {db, records: out.records}), []));
  }
  for (const id of [failedPair.requester, failedPair.worker]) {
    const r = byId(out.records, id);
    assert(r.receipts.some(x => x.wave_id === 'wave-fixture' && x.outcome === 'failed'), 'the failed receipt stays on record');
    assert.match(reasonsOf(r), /history: wave wave-fixture: .*live outcome failed/);
    assert.equal(out.decisions.find(d => d.route === id).qualified, true, 'history does not block');
  }
  assert.doesNotMatch(reasonsOf(byId(out.records, 'cli')), /history/, 'a route whose first wave passed has no history to cite');
});

test('(b) a failing wave alone does not qualify the route', () => {
  const only = wave1Failed();
  const r = byId(only, failedPair.requester);
  assert.equal(qualificationDecision(r).qualified, false);
  assert.match(reasonsOf(r), /live outcome failed/);
  assert.doesNotMatch(reasonsOf(r), /history/);
  assert.equal(r.qualification.state, 'failed');
});

test('(c) a failed receipt inside the otherwise complete wave blocks that wave', () => {
  const good = byId(qualifiedRecords(), 'claude-code-terminal');
  assert.equal(qualificationDecision(good).qualified, true);
  for (const outcome of ['failed', 'blocked', 'inconclusive']) {
    const extra = {...good.receipts[0], receipt_id: `wave-fixture/extra/${outcome}`, outcome, red_mutation: null};
    const verdict = qualificationDecision({...good, receipts: [...good.receipts, extra]});
    assert.equal(verdict.qualified, false, outcome);
    assert.match(verdict.reasons.join(), new RegExp(`extra/${outcome}: live outcome ${outcome}`));
    assert.doesNotMatch(verdict.reasons.join(), /history/);
  }
  // The same extra failure in an EARLIER wave leaves the route qualified.
  const earlier = {...good.receipts[0], receipt_id: 'wave-old/extra', wave_id: 'wave-old', issued_on: '2026-12-01', outcome: 'failed', red_mutation: null};
  const verdict = qualificationDecision({...good, receipts: [earlier, ...good.receipts]});
  assert.equal(verdict.qualified, true);
  assert.match(verdict.reasons.join('\n'), /^history: wave wave-old: .*extra: live outcome failed$/m);
});

test('(d) a wave that passes under a different serving release than the record names does not qualify, and the reason names both', () => {
  const out = secondWave(wave1Failed(), {serving_release_id: 'b'.repeat(64)}).records;
  const r = structuredClone(byId(out, failedPair.requester));
  assert.equal(qualificationDecision(r).qualified, true, 'the record follows the wave it was built from');
  r.route.serving_release_id = RELEASE;
  const verdict = qualificationDecision(r);
  assert.equal(verdict.qualified, false);
  assert.match(verdict.reasons.join(), new RegExp(`${RELEASE}.*${'b'.repeat(64)}|${'b'.repeat(64)}.*${RELEASE}`));
  assert.match(verdict.reasons.join(), new RegExp(WAVE2));
  const worker = structuredClone(byId(out, failedPair.worker)); worker.route.serving_release_id = RELEASE;
  assert.equal(pairingQualified(worker, failedPair.requester).qualified, false);
  assert.match(reasonsOf(worker, failedPair.requester), new RegExp('b'.repeat(64)));
});

test('(e) pairingQualified judges each caller on its own waves', () => {
  const first = wave1Failed();
  const worker = byId(first, failedPair.worker), other = 'cli';
  assert.equal(pairingQualified(worker, failedPair.requester).qualified, false);
  assert.equal(pairingQualified(worker, other).qualified, true, 'another caller\'s failed wave does not block this pairing');
  // The failed caller re-runs in wave 2: it qualifies, citing wave 1 as history; the other caller is untouched.
  const rerun = secondWave(first, {runs: runs.filter(r => r.requester === failedPair.requester && r.worker === failedPair.worker)}).records;
  const w2 = byId(rerun, failedPair.worker);
  const fixed = pairingQualified(w2, failedPair.requester);
  assert.equal(fixed.qualified, true, fixed.reasons.join());
  assert.match(fixed.reasons.join(), /history: wave wave-fixture: .*live outcome failed/);
  assert.equal(pairingQualified(w2, other).qualified, true);
  assert.doesNotMatch(reasonsOf(w2, other), /history/);
  // Another caller's later passing wave does not help the caller that still fails.
  const helped = secondWave(first, {runs: runs.filter(r => r.requester === other && r.worker === failedPair.worker)}).records;
  const w3 = byId(helped, failedPair.worker);
  assert.equal(pairingQualified(w3, failedPair.requester).qualified, false);
  assert.equal(pairingQualified(w3, other).qualified, true);
  // A failed receipt inside this caller's own qualifying wave blocks it.
  const good = byId(qualifiedRecords(), failedPair.worker);
  const spoiled = {...good, receipts: [...good.receipts, {...good.receipts.find(x => x.paired_route === other), receipt_id: 'wave-fixture/extra', outcome: 'failed', red_mutation: null}]};
  assert.equal(pairingQualified(spoiled, other).qualified, false);
  assert.equal(pairingQualified(spoiled, failedPair.requester).qualified, true);
});

test('(f) a product failure is not specially treated: there is no supersede field', () => {
  const receiptSchema = JSON.parse(fs.readFileSync(new URL('contracts/adapter-qualification.schema.json', root), 'utf8')).properties.receipts.items;
  assert.equal(receiptSchema.additionalProperties, false);
  assert.equal(Object.keys(receiptSchema.properties).some(k => /supersed/i.test(k)), false);
  const r = structuredClone(byId(wave1Failed(), failedPair.requester));
  assert(validate(r), JSON.stringify(validate.errors));
  r.receipts[0].supersedes = 'wave-fixture/some-receipt';
  assert.equal(validate(r), false, 'the schema refuses a receipt that names another receipt it replaces');
  assert.match(qualificationDecision(r).reasons.join(), /unknown field supersedes/);
  // A passing wave 2 qualifies by its own receipts, never by marking wave 1 replaced.
  const out = secondWave(wave1Failed());
  for (const rec of out.records) for (const x of rec.receipts) assert.equal('supersedes' in x, false);
});

test('(g) mergeReceipts is append-only: the first receipt, an idempotent repeat, and refusals on a changed id', () => {
  const base = structuredClone(records.find(r => r.route.route_id === 'claude-code-terminal'));
  const receipt = byId(qualifiedRecords(), 'claude-code-terminal').receipts[0];
  const snapshot = JSON.stringify(base);
  const one = mergeReceipts(base, [receipt]);
  assert.equal(JSON.stringify(base), snapshot, 'the input record is not mutated');
  assert.deepEqual(one.receipts, [receipt]);
  assert.deepEqual({...one, receipts: []}, base, 'every other field is unchanged');
  const again = mergeReceipts(one, [structuredClone(receipt)]);
  assert.deepEqual(again, one, 'the identical receipt is idempotent');
  const failed = {...receipt, outcome: 'failed', red_mutation: null};
  const stored = mergeReceipts(base, [failed]);
  const storedJson = JSON.stringify(stored);
  assert.throws(() => mergeReceipts(stored, [{...failed, outcome: 'passed', red_mutation: receipt.red_mutation}]), /already exists with different content/);
  assert.equal(JSON.stringify(stored), storedJson, 'the stored failure is kept');
  assert.equal(stored.receipts[0].outcome, 'failed');
  assert.throws(() => mergeReceipts(one, [{...receipt, evidence_ref: 'wave-log#other'}]), /already exists with different content/);
  assert.equal(one.receipts[0].evidence_ref, receipt.evidence_ref);
  assert.equal(JSON.stringify(one.receipts), JSON.stringify([receipt]));
  // A new id from a later wave is appended and the old receipts stay as they were.
  const later = {...failed, receipt_id: 'wave-2/x', wave_id: 'wave-2'};
  const both = mergeReceipts(stored, [later]);
  assert.deepEqual(both.receipts.map(x => x.receipt_id), [failed.receipt_id, 'wave-2/x']);
  assert.deepEqual(both.receipts[0], failed);
});

// ---- pairingQualified requires the activation receipt a worker route claims ---------------------------------------------
const committedWave = (extra = []) => ingestObserved({records, observation: observation({runs: [...runs, ...extra]}), dbFile});
const dotActivation = (pair = {}) => activationRuns().filter(r => r.worker === 'chatgpt-dots' && (!pair.requester || r.requester === pair.requester))
  .map(r => ({...r, activated_run: {...r.activated_run, target: 'dot'}}));
test('pairingQualified needs a live activated-run receipt for this caller when the worker route claims activation', () => {
  const bare = committedWave();
  const dots = byId(bare.records, 'chatgpt-dots'), muse = byId(bare.records, 'muse-hosted');
  assert.equal(dots.route.activation_claimed, true);
  for (const caller of dots.route.pairing) {
    const v = pairingQualified(dots, caller);
    assert.equal(v.qualified, false, caller);
    assert.match(v.reasons.join(), /activation/, caller);
  }
  // Muse is poll-only and claims none: the packet alone qualifies each pairing.
  for (const caller of muse.route.pairing) assert.equal(pairingQualified(muse, caller).qualified, true, `${caller}: ${pairingQualified(muse, caller).reasons}`);
  // With the activation receipts the Dots pairings qualify, and the whole-route decision agrees.
  const woken = committedWave(dotActivation());
  const dotsOk = byId(woken.records, 'chatgpt-dots');
  for (const caller of dotsOk.route.pairing) assert.deepEqual(pairingQualified(dotsOk, caller), {qualified: true, reasons: []}, caller);
  assert.equal(qualificationDecision(dotsOk).qualified, true, qualificationDecision(dotsOk).reasons.join());
  // Another caller's activation receipt neither adds to nor subtracts from this pairing.
  const onlyCli = byId(committedWave(dotActivation({requester: 'cli'})).records, 'chatgpt-dots');
  assert.equal(pairingQualified(onlyCli, 'cli').qualified, true);
  assert.equal(pairingQualified(onlyCli, 'claude-code-terminal').qualified, false);
  assert.match(reasonsOf(onlyCli, 'claude-code-terminal'), /activation/);
  // The receipt must be a live, passed, wake-enabled run on this pairing's submitted work, at the claimed target and attempt.
  const edit = fn => { const r = structuredClone(dotsOk); fn(r.receipts.find(x => x.scenario === 'activation' && x.paired_route === 'claude-code-terminal')); return reasonsOf(r, 'claude-code-terminal'); };
  assert.match(edit(x => { x.wake_enabled = false; }), /no live activated-run receipt/);
  assert.match(edit(x => { x.outcome = 'failed'; x.red_mutation = null; }), /live outcome failed/);
  assert.match(edit(x => { x.activated_run.target = 'muse'; }), /activated target "muse" differs from "dot"/);
  assert.match(edit(x => { x.activated_run.attempt_id = 'other'; }), /activated run attempt differs/);
  const otherWork = runs.find(r => r.scenario === 'submit' && r.requester === 'cli' && r.worker === 'chatgpt-dots').work_id;
  assert.match(edit(x => { x.activated_run.work_id = otherWork; x.work_id = otherWork; }), /not bound to the original submitted work/);
  assert.equal(reasonsOf(structuredClone(dotsOk), 'claude-code-terminal'), '');
});

// A route record's note that points at a line of source carries that line's text hash, so an edit above the line
// cannot leave the note pointing at the wrong line without the check naming it.
function citationRoot(files) {
  const dir = fs.mkdtempSync(path.join(scratch, 'cite-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true});
    fs.writeFileSync(path.join(dir, name), typeof text === 'string' ? text : JSON.stringify(text, null, 2) + '\n');
  }
  return dir;
}
const CITED_SOURCE = ['// header', 'export const a = 1;', 'export const b = 2;', 'export const c = 3;', '', 'export const d = 4;', ''].join('\n');
const citedRecord = () => ({
  capabilities: [{name: 'submit_work', evidence_refs: ['src/a.mjs:2', 'scripts/wait-e2e.mjs']}],
  limits: ['Held until the answer arrives (src/a.mjs:3-4) and not before.'],
});
const citationFixture = () => {
  const dir = citationRoot({'src/a.mjs': CITED_SOURCE, 'qualification/routes/x.json': citedRecord(), 'qualification/routes/none.json': {limits: ['no line cited, see src/a.mjs']}});
  assert.equal(rewriteCitations({root: dir}).problems.length, 0);
  assert.deepEqual(checkCitations({root: dir}), []);
  return dir;
};
const readRecord = dir => fs.readFileSync(path.join(dir, 'qualification/routes/x.json'), 'utf8');

test('a line citation without a hash fails and the rewrite command fills it in', () => {
  const dir = citationRoot({'src/a.mjs': CITED_SOURCE, 'qualification/routes/x.json': citedRecord(), 'qualification/routes/none.json': {limits: ['no line cited, see src/a.mjs']}});
  const untouched = fs.readFileSync(path.join(dir, 'qualification/routes/none.json'), 'utf8');
  const before = checkCitations({root: dir}).join('\n');
  assert.match(before, /qualification\/routes\/x\.json/);
  assert.match(before, /src\/a\.mjs:2 has no hash/);
  assert.match(before, /src\/a\.mjs:3-4 has no hash/);
  const {files, problems} = rewriteCitations({root: dir});
  assert.deepEqual(problems, []);
  assert.deepEqual(files, ['qualification/routes/x.json']);
  const hash = citationHash(['export const a = 1;']);
  assert.match(hash, /^[0-9a-f]{12}$/);
  assert(readRecord(dir).includes(`"src/a.mjs:2#${hash}"`), 'the evidence ref keeps its path:line and gains #hash');
  assert(readRecord(dir).includes(`(src/a.mjs:3-4#${citationHash(['export const b = 2;', 'export const c = 3;'])})`), 'a prose range gains #hash inline');
  assert(readRecord(dir).includes('"scripts/wait-e2e.mjs"'), 'a whole-file reference is left alone');
  assert.deepEqual(checkCitations({root: dir}), []);
  assert.equal(fs.readFileSync(path.join(dir, 'qualification/routes/none.json'), 'utf8'), untouched, 'a record with no line citation is not rewritten');
  const again = readRecord(dir);
  assert.deepEqual(rewriteCitations({root: dir}).files, []);
  assert.equal(readRecord(dir), again, 'rewrite twice changes nothing');
});

test('editing the cited line fails and names the record, the citation, the stored hash and the new text', () => {
  const dir = citationFixture();
  const stored = citationHash(['export const a = 1;']);
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), CITED_SOURCE.replace('export const a = 1;', 'export const a = 99;'));
  const [problem, ...rest] = checkCitations({root: dir});
  assert.equal(rest.length, 0, 'only the edited citation fails');
  assert.match(problem, /qualification\/routes\/x\.json/);
  assert.match(problem, /src\/a\.mjs:2/);
  assert(problem.includes(stored), 'names the stored hash');
  assert(problem.includes('export const a = 99;'), 'shows what the line says now');
  assert.match(problem, /--rewrite/);
  assert.deepEqual(rewriteCitations({root: dir}).problems, []);
  assert.deepEqual(checkCitations({root: dir}), [], 'the rewrite command refreshes the hash');
});

test('a line inserted above a citation fails every citation it moves', () => {
  const dir = citationFixture();
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), '// new line\n' + CITED_SOURCE);
  const text = checkCitations({root: dir}).join('\n');
  assert.match(text, /src\/a\.mjs:2/);
  assert.match(text, /src\/a\.mjs:3-4/);
});

test('the rewrite command follows moved text instead of hashing the wrong line in place', () => {
  const dir = citationFixture();
  const before = readRecord(dir);
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), '// new line\n// another\n' + CITED_SOURCE);
  assert.equal(checkCitations({root: dir}).length, 2);
  const {problems, moved} = rewriteCitations({root: dir});
  assert.deepEqual(problems, []);
  assert.equal(moved.length, 2, 'both citations were found again');
  const after = readRecord(dir);
  assert(after.includes(`"src/a.mjs:4#${citationHash(['export const a = 1;'])}"`), 'the line moved by two and kept its hash');
  assert(after.includes(`(src/a.mjs:5-6#${citationHash(['export const b = 2;', 'export const c = 3;'])})`), 'the range moved by two and kept its hash');
  assert.deepEqual(checkCitations({root: dir}), []);
  assert.notEqual(after, before);
});

// A repeated line cannot say which copy a record meant, so the rewrite leaves such a citation alone and says why.
test('the rewrite command refuses to move a citation whose text appears in several places', () => {
  const src = ['function f() {', '  step();', '}', '', 'function g() {', '  step();', '}', ''].join('\n');
  const dir = citationRoot({'src/b.mjs': src, 'qualification/routes/x.json': {evidence_refs: ['src/b.mjs:2']}});
  assert.deepEqual(rewriteCitations({root: dir}).problems, []);
  const stored = readRecord(dir);
  assert(stored.includes(`src/b.mjs:2#${citationHash(['step();'])}`));
  // A line is inserted above: the text is now at two places, 3 and 7.
  fs.writeFileSync(path.join(dir, 'src/b.mjs'), ['// new', ...src.split('\n')].join('\n'));
  const result = rewriteCitations({root: dir});
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /src\/b\.mjs:2 no longer matches its hash and the same text is at 3, 7 in src\/b\.mjs/);
  assert.deepEqual(result.moved, []);
  assert.equal(readRecord(dir), stored, 'the citation is left exactly as it was');
  assert(checkCitations({root: dir}).length > 0, 'and the check still fails until a person points it');
});

test('the rewrite command refuses a tie between two equal copies and a range of closing lines', () => {
  const dir = citationRoot({'src/c.mjs': ['a();', '}', 'b();', '}', 'c();', '}', ''].join('\n'), 'qualification/routes/x.json': {limits: ['see src/c.mjs:4']}});
  rewriteCitations({root: dir});
  const stored = readRecord(dir);
  fs.writeFileSync(path.join(dir, 'src/c.mjs'), ['a();', '}', 'b();', '} // end', 'c();', '}', ''].join('\n'));
  const tie = rewriteCitations({root: dir});
  assert.equal(tie.problems.length, 1, 'two equal copies at the same distance are not a coin toss');
  assert.equal(readRecord(dir), stored);
  const range = citationRoot({'src/d.mjs': ['return 1;', '}', '', 'return 2;', '}', '', ''].join('\n'), 'qualification/routes/x.json': {limits: ['see src/d.mjs:1-3']}});
  rewriteCitations({root: range});
  const rangeStored = readRecord(range);
  fs.writeFileSync(path.join(range, 'src/d.mjs'), ['return 1;', '} // end', '', 'return 2;', '}', '', ''].join('\n'));
  const edited = rewriteCitations({root: range});
  assert.deepEqual(edited.problems, [], 'the edited range has no copy, so it is hashed where it stands and reported');
  assert.equal(edited.rehashed.length, 1);
  assert.notEqual(readRecord(range), rangeStored);
});

test('a copy of the cited text far away still makes the citation ambiguous', () => {
  const lines = ['export const keep = 1;', 'export const mark = 2;', ...Array.from({length: 90}, (_, i) => `// pad ${i}`), 'export const mark = 2;'];
  const dir = citationRoot({'src/e.mjs': lines.join('\n') + '\n', 'qualification/routes/x.json': {limits: ['see src/e.mjs:2']}});
  rewriteCitations({root: dir});
  const stored = readRecord(dir);
  fs.writeFileSync(path.join(dir, 'src/e.mjs'), ['// new', ...lines].join('\n') + '\n');
  const result = rewriteCitations({root: dir});
  assert.equal(result.problems.length, 1, 'the copy 90 lines away counts: the file holds the text twice');
  assert.match(result.problems[0], /at 3, 94 in src\/e\.mjs/);
  assert.equal(readRecord(dir), stored);
});

test('a move of more than 60 lines is hashed in place and reported, not followed', () => {
  const dir = citationFixture();
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), CITED_SOURCE.replace('export const a = 1;', 'export const a = 7;') + Array.from({length: 80}, (_, i) => `// pad ${i}`).join('\n') + '\nexport const a = 1;\n');
  const {moved, rehashed} = rewriteCitations({root: dir});
  assert.equal(moved.filter(m => /src\/a\.mjs:2 /.test(m)).length, 0);
  assert(rehashed.some(r => /src\/a\.mjs:2 was hashed where it stands/.test(r)), 'the report says it was not followed');
});

test('the rewrite command hashes in place when the cited text is gone', () => {
  const dir = citationFixture();
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), CITED_SOURCE.replace('export const a = 1;', 'export const a = 99;'));
  const {moved, rehashed} = rewriteCitations({root: dir});
  assert.deepEqual(moved, [], 'nothing to follow');
  assert.equal(rehashed.length, 1, 'and the report says the citation was hashed where it stands');
  assert(readRecord(dir).includes(`"src/a.mjs:2#${citationHash(['export const a = 99;'])}"`));
});

test('a citation to a missing file or a line past the end of the file fails', () => {
  const dir = citationFixture();
  fs.writeFileSync(path.join(dir, 'qualification/routes/y.json'), JSON.stringify({evidence_refs: ['src/gone.mjs:3#aaaaaaaaaaaa', 'src/a.mjs:40#aaaaaaaaaaaa', 'src/a.mjs:4-9#aaaaaaaaaaaa', 'src/a.mjs:0#aaaaaaaaaaaa']}));
  const text = checkCitations({root: dir}).join('\n');
  assert.match(text, /qualification\/routes\/y\.json.*src\/gone\.mjs:3.*does not exist/);
  assert.match(text, /src\/a\.mjs:40.*past the end/);
  assert.match(text, /src\/a\.mjs:4-9.*past the end/);
  assert.match(text, /src\/a\.mjs:0.*line numbers start at 1/);
  const {problems} = rewriteCitations({root: dir});
  assert.equal(problems.length, 4, 'the rewrite command refuses to hash what it cannot read');
  assert(fs.readFileSync(path.join(dir, 'qualification/routes/y.json'), 'utf8').includes('src/gone.mjs:3#aaaaaaaaaaaa'), 'and leaves the citation as it was');
});

test('a citation to a blank line fails, and text that is not a repository path is not a citation', () => {
  const dir = citationFixture();
  fs.writeFileSync(path.join(dir, 'qualification/routes/z.json'), JSON.stringify({limits: ['blank src/a.mjs:5', 'served on localhost:8080 and example.com:443 at 12:30']}));
  const problems = checkCitations({root: dir});
  assert.equal(problems.length, 1);
  assert.match(problems[0], /src\/a\.mjs:5.*blank line/);
});

test('every committed route record cites source lines that still say what they said', () => {
  assert.deepEqual(checkCitations({root: fileURLToPath(root)}), []);
});

test('the committed T3 child records carry a complete live wave and qualify', () => {
  for (const id of LIVE_QUALIFIED) {
    const r = committedRecords.find(x => x.route.route_id === id);
    assert(validate(r), JSON.stringify(validate.errors));
    assert.equal(r.qualification.state, 'passed_for_declared_scope');
    assert.deepEqual(stateProblems(r), []);
    assert(qualificationDecision(r).qualified, id);
  }
});
