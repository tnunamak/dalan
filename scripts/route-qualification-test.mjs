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
import {DatabaseSync} from 'node:sqlite';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {Store} from '../src/store.mjs';
import {parseWorkers} from '../src/workers.mjs';
import {
  ROUTE_IDS, PACKET, ROUTE_CAPABILITIES, REQUESTER_PAIRINGS, loadRouteRecords, capabilityProblems, qualificationDecision, stateProblems, routeClaimViolations, changelogSection,
} from '../qualification/route-records.mjs';
import {ingest, pairings, wavePlan, mergeReceipts, liveReceipts, probesFor, runProbes} from './live-trial/route-wave.mjs';
import {checkRelease} from './check-release-route-claims.mjs';

const root = new URL('..', import.meta.url);
const ajv = new Ajv({allErrors: true}); addFormats(ajv);
const validate = ajv.compile(JSON.parse(fs.readFileSync(new URL('contracts/adapter-qualification.schema.json', root), 'utf8')));
const records = loadRouteRecords();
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
  const store = new Store(dbFile, {workers, capacity: 8, destinationProfile: () => workers});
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
      runs.push({requester, worker, scenario, work_id: id, attempt_id: attempt, outcome: 'passed', evidence_ref: `wave-log#${id}`, wake_enabled: false});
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

test('a complete live wave bound to the store qualifies every route, and the records validate', () => {
  const out = ingest({observation: observation(), dbFile});
  for (const r of out.records) assert(validate(r), JSON.stringify(validate.errors));
  for (const r of out.records.filter(r => r.route.route_id !== 'codex-lane')) {
    assert.equal(r.qualification.state, 'passed_for_declared_scope');
    assert.equal(r.qualification.evidence_level, 'live_host');
    assert.equal(r.route.outcomes.live, 'passed');
  }
  assert.deepEqual(out.decisions.filter(d => d.qualified).map(d => d.route).sort(), [...ROUTE_IDS].filter(id => id !== 'codex-lane').sort());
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

test('a missing exact serving release leaves a route unqualified', () => {
  const out = ingest({observation: observation({serving_release_id: 'unknown'}), dbFile});
  for (const r of out.records) {
    assert.notEqual(r.qualification.state, 'passed_for_declared_scope');
    assert.match(qualificationDecision(r).reasons.join(), /no exact serving release id/);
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
  assert(earned.decisions.filter(d => d.route !== 'codex-lane').every(d => d.qualified), JSON.stringify(earned.decisions));
  for (const r of earned.records) { assert(validate(r), JSON.stringify(validate.errors)); assert.equal(r.activation, 'native_endpoint'); }
  // The activated run must be on the original submitted work and the claimed target.
  const wrongTarget = ingest({observation: observation({routes: claimed('t3:other'), runs: [...runs, ...activationRuns()]}), dbFile});
  assert.match(qualificationDecision(wrongTarget.records[0]).reasons.join(), /differs from "t3:other"/);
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
  assert.match(run.stdout, /no route qualified/);
  const written = loadRouteRecords(new URL(`file://${out}/`));
  assert.deepEqual(written.map(r => r.route.route_id).sort(), [...ROUTE_IDS].sort());
  for (const r of written) {
    assert(validate(r), JSON.stringify(validate.errors));
    const reserved = r.route.route_id === 'codex-lane'; // no fixture or live run is made for the reserved Codex caller
    assert.equal(r.route.outcomes.fixture, reserved ? 'not_run' : 'passed');
    assert.equal(r.route.outcomes.live, 'not_run');
    assert.equal(r.qualification.state, 'not_run');
    assert.equal(r.qualification.evidence_level, reserved ? 'documentation' : 'actual_store_integration');
    assert.equal(r.receipts.length, r.route.route_id === 'codex-lane' ? 0 : PACKET.length * r.route.pairing.length);
    assert(r.receipts.every(x => x.outcome_kind === 'fixture' && x.issuer.startsWith('fixture:') && x.store_binding.method === 'fixture_db_copy'));
    if (r.receipts.length) assert.deepEqual(new Set(r.receipts.map(x => x.paired_route)), new Set(r.route.pairing));
    assert.deepEqual(stateProblems(r), []);
    assert(!qualificationDecision(r).qualified);
  }
  // The fixtures carried a distinct fixture per scenario, so the receipts name more than one run of work.
  assert(new Set(written[0].receipts.map(x => x.work_id)).size > 1);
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
  for (const r of ingest({observation: oneJob, dbFile}).records.filter(r => r.route.route_id !== 'codex-lane')) assert.match(qualificationDecision(r).reasons.join(), /cited for more than one scenario/);
  const lonely = runs.find(r => r.scenario === 'submit');
  assert.throws(() => ingest({observation: observation({runs: [{...lonely, scenario: 'clarification'}]}), dbFile}), /no answered question/);
  const dup = liveReceipts(records, observation(), new DatabaseSync(dbFile, {readOnly: true})).get('claude-code-terminal');
  assert.throws(() => mergeReceipts(records.find(r => r.route.route_id === 'claude-code-terminal'), [...dup, {...dup[0], outcome: 'failed'}]), /appears twice/);
});

test('a live receipt cannot be replaced by a later wave reusing its id', () => {
  const failed = ingest({observation: observation({runs: runs.map((r, i) => i === 0 ? {...r, outcome: 'failed'} : r)}), dbFile}).records;
  assert.throws(() => mergeReceipts(byId(failed, 'claude-code-terminal'),
    liveReceipts(records, observation(), new DatabaseSync(dbFile, {readOnly: true})).get('claude-code-terminal')), /appears twice with different content|already exists with different content/);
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
  for (const text of ['Claude Code is not supported yet.', 'Codex stays unqualified for this release.', 'Cursor is supported.',
    'Cursor is supported; Muse is not.', 'No route is supported, including Muse.', 'Claude Desktop is supported.', 'Muse is unsupported.'])
    assert.deepEqual(say(text, none), [], text);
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
