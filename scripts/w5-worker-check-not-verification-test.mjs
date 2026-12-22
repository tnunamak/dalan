// W5-09: the worker supplies bytes and claims; its own passing run_check on the mutable workspace, a worker test log and a result
// that says "all tests pass" are never read as independent verification by any owner-facing reader.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { workerCheckPin } from '../src/worker-check-pin.mjs';
import { deriveResultFields, describeHostCheckObservations, HOST_CHECK_EVIDENCE_SCOPE } from '../src/delegated-result-fields.mjs';
import { verificationEvidence, verificationLines, readJobVerification } from '../src/forge-verification.mjs';
import { formatGetSummary } from '../src/get-summary.mjs';
import { useStates, formatUseStates } from '../src/owner-use.mjs';
import { inboxItem, formatInbox, buildInbox } from '../src/inbox.mjs';
import { materialize } from '../src/patch-apply.mjs';

const REPO = 'example-owner/example-repo', ID = 'req_w5_worker_check_01', PATCH = 'c'.repeat(64), BASE = 'e'.repeat(40);
const CLAIM = 'All tests pass. I ran npm test and everything is green; this change is verified and checked.';
const workerCheckRow = { check_id: 'unit', phase: 'check', status: 'completed', exit_code: 0, diff_sha256: PATCH, evidence_scope: HOST_CHECK_EVIDENCE_SCOPE };
// A worker's run_check passed on exactly the delivered diff, a worker test log says exit 0, and the result text claims success.
// The owner plan was never recorded, so nothing independent ran.
const notRun = { state: 'not_run', reason: 'owner_plan_not_recorded', plan: null, checks: [], acceptance: [] };
const job = (result = CLAIM) => ({ request_id: ID, status: 'finished', target_worker: 'w', assignment: { execution_scope: 'implementation', inputs: [{ github_repo: REPO, base_sha: BASE }] },
  worker_runs: [{ command: 'npm test', exit_code: 0, output_tail: 'ok 12 tests passed', kind: 'check' }],
  checks: [{ ...workerCheckRow, evidence: JSON.stringify({ phase: 'check' }) }],
  report: { outcome: 'completed', receipt_id: 'rcpt1', summary: 'tests pass', result, created_at: '2026-12-14T12:00:00.000Z',
    workspace_evidence: { base_sha: BASE, patch_artifact: { artifact_id: 'art', size: 10, sha256: PATCH }, checks: [workerCheckRow] },
    delegated_result: { verification: notRun, check_evidence_scope: HOST_CHECK_EVIDENCE_SCOPE, ...describeHostCheckObservations([{ ...workerCheckRow, diff_relation: 'delivered' }], {}) } } });

const independent = /\b(bridge_verified|forge_ci)\b|Verification: (passed|verified)|Checked: (?!not_run)|verified yes/;

test('the Store derives not_run from a worker run_check and worker-issued rows', () => {
  const fields = deriveResultFields({ legacyOutcome: 'completed', hasCandidate: true, candidateDigest: PATCH, plan: { id: 'p', version: 1, checks: ['unit'] },
    bridgeChecks: [{ issuer: 'worker_run_check', checkId: 'unit', runId: 'r1', candidateDigest: PATCH, planId: 'p', planVersion: 1, state: 'passed' },
      { issuer: 'worker', checkId: 'unit', runId: 'r2', candidateDigest: PATCH, planId: 'p', planVersion: 1, state: 'passed' }] });
  assert.equal(fields.verification.state, 'not_run');
  const observed = describeHostCheckObservations([{ ...workerCheckRow, diff_relation: 'delivered' }], { verification: notRun });
  assert.equal(observed.check_evidence_scope, HOST_CHECK_EVIDENCE_SCOPE);
  assert.match(observed.checks_summary, /^Workspace check observations, not candidate verification/);
  assert.doesNotMatch(observed.checks_summary, /passed/);
});

test('verification evidence, the human get, and the inbox keep worker evidence as the worker\'s', () => {
  for (const j of [job(), job('Everything passes, 100% verified.'), { ...job(), checks: [], report: { ...job().report, workspace_evidence: { ...job().report.workspace_evidence, checks: [] } } }]) {
    const view = verificationEvidence(j, { forge: { reason: 'not_published' } });
    assert.equal(view.label, 'not_run');
    assert.equal(view.state, 'not_run');
    assert.deepEqual(view.evidence.map(e => e.label), ['worker_attested']);
    assert.equal(view.evidence[0].state, 'reported');
    assert.equal(readJobVerification({ ...j, report: { ...j.report } }, {})?.label, 'not_run');
    const lines = verificationLines(view);
    assert.match(lines[0], /^Checked: not_run/);
    const text = formatGetSummary({ ...j, verification_evidence: view, use_states: { stale: { value: false }, unread: { value: true }, fetched: { value: false }, verified: { value: false }, landed: { value: false }, used: { value: false } } }, { id: ID, cli: 'dalan' });
    assert.doesNotMatch(text.replace(CLAIM, '').replace('Everything passes, 100% verified.', ''), independent);
    assert.match(text, /worker runs \(worker_reported, not checked by the bridge\)/);
    assert.match(text, /Use: .*verified no/);
  }
  const item = inboxItem({ request_id: ID, status: 'finished', inbox: { target_worker: 'w', brief: 'do it', outcome: 'completed', finished_at: '2026-12-14T12:00:00.000Z', consumed: false, decision: null } });
  const inbox = buildInbox([{ request_id: ID, status: 'finished', inbox: { target_worker: 'w', brief: 'do it', outcome: 'completed', finished_at: '2026-12-14T12:00:00.000Z', consumed: false, decision: null } }], {});
  assert.doesNotMatch(JSON.stringify(item) + formatInbox(inbox), /verif|passed|checked/i);
});

test('use_states.verified stays false until the bridge verdict passes', () => {
  const db = { prepare: () => ({ get: () => undefined }) };
  const j = job();
  const states = useStates(db, { id: ID, status: 'finished', report: j.report, events: [] });
  assert.equal(states.verified.value, false);
  assert.match(formatUseStates(states), /verified no/);
  const passed = useStates(db, { id: ID, status: 'finished', report: { delegated_result: { verification: { ...notRun, state: 'passed', checks: [] } } }, events: [] });
  assert.equal(passed.verified.value, true);
});

test('publication refuses a job whose only evidence is the worker\'s own check', async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'w5-09-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  const grantFile = path.join(dir, 'materialize.json');
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', audience: 'public', mode: 'per_pr', grant: ['repo:' + REPO], draft: true }), { mode: 0o600 });
  const got = job(); got.publication_authority = { relationship_id: 'rel1', publish_grant: ['repo:' + REPO] };
  const out = await materialize({ id: ID, got, dir, grantFile, approve: true, dryRun: true, download: async () => { throw new Error('must not download'); } });
  assert.equal(out.outcome, 'refused_before_write');
  assert.notEqual(out.reason, undefined);
  assert.equal(out.published, false);
  assert.equal(out.decision.needs_approval, false);
  assert.equal(out.reason, 'check_receipt_absent');
});

test('exact pin checks floor a fractional budget without exceeding it',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-pin-budget-'));
  try {
    const git=(...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8'}).trim();
    git('init','-q');
    fs.writeFileSync(path.join(dir,'fixture.txt'),'fixture');
    git('add','fixture.txt');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-qm','fixture');
    const pin=git('rev-parse','HEAD'), fields={request_id:'req_fixture',claim_id:'claim_fixture',repository:'example/fixture',selector:'fixture'};
    let calls=0;
    const result=workerCheckPin(dir,pin,{...fields,deadlineMs:10_000,now:()=>calls++?0.25:0});
    assert.equal(result.state,'exact_source_resolved');
    calls=0;
    const spent=workerCheckPin(dir,pin,{...fields,deadlineMs:1,now:()=>calls++?0.25:0});
    assert.equal(spent.state,'worker_checkout_verification_unavailable');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
