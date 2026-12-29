import {fixtureMaterialize} from './lib/w4-publication-fixture.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { materialize } from '../src/patch-apply.mjs';
import { encodePublicationRef } from '../src/publication-ref.mjs';
import { autoDraftOf, loadStewardPolicy, validateStewardPolicy } from '../src/steward-policy.mjs';
import { acquirePassLock, openRecord, readLastPass } from '../src/steward-record.mjs';
import { checkKey, requestIdFor, runStewardPass } from '../src/steward.mjs';
import { baseTipOrNull, buildFixCommit, changesOnBase, publisherRefusal } from '../src/steward-git.mjs';
import { failureBrief, failureExcerpt, isStandIn, normalizeCheck } from '../src/steward-github.mjs';
import { stripAbsolutePaths } from '../src/redaction.mjs';
import { createStewardOps, stewardCommand, submitFailure } from '../src/steward-cli.mjs';
import { ownerStatuses, scanOwnerReceipts } from '../src/steward-receipts.mjs';
import { ownerReceiptFile } from '../src/paths.mjs';
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { testLedger } from './lib/test-ledger.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-steward-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let counter = 0;
const scratch = name => { const dir = path.join(tmp, `${name}-${++counter}`); fs.mkdirSync(dir, { recursive: true }); return dir; };
const sha = seed => createHash('sha1').update(String(seed)).digest('hex');
const REPO = 'acme/widget';

// ---------------------------------------------------------------- policy

const baseDoc = () => ({ schema_version: 1, publish_since: '2026-12-01T00:00:00Z', repos: { [REPO]: { clone: '/work/widget', publish: true } } });
const mutate = change => { const doc = baseDoc(); change(doc); return doc; };

test('the policy refuses what it cannot trust and says how to fix it', () => {
  const cases = [
    ['policy.extra', doc => { doc.extra = 1; }],
    ['schema_version', doc => { doc.schema_version = 2; }],
    ['publish_since', doc => { doc.publish_since = 'yesterday'; }],
    ['repos', doc => { doc.repos = {}; }],
    ['repos.nope', doc => { doc.repos = { nope: { clone: '/x', publish: true } }; }],
    ['clone', doc => { doc.repos[REPO].clone = 'work/widget'; }],
    ['clone', doc => { doc.repos[REPO].clone = '/work/../widget'; }],
    ['publish', doc => { delete doc.repos[REPO].publish; }],
    ['repos.acme/widget.workers', doc => { doc.repos[REPO].workers = []; }],
    ['decide_merged', doc => { doc.repos[REPO].decide_merged = 'yes'; }],
    ['pr_base', doc => { doc.repos[REPO].pr_base = 'a..b'; }],
    ['pr_base', doc => { doc.repos[REPO].pr_base = '--force'; }],
    ['base_advance', doc => { doc.repos[REPO].base_advance = 'always'; }],
    ['exclude', doc => { doc.repos[REPO].exclude = 'draft-*'; }],
    ['exclude', doc => { doc.repos[REPO].exclude = ['']; }],
    ['exclude', doc => { doc.repos[REPO].exclude = ['has space']; }],
    ['exclude', doc => { doc.repos[REPO].exclude = ['a'.repeat(129)]; }],
    ['exclude', doc => { doc.repos[REPO].exclude = ['dir/*']; }],
    ['repair.speed', doc => { doc.repos[REPO].repair = { worker: 'builder', execution: 'host', max_fix_attempts: 3, speed: 1 }; }],
    ['repair.worker', doc => { doc.repos[REPO].repair = { worker: 'Builder!', execution: 'host', max_fix_attempts: 3 }; }],
    ['repair.execution', doc => { doc.repos[REPO].repair = { worker: 'builder', execution: 'cloud', max_fix_attempts: 3 }; }],
    ['max_fix_attempts', doc => { doc.repos[REPO].repair = { worker: 'builder', execution: 'host', max_fix_attempts: 0 }; }],
    ['max_fix_attempts', doc => { doc.repos[REPO].repair = { worker: 'builder', execution: 'host', max_fix_attempts: 11 }; }],
    ['max_fix_attempts', doc => { doc.repos[REPO].repair = { worker: 'builder', execution: 'host', max_fix_attempts: 1.5 }; }],
  ];
  for (const [field, change] of cases) {
    assert.throws(() => validateStewardPolicy(mutate(change)), error => error.message.includes(field) && /Fix: /.test(error.message), field);
  }
  assert.throws(() => validateStewardPolicy([]), /one JSON object/);
  const ok = validateStewardPolicy(mutate(doc => { doc.repos[REPO].pr_base = 'ship'; doc.repos[REPO].exclude = ['draft-notes-*']; doc.repos[REPO].repair = { worker: 'builder', execution: 'none', max_fix_attempts: 10 }; }));
  assert.deepEqual(ok.repos[REPO], { clone: '/work/widget', publish: true, decide_merged: true, pr_base: 'ship', exclude: ['draft-notes-*'], repair: { worker: 'builder', execution: 'none', max_fix_attempts: 10 } });
  assert.equal(validateStewardPolicy(baseDoc()).repos[REPO].decide_merged, true);
});

test('the policy file follows the rules of the grant file', () => {
  const dir = scratch('policy'), file = path.join(dir, 'steward.json');
  assert.equal(loadStewardPolicy(file), null);
  const text = JSON.stringify(baseDoc());
  fs.writeFileSync(file, text, { mode: 0o600 });
  const loaded = loadStewardPolicy(file);
  assert.equal(loaded.policy_sha256, createHash('sha256').update(text).digest('hex'));
  assert.equal(loaded.publish_since, '2026-12-01T00:00:00Z');
  fs.chmodSync(file, 0o644);
  assert.throws(() => loadStewardPolicy(file), /mode 0600/);
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, '{nope', { mode: 0o600 });
  assert.throws(() => loadStewardPolicy(file), /not valid JSON/);
  fs.writeFileSync(file, JSON.stringify({ ...baseDoc(), pad: 'x'.repeat(17000) }), { mode: 0o600 });
  assert.throws(() => loadStewardPolicy(file), /larger than/);
  const link = path.join(dir, 'link.json');
  fs.writeFileSync(path.join(dir, 'real.json'), text, { mode: 0o600 });
  fs.symlinkSync(path.join(dir, 'real.json'), link);
  assert.throws(() => loadStewardPolicy(link), /symlink/);
});

// ---------------------------------------------------------------- a fake world for the pass

const policyOf = repos => ({ ...validateStewardPolicy({ schema_version: 1, publish_since: '2026-12-01T00:00:00Z', repos }), policy_sha256: 'policy-1' });
const repoEntry = (extra = {}) => ({ clone: '/work/widget', publish: true, ...extra });
const repair = (extra = {}) => ({ worker: 'builder', execution: 'host', max_fix_attempts: 2, ...extra });
const finishedJob = (id, { repo = REPO, at = '2026-12-10T00:00:00.000Z', scope = 'implementation', base = sha('base') } = {}) => ({
  request_id: id, status: 'finished', target_worker:'builder', execution:'host', assignment: { inputs: [{ github_repo: repo, base_sha: base }], execution_scope: scope, scope_paths:['src/widget.js'] },
  report: { outcome: 'completed', created_at: at, workspace_evidence: { base_sha: base, patch_artifact: { artifact_id: `art_${id}`, size: 10, sha256: 'f'.repeat(64) } } } });
const check = (name, state = 'failed', workflow = null) => ({ name, workflow, state, detailsUrl: null, jobId: '1' });
const pull = (id, headSha, extra = {}) => ({ number: 1, head: `dalan/${id}`, headSha, base: 'main', state: 'open', merged: false, mergeable: 'mergeable', url: `https://github.com/${REPO}/pull/${extra.number ?? 1}`, checks: [], ...extra });

function world({ repos, start = '2026-12-14T00:00:00Z' }) {
  const w = { clock: new Date(start), jobs: new Map(), owned: new Set(), pulls: new Map(), baseFailing: new Set(), calls: { materialize: [], submit: [], applyFix: [], decide: [], integrated: [], baseFailures: [], failureBrief: 0, getJob: [], scan: [], mergeInputs: [], changesOnBase: [] },
    baseTip: sha('base-tip-1'), closedBaseTip: sha('closed-base-1'), evidence: true, onBase: false,
    grant: 'grant-1', submitted: new Map(), nextPr: 1, failSubmit: 0 };
  w.policy = policyOf(repos);
  w.dir = scratch('record');
  w.record = openRecord(w.dir, { now: () => w.clock });
  w.addJob = job => { w.jobs.set(job.request_id, job); w.owned.add(job.request_id); return job; };
  w.advance = ms => { w.clock = new Date(w.clock.getTime() + ms); };
  w.materializeImpl = async ({ id }) => {
    const number = w.nextPr++;
    return { published: true, pr_url: `https://github.com/${REPO}/pull/${number}`, branch: `dalan/${id}`, verified_head_sha: sha(`head-${id}`) };
  };
  w.applyImpl = async ({ expectedSha }) => ({ sha: sha(`fixed-${expectedSha}-${w.calls.applyFix.length}`), ready: true });
  w.ops = {
    scanReceipts: async ({ sinceMs, settled }) => { w.calls.scan.push({ sinceMs, settled }); return [...w.jobs.keys()].filter(id => !settled.has(id)).map(id => ({ id, capability: 'c'.repeat(64) })); },
    statuses: async items => items.map(item => ({ id: item.id, status: w.jobs.get(item.id).status })),
    getJob: async id => { w.calls.getJob.push(id); if (!w.jobs.has(id)) throw Object.assign(new Error(`no job ${id}`), { local_code: 'unknown_request' }); return structuredClone(w.jobs.get(id)); },
    getPull: async (repo, number) => (w.pulls.get(repo) ?? []).find(item => item.number === number) ?? null,
    owns: id => w.owned.has(id),
    listPulls: async repo => structuredClone(w.pulls.get(repo) ?? []),
    baseFailures: async (repo, branch) => { w.calls.baseFailures.push([repo, branch]); return w.baseFailing; },
    failureBrief: async () => { w.calls.failureBrief++; return w.evidence ? { text: 'FAILED: expected 1 to equal 2 at src/a.test.js:3', evidence: true } : { text: '### unit\n(the log could not be read: HTTP 404)', evidence: false }; },
    baseTip: async () => { w.calls.baseTip = (w.calls.baseTip ?? 0) + 1; return w.closedBaseTip; },
    changesOnBase: async (repo, entry, item, tip) => { w.calls.changesOnBase.push(item.number); assert.equal(tip, w.closedBaseTip); return w.onBase; },
    grantFingerprint: () => w.grant,
    materialize: async args => { w.calls.materialize.push(args); return w.materializeImpl(args); },
    buildFix: async args => { w.calls.applyFix.push(args); return w.applyImpl(args); },
    submit: async ({ payload, worker, execution }) => {
      w.calls.submit.push({ payload, worker, execution });
      if (w.failSubmit-- > 0) throw new Error('bridge is not running');
      const body = JSON.parse(payload), existing = w.submitted.get(body.request_id);
      if (existing && existing !== payload) throw new Error('same request ID with a different job');
      w.submitted.set(body.request_id, payload);
      if (!w.jobs.has(body.request_id)) { w.jobs.set(body.request_id, { request_id: body.request_id, status: 'queued', assignment: { inputs: body.inputs } }); w.owned.add(body.request_id); }
    },
    decide: async (id, word, note) => { w.calls.decide.push([id, word, note]); },
    integrated: async (id, revision, receipt) => { w.calls.integrated.push([id, revision, receipt]); },
  };
  w.pass = (options = {}) => runStewardPass({ policy: w.policy, record: w.record, ops: w.ops, now: () => w.clock, ...options });
  w.finishFix = (fixId, base) => { const job = finishedJob(fixId, { base, at: '2026-12-14T01:00:00.000Z' }); w.jobs.set(fixId, job); };
  w.rows = () => w.record.all().filter(row => row.action !== 'pr_state').map(row => `${row.key}=${row.state}`);
  return w;
}
const publishAndWatch = async (w, id, extra = {}) => {
  w.addJob(finishedJob(id));
  await w.pass();
  const head = sha(`head-${id}`);
  w.pulls.set(REPO, [pull(id, head, extra)]);
  return head;
};

// ---------------------------------------------------------------- publish

test('a finished patch is published once and never twice', async () => {
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.addJob(finishedJob('job-alpha-1'));
  const first = await w.pass();
  assert.deepEqual(w.calls.materialize.map(({recordPrepared,...rest})=>rest), [{ id: 'job-alpha-1', clone: '/work/widget', prBase: null, byName: true }]);
  assert.equal(first.counts.published, 1);
  assert.match(first.actions[0].result, /published https:\/\/github.com\/acme\/widget\/pull\/1/);
  assert.ok(w.record.isPushed(REPO, 1, sha('head-job-alpha-1')));
  const second = await w.pass();
  assert.equal(w.calls.materialize.length, 1);
  assert.deepEqual(second.actions, []);
  assert.deepEqual(second.errors, []);
});

test('publish skips what is not the steward\'s to publish', async () => {
  const w = world({ repos: { [REPO]: repoEntry(), 'acme/quiet': repoEntry({ publish: false }) } });
  w.addJob(finishedJob('job-too-old', { at: '2026-11-30T23:59:59.000Z' }));
  w.addJob(finishedJob('steward-fix-1-abcdef0'));
  w.addJob(finishedJob('steward-merge-1-abcdef0'));
  w.addJob(finishedJob('job-readonly', { scope: 'read-only' }));
  w.addJob(finishedJob('job-quiet-repo', { repo: 'acme/quiet' }));
  w.addJob(finishedJob('job-other-repo', { repo: 'someone/else' }));
  w.addJob({ ...finishedJob('job-running'), status: 'claimed' });
  w.addJob({ ...finishedJob('job-revised'), revised_by: { request_id: 'job-newer-1' } });
  w.addJob({ ...finishedJob('job-nopatch'), report: { outcome: 'completed', created_at: '2026-12-10T00:00:00.000Z', workspace_evidence: {} } });
  const pass = await w.pass();
  assert.deepEqual(w.calls.materialize, []);
  assert.deepEqual(pass.actions, []);
});

test('pr_base reaches publication, and exclude patterns hold a job back without ending it', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ pr_base: 'ship', exclude: ['draft-notes-*', 'exact-id-1'] }) } });
  w.addJob(finishedJob('draft-notes-7'));
  w.addJob(finishedJob('exact-id-1'));
  w.addJob(finishedJob('job-keep-1'));
  const pass = await w.pass();
  assert.deepEqual(w.calls.materialize.map(({recordPrepared,...rest})=>rest), [{ id: 'job-keep-1', clone: '/work/widget', prBase: 'ship', byName: true }]);
  assert.deepEqual(pass.actions.filter(item => item.result === 'excluded').map(item => item.object).sort(), ['draft-notes-7', 'exact-id-1']);
  assert.equal(w.record.get('publish:draft-notes-7'), null);
  assert.equal(w.record.get('excluded:draft-notes-7').action, 'excluded');
  // Removing the pattern publishes them later: exclusion was never a terminal outcome.
  w.policy = policyOf({ [REPO]: repoEntry({ pr_base: 'ship', exclude: ['exact-id-1'] }) });
  await w.pass();
  assert.deepEqual(w.calls.materialize.map(call => call.id), ['job-keep-1', 'draft-notes-7']);
  assert.equal(w.record.get('excluded:draft-notes-7'), null);
  assert.equal(w.record.get('publish:draft-notes-7').state, 'done');
});

test('a refusal that can change is retried when a file changes or after an hour; one that cannot is final', async () => {
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.addJob(finishedJob('job-grant-1'));
  w.materializeImpl = async () => ({ published: false, decision: { reason: 'no_standing_grant' } });
  await w.pass();
  assert.equal(w.record.get('publish:job-grant-1').state, 'retry');
  w.advance(30 * 60 * 1000);
  const waiting = await w.pass();
  assert.equal(w.calls.materialize.length, 1);
  assert.equal(waiting.actions[0].result, 'waiting_to_retry');
  // The owner edits the grant file: the next pass tries again at once.
  w.grant = 'grant-2';
  await w.pass();
  assert.equal(w.calls.materialize.length, 2);
  // Without a change it still tries again after an hour.
  w.advance(61 * 60 * 1000);
  w.materializeImpl = async ({ id }) => ({ published: true, pr_url: `https://github.com/${REPO}/pull/9`, verified_head_sha: sha(id) });
  await w.pass();
  assert.equal(w.calls.materialize.length, 3);
  assert.equal(w.record.get('publish:job-grant-1').state, 'done');

  for (const [reason, terminal] of [['relationship_ended', true], ['patch_outside_scope', true], ['report_not_completed', true], ['candidate_root_ancestor_untrusted', true], ['check_receipt_absent', true], ['check_failed', true], ['no_work_grant', false], ['per_pr_approval_required', false]]) {
    const v = world({ repos: { [REPO]: repoEntry() } });
    v.addJob(finishedJob(`job-${reason}`));
    v.materializeImpl = async () => ({ published: false, decision: { reason } });
    await v.pass();
    assert.equal(v.record.get(`publish:job-${reason}`).state, terminal ? 'terminal' : 'retry', reason);
    v.advance(3 * 3600 * 1000);
    v.grant = 'changed';
    await v.pass();
    assert.equal(v.calls.materialize.length, terminal ? 1 : 2, reason);
  }
  // A job refused for its owner checks is listed once, in the pass that ended it, so the bridge pages the owner naming it.
  const u = world({ repos: { [REPO]: repoEntry() } });
  u.addJob(finishedJob('job-nocheck-1'));
  u.materializeImpl = async () => ({ published: false, decision: { reason: 'check_receipt_absent' } });
  assert.deepEqual((await u.pass()).refused, [{ object: 'job-nocheck-1', reason: 'check_receipt_absent' }]);
  u.addJob(finishedJob('job-folder-1'));
  u.materializeImpl = async () => ({ published: false, decision: { reason: 'candidate_root_ancestor_untrusted' } });
  assert.deepEqual((await u.pass()).refused, [{ object: 'job-folder-1', reason: 'candidate_root_ancestor_untrusted' }]);
  assert.deepEqual((await u.pass()).refused, [], 'listed once, not every pass');
});

test('errors retry, up to a cap, and a patch that cannot be published ends at once', async () => {
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.addJob(finishedJob('job-flaky-1'));
  w.materializeImpl = async () => { throw new Error('gh pr create failed'); };
  for (let attempt = 1; attempt <= 4; attempt++) {
    const pass = await w.pass();
    assert.equal(pass.errors.length, 1);
    assert.equal(w.record.get('publish:job-flaky-1').state, 'retry');
    w.advance(61 * 60 * 1000);
  }
  const last = await w.pass();
  assert.match(last.errors[0].message, /gave up after 5 attempts/);
  assert.equal(w.record.get('publish:job-flaky-1').state, 'terminal');
  await w.pass();
  assert.equal(w.calls.materialize.length, 5);

  for (const [name, error] of [['unqualified', Object.assign(new Error('scan'), { publicationCode: 'content_unqualified' })],
    ['unprepared', new Error('materialize: sealed patch could not be prepared in the private index')]]) {
    const v = world({ repos: { [REPO]: repoEntry() } });
    v.addJob(finishedJob(`job-${name}-1`));
    v.materializeImpl = async () => { throw error; };
    const pass = await v.pass();
    assert.equal(v.record.get(`publish:job-${name}-1`).state, 'terminal', name);
    assert.deepEqual(pass.errors, []);
    await v.pass();
    assert.equal(v.calls.materialize.length, 1, name);
  }
});

test('a draft that is unconfirmed after the branch was pushed is not retried', async () => {
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.addJob(finishedJob('job-draft-1'));
  w.materializeImpl = async () => { throw Object.assign(new Error('materialize branch dalan/job-draft-1 exists; draft pull request not confirmed'), { publicationCode: 'draft_unconfirmed', remote_effect: { branch_state: 'push_succeeded' } }); };
  const first = await w.pass();
  assert.equal(w.record.get('publish:job-draft-1').state, 'terminal');
  assert.equal(first.counts.needs_owner, 1);
  w.advance(5 * 3600 * 1000);
  w.grant = 'changed';
  await w.pass();
  assert.equal(w.calls.materialize.length, 1);

  // Once published, a later materialize that would end draft_unconfirmed is never even asked.
  const v = world({ repos: { [REPO]: repoEntry() } });
  v.addJob(finishedJob('job-done-1'));
  await v.pass();
  v.materializeImpl = async () => { throw Object.assign(new Error('draft'), { publicationCode: 'draft_unconfirmed' }); };
  const again = await v.pass();
  assert.equal(v.calls.materialize.length, 1);
  assert.deepEqual(again.errors, []);
});

// ---------------------------------------------------------------- discovery

const countOf = (list, id) => list.filter(item => item === id).length;

test('a job that is not eligible is fetched once, not on every pass', async () => {
  const w = world({ repos: { [REPO]: repoEntry(), 'acme/quiet': repoEntry({ publish: false }) } });
  w.addJob(finishedJob('job-readonly-1', { scope: 'read-only' }));
  w.addJob(finishedJob('job-nopatch-1'));
  w.jobs.get('job-nopatch-1').report.workspace_evidence = {};
  w.addJob(finishedJob('job-early-1', { at: '2026-11-01T00:00:00.000Z' }));
  w.addJob({ ...finishedJob('job-revised-1'), revised_by: { request_id: 'job-newer-1' } });
  w.addJob(finishedJob('job-quiet-1', { repo: 'acme/quiet' }));
  w.addJob({ ...finishedJob('job-cancelled-1'), status: 'cancelled' });
  w.addJob(finishedJob('steward-fix-9-abcdef0'));
  await w.pass();
  await w.pass();
  await w.pass();
  for (const id of ['job-readonly-1', 'job-nopatch-1', 'job-early-1', 'job-revised-1', 'job-quiet-1']) assert.equal(countOf(w.calls.getJob, id), 1, id);
  for (const id of ['job-cancelled-1', 'steward-fix-9-abcdef0']) assert.equal(countOf(w.calls.getJob, id), 0, id);
  assert.deepEqual(w.calls.materialize, []);
  assert.equal(w.record.get('ineligible:job-readonly-1').action, 'ineligible');
  // The scan asks for jobs from 48 hours before publish_since.
  // The scan is no longer bounded by a submit-time lead (cmp92-steward-trio): publish_since is judged on the job's own finish time,
  // and a job that finished before it is recorded as ineligible with that evidence.
  assert.equal(w.calls.scan[0].sinceMs, undefined);
  assert.equal(JSON.parse(w.record.get('ineligible:job-early-1').detail).reason, 'finished_before_publish_since');
  // A reason that depends on the policy is forgotten when the policy changes; the others stay.
  w.policy = { ...policyOf({ [REPO]: repoEntry(), 'acme/quiet': repoEntry() }), policy_sha256: 'policy-2' };
  await w.pass();
  assert.equal(countOf(w.calls.getJob, 'job-quiet-1'), 2);
  assert.equal(countOf(w.calls.getJob, 'job-readonly-1'), 1);
  assert.deepEqual(w.calls.materialize.map(call => call.id), ['job-quiet-1']);
});

test('a job held back by exclude is not fetched again while the pattern stays', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ exclude: ['draft-notes-*'] }) } });
  w.addJob(finishedJob('draft-notes-1'));
  assert.equal((await w.pass()).actions.length, 1);
  assert.deepEqual((await w.pass()).actions, []);
  assert.equal(countOf(w.calls.getJob, 'draft-notes-1'), 1);
});

function receiptHome(count, { minutesApart = 1, base = Date.parse('2026-12-10T00:00:00Z') } = {}) {
  const directory = scratch('receipts');
  fs.chmodSync(directory, 0o700);
  const ids = [];
  for (let i = 0; i < count; i++) {
    const id = `job-disc-${String(i).padStart(4, '0')}`;
    const file = ownerReceiptFile(directory, id);
    fs.writeFileSync(file, JSON.stringify({ request_id: id, token: createHash('sha256').update(`token ${id}`).digest('hex') }), { mode: 0o600 });
    const when = new Date(base + i * minutesApart * 60000);
    fs.utimesSync(file, when, when);
    ids.push(id);
  }
  return { directory, ids };
}

test('a job that finishes after more than 80 newer submissions is still published', async () => {
  const { directory, ids } = receiptHome(130);
  const policy = policyOf({ [REPO]: repoEntry() });
  const states = new Map(ids.map(id => [id, 'claimed'])), jobs = new Map(ids.map(id => [id, finishedJob(id)]));
  const batches = [], fetched = [];
  const request = async (route, method, payload) => {
    if (route === '/owner-states') {
      batches.push(payload.items.length);
      for (const item of payload.items) assert.equal(item.capability, createHash('sha256').update(`token ${item.id}`).digest('hex'));
      return { states: payload.items.map(item => ({ request_id: item.id, status: states.get(item.id) })) };
    }
    const id = new URL(route, 'http://x').searchParams.get('id');
    fetched.push(id);
    return { ...jobs.get(id), status: states.get(id) };
  };
  const published = [];
  const ops = { ...createStewardOps({ home: directory, receipts: directory, request, receiptFor: () => ({ token: 't' }) }, { policy }),
    materialize: async ({ id }) => { published.push(id); return { published: true, pr_url: `https://github.com/${REPO}/pull/${published.length}`, verified_head_sha: sha(id) }; } };
  const record = openRecord(scratch('record'));
  let at = Date.parse('2026-12-14T00:00:00Z');
  const pass = () => runStewardPass({ policy, record, ops, now: () => new Date(at) });
  const advance = () => { at += 15 * 60_000; };
  // Nothing has finished: one scan, two bounded owner-state pages, no job is fetched.
  await pass();
  assert.deepEqual(batches, [125, 5]);
  assert.deepEqual(fetched, []);
  // The oldest job finishes last, after 129 newer ones were submitted.
  states.set(ids[0], 'finished');
  advance();
  await pass();
  assert.deepEqual(published, [ids[0]]);
  assert.deepEqual(fetched, [ids[0]]);
  // Settled, it drops out of the scan: the next pass honors pending observation cooldown and fetches nothing.
  await pass();
  assert.deepEqual(batches, [125, 5, 125, 5]);
  assert.deepEqual(fetched, [ids[0]]);
  // Many finish at once and each is fetched about once.
  for (const id of ids.slice(1, 11)) states.set(id, 'finished');
  advance();
  await pass();
  await pass();
  assert.deepEqual([...published].sort(), ids.slice(0, 11));
  assert.deepEqual([...fetched].sort(), ids.slice(0, 11));
  assert.equal(new Set(fetched).size, fetched.length);
  record.close();
});

test('the receipt scan reads only what it needs', () => {
  const { directory, ids } = receiptHome(20, { minutesApart: 60 * 24 });
  const day = i => Date.parse('2026-12-10T00:00:00Z') + i * 86400000;
  // Everything from day 5 on, and nothing the caller marks as settled.
  const found = scanOwnerReceipts(directory, { sinceMs: day(5), settled: new Set([ids[7], ids[8]]) });
  assert.deepEqual(found.map(item => item.id), ids.slice(5).filter(id => id !== ids[7] && id !== ids[8]).reverse());
  assert.match(found[0].capability, /^[a-f0-9]{64}$/);
  // A receipt that is not private, or not a receipt, is ignored; a missing directory is empty.
  fs.chmodSync(ownerReceiptFile(directory, ids[19]), 0o644);
  fs.writeFileSync(path.join(directory, 'notes.txt'), 'x');
  assert.equal(scanOwnerReceipts(directory, { sinceMs: 0 }).length, 19);
  assert.deepEqual(scanOwnerReceipts(path.join(directory, 'missing'), { sinceMs: 0 }), []);
  fs.chmodSync(directory, 0o755);
  assert.throws(() => scanOwnerReceipts(directory, { sinceMs: 0 }), /private receipt directory/);
});

test('owner states are read 500 at a time, and one unreadable receipt does not hide the rest', async () => {
  const items = Array.from({ length: 1200 }, (_, i) => ({ id: `job-states-${i}`, capability: 'a'.repeat(64) }));
  const sizes = [];
  const ok = async (route, method, payload) => { sizes.push(payload.items.length); return { states: payload.items.map(item => ({ request_id: item.id, status: 'finished' })) }; };
  assert.equal((await ownerStatuses(ok, items)).length, 1200);
  assert.deepEqual(sizes, [500, 500, 200]);
  const bad = 'job-states-777', unreadable = [];
  const picky = async (route, method, payload) => {
    if (payload.items.some(item => item.id === bad)) throw Object.assign(new Error('boom'), { kind: 'http', http_status: 500 });
    return { states: payload.items.map(item => ({ request_id: item.id, status: 'finished' })) };
  };
  const got = await ownerStatuses(picky, items, { onUnreadable: (id, error) => unreadable.push([id, error.message]) });
  assert.equal(got.length, 1199);
  assert.deepEqual(unreadable, [[bad, 'boom']]);
  // A bridge that is away is an error for the whole pass, not for each receipt.
  let calls = 0;
  await assert.rejects(() => ownerStatuses(async () => { calls++; throw Object.assign(new Error('socket closed'), { kind: 'transport' }); }, items), /socket closed/);
  assert.equal(calls, 1);
  // A receipt the bridge does not own comes back with an error row and is dropped.
  const mixed = await ownerStatuses(async (route, method, payload) => ({ states: payload.items.map(item => item.id.endsWith('1') ? { request_id: item.id, error: 'not_owned' } : { request_id: item.id, status: 'queued' }) }), items.slice(0, 20));
  assert.equal(mixed.length, 18);
});

test('a follow-up that waits for an earlier job does not keep a finished job from being published', async () => {
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.addJob(finishedJob('job-ready'));
  w.addJob(finishedJob('job-waiting'));
  w.ops.statuses = (items, options) => ownerStatuses(async () => ({
    states: items.map(({ id }) => ({ request_id: id, status: id === 'job-waiting' ? 'held' : 'finished' })),
  }), items, options);
  const result = await w.pass();
  assert.deepEqual(result.errors, []);
  assert.equal(result.counts.published, 1);
  assert.deepEqual(w.calls.materialize.length, 1, 'only the finished job is published');
  w.record.close();
});

// ---------------------------------------------------------------- decide

test('a merge records applied once for the patch job; a fix kept for the owner is not a decision', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-merge-1', { checks: [check('ci')] });
  await w.pass();
  const fixId = jobId('fix', head);
  w.finishFix(fixId, head);
  await w.pass();
  assert.equal(w.calls.applyFix.length, 1);
  w.pulls.set(REPO, [pull('job-merge-1', head, { merged: true, state: 'merged', mergeCommit: sha('merge-commit') })]);
  const merged = await w.pass();
  assert.deepEqual(w.calls.decide.map(call => call[0]), ['job-merge-1']);
  // H-06: the merge is recorded as a use of the result, with the merge commit and the pull request that shows it, once.
  assert.deepEqual(w.calls.integrated, [['job-merge-1', sha('merge-commit'), `https://github.com/${REPO}/pull/1`]]);
  assert.ok(w.calls.decide.every(call => call[1] === 'applied' && call[2] === `merged in https://github.com/${REPO}/pull/1`));
  assert.equal(merged.counts.decided, 1);
  await w.pass();
  assert.equal(w.calls.decide.length, 1);
  assert.equal(w.calls.integrated.length, 1, 'integrated is recorded once');

  const off = world({ repos: { [REPO]: repoEntry({ decide_merged: false }) } });
  off.addJob(finishedJob('job-off-1'));
  await off.pass();
  off.pulls.set(REPO, [pull('job-off-1', sha('x'), { merged: true, state: 'merged' })]);
  await off.pass();
  assert.deepEqual(off.calls.decide, []);
});

test('a close without a merge records applied only when the base already holds the changes, and otherwise records nothing', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-closed-1', { checks: [check('unit')] });
  await w.pass();
  const fixId = jobId('fix', head);
  w.finishFix(fixId, head);
  await w.pass();
  assert.equal(w.calls.applyFix.length, 1);
  // Closed, and its changes are not on the base (or git cannot tell): no decision, now or on a later pass.
  w.pulls.set(REPO, [pull('job-closed-1', head, { state: 'closed' })]);
  for (const answer of [null, false, false, false]) {
    w.onBase = answer;
    const closed = await w.pass();
    assert.deepEqual(closed.actions, []);
  }
  assert.deepEqual(w.calls.decide, []);
  // "Cannot tell" is asked again; "not on the base" is not asked again while the base tip and the head stay the same.
  assert.deepEqual(w.calls.changesOnBase, [1, 1]);
  // A base branch that cannot be read asks nothing more.
  w.closedBaseTip = null;
  await w.pass();
  assert.deepEqual(w.calls.changesOnBase, [1, 1]);
  // The base moves on (the pull request was folded into another one that merged): applied, for the patch job.
  w.closedBaseTip = sha('closed-base-2');
  w.onBase = true;
  const landed = await w.pass();
  assert.deepEqual(w.calls.changesOnBase, [1, 1, 1]);
  const note = 'pull request #1 closed; its changes are on main';
  assert.deepEqual(w.calls.decide.map(call => [call[0], call[1], call[2]]), [['job-closed-1', 'applied', note]]);
  assert.equal(landed.counts.decided, 1);
  // A repeat pass asks git nothing and writes nothing.
  const rows = JSON.stringify(w.record.all());
  const again = await w.pass();
  assert.deepEqual(again.actions, []);
  assert.equal(w.calls.changesOnBase.length, 3);
  assert.equal(w.calls.decide.length, 1);
  assert.equal(JSON.stringify(w.record.all()), rows);
  // Reopened and merged later: nothing more, applied is already recorded.
  w.pulls.set(REPO, [pull('job-closed-1', sha('y'), { merged: true, state: 'merged' })]);
  await w.pass();
  assert.equal(w.calls.decide.length, 1);

  // A pull request the steward never published or fixed gets no decision when it closes, and git is not asked.
  const other = world({ repos: { [REPO]: repoEntry() } });
  other.onBase = true;
  other.pulls.set(REPO, [pull('job-unknown-1', sha('z'), { state: 'closed' })]);
  await other.pass();
  assert.deepEqual(other.calls.decide, []);
  assert.deepEqual(other.calls.changesOnBase, []);

  // A dry run reports and writes nothing.
  const dry = world({ repos: { [REPO]: repoEntry() } });
  dry.addJob(finishedJob('job-dry-close-1'));
  await dry.pass();
  dry.pulls.set(REPO, [pull('job-dry-close-1', sha('head-job-dry-close-1'), { state: 'closed' })]);
  assert.deepEqual((await dry.pass({ dryRun: true })).actions.map(item => item.result), ['would_leave_undecided (closed; its changes are not on the base)']);
  assert.deepEqual((await dry.pass({ dryRun: true })).actions.map(item => item.result), ['would_leave_undecided (closed; its changes are not on the base)'], 'a dry run stores no check');
  dry.onBase = true;
  assert.deepEqual((await dry.pass({ dryRun: true })).actions.map(item => item.result), ['would_record_applied']);
  assert.deepEqual(dry.calls.decide, []);
});

test('a failed decision is tried again', async () => {
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.addJob(finishedJob('job-decide-1'));
  await w.pass();
  w.pulls.set(REPO, [pull('job-decide-1', sha('head-job-decide-1'), { merged: true, state: 'merged' })]);
  const original = w.ops.decide;
  w.ops.decide = async () => { throw new Error('bridge is not running'); };
  const failed = await w.pass();
  assert.equal(failed.errors.length, 1);
  w.ops.decide = original;
  const retried = await w.pass();
  assert.equal(retried.counts.decided, 1);
});

// ---------------------------------------------------------------- repair

const fixKey = (head, kind = 'fix') => `${kind}:${REPO}#1:${head.slice(0, 12)}`;
const jobId = (kind, head, number = 1, repo = REPO) => requestIdFor(kind, repo, number, head);

test('a failing pull request gets one fix job per head, and a retry resends the same bytes', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-fix-1', { checks: [check('unit'), check('lint', 'passed')] });
  w.failSubmit = 1;
  const failed = await w.pass();
  assert.equal(failed.errors.length, 1);
  assert.equal(w.record.get(fixKey(head)).state, 'retry');
  await w.pass();
  assert.equal(w.calls.submit.length, 1, 'a job that could not be sent waits an hour');
  w.advance(3600_000);
  const ok = await w.pass();
  assert.deepEqual(ok.errors, []);
  assert.equal(w.calls.submit.length, 2);
  assert.equal(w.calls.submit[0].payload, w.calls.submit[1].payload);
  assert.equal(w.calls.failureBrief, 1);
  const sent = JSON.parse(w.calls.submit[1].payload);
  assert.equal(sent.request_id, jobId('fix', head));
  assert.deepEqual(sent.inputs, [{ github_repo: REPO, base_sha: head }]);
  assert.equal(sent.execution_scope, 'implementation');
  assert.deepEqual(sent.scope_paths, ['src/widget.js']);
  assert.match(sent.brief, /expected 1 to equal 2/);
  assert.deepEqual([w.calls.submit[1].worker, w.calls.submit[1].execution], ['builder', 'host']);
  assert.equal(ok.counts.fix_submitted, 1);
  // Same head, fix still running: nothing more is sent.
  await w.pass();
  await w.pass();
  assert.equal(w.calls.submit.length, 2);
  assert.equal(w.record.get(fixKey(head)).state, 'done');
});

// What `dalan submit --json` prints when the bridge has too many open jobs, as the steward reads it.
let openJobs = 90;
const tooManyOpenJobs = (said = {}) => submitFailure(1, JSON.stringify({ error: `settlement_capacity_full: This bridge already holds ${++openJobs} of 100 open obligations.`,
  kind: 'http', http_status: 400, code: 'settlement_capacity_full', request_certainty: 'declined', ...said }));
async function refusedSends(id, refusal) {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, id, { checks: [check('unit')] });
  const normal = w.ops.submit, payloads = [];
  w.ops.submit = async args => { payloads.push(args.payload); const error = refusal(payloads.length); if (error) throw error; return normal(args); };
  return { w, payloads, state: () => w.record.get(fixKey(head)).state };
}

test('a repair refused for too many open jobs waits an hour between tries, then sends the same job', async () => {
  const { w, payloads, state } = await refusedSends('job-wait-room', n => n < 5 && tooManyOpenJobs());
  for (let i = 1; i < 5; i++) {
    await w.pass();
    assert.equal(state(), 'retry');
    await w.pass();
    assert.equal(payloads.length, i, 'one try an hour');
    w.advance(3600_000);
  }
  assert.equal((await w.pass()).counts.fix_submitted, 1);
  assert.equal(payloads.length, 5);
  assert.equal(new Set(payloads).size, 1);
});

test('a repair that the submit command itself refuses is a clear no: the reason shows, and the owner is asked after three', async () => {
  const said = 'repository example/repo is not allowed for worker "local"';
  const { w, payloads, state } = await refusedSends('job-repo-denied', () => submitFailure(1, JSON.stringify({ error: said, kind: 'local', code: 'refused_before_send' })));
  for (let i = 1; i <= 3; i++) {
    await w.pass();
    assert.equal(state(), i === 3 ? 'terminal' : 'retry');
    assert.equal(w.record.all().find(r => r.action === 'pr_state').detail, i === 3 ? 'needs_owner' : 'fix_not_sent');
    w.advance(3600_000);
  }
  await w.pass();
  assert.equal(payloads.length, 3);
});

test('after a day of too many open jobs the owner is asked', async () => {
  const { w, payloads, state } = await refusedSends('job-room-bound', () => tooManyOpenJobs());
  for (let i = 0; i < 24; i++) {
    await w.pass();
    assert.equal(state(), i === 23 ? 'terminal' : 'retry');
    w.advance(3600_000);
  }
  await w.pass();
  assert.equal(payloads.length, 24);
});

test('any other refusal, and room held for repair, still ends after three tries', async () => {
  for (const [id, said] of [['job-other-code', { error: 'too many open jobs', code: 'scope_denied' }],
    ['job-room-held', { subreason: 'repair_held_capacity' }], ['job-not-sent', { code: 'deleted', request_certainty: 'not_sent' }],
    ['job-no-mark', { code: 'forbidden', request_certainty: undefined }]]) {
    const { w, state } = await refusedSends(id, () => tooManyOpenJobs(said));
    for (let i = 0; i < 3; i++) { await w.pass(); w.advance(3600_000); }
    assert.equal(state(), 'terminal', id);
  }
});

test('clear refusal count survives alternating codes, doubtful and lost answers', async () => {
  const errors = [tooManyOpenJobs({code:'scope_denied'}), tooManyOpenJobs({request_certainty:'unconfirmed'}),
    tooManyOpenJobs({code:'other_refusal'}), new Error('transport lost'), tooManyOpenJobs({code:'scope_denied'})];
  const {w,payloads,state}=await refusedSends('job-refusal-count', n=>errors[n-1]);
  for (let i=0;i<errors.length;i++) {
    await w.pass();
    assert.equal(state(), i===errors.length-1?'terminal':'retry');
    w.advance(3600_000);
  }
  await w.pass();
  assert.equal(payloads.length,errors.length);
});

test('an unsure refusal of a job that never arrived counts, and the owner is asked in the end', async () => {
  const unsure = said => () => tooManyOpenJobs({ request_certainty: 'unconfirmed', ...said });
  for (const [id, said, tries] of [['job-unsure-room', {}, 24], ['job-unsure-other', { code: 'scope_denied' }, 3]]) {
    const { w, payloads, state } = await refusedSends(id, unsure(said));
    for (let i = 1; i <= tries; i++) {
      assert.equal((await w.pass()).counts.needs_owner, i === tries ? 1 : 0, `${id} ${i}`);
      assert.equal(state(), i === tries ? 'terminal' : 'retry', `${id} ${i}`);
      w.advance(3600_000);
    }
    await w.pass();
    assert.equal(payloads.length, tries, id);
  }
});

test('an unsure refusal does not count while nobody can say whether the job arrived', async () => {
  for (const [id, lookup] of [['job-unsure-lost', new Error('transport lost')], ['job-unsure-hidden', Object.assign(new Error('not yours'), { http_status: 403, code: 'forbidden' })]]) {
    const { w, state } = await refusedSends(id, n => n < 6 && tooManyOpenJobs({ code: 'scope_denied', request_certainty: 'unconfirmed' }));
    const getJob = w.ops.getJob;
    let sent = false;
    const submit = w.ops.submit;
    w.ops.submit = async args => { sent = true; return submit(args); };
    // Only the look-up right after a try fails; the one an hour later finds nothing, so the same job goes out again.
    w.ops.getJob = async asked => { if (sent && asked !== id) { sent = false; throw lookup; } return getJob(asked); };
    for (let i = 0; i < 5; i++) { await w.pass(); assert.equal(state(), 'retry', `${id} ${i}`); w.advance(3600_000); }
    await w.pass();
    assert.equal(state(), 'done', id);
  }
});

test('a fix job is never sent without failure evidence', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair({ max_fix_attempts: 1 }) }) } });
  const head = await publishAndWatch(w, 'job-noevidence-1', { checks: [check('unit')] });
  w.evidence = false;
  const first = await w.pass();
  assert.deepEqual(w.calls.submit, []);
  assert.equal(first.actions[0].action, 'wait');
  assert.match(first.actions[0].result, /no failure evidence yet \(pass 1 of 3\)/);
  assert.equal(w.record.get(fixKey(head)).state, 'retry');
  assert.equal(JSON.parse(w.record.get(fixKey(head)).detail).reason, 'no_failure_evidence');
  await w.pass();
  assert.deepEqual(w.calls.submit, []);
  assert.equal(w.record.get(fixKey(head)).state, 'retry');
  // The third pass without evidence hands the pull request to the owner, and later passes stay quiet.
  const third = await w.pass();
  assert.deepEqual(w.calls.submit, []);
  assert.equal(third.counts.needs_owner, 1);
  assert.equal(third.actions[0].action, 'needs_owner');
  assert.match(third.actions[0].result, /no failure evidence after 3 passes/);
  assert.equal(w.record.get(fixKey(head)).state, 'terminal');
  assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'needs_owner');
  assert.deepEqual((await w.pass()).actions, []);
  assert.deepEqual(w.calls.submit, []);

  // Logs that show up in time get their fix job, and the waiting passes did not use the attempt budget.
  const v = world({ repos: { [REPO]: repoEntry({ repair: repair({ max_fix_attempts: 1 }) }) } });
  const vhead = await publishAndWatch(v, 'job-evidence-2', { checks: [check('unit')] });
  v.evidence = false;
  await v.pass();
  await v.pass();
  assert.deepEqual(v.calls.submit, []);
  v.evidence = true;
  const sent = await v.pass();
  assert.equal(sent.counts.fix_submitted, 1);
  const body = JSON.parse(v.calls.submit[0].payload);
  assert.equal(body.request_id, jobId('fix', vhead));
  assert.match(body.brief, /expected 1 to equal 2/);
  assert.equal(v.record.get(fixKey(vhead)).state, 'done');
  assert.equal(v.record.get(fixKey(vhead)).attempts, 3);
  await v.pass();
  assert.equal(v.calls.submit.length, 1);
});

test('a finished fix is built and kept for the owner, never pushed', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-apply-1', { checks: [check('unit')] });
  await w.pass();
  const fixId = jobId('fix', head);
  w.finishFix(fixId, head);
  const applied = await w.pass();
  assert.equal(w.calls.applyFix.length, 1);
  assert.equal(w.calls.applyFix[0].expectedSha, head);
  assert.equal(w.calls.applyFix[0].branch, 'dalan/job-apply-1');
  assert.equal(w.calls.applyFix[0].clone, '/work/widget');
  assert.equal(applied.counts.fix_applied, 0);
  assert.equal(applied.counts.needs_owner, 1);
  const done = applied.actions.find(item => item.action === 'fix_ready');
  assert.match(done.result, /fix ready: commit [a-f0-9]{7} .*nothing was pushed.*dalan get .*dalan apply /);
  const detail = JSON.parse(w.record.get(`apply:${fixId}`).detail);
  assert.equal(detail.reason, 'fix_ready'); assert.equal(detail.job, fixId); assert.match(detail.sha, /^[a-f0-9]{40}$/);
  assert.equal(w.record.get(`apply:${fixId}`).state, 'terminal');
  assert.equal(w.record.isPushed(REPO, 1, detail.sha), false, 'the fix commit is not a head the steward pushed');
  assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'needs_owner');
  // The result stays a result: later passes build nothing more and send no second fix job.
  await w.pass();
  assert.equal(w.calls.applyFix.length, 1);
  assert.equal(w.calls.submit.length, 1);
});

test('a fix whose branch moved is recorded stale and the next pass decides again', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-stale-1', { checks: [check('unit')] });
  await w.pass();
  const fixId = jobId('fix', head);
  w.finishFix(fixId, head);
  w.applyImpl = async () => ({ stale: true });
  const stale = await w.pass();
  assert.equal(stale.actions.at(-1).action, 'fix_stale');
  assert.equal(w.record.get(`apply:${fixId}`).detail, 'fix_stale');
  assert.equal(w.calls.applyFix.length, 1);
  await w.pass();
  assert.equal(w.calls.applyFix.length, 1);

  // A fix made against a commit the branch has already left is not even tried.
  const v = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const vhead = await publishAndWatch(v, 'job-stale-2', { checks: [check('unit')] });
  await v.pass();
  v.finishFix(jobId('fix', vhead), sha('some other commit'));
  const result = await v.pass();
  assert.equal(v.calls.applyFix.length, 0);
  // It was made for another commit than the head it is filed under: nothing is pushed and the owner is told.
  assert.ok(result.actions.some(item => item.action === 'needs_owner' && /was made for/.test(item.result)));
  assert.equal(v.record.get(`pr:${REPO}#1`).detail, 'needs_owner');
});

test('a person who pushed to the branch ends the steward\'s work on it', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  await publishAndWatch(w, 'job-human-1', { checks: [check('unit')] });
  const humanHead = sha('a person pushed this');
  w.pulls.set(REPO, [pull('job-human-1', humanHead, { checks: [check('unit')] })]);
  const first = await w.pass();
  assert.deepEqual(first.actions.map(item => item.action), ['human_owned']);
  assert.equal(w.record.get(`human_owned:${REPO}#1`).state, 'terminal');
  for (let i = 0; i < 2; i++) assert.deepEqual((await w.pass()).actions, []);
  assert.deepEqual(w.calls.submit, []);
  assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'human_owned');
  // Even if the branch later returns to a commit the steward pushed, it stays handed back.
  w.pulls.set(REPO, [pull('job-human-1', sha('head-job-human-1'), { checks: [check('unit')] })]);
  await w.pass();
  assert.deepEqual(w.calls.submit, []);
});

test('a pull request that a person opened is left alone', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  w.pulls.set(REPO, [pull('not-ours-123', sha('x'), { checks: [check('unit')] }), { ...pull('x', sha('y')), head: 'feature/thing', checks: [check('unit')] }]);
  const pass = await w.pass();
  assert.deepEqual(pass.actions, []);
  assert.deepEqual(w.calls.submit, []);
});

test('a check that also fails on the base branch gets no fix job', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ pr_base: 'ship', repair: repair() }) } });
  await publishAndWatch(w, 'job-base-1', { checks: [check('unit')], base: 'ship' });
  w.baseFailing = new Set([checkKey(null, 'unit')]);
  const pass = await w.pass();
  assert.deepEqual(w.calls.submit, []);
  assert.deepEqual(pass.actions.map(item => item.action), ['blocked_by_default_branch']);
  assert.deepEqual(w.calls.baseFailures, [[REPO, 'ship']]);
  // A check that fails only here still gets its job, and the one the base also fails is not in the brief.
  w.pulls.set(REPO, [pull('job-base-1', sha('head-job-base-1'), { checks: [check('unit'), check('mine')] })]);
  await w.pass();
  assert.equal(w.calls.submit.length, 1);
});

test('a conflict with the base branch is recorded for the owner: no merge job, no commit, no push', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-conflict-1', { mergeable: 'conflicting', checks: [check('unit', 'passed')] });
  const pass = await w.pass();
  assert.equal(pass.counts.fix_submitted, 0); assert.equal(pass.counts.needs_owner, 1);
  assert.deepEqual(w.calls.submit, [], 'no merge job is sent');
  assert.equal(w.calls.applyFix.length, 0, 'no commit is built');
  const row = w.record.get(`conflict:${REPO}#1:${head.slice(0, 12)}`);
  assert.equal(row.state, 'terminal');
  assert.equal(JSON.parse(row.detail).reason, 'conflict');
  assert.match(pass.actions.find(item => item.action === 'conflict').result, /does not merge or rewrite the branch\. Fix: resolve it yourself/);
  assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'needs_owner');
  // Recorded once for this head, shown again each pass as needs_owner, never turned into work.
  const again = await w.pass();
  assert.equal(again.counts.needs_owner, 1);
  assert.deepEqual(w.calls.submit, []);
  assert.equal(w.record.byAction('conflict').length, 1);
  // It comes before checks: a conflict with checks still running or failing is still only recorded.
  const busy = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  await publishAndWatch(busy, 'job-order-1', { mergeable: 'conflicting', checks: [check('unit'), check('slow', 'pending')] });
  await busy.pass();
  assert.deepEqual(busy.calls.submit, []); assert.equal(busy.calls.failureBrief, 0);
});

test('a merge job from an earlier version is never applied', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-oldmerge-1', { checks: [check('unit', 'passed')] });
  const mergeId = jobId('merge', head);
  w.record.begin({ key: fixKey(head, 'merge'), object: `${REPO}#1`, action: 'fix_job', input: 'x' });
  w.record.settle(fixKey(head, 'merge'), 'done', JSON.stringify({ request_id: mergeId, expected_head: head }));
  w.finishFix(mergeId, w.baseTip);
  await w.pass();
  assert.equal(w.calls.applyFix.length, 0);
  assert.equal(JSON.parse(w.record.get(`apply:${mergeId}`).detail).reason, 'superseded');
});

test('checks that are still running are waited on', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  await publishAndWatch(w, 'job-wait-1', { checks: [check('unit'), check('slow', 'pending')] });
  const pass = await w.pass();
  assert.deepEqual(w.calls.submit, []);
  assert.equal(pass.counts.waiting, 1);
});

test('the attempt budget ends in needs_owner, once', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair({ max_fix_attempts: 1 }) }) } });
  const head = await publishAndWatch(w, 'job-budget-1', { checks: [check('unit')] });
  await w.pass();
  w.finishFix(jobId('fix', head), head);
  await w.pass();
  // The owner applied the kept fix and adopted the pull request; the new head fails again.
  const next = JSON.parse(w.record.get(`apply:${jobId('fix', head)}`).detail).sha;
  w.record.addPushed(REPO, 1, next);
  w.pulls.set(REPO, [pull('job-budget-1', next, { checks: [check('unit')] })]);
  const stopped = await w.pass();
  assert.equal(w.calls.submit.length, 1);
  assert.equal(stopped.counts.needs_owner, 1);
  assert.equal(w.record.get(`needs_owner:${REPO}#1`).state, 'terminal');
  assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'needs_owner');
  await w.pass();
  assert.equal(w.calls.submit.length, 1);
});

// ---------------------------------------------------------------- dry run, lock, command

test('a dry run reads and reports but writes nothing', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-dry-1', { checks: [check('unit')] });
  w.addJob(finishedJob('job-dry-2'));
  const before = JSON.stringify([w.record.all(), w.record.pushedFor(REPO, 1)]);
  const files = fs.readdirSync(w.dir).sort();
  const pass = await w.pass({ dryRun: true });
  assert.deepEqual(pass.actions.map(item => item.result), ['would_publish', 'would_submit']);
  assert.equal(JSON.stringify([w.record.all(), w.record.pushedFor(REPO, 1)]), before);
  assert.deepEqual(w.calls.submit, []);
  assert.equal(w.calls.materialize.length, 1);
  assert.deepEqual(w.calls.decide, []);
  assert.deepEqual(fs.readdirSync(w.dir).sort(), files);
  assert.ok(head);
});

test('two passes never overlap', () => {
  const dir = scratch('lock');
  const release = acquirePassLock(dir);
  assert.throws(() => acquirePassLock(dir), /another steward pass is running/);
  release();
  acquirePassLock(dir)();
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test('the commands: no policy, check, tick, status and a refused second tick', async () => {
  const home = scratch('home'), clone = path.join(home, 'widget');
  fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
  const deps = { home, root: home, receipts: path.join(home, 'receipts') };
  const none = await stewardCommand(['tick'], deps);
  assert.match(none.result, /^no steward policy at .*steward\.json; nothing to do$/);
  assert.equal(none.exitCode, 0);
  const configDir = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'steward.json'), JSON.stringify({ ...baseDoc(), repos: { [REPO]: { clone, publish: true } } }), { mode: 0o600 });
  const dataDir = path.join(home, '.local/share/dot-bridge/steward');
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.addJob(finishedJob('job-cmd-1'));
  const seams = { ops: w.ops };
  const dry = await stewardCommand(['tick', '--dry-run', '--json'], deps, seams);
  assert.equal(dry.result.dry_run, true);
  assert.equal(dry.result.actions[0].result, 'would_publish');
  assert.equal(fs.existsSync(dataDir), false, 'a dry run creates no steward files');
  const check = await stewardCommand(['check'], deps, seams);
  assert.match(check.result, /is valid/);
  assert.equal(check.exitCode, 0);
  assert.equal(fs.existsSync(dataDir), false);
  const tick = await stewardCommand(['tick', '--json'], deps, seams);
  assert.equal(tick.exitCode, 0);
  const last = readLastPass(dataDir);
  assert.equal(last.schema_version, 1);
  assert.equal(last.ok, true);
  assert.equal(last.period_seconds, 300);
  assert.equal(last.counts.published, 1);
  assert.deepEqual(Object.keys(last.counts).sort(), ['decided', 'fix_applied', 'fix_submitted', 'integrated', 'needs_owner', 'published', 'waiting']);
  assert.match(last.policy_sha256, /^[a-f0-9]{64}$/);
  assert.ok(last.started_at && last.finished_at && last.version);
  assert.equal(fs.statSync(path.join(dataDir, 'steward.sqlite')).mode & 0o777, 0o600);
  const status = await stewardCommand(['status', '--json'], deps);
  assert.equal(status.result.last_pass.counts.published, 1);
  assert.equal(status.result.record.done, 1);
  const plain = await stewardCommand(['status'], deps);
  assert.match(plain.result, /last pass: .* ok; published 1/);
  // A second pass while one runs is refused and exits nonzero through the thrown error.
  const release = acquirePassLock(dataDir);
  await assert.rejects(() => stewardCommand(['tick'], deps, seams), /another steward pass is running/);
  release();
  await assert.rejects(() => stewardCommand(['tick', '--bogus'], deps, seams), /usage/);
  await assert.rejects(() => stewardCommand(['check', '--dry-run'], deps, seams), /usage/);
  fs.rmSync(clone, { recursive: true });
  await assert.rejects(() => stewardCommand(['check'], deps, seams), /not a git clone/);
});

test('a pass that had errors says so in the last-pass file', async () => {
  const home = scratch('home'), clone = path.join(home, 'widget');
  fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
  const configDir = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'steward.json'), JSON.stringify({ ...baseDoc(), repos: { [REPO]: { clone, publish: true } } }), { mode: 0o600 });
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.ops.scanReceipts = async () => { throw new Error('cannot reach the bridge'); };
  const tick = await stewardCommand(['tick'], { home, root: home, receipts: home }, { ops: w.ops });
  assert.equal(tick.exitCode, 1);
  const last = readLastPass(path.join(home, '.local/share/dot-bridge/steward'));
  assert.equal(last.ok, false);
  assert.deepEqual(last.errors, [{ object: 'publish', message: 'cannot reach the bridge' }]);
});

// ---------------------------------------------------------------- GitHub read helpers

test('check results, log excerpts and paths are shaped for a worker', () => {
  assert.deepEqual(normalizeCheck({ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/a/b/actions/runs/9/job/77' }),
    { name: 'unit', workflow: null, state: 'failed', detailsUrl: 'https://github.com/a/b/actions/runs/9/job/77', jobId: '77' });
  assert.equal(normalizeCheck({ __typename: 'CheckRun', name: 'x', status: 'IN_PROGRESS', conclusion: '' }).state, 'pending');
  assert.equal(normalizeCheck({ __typename: 'CheckRun', name: 'x', status: 'COMPLETED', conclusion: 'SKIPPED' }).state, 'passed');
  assert.equal(normalizeCheck({ __typename: 'StatusContext', context: 'legacy', state: 'FAILURE' }).state, 'failed');
  assert.equal(stripAbsolutePaths('error in /home/runner/work/widget/widget/src/a.js:3 and /Users/ann/code/x/b.js'), 'error in src/a.js:3 and b.js');
  // A cancelled run was replaced by a newer one; the workflow name rides along so a base failure is matched on workflow and job.
  assert.deepEqual(normalizeCheck({ __typename: 'CheckRun', name: 'test', workflowName: 'build', status: 'COMPLETED', conclusion: 'CANCELLED' }),
    { name: 'test', workflow: 'build', state: 'cancelled', detailsUrl: null, jobId: null });
  assert.equal(normalizeCheck({ __typename: 'CheckRun', name: 'test', workflowName: 'build', status: 'COMPLETED', conclusion: 'TIMED_OUT' }).state, 'failed');
  const noisy = Array.from({ length: 80 }, (_, i) => `2026-12-14T00:00:0${i % 10}.000Z error number ${i} at /home/runner/work/w/w/src/f${i}.js`).join('\nok line\n');
  const excerpt = failureExcerpt(noisy);
  assert.equal(excerpt.split('\n').length, 25);
  assert.ok(!/\/home\/runner/.test(excerpt) && !/2026-12-14T/.test(excerpt));
  const { text: brief, evidence } = failureBrief('a/b', [check('one'), check('two'), check('three')], () => 'e'.repeat(5000));
  assert.ok(brief.length <= 7600, `${brief.length}`);
  assert.match(brief, /### one/);
  assert.match(brief, /three: \(log omitted/);
  assert.equal(evidence, true);
  // The three stand-ins are not evidence, alone or together; one real excerpt among them is.
  const standIns = ['(no log is available for this check)', '(the log could not be read: HTTP 404)', '(the log has no error lines)'];
  assert.equal(failureBrief('a/b', standIns.map((_, i) => check(`c${i}`)), check => standIns[Number(check.name.slice(1))]).evidence, false);
  assert.equal(failureBrief('a/b', [check('c0'), check('c1')], check => check.name === 'c1' ? 'AssertionError: expected 1' : standIns[0]).evidence, true);
  assert.ok(standIns.every(isStandIn) && !isStandIn('error: expected 1'));
});

// ---------------------------------------------------------------- review fixes (repair)

const finishNoPatch = (kind, id) => ({
  cancelled: { ...finishedJob(id), status: 'cancelled' },
  failed: { ...finishedJob(id), status: 'failed' },
  'no patch': { ...finishedJob(id), report: { outcome: 'blocked', created_at: '2026-12-14T01:00:00.000Z', workspace_evidence: {} } },
}[kind]);

test('a fix job that ends without a patch hands the pull request to the owner and is not sent again', async () => {
  for (const kind of ['cancelled', 'failed', 'no patch']) {
    const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
    const head = await publishAndWatch(w, `job-nopatch-${kind.length}`, { checks: [check('unit')] });
    await w.pass();
    const id = jobId('fix', head);
    w.jobs.set(id, finishNoPatch(kind, id));
    const stopped = await w.pass();
    assert.equal(stopped.counts.needs_owner, 1, kind);
    assert.ok(stopped.actions.some(item => item.action === 'needs_owner' && item.result === `fix job ${id} returned no patch`), kind);
    assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'needs_owner', kind);
    assert.equal(w.record.get(`apply:${id}`).state, 'terminal');
    // Later passes stay quiet, keep the state, and send nothing for this head.
    const again = await w.pass();
    assert.equal(again.counts.needs_owner, 0);
    assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'needs_owner');
    assert.equal(w.calls.submit.length, 1, kind);
    assert.equal(w.calls.applyFix.length, 0);
  }
});

test('an apply error is final when it cannot change, capped when it might, and never hides another pull request', async () => {
  for (const code of ['patch_does_not_apply', 'patch_empty']) {
    const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
    const head = await publishAndWatch(w, `job-apply-${code.length}`, { checks: [check('unit')] });
    await w.pass();
    const id = jobId('fix', head);
    w.finishFix(id, head);
    w.applyImpl = async () => { throw Object.assign(new Error(`steward: ${code}`), { local_code: code }); };
    const first = await w.pass();
    assert.deepEqual(first.errors, [], code);
    assert.equal(first.counts.needs_owner, 1, code);
    assert.equal(w.record.get(`apply:${id}`).state, 'terminal', code);
    assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'needs_owner', code);
    await w.pass();
    await w.pass();
    assert.equal(w.calls.applyFix.length, 1, code);
    assert.equal(w.calls.submit.length, 1, code);
  }
  // R-079 / review-2: an owner's publisher setting is handed to the owner once, then tried again when the retry is due, so the fix
  // is applied after the owner repairs the login. It never spends the automatic retry budget.
  for (const code of ['publisher_credential_missing', 'publisher_credential_scope', 'publisher_identity_unusable', 'publisher_attestation_invalid']) {
    const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
    const head = await publishAndWatch(w, `job-pub-${code.length}`, { checks: [check('unit')] });
    await w.pass();
    const id = jobId('fix', head);
    w.finishFix(id, head);
    w.applyImpl = async () => { throw Object.assign(new Error(`steward: ${code}`), { local_code: code }); };
    const first = await w.pass();
    assert.deepEqual(first.errors, [], code);
    assert.equal(first.counts.needs_owner, 1, code);
    assert.equal(w.record.get(`apply:${id}`).state, 'retry', code);
    for (let round = 0; round < 8; round++) { w.advance(61 * 60 * 1000); await w.pass(); }
    assert.equal(w.record.get(`apply:${id}`).state, 'retry', `${code}: still waiting for the owner, never gave up`);
    assert.equal(w.calls.submit.length, 1, code);
    const before = w.calls.applyFix.length;
    w.applyImpl = async () => ({ sha: 'c'.repeat(40) });
    w.advance(61 * 60 * 1000);
    await w.pass();
    assert.equal(w.calls.applyFix.length, before + 1, `${code}: applied after the owner repaired it`);
    assert.equal(JSON.parse(w.record.get(`apply:${id}`).detail).reason, 'fix_ready', code);
  }
  // Any other error is tried again, five times at most, then the owner is told.
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-apply-flaky', { checks: [check('unit')] });
  await w.pass();
  const id = jobId('fix', head);
  w.finishFix(id, head);
  w.applyImpl = async () => { throw new Error('the clone is not reachable'); };
  for (let attempt = 1; attempt <= 4; attempt++) {
    const pass = await w.pass();
    assert.equal(pass.errors.length, 1, `attempt ${attempt}`);
    assert.equal(w.record.get(`apply:${id}`).state, 'retry');
    w.advance(61 * 60 * 1000);
  }
  const last = await w.pass();
  assert.equal(w.calls.applyFix.length, 5);
  assert.match(last.errors[0].message, /gave up after 5 attempts/);
  assert.equal(last.counts.needs_owner, 1);
  assert.equal(w.record.get(`apply:${id}`).state, 'terminal');
  assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'needs_owner');
  w.advance(61 * 60 * 1000);
  const quiet = await w.pass();
  assert.deepEqual(quiet.errors, []);
  assert.equal(w.calls.applyFix.length, 5);
  assert.equal(w.calls.submit.length, 1);

  // One pull request whose fix cannot be built does not stop the next one in the same pass.
  const v = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  v.addJob(finishedJob('job-two-a')); v.addJob(finishedJob('job-two-b'));
  await v.pass();
  const headA = sha('head-job-two-a'), headB = sha('head-job-two-b');
  v.pulls.set(REPO, [pull('job-two-a', headA, { number: 1, checks: [check('unit')] }), pull('job-two-b', headB, { number: 2, checks: [check('unit')] })]);
  await v.pass();
  assert.equal(v.calls.submit.length, 1, 'one new fix job for each repository and pass');
  await v.pass();
  assert.equal(v.calls.submit.length, 2);
  v.finishFix(jobId('fix', headA, 1), headA);
  v.finishFix(jobId('fix', headB, 2), headB);
  v.applyImpl = async ({ expectedSha }) => {
    if (expectedSha === headA) throw new Error('the clone is not reachable');
    return { sha: sha('fixed-b'), ready: true };
  };
  const both = await v.pass();
  assert.equal(both.errors.length, 1);
  assert.ok(both.actions.some(item => item.action === 'fix_ready' && item.object === `${REPO}#2`));
  assert.equal(v.calls.applyFix.length, 2);
});

test('a base commit that is not on the pull request base yet waits and is tried again; it is no failed attempt', async () => {
  for (const code of ['base_not_on_pr_base', 'base_commit_unavailable']) {
    const w = world({ repos: { [REPO]: repoEntry({ pr_base: 'ship' }) } });
    w.addJob(finishedJob('job-offbase-1'));
    w.materializeImpl = async () => { throw Object.assign(new Error(`not yet (${code})`), { local_code: code }); };
    const first = await w.pass();
    assert.deepEqual(first.errors, [], code);
    assert.equal(first.counts.waiting, 1);
    assert.equal(w.record.get('publish:job-offbase-1').state, 'retry');
    assert.equal(JSON.parse(w.record.get('publish:job-offbase-1').detail).reason, code);
    // Not again within the hour, unless the grant or the policy changed.
    w.advance(30 * 60 * 1000);
    assert.equal((await w.pass()).actions[0].result, 'waiting_to_retry');
    assert.equal(w.calls.materialize.length, 1);
    w.grant = 'grant-2';
    await w.pass();
    assert.equal(w.calls.materialize.length, 2);
    // Many hours of waiting never use up the error budget.
    for (let hour = 0; hour < 8; hour++) { w.advance(61 * 60 * 1000); await w.pass(); }
    assert.equal(w.record.get('publish:job-offbase-1').state, 'retry');
    assert.equal(w.calls.materialize.length, 10);
    // Once the branch has the commit, the patch is published.
    w.materializeImpl = async ({ id }) => ({ published: true, pr_url: `https://github.com/${REPO}/pull/3`, verified_head_sha: sha(id) });
    w.advance(61 * 60 * 1000);
    await w.pass();
    assert.equal(w.record.get('publish:job-offbase-1').state, 'done');
  }
});

test('request IDs are unique per repository and always fit the limit, and a job is found again from its key', async () => {
  const head = sha('same head');
  const a = requestIdFor('fix', 'acme/widget', 1, head), b = requestIdFor('fix', 'Other/Widget', 1, head);
  assert.notEqual(a, b);
  assert.equal(a, `steward-fix-acme-widget-${createHash('sha256').update('acme/widget').digest('hex').slice(0, 8)}-1-${head.slice(0, 12)}`);
  // Names that differ only in where the dashes fall have the same slug and still get different IDs.
  const x = requestIdFor('fix', 'a-b/c', 1, head), y = requestIdFor('fix', 'a/b-c', 1, head);
  assert.ok(x.includes('-a-b-c-') && y.includes('-a-b-c-'));
  assert.notEqual(x, y);
  assert.equal(requestIdFor('merge', 'Acme/Widget', 1, head), requestIdFor('merge', 'acme/widget', 1, head), 'case is not a different GitHub repository');
  const long = requestIdFor('merge', `${'o'.repeat(39)}/${'r'.repeat(100)}`, 123456789, head);
  assert.match(long, /^[-\w]{8,128}$/);
  assert.equal(long.length, 128);
  assert.ok(long.endsWith(`-123456789-${head.slice(0, 12)}`));
  // Two repositories with the same pull request number and head each get their own job.
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }), 'other/widget': repoEntry({ repair: repair() }) } });
  const other='other/widget';
  const historical=(id,repo)=>finishedJob(id,{repo,at:'2026-11-30T00:00:00.000Z'});
  const failed=(repo,id)=>pull(id,head,{url:`https://github.com/${repo}/pull/1`,checks:[check('unit')]});
  w.addJob(historical('job-shared-1',REPO));
  for (const repo of [REPO,other]) {
    w.record.addPushed(repo,1,head);
    w.pulls.set(repo,[failed(repo,'job-shared-1')]);
  }
  // Same head and PR number do not bridge repository authority.
  const held=await w.pass();
  assert.equal(w.calls.submit.length,1);
  assert.ok(held.actions.some(item=>item.object===other+'#1'&&item.result.includes('repair_authority_changed')));
  w.addJob(historical('job-other-1',other));
  w.pulls.set(other,[failed(other,'job-other-1')]);
  await w.pass();
  const ids = w.calls.submit.map(call => JSON.parse(call.payload).request_id);
  assert.deepEqual(ids.sort(), [jobId('fix', head, 1, REPO), jobId('fix', head, 1, 'other/widget')].sort());
  // Repositories whose slugs are the same, with the same pull request number and head, each get their own job too.
  const twins = world({ repos: { 'a-b/c': repoEntry({ repair: repair() }), 'a/b-c': repoEntry({ repair: repair() }) } });
  for (const [repo,id] of [['a-b/c','job-twins-1'],['a/b-c','job-twins-2']]) {
    twins.addJob(historical(id,repo));
    twins.record.addPushed(repo,1,head);
    twins.pulls.set(repo,[failed(repo,id)]);
  }
  const twinPass = await twins.pass();
  assert.deepEqual(twinPass.errors, []);
  assert.equal(new Set(twins.calls.submit.map(call => JSON.parse(call.payload).request_id)).size, 2);
  // A job whose repository name is too long to fit whole is still found from its key alone.
  const LONG = `${'o'.repeat(39)}/${'r'.repeat(100)}`;
  const v = world({ repos: { [LONG]: repoEntry({ repair: repair() }) } });
  v.addJob(historical('job-long-name',LONG));
  v.record.addPushed(LONG,1,head);
  v.pulls.set(LONG,[failed(LONG,'job-long-name')]);
  await v.pass();
  const sent = JSON.parse(v.calls.submit[0].payload).request_id;
  assert.equal(sent.length, 128);
  v.record.settle(`fix:${LONG}#1:${head.slice(0, 12)}`, 'done', '{}');
  v.finishFix(sent, head);
  await v.pass();
  assert.equal(v.calls.applyFix.length, 1);
});

test('a base-branch failure is matched on workflow and job, and a cancelled check is not a failure', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  await publishAndWatch(w, 'job-wf-1', { checks: [check('test', 'failed', 'build')] });
  // `test` fails in another workflow on the base branch: this one is the pull request's own.
  w.baseFailing = new Set([checkKey('lint-workflow', 'test')]);
  await w.pass();
  assert.equal(w.calls.submit.length, 1);
  // The same workflow and job on the base branch: blocked, no job.
  const v = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  await publishAndWatch(v, 'job-wf-2', { checks: [check('test', 'failed', 'build')] });
  v.baseFailing = new Set([checkKey('build', 'test')]);
  assert.deepEqual((await v.pass()).actions.map(item => item.action), ['blocked_by_default_branch']);
  assert.deepEqual(v.calls.submit, []);
  // A cancelled check was replaced by a newer run.
  const c = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  await publishAndWatch(c, 'job-wf-3', { checks: [check('test', 'cancelled', 'build'), check('lint', 'passed', 'build')] });
  await c.pass();
  assert.deepEqual(c.calls.submit, []);
  assert.equal(c.record.get(`pr:${REPO}#1`).detail, 'passing');
});

test('a reason that depends on the policy is forgotten when the policy changes', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ exclude: ['skip-me-*'] }), 'acme/other': repoEntry() } });
  w.addJob(finishedJob('job-early-1', { at: '2026-11-15T00:00:00.000Z' }));
  w.addJob(finishedJob('skip-me-1'));
  await w.pass();
  assert.deepEqual(w.calls.materialize, []);
  assert.equal(countOf(w.calls.getJob, 'job-early-1'), 1);
  const noted = JSON.parse(w.record.get('ineligible:job-early-1').detail);
  assert.deepEqual([noted.reason, noted.policy], ['finished_before_publish_since', 'policy-1']);
  await w.pass();
  assert.equal(countOf(w.calls.getJob, 'job-early-1'), 1);
  // The owner moves the cutover back: the job is looked at again and published.
  w.policy = { ...policyOf({ [REPO]: repoEntry({ exclude: ['skip-me-*'] }), 'acme/other': repoEntry() }), publish_since: '2026-11-01T00:00:00Z', policy_sha256: 'policy-2' };
  await w.pass();
  assert.deepEqual(w.calls.materialize.map(call => call.id), ['job-early-1']);
  // An exclude listed for another repository does not hold this job back, even after the pattern moved there.
  w.policy = { ...policyOf({ [REPO]: repoEntry(), 'acme/other': repoEntry({ exclude: ['skip-me-*'] }) }), policy_sha256: 'policy-3' };
  await w.pass();
  assert.deepEqual(w.calls.materialize.map(call => call.id), ['job-early-1', 'skip-me-1']);
});

// ---------------------------------------------------------------- review fixes (record, discovery, previews)

test('an error the bridge gives for one receipt is written down, reported once, and shown in status', async () => {
  const { directory, ids } = receiptHome(3);
  const home = scratch('home'), clone = path.join(home, 'widget');
  fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
  const configDir = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'steward.json'), JSON.stringify({ ...baseDoc(), repos: { [REPO]: { clone, publish: true } } }), { mode: 0o600 });
  const batches = [];
  const request = async (route, method, payload) => {
    batches.push(payload.items.length);
    return { states: payload.items.map(item => item.id === ids[1] ? { request_id: item.id, error: 'not_owned', classification: 'owner_denial_v1' } : { request_id: item.id, status: 'claimed' }) };
  };
  const deps = { home, root: home, receipts: directory, request, receiptFor: () => ({ token: 't' }) };
  const gh = fakeGh([{ match: [], stdout: [] }]);
  const first = await gh.use(() => stewardCommand(['tick', '--json'], deps));
  assert.equal(first.exitCode, 1);
  assert.deepEqual(first.result.errors.map(error => error.object), [ids[1]]);
  assert.match(first.result.errors[0].message, /owner state could not be read: not_owned/);
  const second = await gh.use(() => stewardCommand(['tick', '--json'], deps));
  assert.equal(second.exitCode, 0);
  assert.deepEqual(second.result.errors, []);
  assert.deepEqual(batches, [3], 'authoritative denial stays settled and claimed siblings cool down');
  const dataDir = path.join(home, '.local/share/dot-bridge/steward');
  const record = openRecord(dataDir, { readOnly: true });
  const note = JSON.parse(record.get(`ineligible:${ids[1]}`).detail);
  record.close();
  assert.equal(note.reason, 'owner_state_error: not_owned');
  assert.match(note.policy, /^[a-f0-9]{64}$/);
  const status = await stewardCommand(['status', '--json'], deps);
  assert.deepEqual(status.result.owner_state_errors.map(item => [item.job, item.reason]), [[ids[1], 'owner_state_error: not_owned']]);
  assert.match((await stewardCommand(['status'], deps)).result, new RegExp(`${ids[1]}  owner_state_error: not_owned`));
});

test('a read-only open refuses a symlinked directory or record, and an empty record reads as empty', () => {
  const real = scratch('ro-real'), link = path.join(scratch('ro-links'), 'steward');
  fs.symlinkSync(real, link);
  assert.throws(() => openRecord(link, { readOnly: true }), /must be a real directory/);
  const dir = scratch('ro-file');
  fs.writeFileSync(path.join(dir, 'elsewhere.sqlite'), '');
  fs.symlinkSync(path.join(dir, 'elsewhere.sqlite'), path.join(dir, 'steward.sqlite'));
  assert.throws(() => openRecord(dir, { readOnly: true }), /must be a regular file/);
  // A record file with no tables (never written to) is empty, not an error.
  const empty = scratch('ro-empty');
  fs.writeFileSync(path.join(empty, 'steward.sqlite'), '');
  const record = openRecord(empty, { readOnly: true });
  assert.deepEqual(record.all(), []);
  assert.deepEqual(record.stateCounts(), {});
  assert.equal(record.get('x'), null);
  assert.equal(record.isPushed(REPO, 1, 'a'), false);
  record.close();
  assert.equal(fs.statSync(path.join(empty, 'steward.sqlite')).size, 0);
});

test('a crash loop reaches the caps', async () => {
  // A row still in `intent` was begun by a pass that died; each new begin counts it.
  const dir = scratch('begin'), record = openRecord(dir);
  assert.equal(record.begin({ key: 'k', object: 'o', action: 'a', input: 'x' }).attempts, 1);
  assert.equal(record.begin({ key: 'k', object: 'o', action: 'a', input: 'x' }).attempts, 2);
  record.settle('k', 'done');
  assert.equal(record.begin({ key: 'k', object: 'o', action: 'a', input: 'x' }).attempts, 2, 'a settled row stays as it is');
  record.close();
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.addJob(finishedJob('job-crash-1'));
  for (let i = 0; i < 5; i++) w.record.begin({ key: 'publish:job-crash-1', object: 'job-crash-1', action: 'publish', input: 'f'.repeat(64) });
  const pass = await w.pass();
  assert.equal(w.calls.materialize.length, 0);
  assert.match(pass.errors[0].message, /publish gave up after 5 interrupted attempts/);
  assert.equal(w.record.get('publish:job-crash-1').state, 'terminal');
});

test('a preview, a check and a status cannot write to the record', async () => {
  const home = scratch('home'), clone = path.join(home, 'widget');
  fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
  const configDir = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'steward.json'), JSON.stringify({ ...baseDoc(), repos: { [REPO]: { clone, publish: true } } }), { mode: 0o600 });
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.addJob(finishedJob('job-ro-1'));
  const deps = { home, root: home, receipts: home };
  await stewardCommand(['tick'], deps, { ops: w.ops });
  const dataDir = path.join(home, '.local/share/dot-bridge/steward');
  // A read-only connection may create the (empty) -wal and -shm files SQLite keeps beside a WAL database; the record itself is untouched.
  const snapshot = () => JSON.stringify([fs.readdirSync(dataDir).filter(name => !/-(?:wal|shm)$/.test(name)).sort(), createHash('sha256').update(fs.readFileSync(path.join(dataDir, 'steward.sqlite'))).digest('hex')]);
  const before = snapshot();
  w.addJob(finishedJob('job-ro-2'));
  const rows = () => { const record = openRecord(dataDir, { readOnly: true }); try { return JSON.stringify(record.all()); } finally { record.close(); } };
  const rowsBefore = rows();
  for (const args of [['tick', '--dry-run'], ['check'], ['status']]) await stewardCommand(args, deps, { ops: w.ops });
  assert.equal(rows(), rowsBefore);
  assert.equal(snapshot(), before);
  const readOnly = openRecord(dataDir, { readOnly: true });
  assert.throws(() => readOnly.begin({ key: 'x', object: 'o', action: 'a', input: 'i' }), /readonly|read-only|read only/i);
  readOnly.close();
});

// ---------------------------------------------------------------- GitHub helpers on a stand-in gh

const verifiedPublisherLogin = principal => principal;
function fakeGh(replies) {
  const dir = scratch('gh'), trace = path.join(dir, 'trace.log'), file = path.join(dir, 'gh');
  fs.writeFileSync(file, `#!${process.execPath}
const fs=require('node:fs'); const args=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(args)+'\\n');
const replies=${JSON.stringify(replies)};
const hit=replies.find(r=>r.match.every(token=>args.includes(token)));
if(!hit){ process.stderr.write('no reply for '+args.join(' ')); process.exit(9); }
if(hit.stderr) process.stderr.write(hit.stderr);
if(hit.stdout!==undefined) fs.writeSync(1,typeof hit.stdout==='string'?hit.stdout:JSON.stringify(hit.stdout));
process.exit(hit.status??0);`, { mode: 0o700 });
  const calls = () => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const use = async work => {
    const previous = process.env.DALAN_GH;
    process.env.DALAN_GH = file;
    try { return await work(); } finally { if (previous === undefined) delete process.env.DALAN_GH; else process.env.DALAN_GH = previous; }
  };
  return { calls, use };
}

test('every open pull request is listed, then the recently closed and merged ones', async () => {
  const row = (number, state = 'OPEN') => ({ number, headRefName: `dalan/job-list-${String(number).padStart(4, '0')}`, headRefOid: sha(number), baseRefName: 'main', state, mergedAt: state === 'MERGED' ? '2026-12-01T00:00:00Z' : null, url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', statusCheckRollup: [], author: { login: 'acme' }, headRepositoryOwner: { login: 'acme' }, isCrossRepository: false });
  const open = Array.from({ length: 450 }, (_, i) => row(i + 1));
  const gh = fakeGh([
    { match: ['api', 'user'], stdout: 'owner-ambient\n' },
    { match: ['open'], stdout: [...open, { ...row(9999), headRefName: 'feature/not-ours' }] },
    { match: ['closed'], stdout: [row(500, 'CLOSED'), row(1, 'CLOSED')] },
    { match: ['merged'], stdout: [row(501, 'MERGED')] },
  ]);
  const { listDalanPulls } = await import('../src/steward-github.mjs');
  const pulls = await gh.use(() => listDalanPulls(REPO, verifiedPublisherLogin('acme')));
  assert.equal(pulls.length, 452, 'older open pull requests are not dropped; a number seen twice counts once');
  assert.deepEqual(pulls.filter(item => item.number > 450).map(item => [item.number, item.state, item.merged]), [[500, 'closed', false], [501, 'merged', true]]);
  assert.equal(pulls.find(item => item.number === 1).state, 'open');
  const asked = gh.calls().filter(args => args[0] === 'pr').map(args => [args[args.indexOf('--state') + 1], args[args.indexOf('--limit') + 1]]);
  assert.deepEqual(asked, [['open', '1000'], ['closed', '200'], ['merged', '200']]);
  assert.ok(gh.calls().filter(args => args[0] === 'pr').slice(1).every(args => !args.at(-1).includes('statusCheckRollup')), 'decisions need no checks');
  assert.ok(gh.calls().filter(args => args[0] === 'pr').every(args => args.at(-1).includes('headRepositoryOwner,isCrossRepository,author')), 'identity fields are requested');
});

test('pull requests on the old name and on a content-addressed name are both found and repaired; the name is never parsed', async () => {
  const V1 = `dalan/v1/${'c3'.repeat(20)}`, V1_UNKNOWN = `dalan/v1/${'d4'.repeat(20)}`;
  // The listing keeps both shapes and drops a name that is neither.
  const row = (number, name, extra = {}) => ({ number, headRefName: name, headRefOid: sha(number), baseRefName: 'main', state: 'OPEN', mergedAt: null, url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', statusCheckRollup: [], author: { login: 'acme' }, headRepositoryOwner: { login: 'acme' }, isCrossRepository: false, ...extra });
  // A fork or another author can reuse a visible Dalan branch name: only same-repository publisher pull requests are listed.
  const gh = fakeGh([{ match: ['api', 'user'], stdout: 'owner-ambient\n' }, { match: ['open'], stdout: [row(1, 'dalan/job-legacy-1'), row(2, V1), row(3, 'dalan/v1/short'), row(4, 'dalan/v1/' + 'C3'.repeat(20)), row(5, 'feature/x'), row(6, V1, { isCrossRepository: true, headRepositoryOwner: { login: 'mallory' }, author: { login: 'mallory' } }), row(7, V1, { author: { login: 'mallory' } }), row(8, V1, { headRepositoryOwner: { login: 'mallory' } })] }, { match: ['closed'], stdout: [] }, { match: ['merged'], stdout: [] }]);
  const { listDalanPulls } = await import('../src/steward-github.mjs');
  assert.deepEqual((await gh.use(() => listDalanPulls(REPO, verifiedPublisherLogin('acme')))).map(item => item.number).sort(), [1, 2]);
  // R-125: the pull requests are the publisher login's, not the ambient gh login's; only the independently verified login is supplied, case aside.
  assert.deepEqual((await gh.use(() => listDalanPulls(REPO, verifiedPublisherLogin('ACME')))).map(item => item.number).sort(), [1, 2]);
  assert.deepEqual(await gh.use(() => listDalanPulls(REPO, verifiedPublisherLogin('owner-ambient'))), [], 'the owner login opened none of them');
  assert.deepEqual(await gh.use(() => listDalanPulls(REPO, null)), [], 'no independently verified login, no Dalan pull requests');
  assert.equal(gh.calls().filter(args => args[0] === 'api').length, 0, 'the ambient login is not even read');

  // A content-addressed branch belongs to the job the steward published it for.
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  w.materializeImpl = async ({ id }) => ({ published: true, pr_url: `https://github.com/${REPO}/pull/${w.nextPr++}`, branch: V1, verified_head_sha: sha(`head-${id}`) });
  w.addJob(finishedJob('job-v1-1'));
  await w.pass();
  assert.equal(JSON.parse(w.record.get('publish:job-v1-1').detail).branch, V1);
  const head = sha('head-job-v1-1');
  w.pulls.set(REPO, [{ ...pull('x', head, { checks: [check('unit')] }), head: V1 }]);
  const pass = await w.pass();
  assert.equal(pass.counts.fix_submitted, 1);
  assert.equal(JSON.parse(w.calls.submit[0].payload).request_id, jobId('fix', head));
  // Merged, it is decided for the same job.
  w.pulls.set(REPO, [{ ...pull('x', head, { merged: true, state: 'merged' }), head: V1 }]);
  await w.pass();
  assert.deepEqual(w.calls.decide.map(call => [call[0], call[1]]), [['job-v1-1', 'applied']]);

  // A branch no record names belongs to no known job, and is left alone; the bridge's record can still name it.
  const u = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  u.pulls.set(REPO, [{ ...pull('x', sha('u'), { checks: [check('unit')] }), head: V1_UNKNOWN }]);
  assert.deepEqual((await u.pass()).actions, []);
  assert.deepEqual(u.calls.submit, []);
  const historical = finishedJob('job-known-1', { at: '2026-11-30T00:00:00.000Z' });
  const withoutScope = structuredClone(historical);
  delete withoutScope.assignment.scope_paths;
  u.addJob(withoutScope);
  u.record.addPushed(REPO, 1, sha('u'));
  u.ops.requestIdForBranch = (branch, repo) => (branch === V1_UNKNOWN && repo === REPO ? 'job-known-1' : null);
  const unproven = await u.pass();
  assert.ok(unproven.actions.some(item => item.result.includes('repair_authority_changed')));
  assert.deepEqual(u.calls.submit, []);
  // Branch attribution is not a write grant. The original same-owner result supplies it separately.
  u.addJob(historical);
  assert.equal((await u.pass()).counts.fix_submitted, 1);
  assert.deepEqual(JSON.parse(u.calls.submit[0].payload).scope_paths, historical.assignment.scope_paths);
  assert.equal(u.calls.submit[0].worker, historical.target_worker);
  assert.equal(u.calls.submit[0].execution, historical.execution);

  // A legacy name still names its job on its own.
  const l = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  await publishAndWatch(l, 'job-legacy-1', { checks: [check('unit')] });
  assert.equal((await l.pass()).counts.fix_submitted, 1);
});

test('a merged pull request at a head Dalan never recorded decides nothing (M-132)', async () => {
  const w = world({ repos: { [REPO]: repoEntry() } });
  const head = await publishAndWatch(w, 'job-headcheck-1');
  w.pulls.set(REPO, [pull('job-headcheck-1', sha('someone-elses-head'), { merged: true, state: 'merged', mergeCommit: sha('merge-1') })]);
  await w.pass();
  assert.deepEqual(w.calls.decide, []); assert.deepEqual(w.calls.integrated, []);
  w.pulls.set(REPO, [pull('job-headcheck-1', head, { merged: true, state: 'merged', mergeCommit: sha('merge-1') })]);
  await w.pass();
  assert.deepEqual(w.calls.integrated.map(call => call[0]), ['job-headcheck-1']);
  assert.deepEqual(w.calls.decide.map(call => [call[0], call[1]]), [['job-headcheck-1', 'applied']]);
});

test('a grant that allows the branch and no draft publishes a branch the steward has nothing to watch on', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  w.materializeImpl = async ({ id }) => ({ published: true, pr_url: null, branch: `dalan/v1/${'e5'.repeat(20)}`, verified_head_sha: sha(`head-${id}`) });
  w.addJob(finishedJob('job-branchonly-1'));
  const pass = await w.pass();
  assert.equal(pass.counts.published, 1);
  assert.match(pass.actions[0].result, /published branch dalan\/v1\/e5.* \(no pull request: the grant does not allow a draft\)/);
  const detail = JSON.parse(w.record.get('publish:job-branchonly-1').detail);
  assert.equal(w.record.get('publish:job-branchonly-1').state, 'done'); assert.equal(detail.url, null); assert.equal(detail.pr, null);
  await w.pass();
  assert.equal(w.calls.materialize.length, 1, 'published once');
  // The same through the real publication step: a standing grant without draft returns a branch and the steward settles it.
  assert.equal(w.record.isPushed(REPO, 1, sha('head-job-branchonly-1')), false);
});

test('a branch published without a pull request is decided by the branch: applied only when the base holds its changes', async () => {
  const branch = `dalan/v1/${'f6'.repeat(20)}`;
  const branchOnly = async (extra = {}) => {
    const w = world({ repos: { [REPO]: repoEntry(extra) } });
    w.materializeImpl = async ({ id }) => ({ published: true, pr_url: null, branch, target_base: 'main', verified_head_sha: sha(`head-${id}`) });
    w.addJob(finishedJob('job-bdecide-1'));
    await w.pass();
    return w;
  };
  // Not on the base: nothing is recorded, and the answer is remembered, so an unchanged branch is not merged against the base again.
  const w = await branchOnly();
  w.onBase = false;
  const first = await w.pass();
  assert.deepEqual(first.actions, []); assert.deepEqual(w.calls.decide, []);
  assert.equal(w.calls.changesOnBase.length, 1);
  assert.equal(w.record.get(`onbase:${REPO}@${branch}`).detail, `${w.closedBaseTip} ${sha('head-job-bdecide-1')}`);
  await w.pass();
  assert.equal(w.calls.changesOnBase.length, 1, 'not asked again while the base tip and the branch head stay the same');
  assert.deepEqual(w.calls.decide, []);
  // The base moves on and now holds the changes: applied, once.
  w.closedBaseTip = sha('closed-base-9'); w.onBase = true;
  const landed = await w.pass();
  assert.deepEqual(w.calls.decide.map(call => call.slice(0, 2)), [['job-bdecide-1', 'applied']]);
  assert.match(w.calls.decide[0][2], /^branch dalan\/v1\/f6.* has no pull request; its changes are on main$/);
  assert.equal(landed.counts.decided, 1);
  await w.pass();
  assert.equal(w.calls.decide.length, 1);
  assert.equal(w.calls.baseTip, 4, 'the base tip is read once per pass for this branch');

  // git cannot tell, or the base cannot be read: nothing is recorded.
  const u = await branchOnly();
  u.onBase = null; await u.pass(); u.closedBaseTip = null; await u.pass();
  assert.deepEqual(u.calls.decide, []);
  // An owner who turned decisions off gets none, and git is not asked.
  const off = await branchOnly({ decide_merged: false });
  off.onBase = true; await off.pass();
  assert.deepEqual(off.calls.decide, []); assert.deepEqual(off.calls.changesOnBase, []);
  // A job that has a pull request is decided through the pull request, never by its branch.
  const withPr = world({ repos: { [REPO]: repoEntry() } });
  withPr.addJob(finishedJob('job-haspr-1')); await withPr.pass();
  withPr.onBase = true; await withPr.pass();
  assert.deepEqual(withPr.calls.decide, []); assert.deepEqual(withPr.calls.changesOnBase, []);
  // A dry run records nothing.
  const dry = await branchOnly();
  dry.onBase = true; await dry.pass({ dryRun: true });
  assert.deepEqual(dry.calls.decide, []);
});

// Only this disposable adapter translates the already validated fixture HTTPS URL.
// No connection to GitHub, host credentials or installed helper leaves these tests.
function localPreview(bare,clone) {
  const repo='example/fixture',url='https://github.com/example/fixture.git';
  const deps={run:(cwd,args,{env,input,encoding='utf8'})=>{
    if(args[0]==='config'&&args.includes('--get-all'))return {status:0,stdout:url+'\0'};
    if(args.includes('ls-remote')||args.includes('fetch')){
      assert.notEqual(cwd,clone,'transport never enters the owner clone');
      assert.ok(args.includes(url));
      args=['-c','protocol.file.allow=always',...args.map(arg=>arg===url?bare:arg)];
    }
    return spawnSync('git',['-C',cwd,...args],{env,input,encoding});
  }};
  return {
    tip:base=>baseTipOrNull({clone,repo,remote:'origin',base},deps),
    changes:(baseTip,selector)=>changesOnBase({clone,repo,remote:'origin',base:'main',baseTip,...selector},deps),
  };
}

test('deciding a branch with no pull request only reads the remote', () => {
  const { bare, clone } = repoFixture('branchdecide');
  const other = scratch('branchdecide-other');
  spawnSync('git', ['clone', '-q', bare, other]);
  for (const [key, value] of [['user.name', 'Fixture Owner'], ['user.email', 'owner@example.test']]) git(other, 'config', key, value);
  const branch = `dalan/v1/${'a7'.repeat(20)}`;
  fs.writeFileSync(path.join(other, 'b.txt'), 'new file\n');
  git(other, 'add', '-A'); git(other, 'commit', '-qm', 'work');
  const head = git(other, 'rev-parse', 'HEAD');
  git(other, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  const pushes = path.join(scratch('watch2'), 'pushes.log');
  watchedRemote(bare, pushes);
  const refsBefore = git(bare, 'for-each-ref');
  const preview=localPreview(bare,clone),baseTip=()=>preview.tip('main');
  const ask = () => preview.changes(baseTip(),{branch,headSha:head});
  assert.equal(ask(), false, 'the base does not hold the branch yet');
  fs.writeFileSync(path.join(clone, 'b.txt'), 'new file\n');
  git(clone, 'add', '-A'); git(clone, 'commit', '-qm', 'squashed'); git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const afterPush = git(bare, 'for-each-ref'); fs.rmSync(pushes, { force: true });
  assert.equal(ask(), true, 'a squash of the same changes counts');
  assert.equal(preview.changes(baseTip(),{branch:'main',headSha:head}), null, 'a name that is not a dalan branch is not read');
  assert.equal(fs.existsSync(pushes), false, 'the remote received no push');
  assert.equal(git(bare, 'for-each-ref'), afterPush);
  assert.notEqual(refsBefore, afterPush);
});

test('the steward has no way to write to a branch: no push, force, merge, rebase or delete anywhere in its code', () => {
  for (const file of ['steward.mjs', 'steward-git.mjs', 'steward-cli.mjs', 'steward-github.mjs']) {
    const text = fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n')
      // Exact read-only GitHub activity enum; not an invocation of git push.
      .replace("const moving=new Set(['push','force_push','branch_creation','pr_merge']);", "const moving=new Set();");
    assert.doesNotMatch(text, /['"`]push['"`]|force-with-lease|['"`]--force|send-pack|['"`]rebase['"`]|['"`]merge['"`](?!-)|--delete|['"`]branch['"`], ?['"`]-[dD]|pr', 'merge|reopen|edit/, file);
  }
});

test('base failures are keyed by workflow and job', async () => {
  const gh = fakeGh([
    { match: ['list'], stdout: [{ databaseId: 11, workflowName: 'build', conclusion: 'failure', createdAt: '2026-12-14T02:00:00Z' }, { databaseId: 10, workflowName: 'build', conclusion: 'success', createdAt: '2026-12-13T02:00:00Z' },
      { databaseId: 12, workflowName: 'lint', conclusion: 'success', createdAt: '2026-12-14T01:00:00Z' }] },
    { match: ['view', '11'], stdout: { jobs: [{ name: 'test', conclusion: 'failure' }, { name: 'docs', conclusion: 'success' }, { name: 'e2e', conclusion: 'cancelled' }] } },
  ]);
  const { baseBranchFailures } = await import('../src/steward-github.mjs');
  const keys = await gh.use(() => baseBranchFailures(REPO, 'main'));
  assert.deepEqual([...keys], [checkKey('build', 'test')]);
});

test('log text keeps no secrets or machine paths, in an excerpt or in the stand-in line', async () => {
  const { cleanLogText, checkLogExcerpt } = await import('../src/steward-github.mjs');
  const dirty = [
    'error: API_TOKEN=abc123xyz failed', 'error: password: hunter2 rejected', 'failed with DB_PASSWORD="two words" and my_secret=s3cr3t', 'error NPM_CONFIG_API_KEY: k-1', 'fail PRIVATE_KEY_PATH=/root/.ssh/id',
    'curl -H "Authorization: Bearer abc.def-ghi" and Authorization: Basic dXNlcjpwYXNz', 'sent Bearer zzTOPzz9 to the server', '{"token": "json secret", "api_key":"json-key"}',
    'git clone https://deploy:s3cretpw@github.com/a/b.git', 'fetch https://onlytoken9@github.com/a/b',
    'error at /usr/lib/node_modules/pkg/lib/x.js:3', 'error at C:\\Users\\ann\\proj\\src\\a.js:9', 'error at D:\\a\\widget\\widget\\src\\b.js:4', 'error at /home/runner/work/widget/widget/src/c.js:5',
  ].join('\n');
  const clean = cleanLogText(dirty);
  for (const leak of ['abc123xyz', 'hunter2', 'two words', 's3cr3t', 'k-1', 'abc.def-ghi', 'dXNlcjpwYXNz', 'zzTOPzz9', 'json secret', 'json-key', 's3cretpw', 'deploy', 'onlytoken9', '/usr/lib', '/root', 'ann', 'C:\\', 'D:\\', '/home/runner']) assert.ok(!clean.includes(leak), `${leak} leaked: ${clean}`);
  for (const kept of ['x.js:3', 'a.js:9', 'src\\b.js:4', 'src/c.js:5', 'API_TOKEN=[redacted]', 'password: [redacted]', 'Authorization: [redacted]', 'Bearer [redacted]', 'https://[redacted]@github.com/a/b.git']) assert.ok(clean.includes(kept), `${kept} lost: ${clean}`);
  // The line that stands in for a log that could not be read repeats gh's own error, so it is cleaned the same way.
  const gh = fakeGh([{ match: ['run'], status: 1, stderr: 'HTTP 403: token=ghs_abcdefghijklmnopqrstuvwx1234 denied for /home/ann/secret-dir/x.log' }]);
  const standIn = await gh.use(() => checkLogExcerpt(REPO, { jobId: '5' }));
  assert.match(standIn, /^\(the log could not be read: /);
  assert.ok(!/ghs_|ann|secret-dir/.test(standIn), standIn);
  assert.ok(isStandIn(standIn));
});

// ---------------------------------------------------------------- real git

const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
function repoFixture(name) {
  const bare = path.join(scratch(name), 'remote.git'), clone = scratch(`${name}-clone`);
  spawnSync('git', ['init', '--quiet', '--bare', '-b', 'main', bare]);
  git(clone, 'init', '--quiet', '-b', 'main');
  for (const [key, value] of [['user.name', 'Fixture Owner'], ['user.email', 'owner@example.test']]) git(clone, 'config', key, value);
  git(clone, 'remote', 'add', 'origin', bare);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'one\n');
  git(clone, 'add', '.'); git(clone, 'commit', '-qm', 'first');
  git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  return { bare, clone };
}
const patchOf = (clone, change) => {
  change();
  git(clone, 'add', '-A');
  const diff = spawnSync('git', ['-C', clone, 'diff', '--cached', '--binary'], { encoding: 'buffer' }).stdout;
  git(clone, 'reset', '-q', '--hard');
  return diff;
};

// A bare remote that notes every push it receives, and a git wrapper that notes every command, so a test can prove nothing is written.
function watchedRemote(bare, log) {
  const hook = path.join(bare, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, `#!/bin/sh\necho push >> ${JSON.stringify(log)}\ncat >/dev/null\n`, { mode: 0o755 });
}
function gitLog(file) {
  const wrapper = path.join(path.dirname(file), 'git-logged');
  fs.writeFileSync(wrapper, `#!/bin/sh\necho "$@" >> ${JSON.stringify(file)}\nexec git "$@"\n`, { mode: 0o755 });
  return wrapper;
}

test('R-079 a missing, out-of-scope or unusable publisher is refused by name before any local preparation', () => {
  const clone = path.join(scratch('nowhere'), 'no-such-clone');
  const input = { clone, remote: 'origin', branch: 'dalan/job-build-1', expectedSha: 'a'.repeat(40), patchBytes: 'x', message: 'Fix', repo: 'example-owner/example-repo' };
  // The clone does not exist: only a check made before the clone is touched can produce these refusals.
  assert.throws(() => buildFixCommit({ ...input, publisher: null }), error => error.local_code === 'publisher_credential_missing' && /no dedicated publisher login/.test(error.message) && /Fix: /.test(error.message));
  for (const attestation of [{ principal: 'not a login' }, { principal: 'dalan-steward', commit_email: 'bad email' }, {}]) {
    assert.throws(() => buildFixCommit({ ...input, publisher: { attestation } }), error => error.local_code === 'publisher_identity_unusable' && /example-owner\/example-repo/.test(error.message) && /principal or commit_email/.test(error.message));
  }
  assert.throws(() => buildFixCommit({ ...input, publisher: { attestation: { principal: 'dalan-steward' }, covers: () => true } }), error => error.local_code === undefined, 'a usable identity reaches the clone check');
  // R-109: a usable identity that does not cover the repository is refused here too, whoever the caller is (a login with no covers() is no cover).
  for (const covers of [() => false, undefined])
    assert.throws(() => buildFixCommit({ ...input, publisher: { attestation: { principal: 'dalan-steward' }, covers } }), error => error.local_code === 'publisher_credential_scope' && /example-owner\/example-repo/.test(error.message));
  assert.equal(publisherRefusal('publisher_credential_scope', 'a/b').local_code, 'publisher_credential_scope');
  assert.match(publisherRefusal('publisher_credential_scope', 'a/b').message, /does not cover a\/b.*Fix: add the repository/);
});

test('a sealed patch becomes a commit kept in the clone; nothing is written to the remote', () => {
  const { bare, clone } = repoFixture('build');
  const base = git(clone, 'rev-parse', 'HEAD');
  for (const branch of ['dalan/job-build-1', `dalan/v1/${'ab'.repeat(20)}`]) git(clone, 'push', '-q', 'origin', `${base}:refs/heads/${branch}`);
  const patch = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'a.txt'), 'one\ntwo\n'));
  const pushes = path.join(scratch('watch'), 'pushes.log'), commands = path.join(path.dirname(pushes), 'commands.log');
  watchedRemote(bare, pushes);
  const previous = process.env.DALAN_GIT; process.env.DALAN_GIT = gitLog(commands);
  try {
    const refsBefore = git(bare, 'for-each-ref');
    const input = { clone, remote: 'origin', branch: 'dalan/job-build-1', expectedSha: base, originalAssignment: { execution_scope: 'implementation', scope_paths: ['a.txt', 'zzz.txt'] }, patchBytes: patch, message: 'Fix CI', commitDate: '1760000000 +0000', publisher: { attestation: { principal: 'dalan-steward' }, covers: () => true } };
    const first = buildFixCommit(input);
    assert.equal(first.ready, true);
    assert.equal(git(clone, 'rev-parse', `refs/dalan/fix-ready/${first.sha}`), first.sha, 'the commit is kept under a local ref');
    assert.equal(git(clone, 'rev-parse', `${first.sha}^`), base);
    assert.equal(git(clone, 'show', `${first.sha}:a.txt`), 'one\ntwo');
    assert.equal(git(clone, 'log', '-1', '--format=%an <%ae> %cn <%ce> %s', first.sha), 'dalan-steward <dalan-steward@users.noreply.github.com> dalan-steward <dalan-steward@users.noreply.github.com> Fix CI', 'the fix commit carries the bridge steward (publisher) identity, not the clone owner identity');
    assert.equal(git(clone, 'status', '--porcelain'), '');
    // The remote branch is where it was, and no push reached the remote at all.
    assert.equal(git(bare, 'for-each-ref'), refsBefore);
    assert.equal(git(bare, 'rev-parse', 'refs/heads/dalan/job-build-1'), base);
    assert.equal(fs.existsSync(pushes), false, 'the remote received no push');
    const ran = fs.readFileSync(commands, 'utf8').split('\n').filter(Boolean);
    assert.ok(ran.length > 5);
    assert.ok(!ran.some(line => /(^|\s)(push|send-pack|merge|rebase)(\s|$)|--force|--delete|update-ref -d refs\/heads/.test(line.replace(/commit-tree.*/, ''))), ran.join('\n'));
    assert.ok(ran.every(line => !/refs\/heads/.test(line) || /ls-remote|fetch/.test(line)), 'refs/heads is only read: ls-remote and fetch');
    // The same fix again finds its kept commit.
    assert.deepEqual(buildFixCommit(input), { sha: first.sha, already: true });
    // A content-addressed branch is a branch too.
    assert.equal(buildFixCommit({ ...input, branch: `dalan/v1/${'ab'.repeat(20)}` }).sha, first.sha);
    assert.equal(fs.existsSync(pushes), false);
  } finally { if (previous === undefined) delete process.env.DALAN_GIT; else process.env.DALAN_GIT = previous; }
});

test('a fix for a branch that moved is stale and is not built over it', () => {
  const { bare, clone } = repoFixture('stale');
  const base = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', `${base}:refs/heads/dalan/job-stale-1`);
  const patch = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'a.txt'), 'one\ntwo\n'));
  const other = scratch('other');
  git(other, 'clone', '-q', bare, '.');
  git(other, 'config', 'user.name', 'Someone'); git(other, 'config', 'user.email', 'someone@example.test');
  git(other, 'checkout', '-q', '-b', 'edit', 'origin/dalan/job-stale-1');
  fs.writeFileSync(path.join(other, 'b.txt'), 'theirs\n');
  git(other, 'add', '.'); git(other, 'commit', '-qm', 'theirs');
  git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/dalan/job-stale-1');
  const moved = git(bare, 'rev-parse', 'refs/heads/dalan/job-stale-1');
  const result = buildFixCommit({ clone, remote: 'origin', branch: 'dalan/job-stale-1', expectedSha: base, patchBytes: patch, originalAssignment: { execution_scope: 'implementation', scope_paths: ['a.txt'] }, message: 'Fix', commitDate: '1760000000 +0000', publisher: { attestation: { principal: 'dalan-steward' }, covers: () => true } });
  assert.deepEqual(result, { stale: true });
  assert.equal(git(bare, 'rev-parse', 'refs/heads/dalan/job-stale-1'), moved);
});

test('a sealed patch that does not apply, changes nothing or carries a secret is refused', () => {
  const { bare, clone } = repoFixture('refuse');
  const base = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', `${base}:refs/heads/dalan/job-refuse-1`);
  // The publisher is judged first now (R-079), so a patch refusal below needs one that is usable.
  const input = { clone, remote: 'origin', branch: 'dalan/job-refuse-1', expectedSha: base, originalAssignment: { execution_scope: 'implementation', scope_paths: ['a.txt', 'zzz.txt', 'k.txt'] }, message: 'Fix', commitDate: '1760000000 +0000', publisher: { attestation: { principal: 'dalan-steward' }, covers: () => true } };
  const bad = Buffer.from('diff --git a/zzz.txt b/zzz.txt\n--- a/zzz.txt\n+++ b/zzz.txt\n@@ -1 +1 @@\n-nothing\n+something\n');
  assert.throws(() => buildFixCommit({ ...input, patchBytes: bad }), /does not apply/);
  assert.throws(() => buildFixCommit({ ...input, branch: 'main', patchBytes: bad }), /dalan branch/);
  const keyText = ['-----BEGIN', ' RSA PRIVATE KEY-----'].join('');
  const secret = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'k.txt'), `${keyText}\nMIIEowIBAAKCAQEA\n`));
  assert.throws(() => buildFixCommit({ ...input, patchBytes: secret }), /scan/);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/dalan/job-refuse-1'), base);
  assert.equal(git(clone, 'for-each-ref', 'refs/dalan/fix-ready'), '', 'nothing was kept');
});

test('a closed pull request counts as landed only when merging it into the base would change nothing', () => {
  const { bare, clone } = repoFixture('onbase');
  // Work made in another clone, pushed only as the pull request ref GitHub keeps after a branch is deleted.
  const other = scratch('onbase-other');
  spawnSync('git', ['clone', '-q', bare, other]);
  for (const [key, value] of [['user.name', 'Fixture Owner'], ['user.email', 'owner@example.test']]) git(other, 'config', key, value);
  fs.writeFileSync(path.join(other, 'b.txt'), 'new file\n');
  git(other, 'add', '-A'); git(other, 'commit', '-qm', 'work');
  fs.writeFileSync(path.join(other, 'a.txt'), 'one\ntwo\n');
  git(other, 'commit', '-qam', 'more work');
  const head = git(other, 'rev-parse', 'HEAD');
  git(other, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
  const preview=localPreview(bare,clone);
  const ask=()=>preview.changes(preview.tip('main'),{number:7,headSha:head});
  assert.equal(ask(), false, 'the base does not hold the work yet');
  // The same changes land on main as one squashed commit made elsewhere, after other work.
  fs.writeFileSync(path.join(clone, 'c.txt'), 'unrelated\n');
  git(clone, 'add', '-A'); git(clone, 'commit', '-qm', 'unrelated');
  fs.writeFileSync(path.join(clone, 'b.txt'), 'new file\n');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'one\ntwo\n');
  git(clone, 'add', '-A'); git(clone, 'commit', '-qm', 'squashed');
  git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  assert.equal(ask(), true);
  // Main then changes one of those lines again: the work is no longer all there.
  fs.writeFileSync(path.join(clone, 'a.txt'), 'one\nthree\n');
  git(clone, 'commit', '-qam', 'changed again');
  git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  assert.equal(ask(), false);
  // A head that cannot be fetched, or a bad input: git cannot tell.
  const tip=preview.tip('main');
  assert.equal(preview.changes(tip,{number:8,headSha:'f'.repeat(40)}), null);
  assert.equal(preview.changes(tip,{number:7,headSha:'nope'}), null);
  assert.equal(preview.tip('gone'), null);
});

test('Steward preview leaves the owner Git database byte-for-byte unchanged', async t => {
  const snapshot = dir => {
    return fs.readdirSync(dir,{recursive:true}).sort().map(name=>{
      const file=path.join(dir,name),st=fs.lstatSync(file);
      return [name,st.mode,st.mtimeMs,st.isDirectory()?'directory':st.isSymbolicLink()?fs.readlinkSync(file):
        createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
    });
  };
  function prepared() {
    const {bare,clone} = repoFixture('readonly-preview');
    git(clone,'config','maintenance.auto','false'); // after a fetch, git would work on in the background and change the files that are compared
    const other = scratch('readonly-preview-other');
    const cloned=spawnSync('git', ['clone','-q',bare,other], {encoding:'utf8'});
    assert.equal(cloned.status,0,cloned.stderr);
    git(other,'config','user.name','Fixture');
    git(other,'config','user.email','fixture@example.test');
    const original=git(other,'rev-parse','HEAD');
    fs.writeFileSync(path.join(other,'base-only.txt'),'change on main\n');
    git(other,'add','-A');git(other,'commit','-qm','ahead of the owner');
    const base=git(other,'rev-parse','HEAD');
    git(other,'push','-q','origin','HEAD:refs/heads/main');
    git(other,'checkout','-qb','reviewed',original);
    fs.writeFileSync(path.join(other,'head-only.txt'),'independent reviewed change\n');
    git(other,'add','-A');git(other,'commit','-qm','reviewed');
    const head=git(other,'rev-parse','HEAD');
    git(other,'push','-q','origin','HEAD:refs/pull/17/head');
    fs.symlinkSync('a.txt',path.join(clone,'owner-link'));
    return {clone,bare,base,head,preview:localPreview(bare,clone)};
  }
  await t.test('lookup of a base not in the owner repo does not import objects',()=>{
    const {clone,base,preview}=prepared(), before=snapshot(clone);
    assert.equal(preview.tip('main'),base);
    assert.deepEqual(snapshot(clone),before);
  });
  const oldTmp=process.env.TMPDIR, cache=scratch('readonly-preview-temp');
  process.env.TMPDIR=cache;
  t.after(()=>{if(oldTmp===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=oldTmp;});
  await t.test('both exact commits can be fetched privately when absent from the owner repo',()=>{
    const {clone,base,head,preview}=prepared(), before=snapshot(clone);
    assert.equal(preview.changes(base,{number:17,headSha:head}),false);
    assert.deepEqual(snapshot(clone),before);
    assert.deepEqual(fs.readdirSync(cache),[],'the combined fetch leaves no temporary evidence store');
  });
  await t.test('linked owner worktree and common Git database are read-only',()=>{
    const {clone,bare,base,head}=prepared();
    const linked=path.join(scratch('readonly-preview-linked'),'work');
    git(clone,'worktree','add','-q','--detach',linked);
    const before=[snapshot(clone),snapshot(linked)];
    assert.equal(localPreview(bare,linked).changes(base,{number:17,headSha:head}),false);
    assert.deepEqual([snapshot(clone),snapshot(linked)],before);
    assert.deepEqual(fs.readdirSync(cache),[]);
  });
  for(const hasHead of [false,true]) await t.test(hasHead?'merge computation leaves no new owner tree':'fetching missing head stays private',()=>{
    const {clone,base,head,preview}=prepared();
    git(clone,'fetch','-q','--no-write-fetch-head','origin','main');
    if(hasHead)git(clone,'fetch','-q','--no-write-fetch-head','origin','refs/pull/17/head');
    const before=snapshot(clone);
    assert.equal(preview.changes(base,{number:17,headSha:head}),false);
    assert.equal(preview.changes(base,{number:18,headSha:'f'.repeat(40)}),null);
    assert.deepEqual(snapshot(clone),before);
    assert.deepEqual(fs.readdirSync(cache),[],'every temporary evidence store is removed');
  });
});

// ---------------------------------------------------------------- materialize into a named base branch

// mainHasShip: the remote's main fast-forwards to the ship commit, so a job made on it is on the default branch too.
function materializeFixture({ mainHasShip = false } = {}) {
  const { bare, clone } = repoFixture('prbase');
  const main = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-q', '-b', 'ship');
  fs.writeFileSync(path.join(clone, 'ship.txt'), 'ship only\n');
  git(clone, 'add', '.'); git(clone, 'commit', '-qm', 'ship work');
  const shipBase = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/ship');
  if (mainHasShip) git(bare, 'update-ref', 'refs/heads/main', shipBase);
  git(clone, 'checkout', '-q', 'main');
  const url = `https://github.com/${REPO}.git`;
  git(clone, 'remote', 'set-url', 'origin', url);
  let candidateTree;
  const patchAtShip = (() => {
    git(clone, 'checkout', '-q', '--detach', shipBase);
    const patch = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'new.txt'), 'hello\n'));
    fs.writeFileSync(path.join(clone,'new.txt'),'hello\n');
    git(clone,'add','new.txt');candidateTree=git(clone,'write-tree');
    git(clone,'reset','-q','--hard',shipBase);
    git(clone, 'checkout', '-q', 'main');
    return patch;
  })();
  const executable = (file, body) => fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o700 });
  const dir = scratch('bin'), trace = path.join(dir, 'gh.log'), head = path.join(dir, 'head.json');
  executable(path.join(dir, 'git'), `
    const {spawnSync}=require('node:child_process'); const args=process.argv.slice(2);
    const network=args.some(a=>['push','fetch','ls-remote'].includes(a));
    const mapped=args.map(a=>network&&(a==='origin'||/github\\.com[:\\/]acme\\/widget(\\.git)?$/.test(a))?${JSON.stringify(bare)}:a);
    const flag=name=>require('node:fs').existsSync(__dirname+'/'+name);
    if(flag('fail-update-ref')&&args.includes('update-ref')) process.exit(1);
    if(flag('fail-base-fetch')&&args.some(a=>a.startsWith('+refs/heads/'))) process.exit(1);
    process.exit(spawnSync('git',mapped,{stdio:'inherit',env:{...process.env,...(network&&mapped.includes(${JSON.stringify(bare)})?{GIT_ALLOW_PROTOCOL:'file'}:{})}}).status??1);`);
  executable(path.join(dir, 'gh'), `
    const fs=require('node:fs'),{execFileSync}=require('node:child_process'); const args=process.argv.slice(2);${ghTargetStub('args')}
    if(args[0]==='auth'){ console.log('Logged in to github.com account fixture'); process.exit(0); }
    else if(args[0]==='repo'&&args[1]==='view') console.log('main');
    else if(args[0]==='pr'&&args[1]==='list'){
      // Honest lookup: the pull requests this fake created for the asked head, none otherwise.
      const asked=args[args.indexOf('--head')+1];
      let made=[]; try{ made=fs.readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n').filter(Boolean).map(l=>JSON.parse(l)); }catch{}
      for(const c of made) if(c[c.indexOf('--head')+1]===asked) console.log('https://github.com/${REPO}/pull/5'); }
    else if(args[0]==='pr'&&args[1]==='create'){ fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(args)+'\\n');
      fs.writeFileSync(${JSON.stringify(head)},JSON.stringify({head:args[args.indexOf('--head')+1],base:args[args.indexOf('--base')+1]}));
      console.log('https://github.com/${REPO}/pull/5'); }
    else if(args[0]==='api'){ const p=JSON.parse(fs.readFileSync(${JSON.stringify(head)},'utf8'));
      const sha=execFileSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+p.head],{encoding:'utf8'}).trim();
      console.log(['${REPO}',sha,p.head,'${REPO}',p.base,'open','true'].join(' ')); }
    else process.exit(1);`);
  const grantFile = path.join(dir, 'materialize.json');
  installFixturePublisher(grantFile, [REPO]);
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', audience: 'public', mode: 'standing', draft: true, grant: [`repo:${REPO}`] }), { mode: 0o600 });
  const job = (id, base, patch) => bindCheckReceipts({ request_id: id, status: 'finished', publication_authority: { relationship_id: 'rel_1', ended: false, publish_grant: [`repo:${REPO}`] },
    assignment: { title: 'Add new file', inputs: [{ github_repo: REPO, base_sha: base }], execution_scope: 'implementation', scope_paths: ['.'] },
    report: { outcome: 'completed', created_at: '2026-12-14T00:00:00.000Z', receipt_id: 'receipt-1', delegated_result: { requirements:{publication:'draft'}, verification: { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] } }, summary: 'Added a file.',
      workspace_evidence: { base_sha: base, patch_artifact: { artifact_id: 'art_fixture1', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } },{tree:candidateTree});
  const publish = async (id, base, prBase, extra = {}) => {
    const previous = { git: process.env.DALAN_GIT, gh: process.env.DALAN_GH };
    process.env.DALAN_GIT = path.join(dir, 'git'); process.env.DALAN_GH = path.join(dir, 'gh');
    try {
      const got = job(id, base, patchAtShip);
      return await fixtureMaterialize({ id, got, grantFile, dir: clone, standingOnly: true, prBase, ledger: testLedger(), ...extra, recheck: async () => structuredClone(got), download: async () => patchAtShip },patchAtShip,{objectSource:bare});
    } finally {
      for (const [name, value] of [['DALAN_GIT', previous.git], ['DALAN_GH', previous.gh]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  };
  return { bare, clone, main, shipBase, trace, publish, dir };
}

test('materialize opens the pull request against a named base branch', async () => {
  const f = materializeFixture();
  const result = await f.publish('job-shipped-1', f.shipBase, 'ship');
  assert.equal(result.published, true);
  assert.equal(result.pr_url, `https://github.com/${REPO}/pull/5`);
  const args = JSON.parse(fs.readFileSync(f.trace, 'utf8').trim());
  assert.equal(args[args.indexOf('--base') + 1], 'ship');
  assert.equal(git(f.bare, 'rev-parse', 'refs/heads/'+result.branch+'^'), f.shipBase);
  assert.equal(git(f.bare, 'show', 'refs/heads/'+result.branch+':new.txt'), 'hello');
});

test('materialize refuses a base branch that does not hold the job\'s base commit, and a bad branch name', async () => {
  const f = materializeFixture();
  await assert.rejects(() => f.publish('job-offbase-1', f.shipBase, 'main'), error => error.local_code === 'base_not_on_pr_base' && /not part of the main branch of .*acme\/widget/.test(error.message));
  assert.equal(git(f.bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan'), '');
  assert.equal(fs.existsSync(f.trace), false);
  await assert.rejects(() => f.publish('job-badname-1', f.shipBase, 'a..b'), /one branch name/);
  await assert.rejects(() => f.publish('job-badname-2', f.shipBase, '--force'), /one branch name/);
  assert.equal(git(f.bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan'), '');
});

test('materialize tells a base commit it cannot find from one that is not on the base branch, and leaves FETCH_HEAD and refs alone', async () => {
  const f = materializeFixture();
  const fetchHead = path.join(f.clone, '.git', 'FETCH_HEAD');
  fs.writeFileSync(fetchHead, 'the owner\'s own fetch\n');
  // The pinned commit is not in the clone and cannot be fetched: the owner can retry, the job is not at fault.
  await assert.rejects(() => f.publish('job-unavailable-1', sha('a commit nobody has'), 'ship'), error => error.local_code === 'base_commit_unavailable' && /try again later/.test(error.message));
  // Present but not on the named branch: still the job's fault.
  await assert.rejects(() => f.publish('job-offbase-2', f.shipBase, 'main'), error => error.local_code === 'base_not_on_pr_base');
  // A good run fetches the branch into a private ref it removes again.
  const result = await f.publish('job-fetchhead-1', f.shipBase, 'ship');
  assert.equal(result.published, true);
  assert.equal(fs.readFileSync(fetchHead, 'utf8'), 'the owner\'s own fetch\n');
  assert.equal(git(f.clone, 'for-each-ref', '--format=%(refname)', 'refs/dalan'), '');
});

test('the private base ref is removed with hooks off, and a ref that stays is reported', async () => {
  const f = materializeFixture();
  const marker = path.join(f.dir, 'hook-ran');
  const hook = path.join(f.clone, '.git', 'hooks', 'reference-transaction');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\necho ran >> ${marker}\n`, { mode: 0o755 });
  // The hook is real: plain git runs it on a ref update.
  git(f.clone, 'update-ref', 'refs/dalan/probe', f.main);
  assert.equal(fs.existsSync(marker), true, 'the fixture hook fires under plain git');
  git(f.clone, 'update-ref', '-d', 'refs/dalan/probe');
  fs.rmSync(marker);
  const result = await f.publish('job-hooks-1', f.shipBase, 'ship');
  assert.equal(result.published, true);
  assert.equal(fs.existsSync(marker), false, 'no hook of the clone ran');
  assert.equal(result.warnings, undefined);
  // A delete that fails is part of the result, and the leftover ref is named.
  fs.writeFileSync(path.join(f.dir, 'fail-update-ref'), '');
  const warned = await f.publish('job-hooks-2', f.shipBase, 'ship');
  assert.equal(warned.warnings.length, 1);
  assert.match(warned.warnings[0], /private ref refs\/dalan\/materialize-base\/.* could not be removed/);
  // W3-21: the private ref lives in the private preparation repository, so the owner's clone never holds a leftover.
  assert.equal(git(f.clone, 'for-each-ref', '--format=%(refname)', 'refs/dalan'), '');
});

test('a publication leaves FETCH_HEAD and the clone alone, and a base branch that cannot be fetched is a wait', async () => {
  const f = materializeFixture({ mainHasShip: true });
  // The job's base commit is only on the remote: drop it from the clone so the publication has to fetch it.
  const forget = fixture => { git(fixture.clone, 'branch', '-D', 'ship'); git(fixture.clone, 'update-ref', '-d', 'refs/remotes/origin/ship'); git(fixture.clone, 'reflog', 'expire', '--expire=now', '--all'); git(fixture.clone, 'gc', '-q', '--prune=now'); };
  forget(f);
  assert.notEqual(spawnSync('git', ['-C', f.clone, 'cat-file', '-e', `${f.shipBase}^{commit}`]).status, 0);
  const fetchHead = path.join(f.clone, '.git', 'FETCH_HEAD');
  fs.writeFileSync(fetchHead, 'the owner\'s own fetch\n');
  const result = await f.publish('job-quiet-1', f.shipBase, 'main');
  assert.equal(result.published, true);
  assert.equal(fs.readFileSync(fetchHead, 'utf8'), 'the owner\'s own fetch\n');
  // M-019: the manual path too. The base is fetched into Dalan's private repository, never into the clone, so the clone's FETCH_HEAD
  // stays the owner's and the clone still lacks the commit.
  const g = materializeFixture({ mainHasShip: true });
  forget(g);
  fs.writeFileSync(path.join(g.clone, '.git', 'FETCH_HEAD'), 'the owner\'s own fetch\n');
  assert.equal((await g.publish('job-loud-1', g.shipBase, 'main')).published, true);
  assert.equal(fs.readFileSync(path.join(g.clone, '.git', 'FETCH_HEAD'), 'utf8'), 'the owner\'s own fetch\n');
  assert.notEqual(spawnSync('git', ['-C', g.clone, 'cat-file', '-e', `${g.shipBase}^{commit}`]).status, 0);
  // A transient failure fetching the base branch is not the job's fault: it can be tried again.
  const h = materializeFixture();
  fs.writeFileSync(path.join(h.dir, 'fail-base-fetch'), '');
  await assert.rejects(() => h.publish('job-flaky-base-1', h.shipBase, 'ship'), error => error.local_code === 'base_commit_unavailable' && /could not be fetched/.test(error.message));
  assert.equal(git(h.bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan'), '');
});

test('materialize never targets the default branch on its own: a job with no named base is refused before any write (M-048)', async () => {
  const f = materializeFixture({ mainHasShip: true });
  const result = await f.publish('job-default-1', f.shipBase, null);
  assert.equal(result.published, false); assert.equal(result.reason, 'publication_binding_unavailable');
  assert.equal(result.outcome, 'refused_before_write'); assert.equal(result.patch_available, true);
  assert.equal(git(f.bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan'), '');
  assert.equal(fs.existsSync(f.trace), false);
  // Named, the same job publishes there.
  assert.equal((await f.publish('job-default-1', f.shipBase, 'main')).published, true);
});

// ---------------------------------------------------------------- adopt

test('adopt makes a pull request published by hand the steward\'s to repair, and only after the checks', async () => {
  const home = scratch('home'), clone = path.join(home, 'widget');
  fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
  const configDir = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(configDir, { recursive: true });
  const writePolicy = repairEntry => fs.writeFileSync(path.join(configDir, 'steward.json'), JSON.stringify({ ...baseDoc(), repos: { [REPO]: { clone, publish: true, ...repairEntry } } }), { mode: 0o600 });
  writePolicy({ repair: { worker: 'builder', execution: 'host', max_fix_attempts: 2 } });
  fs.writeFileSync(path.join(configDir, 'workers.json'), JSON.stringify({ workers: { builder: {} } }), { mode: 0o600 });
  const dataDir = path.join(home, '.local/share/dot-bridge/steward');
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const handHead = sha('published by hand before the steward existed');
  // This older owned result holds the original repair authority, but predates auto-publication.
  const historical = w.addJob(finishedJob('job-hand-1', { at: '2026-11-30T00:00:00.000Z' }));
  w.pulls.set(REPO, [pull('job-hand-1', handHead, { checks: [check('unit')] })]);
  const deps = { home, root: home, receipts: path.join(home, 'receipts') };
  const seams = { ops: w.ops };
  // Without adopt, the head is a stranger's and the steward steps back.
  const before = await stewardCommand(['tick', '--json'], deps, seams);
  assert.deepEqual(before.result.actions.map(item => item.action), ['human_owned']);
  assert.deepEqual(w.calls.submit, []);

  // Each check refuses, names the problem and the fix, and changes nothing.
  const refuse = async (target, pattern) => {
    const rows = JSON.stringify(openAndRead(dataDir));
    await assert.rejects(() => stewardCommand(['adopt', target], deps, seams), error => pattern.test(error.message) && /Fix: /.test(error.message));
    assert.equal(JSON.stringify(openAndRead(dataDir)), rows);
  };
  const openAndRead = dir => { const record = openRecord(dir); try { return [record.all(), record.pushedFor(REPO, 1)]; } finally { record.close(); } };
  await refuse('someone/else#1', /policy does not list/);
  await refuse(`${REPO}#99`, /does not exist/);
  w.pulls.set(REPO, [{ ...pull('x', handHead), head: 'feature/thing', number: 2 }]);
  await refuse(`${REPO}#2`, /no Dalan publication record names/);
  w.pulls.set(REPO, [pull('job-other-home-1', handHead, { number: 3 })]);
  await refuse(`${REPO}#3`, /holds no receipt for it/);
  w.pulls.set(REPO, [pull('job-hand-1', handHead, { number: 4, state: 'closed' })]);
  await refuse(`${REPO}#4`, /is not open/);
  await assert.rejects(() => stewardCommand(['adopt', 'not-a-target'], deps, seams), /usage/);
  await assert.rejects(() => stewardCommand(['adopt', `${REPO}#1`, '--dry-run'], deps, seams), /usage/);
  writePolicy({});
  w.pulls.set(REPO, [pull('job-hand-1', handHead, { checks: [check('unit')] })]);
  await refuse(`${REPO}#1`, /no repair entry/);
  writePolicy({ repair: { worker: 'builder', execution: 'host', max_fix_attempts: 2 } });

  // The explicit command records the head and clears the earlier human_owned row.
  const adopted = await stewardCommand(['adopt', `${REPO}#1`, '--json'], deps, seams);
  assert.deepEqual(adopted.result, { adopted: true, repo: REPO, pull_request: 1, head: handHead });
  const [rows, pushed] = openAndRead(dataDir);
  assert.deepEqual(pushed, [handHead]);
  assert.equal(rows.find(row => row.key === `human_owned:${REPO}#1`), undefined);
  const plain = await stewardCommand(['adopt', `${REPO}#1`], deps, seams);
  assert.match(plain.result, /adopted acme\/widget#1: its head [a-f0-9]{7} is recorded locally; automatic repair still requires the original publication and GitHub publisher proof/);
  // Adoption establishes branch ownership, not a write grant. Unscoped historical work still refuses.
  w.addJob({ ...historical, assignment: { ...historical.assignment, scope_paths: ['.'] } });
  const unproven = await stewardCommand(['tick', '--json'], deps, seams);
  assert.ok(unproven.result.actions.some(item => item.result.includes('repair_authority_changed')));
  assert.deepEqual(w.calls.submit, []);
  w.addJob(historical);
  // With original authority, it repairs like any other; a later human push still ends its work.
  const after = await stewardCommand(['tick', '--json'], deps, seams);
  assert.deepEqual(after.result.actions.map(item => item.action), ['submit_fix']);
  assert.equal(w.calls.submit.length, 1);
  assert.deepEqual(JSON.parse(w.calls.submit[0].payload).scope_paths, historical.assignment.scope_paths);
  assert.equal(w.calls.submit[0].worker, historical.target_worker);
  assert.equal(w.calls.submit[0].execution, historical.execution);
  w.pulls.set(REPO,[pull('job-hand-1',handHead,{state:'closed',merged:true,mergeCommit:sha('historical-merge')})]);
  const merged=await stewardCommand(['tick','--json'],deps,seams);
  assert.ok(merged.result.actions.some(action=>action.result==='adopted_pr_merged'));
  assert.deepEqual(w.calls.decide,[]);
  assert.deepEqual(w.calls.integrated,[]);
  assert.ok(openAndRead(dataDir)[0].some(row=>row.key===`pr:${REPO}#1`&&row.detail==='adopted_pr_merged'));
  const stranger = sha('a person pushed after the adoption');
  w.pulls.set(REPO, [pull('job-hand-1', stranger, { checks: [check('unit')] })]);
  const handed = await stewardCommand(['tick', '--json'], deps, seams);
  assert.deepEqual(handed.result.actions.map(item => item.action), ['human_owned']);
  // A pass that is running blocks the command.
  const release = acquirePassLock(dataDir);
  await assert.rejects(() => stewardCommand(['adopt', `${REPO}#1`], deps, seams), /another steward pass is running/);
  release();
});

test('a kept fix that cannot be built names the real publisher problem (R-127)', async () => {
  const dir = scratch('fix-publisher'), grantFile = path.join(dir, 'materialize.json');
  const ops = () => createStewardOps({ home: dir, receipts: dir, request: async () => ({}), receiptFor: () => ({ token: 't' }), downloadBytes: async () => { throw new Error('the patch was fetched before the publisher was judged'); } }, { policy: { repos: {} }, grantFile });
  const args = { clone: dir, repo: REPO, branch: `dalan/v1/${'a'.repeat(40)}`, expectedSha: sha('x'), got: { request_id: 'job-fix-pub' }, art: { artifact_id: 'a1' }, message: 'fix' };
  // No credential at all.
  await assert.rejects(ops().buildFix(args), /publisher_credential_missing: .*Fix: install the publisher login in the publisher-gh folder/);
  // A credential for another repository.
  installFixturePublisher(grantFile, ['acme/other']);
  await assert.rejects(ops().buildFix(args), /publisher_credential_scope: .*acme\/widget.*Fix: add the repository/);
  // A publisher.json that no longer matches the shape: the field is named.
  const file = path.join(dir, 'publisher.json'), good = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...good, custody: undefined }), { mode: 0o600 });
  await assert.rejects(ops().buildFix(args), error => /publisher_attestation_invalid: publisher\.json fails on custody/.test(error.message) && !/no usable commit identity/.test(error.message));
});

test('a lost publication reply hydrates the exact checkpointed draft without publishing twice', async () => {
  const id='job-frozen-draft', {w,head}=await retainedPublication(id);
  assert.equal(JSON.parse(w.record.get('publication_prepared:'+id).detail).head,head);
  w.record.close();
  w.record=openRecord(w.dir,{now:()=>w.clock});
  w.advance(3_600_001);
  const matching=w.ops.readPublicationReceipt;
  w.ops.readPublicationReceipt=async ()=>({...await matching(),commit_oid:sha('not-the-candidate')});
  await w.pass();
  assert.equal(w.record.isPushed(REPO,1,head),false);
  assert.equal(w.calls.materialize.length,1);
  w.ops.readPublicationReceipt=matching;
  await w.pass();
  assert.equal(w.calls.materialize.length,1);
  assert.equal(w.record.isPushed(REPO,1,head),true);
});

test('a repair retry keeps the original narrow authority and refuses changed worker policy',async ()=>{
  const w=world({repos:{[REPO]:repoEntry({repair:repair()})}}),id='job-frozen-scope';
  const head=await publishAndWatch(w,id,{checks:[check('unit')]});
  const original=w.jobs.get(id);
  Object.assign(original,{target_worker:'builder',execution:'host'});
  original.assignment.scope_paths=['src/widget.js'];
  w.failSubmit=1;
  await w.pass();
  assert.deepEqual(JSON.parse(w.calls.submit[0].payload).scope_paths,['src/widget.js']);
  w.policy=policyOf({[REPO]:repoEntry({repair:repair({worker:'other'})})});
  const result=await w.pass();
  assert.equal(w.calls.submit.length,1);
  assert.ok(result.actions.some(x=>x.result.includes('repair_authority_changed')));
});

test('a locally built change at a closed or merged head is not evidence of publication or use',async ()=>{
  const w=world({repos:{[REPO]:repoEntry({decide_merged:true})}}),id='job-local-fix';
  await publishAndWatch(w,id);
  const head=sha('only-built'),obj=REPO+'#1';
  w.record.begin({key:'apply:fixture-local',object:obj,action:'apply_fix',input:'fixture'});
  w.record.settle('apply:fixture-local','terminal',JSON.stringify({reason:'fix_ready',sha:head}));
  w.onBase=true;
  for(const merged of [false,true]){
    w.pulls.set(REPO,[pull(id,head,{state:'closed',merged,mergeCommit:sha('merge-fixture')})]);
    await w.pass();
  }
  assert.deepEqual(w.calls.decide,[]);
  assert.deepEqual(w.calls.integrated,[]);
  assert.deepEqual(w.calls.changesOnBase,[]);
});

async function retainedPublication(id, { selected='draft', stage='observed_draft', terminal='published' } = {}) {
  const w=world({repos:{[REPO]:repoEntry()}}), job=w.addJob(finishedJob(id));
  const head=sha(id), base=job.assignment.inputs[0].base_sha, generation=1, operation=id+'~'+generation;
  const fields=['acme','github.com','acme','widget','acme','widget','refs/heads/main',base,id,generation,head];
  const named=encodePublicationRef(fields), branch=named.ref.slice('refs/heads/'.length);
  const prepared={operation,repo:REPO,branch,head,base:'main',base_oid:base,generation,intent_sha256:named.sha256,selected_effect:selected};
  w.materializeImpl=async ({recordPrepared})=>{recordPrepared(prepared);throw new Error('fixture reply lost');};
  await w.pass();
  const receipt={op_id:operation,request_id:id,repo:REPO,branch_ref:named.ref,commit_oid:head,stage,terminal,
    generation,intent_sha256:named.sha256,intent_fields:fields,
    binding:{effect:{selected},repo_name_at_reserve:REPO,base:{ref:'refs/heads/main',oid:base}},
    reconcile_deadline_ms:w.clock.getTime()+100,
    pr_url:stage==='observed_draft'?'https://github.com/'+REPO+'/pull/1':null};
  w.ops.readPublicationReceipt=async (request,op)=>{
    assert.equal(request,id);assert.equal(op,operation);return receipt;
  };
  w.advance(3_600_001);
  return {w,head,receipt,prepared};
}

test('frozen publication recovers independently of current exclusions, cutover and enabled repositories',async ()=>{
  const id='job-read-retained-when-disabled', {w,head}=await retainedPublication(id);
  w.policy=policyOf({[REPO]:repoEntry({publish:false,exclude:[id]})});
  w.policy.publish_since='2027-01-01T00:00:00Z';
  w.record.note('ineligible:'+id,id,'ineligible','{"reason":"stale prior scan"}');
  const res=await w.pass();
  assert.equal(res.counts.published,1);
  assert.equal(w.calls.materialize.length,1);
  assert.equal(w.record.isPushed(REPO,1,head),true);
});

test('frozen draft never becomes a branch-only completion without a confirmed draft',async ()=>{
  const id='job-retained-draft-missing', {w,receipt}=await retainedPublication(id,{stage:'observed_branch'});
  receipt.terminal_detail={draft:'not_created'};
  const result=await w.pass();
  assert.equal(result.counts.published,0);
  assert.equal(result.counts.needs_owner,1);
  assert.equal(w.record.get('publish:'+id).state,'terminal');
  assert.equal(w.calls.materialize.length,1);
});

test('frozen refused, conflicted or expired-uncertain publication never rematerializes',async ()=>{
  for(const [terminal,stage] of [['refused_before_write','reserved_branch'],['observed_conflict','observed_branch'],
    ['publication_indeterminate','dispatch_uncertain'],['no_change','reserved_branch'],[null,'dispatch_uncertain']]){
    const id='job-retained-'+(terminal??'past-bound');
    const {w}=await retainedPublication(id,{terminal,stage});
    const result=await w.pass();
    assert.equal(result.counts.published,0,terminal);
    assert.equal(result.counts.needs_owner,1,terminal);
    assert.equal(w.calls.materialize.length,1,terminal);
  }
});

test('frozen publication dry-run reads without writing or invoking the publication ledger mutation route',async ()=>{
  const {w}=await retainedPublication('job-retained-preview');
  const before=w.record.all();
  const routes=[];
  const ops=createStewardOps({home:w.dir,receipts:w.dir,receiptFor:()=>({token:'fixture-owner'}),
    request:async (route,method)=>{routes.push([route,method]);return {};}} ,{policy:w.policy});
  await ops.readPublicationReceipt('job-retained-preview','job-retained-preview~1');
  assert.deepEqual(routes,[['/publication/show?op=job-retained-preview~1&stored=1','GET']]);
  const result=await w.pass({dryRun:true});
  assert.equal(result.counts.published,0);
  assert.ok(result.actions.some(row=>/would_recover/.test(row.result)));
  assert.deepEqual(w.record.all(),before);
  assert.equal(w.calls.materialize.length,1);
});

test('repair retry keeps the exact payload across unrelated policy and publisher grant edits',async ()=>{
  const w=world({repos:{[REPO]:repoEntry({repair:repair()})}}),id='job-repair-policy-noise';
  await publishAndWatch(w,id,{checks:[check('unit')]});
  w.failSubmit=1;
  await w.pass();
  const [first]=w.calls.submit;
  assert.ok(first);
  w.policy=policyOf({[REPO]:repoEntry({repair:repair()}),'acme/else':repoEntry({publish:false})});
  w.policy.policy_sha256='unrelated-policy-edit';
  w.grant='unrelated-publication-grant-edit';
  await w.pass();
  assert.equal(w.calls.submit.length,2);
  assert.deepEqual(w.calls.submit[1],first);
});

test('repair refuses blocked or capability-bound originals without weakening scope',async ()=>{
  for (const change of ['blocked','capability','ended']) {
    const w=world({repos:{[REPO]:repoEntry({repair:repair()})}}),id='job-repair-'+change;
    await publishAndWatch(w,id,{checks:[check('unit')]});
    const original=w.jobs.get(id);
    if(change==='blocked') original.report.outcome='blocked';
    if(change==='capability') original.required_capabilities=['fixture-capability'];
    if(change==='ended') original.publication_authority={ended:true};
    const result=await w.pass();
    assert.equal(result.counts.needs_owner,1,change);
    assert.equal(w.calls.submit.length,0,change);
  }
});

test('confirmed published PR readback accepts GitHub repository name casing',async ()=>{
  const w=world({repos:{[REPO]:repoEntry()}}),id='job-case-insensitive-readback';
  await publishAndWatch(w,id);
  const head=sha('head-'+id);
  w.pulls.set(REPO,[pull(id,head,{state:'closed',merged:true,mergeCommit:sha('case-merge'),url:'https://github.com/Acme/Widget/pull/1'})]);
  await w.pass();
  assert.equal(w.calls.decide.length,1);
  assert.equal(w.calls.integrated.length,1);
});

test('older repair with no frozen scope recovers an exact prior admission, never a new submission',async ()=>{
  const w=world({repos:{[REPO]:repoEntry({repair:repair()})}}),id='job-old-repair-admission';
  await publishAndWatch(w,id,{checks:[check('unit')]});
  w.failSubmit=1;
  await w.pass();
  const [submitted]=w.calls.submit, job=JSON.parse(submitted.payload);
  const [intent]=w.record.byAction('fix_job');
  w.record.forget('repair_scope:'+intent.key);
  const missing=await w.pass();
  assert.equal(missing.counts.needs_owner,1);
  assert.equal(w.calls.submit.length,1);
  w.addJob({request_id:job.request_id,assignment:job,status:'queued',target_worker:submitted.worker,execution:submitted.execution});
  const recovered=await w.pass();
  assert.ok(recovered.actions.some(action=>action.result==='recovered exact existing repair; nothing sent'));
  assert.equal(w.calls.submit.length,1);
  assert.equal(w.record.get(intent.key).state,'done');
});

test('frozen branch completion accepts only the exact intent and explicit branch selection',async ()=>{
  const {w,receipt}=await retainedPublication('job-retained-branch',{selected:'branch',stage:'observed_branch'});
  const saved=receipt.intent_sha256;
  receipt.intent_sha256='a'.repeat(64);
  const mismatch=await w.pass();
  assert.equal(mismatch.counts.published,0);
  assert.equal(mismatch.counts.needs_owner,1);
  assert.equal(w.calls.materialize.length,1);
  receipt.intent_sha256=saved;
  const recovered=await w.pass();
  assert.equal(recovered.counts.published,1);
  assert.ok(recovered.actions.some(action=>action.result==='recovered exact published branch receipt'));
});

test('frozen legacy checkpoint with null binding recovers an exact published receipt',async ()=>{
  const {w,receipt,head}=await retainedPublication('job-retained-legacy-binding');
  receipt.binding=null;
  const result=await w.pass();
  assert.equal(result.counts.published,1);
  assert.equal(w.record.isPushed(REPO,1,head),true);
});

test('frozen exact observed receipt with null terminal completes locally',async ()=>{
  const {w}=await retainedPublication('job-retained-observed-nonterminal',{terminal:null});
  const result=await w.pass();
  assert.equal(result.counts.published,1);
  assert.equal(w.record.get('publish:job-retained-observed-nonterminal').state,'done');
});

test('frozen checkpoint without a publish row settles terminal on a non-published receipt',async ()=>{
  const id='job-retained-no-publish-row';
  const {w}=await retainedPublication(id,{terminal:'refused_before_write',stage:'reserved_branch'});
  w.record.forget('publish:'+id);
  const result=await w.pass();
  assert.equal(result.counts.needs_owner,1);
  assert.equal(w.record.get('publish:'+id).state,'terminal');
  const again=await w.pass();
  assert.equal(again.counts.needs_owner,0);
});

test('pre-existing exact branch and draft with no ledger operation settles from the verified result',async ()=>{
  const id='job-preexisting-exact-branch', w=world({repos:{[REPO]:repoEntry()}}), job=w.addJob(finishedJob(id));
  const head=sha(id), base=job.assignment.inputs[0].base_sha;
  const fields=['acme','github.com','acme','widget','acme','widget','refs/heads/main',base,id,1,head];
  const named=encodePublicationRef(fields), branch=named.ref.slice('refs/heads/'.length);
  w.materializeImpl=async ({recordPrepared})=>{
    recordPrepared({operation:id+'~1',repo:REPO,branch,head,base:'main',base_oid:base,generation:1,intent_sha256:named.sha256,selected_effect:'draft'});
    return {pr_url:'https://github.com/'+REPO+'/pull/7',verified_head_sha:head,branch,target_base:'main'};
  };
  w.ops.readPublicationReceipt=async ()=>null;
  const result=await w.pass();
  assert.equal(result.counts.published,1);
  assert.equal(w.record.get('publish:'+id).state,'done');
  assert.equal(w.record.isPushed(REPO,7,head),true);
});

async function preexistingResult(id, selected, result, receipt=null) {
  const w=world({repos:{[REPO]:repoEntry()}}), job=w.addJob(finishedJob(id));
  const head=sha(id), base=job.assignment.inputs[0].base_sha;
  const fields=['acme','github.com','acme','widget','acme','widget','refs/heads/main',base,id,1,head];
  const named=encodePublicationRef(fields), branch=named.ref.slice('refs/heads/'.length);
  w.materializeImpl=async ({recordPrepared})=>{
    recordPrepared({operation:id+'~1',repo:REPO,branch,head,base:'main',base_oid:base,generation:1,intent_sha256:named.sha256,selected_effect:selected});
    return {verified_head_sha:head,branch,target_base:'main',...result};
  };
  w.ops.readPublicationReceipt=async ()=>typeof receipt==='function'?receipt({head,base,fields,named,branch}):receipt;
  return {w,head,base,fields,named,branch};
}

test('pre-existing exact branch-only result settles done with no pull request',async ()=>{
  const id='job-preexisting-branch-only';
  const {w,head,branch}=await preexistingResult(id,'branch',{published:true,pr_url:null});
  const result=await w.pass();
  assert.equal(result.counts.published,1);
  const row=w.record.get('publish:'+id);
  assert.equal(row.state,'done');
  assert.deepEqual(JSON.parse(row.detail),{url:null,pr:null,repo:REPO,branch,base:'main',head});
});

test('verified materialize result that does not match the frozen selected effect or base never settles done',async ()=>{
  const cases=[
    ['job-mismatch-draft-branch-only','draft',{published:true,pr_url:null}],
    ['job-mismatch-branch-pr','branch',{published:true,pr_url:'https://github.com/'+REPO+'/pull/7'}],
    ['job-mismatch-draft-base','draft',{pr_url:'https://github.com/'+REPO+'/pull/7',target_base:'other'}],
    ['job-mismatch-branch-base','branch',{published:true,pr_url:null,target_base:'other'}],
  ];
  for(const [id,selected,result] of cases){
    const {w}=await preexistingResult(id,selected,result);
    const pass=await w.pass();
    assert.equal(pass.counts.published,0,id);
    assert.notEqual(w.record.get('publish:'+id).state,'done',id);
  }
});

test('verified materialize result does not bypass a present publication receipt',async ()=>{
  const id='job-receipt-not-bypassed';
  const {w}=await preexistingResult(id,'draft',
    {pr_url:'https://github.com/'+REPO+'/pull/7'},
    ({head,base,fields,named})=>({op_id:id+'~1',request_id:id,repo:REPO,branch_ref:named.ref,commit_oid:head,stage:'observed_branch',
     terminal:'published',generation:1,intent_sha256:named.sha256,intent_fields:fields,pr_url:null,
     binding:{effect:{selected:'draft'},repo_name_at_reserve:REPO,base:{ref:'refs/heads/main',oid:base}}}));
  const result=await w.pass();
  assert.equal(result.counts.published,0);
  assert.equal(w.record.get('publish:'+id).state,'terminal');
  assert.ok(result.actions.some(row=>row.result.includes('original_draft_not_confirmed')));
});

test('legacy receipt with inconsistent stage and pull request url is a mismatch, never terminalled as a draft',async ()=>{
  const id='job-legacy-inconsistent';
  const {w,receipt}=await retainedPublication(id,{stage:'observed_branch'});
  receipt.binding=null;
  receipt.pr_url='https://github.com/'+REPO+'/pull/1';
  const checkpoint=JSON.parse(w.record.get('publication_prepared:'+id).detail);
  delete checkpoint.selected_effect;
  w.record.note('publication_prepared:'+id,id,'publication_prepared',JSON.stringify(checkpoint));
  const result=await w.pass();
  assert.equal(result.counts.published,0);
  assert.equal(result.counts.needs_owner,1);
  assert.notEqual(w.record.get('publish:'+id).state,'terminal');
  assert.ok(result.actions.some(row=>row.result.includes('publication_receipt_mismatch')));
});

test('composed steward stages a late malformed page before fresh publication or receipt observations', async () => {
  const w = world({ repos: { [REPO]: repoEntry() } });
  for (let n = 0; n < 126; n++) w.addJob(finishedJob('job-stage-' + n));
  let pages = 0;
  w.ops.statuses = (items, options) => ownerStatuses(async () => ({
    states: ++pages === 1 ? items.map(({id}) => ({request_id:id,status:'finished'})) : null,
  }), items, options);
  const result = await w.pass();
  assert.equal(pages, 2);
  assert.equal(w.calls.materialize.length, 0);
  assert.deepEqual(w.rows(), []);
  assert.equal(result.errors[0]?.code, 'owner_state_invalid_response');
  w.record.close();
});

test('composed steward preserves legacy denial on filtered scan and settles exact finish evidence', async () => {
  const w = world({ repos: { [REPO]: repoEntry() } });
  w.record.note('ineligible:job-legacy', 'job-legacy', 'ineligible', JSON.stringify({reason:'owner_state_error: not_owned'}));
  w.record.note('observe-publish:job-legacy', 'job-legacy', 'publish_observation', JSON.stringify({retry_at:'2026-12-15T00:00:00Z'}));
  w.addJob(finishedJob('job-legacy'));
  w.addJob(finishedJob('job-window', {at:'2026-11-29T00:00:00Z'}));
  w.ops.statuses = items => items.map(({id}) => ({id,status:'finished',finished_at:w.jobs.get(id).report.created_at}));
  await w.pass();
  assert.ok(w.record.get('ineligible:job-legacy'));
  assert.deepEqual(w.calls.getJob, []);
  assert.equal(JSON.parse(w.record.get('ineligible:job-window').detail).finishedAt, Date.parse('2026-11-29T00:00:00Z'));
  w.policy.policy_sha256 = 'unrelated-change';
  await w.pass();
  assert.deepEqual(w.calls.getJob, []);
  w.record.close();
});

test('composed steward preserves the actual legacy scope settlement clock before a new intent', () => {
  const w = world({ repos: { [REPO]: repoEntry() } });
  const key = 'apply:clock', intent = {key,object:'acme/widget#1',action:'apply_fix'};
  w.record.begin(intent);
  const at = w.clock.getTime();
  w.record.settle(key, 'retry', JSON.stringify({reason:'steward_fix_scope_retry',scope_retries:1}), {resetAttempts:true});
  w.advance(60 * 60_000);
  const resumed = w.record.begin(intent);
  assert.equal(JSON.parse(resumed.detail).scope_retry_at, at);
  assert.equal(resumed.attempts, 1);
  w.record.close();
});

test('grant edits may recheck unreadable scope without charging it more than hourly', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-scope-grant-edits', { checks: [check('unit')] });
  await w.pass();
  const fixId = jobId('fix', head), key = `apply:${fixId}`;
  w.finishFix(fixId, head);
  let tries = 0;
  w.ops.buildFix = async () => { tries++; throw Object.assign(new Error('fixture scope read'), { local_code: 'steward_fix_scope_retry' }); };
  await w.pass();
  const first = JSON.parse(w.record.get(key).detail).scope_retry_at;
  for (let i = 0; i < 25; i++) {
    w.grant = 'changed-' + i;
    await w.pass();
    assert.equal(w.record.get(key).state, 'retry');
    assert.equal(JSON.parse(w.record.get(key).detail).scope_retries, 1);
  }
  w.advance(3600000);
  await w.pass();
  assert.equal(JSON.parse(w.record.get(key).detail).scope_retry_at, first + 3600000);
  assert.equal(JSON.parse(w.record.get(key).detail).scope_retries, 2);
  assert.equal(tries, 27);
});

test('a scope that stays unreadable escalates to the owner after a bounded number of retries', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-scope-permanent', { checks: [check('unit')] });
  await w.pass();
  const fixId = jobId('fix', head);
  w.finishFix(fixId, head);
  let tries = 0;
  w.ops.buildFix = async () => { tries++; throw Object.assign(new Error('scope fixture unreadable'), { local_code: 'steward_fix_scope_retry' }); };
  let last;
  for (let i = 1; i <= 24; i++) {
    last = await w.pass();
    if (i < 24) {
      assert.equal(w.record.get(`apply:${fixId}`).state, 'retry', `failure ${i} still waits`);
      assert.equal(JSON.parse(w.record.get(`apply:${fixId}`).detail).scope_retries, i);
      w.advance(3600001);
    }
  }
  assert.equal(tries, 24);
  assert.equal(w.record.get(`apply:${fixId}`).state, 'terminal', 'bounded retries end instead of hourly forever');
  const detail = JSON.parse(w.record.get(`apply:${fixId}`).detail);
  assert.equal(detail.reason, 'steward_fix_scope_retry');
  assert.match(detail.message, /24.*scope fixture unreadable/);
  assert.equal(last.counts.needs_owner, 1);
  assert.ok(last.actions.some(item => item.action === 'needs_owner' && /scope fixture unreadable/.test(item.result)));
  assert.ok(last.errors.some(item => /scope fixture unreadable/.test(item.message)), 'recorded error');
  assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'needs_owner');
  w.advance(3600001);
  await w.pass();
  assert.equal(tries, 24, 'no further hourly retry after escalation');
});

test('legacy scope retry keeps its settlement time across an interrupted intent', async () => {
  for (const elapsed of [3599999, 3600000]) {
    const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) }, start: '2026-12-14T00:00:00.123Z' });
    const head = await publishAndWatch(w, 'job-legacy-scope-clock', { checks: [check('unit')] });
    await w.pass();
    const fixId = jobId('fix', head), key = `apply:${fixId}`;
    const intent = { key, object: REPO + '#1', action: 'apply_fix', input: fixId };
    w.finishFix(fixId, head);
    const settledAt = w.clock.getTime();
    w.record.begin(intent);
    w.record.settle(key, 'retry', JSON.stringify({ reason: 'steward_fix_scope_retry', scope_retries: 1, apply_errors: 3 }), { resetAttempts: true });
    w.advance(900000);
    const interrupted = w.record.begin(intent);
    assert.equal(interrupted.state, 'intent');
    assert.equal(Date.parse(interrupted.updated_at), settledAt + 900000);
    w.record.close();
    w.record = openRecord(w.dir, { now: () => w.clock });
    w.advance(elapsed - 900000);
    w.ops.buildFix = async () => { throw Object.assign(new Error('fixture scope read'), { local_code: 'steward_fix_scope_retry' }); };
    await w.pass();
    const row = w.record.get(key), detail = JSON.parse(row.detail);
    const charged = elapsed === 3600000;
    assert.equal(row.state, 'retry');
    assert.equal(row.attempts, 0);
    assert.deepEqual([detail.scope_retries, detail.scope_retry_at, detail.apply_errors],
      [charged ? 2 : 1, charged ? settledAt + elapsed : settledAt, 3]);
    w.record.close();
  }
});


test('composed steward checks allowed and disallowed fix outputs against the original scope', async () => {
  const { assertStewardFixPaths } = await import('../src/steward-git.mjs');
  assert.equal(typeof assertStewardFixPaths, 'function');
  const original = {execution_scope:'implementation',scope_paths:['src']};
  assert.doesNotThrow(() => assertStewardFixPaths(original, ['src/main.js'], new Set()));
  assert.throws(() => assertStewardFixPaths(original, ['docs/guide.md'], new Set()), {local_code:'steward_fix_outside_scope'});
  assert.throws(() => assertStewardFixPaths(null, ['src/main.js'], new Set()), {local_code:'steward_fix_scope_unverified'});
});

// ---------------------------------------------------------------- drafts by the owner's setting (auto_draft)

const autoEntry = (max_open = 1, extra = {}) => repoEntry({ auto_draft: { branches: ['main'], max_open }, ...extra });
const silentJob = (id, extra = {}) => { const job = finishedJob(id); job.report.delegated_result = { requirements: { publication: 'draft', publication_by: 'owner_setting', pr_base: 'main', ...extra }, verification: { state: 'passed' } }; return job; };
// A publication record like the bridge's: one row per job. `stopAt` ends the run as a stopped pass would, after the named step.
function publishingWorld(entry = autoEntry()) {
  const w = world({ repos: { [REPO]: entry } });
  w.ledger = new Map(); w.open = new Map(); w.stopAt = null; w.sent = { branch: [], draft: [] };
  w.materializeImpl = async ({ id, recordPrepared }) => {
    const base = w.jobs.get(id).assignment.inputs[0].base_sha, head = sha(id), fields = ['acme', 'github.com', 'acme', 'widget', 'acme', 'widget', 'refs/heads/main', base, id, 1, head];
    const named = encodePublicationRef(fields), branch = named.ref.slice('refs/heads/'.length), operation = `${id}~1`;
    recordPrepared({ operation, repo: REPO, branch, head: w.otherHead ?? head, base: 'main', base_oid: base, generation: 1, intent_sha256: named.sha256, selected_effect: 'draft', patch_sha256: 'f'.repeat(64) });
    const stop = step => { if (w.stopAt === step) { w.stopAt = null; throw new Error(`stopped after ${step}`); } };
    stop('prepared');
    let row = w.ledger.get(id);
    if (!row) { row = { op_id: operation, request_id: id, repo: REPO, branch_ref: named.ref, commit_oid: head, stage: 'reserved_branch', terminal: null, generation: 1, intent_sha256: named.sha256, intent_fields: fields, pr_url: null,
      binding: { effect: { selected: 'draft' }, repo_name_at_reserve: REPO, base: { ref: 'refs/heads/main', oid: base } }, reconcile_deadline_ms: w.clock.getTime() + 900_000 }; w.ledger.set(id, row); }
    if (row.stage === 'reserved_branch') { w.sent.branch.push(id); row.stage = 'observed_branch'; }
    stop('branch');
    if (row.stage === 'observed_branch') { w.sent.draft.push(id); const pr = w.nextPr++; Object.assign(row, { stage: 'observed_draft', terminal: 'published', pr_url: `https://github.com/${REPO}/pull/${pr}` }); w.open.set(pr, { number: pr, state: 'open', head: branch }); }
    stop('draft');
    return { published: true, pr_url: row.pr_url, branch, verified_head_sha: head, target_base: 'main' };
  };
  w.ops.readPublicationReceipt = async id => structuredClone(w.ledger.get(id) ?? null);
  w.ops.getRecordedPull = async (repo, pr) => { if (w.githubDown) throw new Error('GitHub did not answer'); return w.open.get(pr) ?? null; };
  w.ops.openPullsOfBranch = async (repo, branch) => { if (w.githubDown) throw new Error('GitHub did not answer'); return [...w.open.values()].filter(item => item.head === branch && item.state === 'open').map(item => item.number); };
  w.said = (pass, id) => pass.actions.filter(item => item.object === id).map(item => item.result).join('; ');
  return w;
}

test('auto_draft is off unless written, and refuses what it cannot trust', () => {
  const read = (auto_draft, extra = {}) => policyOf({ [REPO]: { ...repoEntry(extra), ...(auto_draft === undefined ? {} : { auto_draft }) } });
  assert.equal(autoDraftOf(read(undefined))(REPO, 'job-a'), null);
  assert.equal(autoDraftOf(null)(REPO, 'job-a'), null);
  assert.deepEqual(autoDraftOf(read({ branches: ['main', 'next'] }))('ACME/Widget', 'job-a'), { branches: ['main', 'next'], max_open: 5 });
  assert.equal(autoDraftOf(read({ branches: ['main'] }))('acme/other', 'job-a'), null);
  assert.equal(autoDraftOf(read({ branches: ['main'] }, { exclude: ['job-*'] }))(REPO, 'job-a'), null);
  // An integration branch only: main is not a target.
  assert.deepEqual(autoDraftOf(read({ branches: ['integration'] }))(REPO, 'job-a').branches, ['integration']);
  for (const bad of [true, {}, { branches: [] }, { branches: ['main', 'main'] }, { branches: ['-x'] }, { branches: 'main' }, { branches: ['main'], max_open: 0 }, { branches: ['main'], max_open: 1.5 }, { branches: ['main'], max_open: 51 }, { branches: ['main'], max_per_day: 3 }])
    assert.throws(() => read(bad), /auto_draft.*Fix: /, JSON.stringify(bad));
  assert.throws(() => read({ branches: ['main'] }, { publish: false }), /auto_draft.*"publish": true/);
});

test('no more drafts than max_open: the next one waits, gets the place of a merged one, and after 3 days stays a patch', async () => {
  const w = publishingWorld(autoEntry(1));
  for (const id of ['job-place-1', 'job-place-2', 'job-place-3']) w.addJob(silentJob(id));
  const first = await w.pass();
  assert.equal(first.counts.published, 1); assert.equal(w.said(first, 'job-place-2'), 'waiting: max_open_drafts_reached');
  // Waiting costs no further read of the job.
  w.calls.getJob.length = 0; w.advance(300_000); await w.pass(); assert.deepEqual(w.calls.getJob, []);
  // GitHub does not answer: nothing is opened, also not when the place is in fact free.
  w.open.get(1).state = 'merged'; w.githubDown = true;
  assert.equal(w.said(await w.pass(), 'job-place-2'), 'waiting: open_drafts_unknown'); assert.equal(w.sent.draft.length, 1);
  w.githubDown = false;
  await w.pass(); assert.deepEqual(w.sent.draft, ['job-place-1', 'job-place-2']);
  w.advance(3 * 24 * 3600_000);
  assert.equal(w.said(await w.pass(), 'job-place-3'), 'stays a patch: waited 3 days; max_open_drafts_reached');
  w.open.get(2).state = 'closed'; w.advance(3600_001); await w.pass();
  assert.deepEqual(w.sent.draft, ['job-place-1', 'job-place-2'], 'a job that became a patch stays one');
  // A draft that a job asked for by name neither waits nor takes a place.
  const asked = silentJob('job-asked-1'); delete asked.report.delegated_result.requirements.publication_by; w.addJob(asked);
  w.addJob(silentJob('job-place-4')); w.advance(1000); await w.pass();
  assert.deepEqual(w.sent.draft.slice(2).sort(), ['job-asked-1', 'job-place-4']);
});

test('a publication that never settled holds its place only until GitHub says there is no such draft', async () => {
  const w = publishingWorld(autoEntry(1)), stuck = 'job-stuck-1', after = 'job-stuck-2';
  w.addJob(silentJob(stuck)); w.stopAt = 'branch'; await w.pass();
  // The bridge can no longer read this job, so its row never settles.
  Object.assign(w.ledger.get(stuck), { stage: 'dispatch_uncertain', commit_oid: sha('unreadable') });
  w.addJob(silentJob(after)); w.advance(300_000);
  assert.equal(w.said(await w.pass(), after), 'waiting: max_open_drafts_reached', 'under way it holds the place');
  w.advance(1_800_000); w.githubDown = true; assert.equal(w.said(await w.pass(), after), 'waiting: open_drafts_unknown');
  w.githubDown = false; w.open.set(77, { number: 77, state: 'open', head: w.ledger.get(stuck).branch_ref.slice('refs/heads/'.length) });
  assert.equal(w.said(await w.pass(), after), 'waiting: max_open_drafts_reached', 'its draft did open');
  w.open.delete(77); await w.pass(); assert.deepEqual(w.sent.draft, [after]);
});

test('a pass stopped at any step ends in one branch and one draft', async () => {
  for (const step of ['prepared', 'branch', 'draft']) for (const asked of [false, true]) {
    const w = publishingWorld(), id = `job-stop-${step}-${asked}`, job = silentJob(id);
    if (asked) delete job.report.delegated_result.requirements.publication_by;
    w.addJob(job); w.stopAt = step; await w.pass();
    w.record.close(); w.record = openRecord(w.dir, { now: () => w.clock });
    for (let pass = 0; pass < 3; pass++) { w.advance(step === 'prepared' ? 3_600_001 : 300_000); await w.pass(); }
    assert.deepEqual(w.sent, { branch: [id], draft: [id] }, step); assert.equal(w.record.get(`publish:${id}`).state, 'done', step);
  }
});

test('a resumed publication never changes its candidate, and never starts where it is no longer allowed', async () => {
  const w = publishingWorld(), id = 'job-resume-other';
  w.addJob(silentJob(id)); w.stopAt = 'branch'; await w.pass();
  w.otherHead = sha('another candidate'); w.advance(300_000);
  assert.match(w.said(await w.pass(), id), /already frozen/); assert.deepEqual(w.sent.draft, []);
  w.otherHead = undefined; w.policy = policyOf({ [REPO]: repoEntry({ publish: false }) }); w.advance(300_000);
  assert.match(w.said(await w.pass(), id), /not published now/); assert.deepEqual(w.sent.draft, []);
  // Past the bound nothing is sent any more, whatever the policy says: the owner decides.
  w.policy = policyOf({ [REPO]: autoEntry() }); w.advance(900_000);
  Object.assign(w.ledger.get(id), { terminal: 'publication_indeterminate' });
  const late = await w.pass(); assert.equal(late.counts.needs_owner, 1); assert.deepEqual(w.sent.draft, []);
});

test('the setting taken out before anything was sent: the stopped publication ends as a patch', async () => {
  const w = publishingWorld(), id = 'job-resume-off'; w.addJob(silentJob(id)); w.stopAt = 'prepared'; await w.pass();
  w.materializeImpl = async () => ({ published: false, reason: 'automatic_draft_off' }); w.advance(3_600_001);
  assert.equal(w.said(await w.pass(), id), 'stays a patch: automatic_draft_off'); assert.equal(w.record.get(`publish:${id}`).state, 'terminal');
  w.addJob(silentJob('job-resume-off-2')); w.materializeImpl = async () => ({ published: false, reason: 'other' }); w.calls.materialize.length = 0;
  await w.pass(); assert.equal(w.calls.materialize.length, 1, 'its place is free again');
});

test('the steward waits for a check that still runs, and a silent job that failed does not page the owner', async () => {
  const w = publishingWorld(), id = 'job-checking-1', job = silentJob(id);
  job.report.delegated_result.verification = { state: 'not_run', reason: 'verification_pending' }; w.addJob(job);
  assert.equal(w.said(await w.pass(), id), 'waiting: the owner check is still running'); assert.equal(w.record.get(`publish:${id}`), null);
  w.jobs.get(id).report.delegated_result.verification = { state: 'passed' };
  assert.equal((await w.pass()).counts.published, 1);
  for (const [name, requirements, pages] of [['setting', {}, 0], ['nothing', { publication: undefined, publication_by: undefined }, 0], ['draft', { publication_by: undefined }, 1]]) {
    const f = publishingWorld(autoEntry(5)); f.addJob(silentJob(`job-failed-${name}`, requirements)); f.materializeImpl = async () => ({ published: false, reason: 'check_failed' });
    assert.equal((await f.pass()).refused.length, pages, name);
  }
});

test('the setting taken out, a branch taken off the list, a result already dealt with or pushed by the worker: it stays a patch', async () => {
  const without = publishingWorld(repoEntry()); without.addJob(silentJob('job-off-1'));
  assert.equal(without.said(await without.pass(), 'job-off-1'), 'stays a patch: automatic_draft_off');
  const other = publishingWorld(autoEntry()); other.addJob(silentJob('job-off-2', { pr_base: 'release' }));
  assert.equal(other.said(await other.pass(), 'job-off-2'), 'stays a patch: automatic_draft_off');
  const w = publishingWorld(autoEntry(5));
  w.addJob({ ...silentJob('job-used-1'), decision: { decision: 'applied' } }); w.addJob({ ...silentJob('job-pushed-1'), worker_published: [{ kind: 'pull_request', url: 'https://github.com/o/r/pull/9' }] });
  w.addJob({ ...silentJob('job-accepted-1'), decision: { decision: 'accepted' } });
  await w.pass(); assert.deepEqual(w.sent.draft, ['job-accepted-1']);
  assert.equal(without.sent.branch.length + other.sent.branch.length, 0);
});

test('the setting taken out: a draft that the job also asked for by name is an ordinary requested draft', async () => {
  for (const entry of [repoEntry(), autoEntry(1, { auto_draft: { branches: ['release'], max_open: 1 } })]) {
    const w = publishingWorld(entry), send = w.materializeImpl, byNames = []; w.materializeImpl = async args => { byNames.push(args.byName); return send(args); };
    for (const id of ['job-both-1', 'job-both-2']) w.addJob(silentJob(id, { publication_asked: true })); w.addJob(silentJob('job-only-setting'));
    const pass = await w.pass();
    assert.deepEqual(w.sent.draft, ['job-both-1', 'job-both-2'], 'no place is needed'); assert.deepEqual(byNames, [true, true]);
    assert.equal(w.said(pass, 'job-only-setting'), 'stays a patch: automatic_draft_off');
    assert.equal(JSON.parse(w.record.get('publication_prepared:job-both-1').detail).authority.owner_setting, undefined);
  }
  // It fails like one, too: the owner hears of it. While the setting names the branch, it is a draft of the setting.
  const failed = publishingWorld(repoEntry()); failed.addJob(silentJob('job-both-3', { publication_asked: true })); failed.materializeImpl = async () => ({ published: false, reason: 'check_failed' });
  assert.equal((await failed.pass()).refused.length, 1);
  const on = publishingWorld(autoEntry(1)); let byName; const send = on.materializeImpl; on.materializeImpl = async args => { byName = args.byName; return send(args); };
  on.addJob(silentJob('job-both-4', { publication_asked: true })); await on.pass(); assert.equal(byName, false); assert.deepEqual(on.sent.draft, ['job-both-4']);
  // The worker's own pull request ends it, whatever the setting says.
  const opened = publishingWorld(repoEntry()); opened.addJob({ ...silentJob('job-both-5', { publication_asked: true }), worker_published: [{ kind: 'pull_request', url: 'https://github.com/o/r/pull/9' }] });
  await opened.pass(); assert.deepEqual(opened.sent.branch, []); assert.equal(JSON.parse(opened.record.get('ineligible:job-both-5').detail).reason, 'worker_opened_pull_request');
});

test('trusted_workers is off unless written, and refuses what is not a list of worker names', () => {
  const read = trusted_workers => policyOf({ [REPO]: repoEntry({ auto_draft: { branches: ['main'], ...(trusted_workers === undefined ? {} : { trusted_workers }) } }) });
  assert.equal('trusted_workers' in autoDraftOf(read(undefined))(REPO, 'job-a'), false, 'a policy from before keeps its meaning');
  assert.deepEqual(autoDraftOf(read(['builder', 'b-2']))(REPO, 'job-a').trusted_workers, ['builder', 'b-2']);
  for (const bad of [true, 'builder', [], ['Builder'], ['*'], [1], ['builder', 'builder'], Array.from({ length: 17 }, (_, n) => 'w' + n)]) assert.throws(() => read(bad), /trusted_workers.*Fix: /, JSON.stringify(bad));
});

test('a job that asked for no publication ends at once, whatever else is missing, and holds up no other', async () => {
  const w = publishingWorld(autoEntry(5)), send = w.materializeImpl;
  // The gate that kept such a job waiting for good: the worker has no grant for the repository.
  w.materializeImpl = async args => args.id === 'job-silent-ok' ? send(args) : { published: false, decision: { push: false, reason: 'no_work_grant' } };
  w.addJob(silentJob('job-patch-only', { publication: 'patch_only', publication_by: undefined })); w.addJob(silentJob('job-nothing-1', { publication: undefined, publication_by: undefined })); w.addJob(silentJob('job-silent-ok'));
  const pass = await w.pass();
  assert.equal(pass.counts.waiting, 0); assert.deepEqual(pass.refused, []); assert.deepEqual(w.sent.draft, ['job-silent-ok']);
  assert.deepEqual(w.calls.materialize.map(call => call.id ?? call), ['job-silent-ok']);
  w.calls.getJob.length = 0; w.advance(3_600_001); await w.pass(); assert.ok(!w.calls.getJob.includes('job-patch-only'), 'it is not read again');
});

test('the change is on the branch or in an open pull request already: it stays a patch, and the next job goes on', async () => {
  for (const code of ['already_on_target', 'already_in_pull_request']) {
    const w = publishingWorld(autoEntry(5)), send = w.materializeImpl;
    w.materializeImpl = async args => { if (args.id === 'job-there-1') throw Object.assign(new Error(code + ': there'), { local_code: code }); return send(args); };
    w.addJob(silentJob('job-there-1')); w.addJob(silentJob('job-there-2'));
    const pass = await w.pass(); assert.equal(w.said(pass, 'job-there-1'), 'stays a patch: ' + code); assert.deepEqual(pass.errors, []); assert.deepEqual(w.sent.draft, ['job-there-2']);
  }
  const w = publishingWorld(autoEntry(5)); w.addJob(silentJob('job-unread-1'));
  w.materializeImpl = async () => { throw Object.assign(new Error('open_pulls_unread: no answer'), { local_code: 'open_pulls_unread' }); };
  assert.match(w.said(await w.pass(), 'job-unread-1'), /^waiting: open_pulls_unread/); assert.equal(w.record.get('publish:job-unread-1').state, 'retry');
});

test('a dry run names the gate that would stop a job, and writes nothing', async () => {
  const w = publishingWorld(autoEntry(5)); for (const id of ['job-dry-yes', 'job-dry-no', 'job-dry-off']) w.addJob(silentJob(id, id === 'job-dry-off' ? { pr_base: 'release' } : {}));
  w.ops.previewPublication = async ({ id }) => id === 'job-dry-no' ? { refusal: 'github_files_changed', decision: { push: false } } : { decision: { push: true }, reason: 'standing_grant' };
  const pass = await w.pass({ dryRun: true });
  assert.deepEqual(['job-dry-yes', 'job-dry-no', 'job-dry-off'].map(id => w.said(pass, id)), ['would_publish', 'would_not_publish: github_files_changed', 'would_stay_a_patch: automatic_draft_off']);
  assert.deepEqual(w.sent, { branch: [], draft: [] }); assert.equal(w.record.get('publish:job-dry-yes'), null);
});

const byName = id => { const job = silentJob(id); delete job.report.delegated_result.requirements.publication_by; return job; };
test('a result that was used or declined is not published, whoever asked for the draft, and an accepted one is', async () => {
  for (const make of [silentJob, byName]) for (const decision of ['applied', 'useful_no_change', 'useful_negative', 'not_useful', 'stale', 'accepted']) {
    const w = publishingWorld(autoEntry(5)), id = `job-decided-${decision.replaceAll('_', '-')}`;
    w.addJob({ ...make(id), decision: { decision } }); await w.pass();
    assert.deepEqual(w.sent.draft, decision === 'accepted' ? [id] : [], `${make.name} ${decision}`); assert.equal(w.sent.branch.length, w.sent.draft.length);
  }
});

test('declined while a publication is stopped: nothing sent stays a patch, and a sent branch stays without a draft and is told once', async () => {
  // The bridge refuses each write after the decision; the stand-in does the same at its two writes.
  const deciding = w => { const send = w.materializeImpl; w.materializeImpl = async args => w.jobs.get(args.id).decision ? { published: false, reason: 'result_already_decided' } : send(args); return w; };
  for (const make of [silentJob, byName]) {
    const before = deciding(publishingWorld()), id = 'job-declined-early'; before.addJob(make(id)); before.stopAt = 'prepared'; await before.pass();
    before.jobs.get(id).decision = { decision: 'not_useful' }; before.advance(3_600_001);
    assert.equal(before.said(await before.pass(), id), 'stays a patch: result_already_decided'); assert.deepEqual(before.sent, { branch: [], draft: [] });
    const between = deciding(publishingWorld()), late = 'job-declined-late'; between.addJob(make(late)); between.stopAt = 'branch'; await between.pass();
    between.jobs.get(late).decision = { decision: 'not_useful' }; between.advance(300_000);
    const told = await between.pass(); assert.match(between.said(told, late), /^no draft: .*dalan\/v1\/[a-f0-9]+ stays on GitHub/); assert.equal(told.counts.needs_owner, 1);
    between.advance(3_600_001); assert.equal((await between.pass()).counts.needs_owner, 0, 'told once'); assert.deepEqual(between.sent, { branch: [late], draft: [] });
  }
  // Decided in the middle of one pass: it is no error of the pass.
  const w = publishingWorld(), id = 'job-declined-now', send = w.materializeImpl; w.addJob(silentJob(id));
  w.materializeImpl = async args => { w.stopAt = 'branch'; try { return await send(args); } catch (error) { w.jobs.get(id).decision = { decision: 'applied' }; throw error; } };
  const pass = await w.pass(); assert.deepEqual(pass.errors, []); assert.match(w.said(pass, id), /^no draft: /); assert.deepEqual(w.sent.draft, []);
  const early = 'job-declined-prep'; w.addJob(silentJob(early));
  w.materializeImpl = async () => { w.jobs.get(early).decision = { decision: 'applied' }; throw new Error('publication authority is no longer verified'); };
  const other = await w.pass(); assert.deepEqual(other.errors, []); assert.equal(w.said(other, early), 'stays a patch: result_already_decided');
});

test('a stopped job asks for a place again before it resumes, and is not called stuck while it will be tried again', async () => {
  const w = publishingWorld(autoEntry(1)), first = 'job-first-1', second = 'job-second-1';
  w.addJob(silentJob(first)); w.stopAt = 'prepared'; await w.pass(); w.addJob(silentJob(second));
  for (let minute = 5; minute <= 180; minute += 5) {
    w.advance(300_000); const pass = await w.pass();
    assert.equal(pass.counts.needs_owner, 0, `minute ${minute}`); assert.ok([...w.open.values()].filter(item => item.state === 'open').length <= 1, `minute ${minute}`);
  }
  assert.deepEqual(w.sent.draft, [second], 'the place was free after 30 minutes');
  assert.equal(w.said(await w.pass(), first), 'waiting: max_open_drafts_reached');
  w.open.get(1).state = 'merged'; await w.pass(); assert.deepEqual(w.sent, { branch: [second, first], draft: [second, first] });
});

test('a job that started again holds its place from that start', async () => {
  const w = publishingWorld(autoEntry(1)), first = 'job-again-1', second = 'job-again-2';
  w.addJob(silentJob(first)); w.stopAt = 'prepared'; await w.pass();
  w.advance(3_600_001); w.stopAt = 'branch'; await w.pass(); assert.deepEqual(w.sent, { branch: [first], draft: [] }, 'an hour later it sent its branch and stopped');
  // The bridge does not answer for the first job, so only the record says that its draft can still open.
  const receipt = w.ops.readPublicationReceipt; w.ops.readPublicationReceipt = async id => { if (id === first) throw new Error('no answer'); return receipt(id); };
  w.addJob(silentJob(second)); w.advance(300_000);
  assert.equal(w.said(await w.pass(), second), 'waiting: max_open_drafts_reached');
  w.ops.readPublicationReceipt = receipt; w.advance(300_000); await w.pass(); assert.deepEqual(w.sent.draft, [first]);
});

test('publisher proof reads only the exact account, recorded PR and encoded branch activity', async () => {
  const {publisherNumericId,recordedPullIdentity,branchActivity}=await import('../src/steward-github.mjs');
  const branch='dalan/fixture-branch', ref='refs/heads/'+branch;
  const activityRoute='repos/'+REPO+'/activity?ref='+encodeURIComponent(ref)+'&per_page=100';
  const raw={number:9,html_url:'https://github.com/'+REPO+'/pull/9',user:{id:17},head:{ref:branch,sha:sha('head'),repo:{id:4,full_name:REPO}},base:{repo:{id:4,full_name:REPO}}};
  const gh=fakeGh([{match:['users/publisher'],stdout:{login:'publisher',id:17}},
    {match:['repos/'+REPO+'/pulls/9'],stdout:raw},{match:[activityRoute],stdout:'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n'+JSON.stringify([{activity_type:'branch_creation',ref,after:raw.head.sha,actor:{id:17},timestamp:'2026-12-26T12:00:00Z'}])}]);
  await gh.use(async()=>{
    assert.equal(publisherNumericId('publisher'),17);
    assert.deepEqual(recordedPullIdentity(REPO,9),{number:9,url:raw.html_url,head:branch,headSha:raw.head.sha,authorId:17,headRepo:REPO,baseRepo:REPO,isCrossRepository:false});
    assert.equal(branchActivity(REPO,branch,raw.head.sha)[0].ref,ref);
  });
  assert.deepEqual(gh.calls(),[['api','users/publisher'],['api','repos/'+REPO+'/pulls/9'],['api','--include','--method','GET',activityRoute]]);
});

test('the moves of a branch are read page by page until the published push, and never without an end', async () => {
  const {branchActivity,MAX_ACTIVITY_PAGES}=await import('../src/steward-github.mjs');
  const branch='dalan/fixture-pages', route='repos/'+REPO+'/activity?ref='+encodeURIComponent('refs/heads/'+branch)+'&per_page=100';
  const page=(after,next)=>'HTTP/2.0 200 OK\r\n'+(next?`Link: <https://elsewhere.example/x?per_page=100&after=${next}>; rel="next"\r\n`:'')+'\r\n'+JSON.stringify([{after}]);
  const asked=async(answers,head)=>{const gh=fakeGh(answers);let rows;await gh.use(async()=>{rows=branchActivity(REPO,branch,head);});return {rows:rows.map(row=>row.after),routes:gh.calls().map(call=>call.at(-1))};};
  assert.deepEqual(await asked([{match:[route+'&after=c1'],stdout:page('first','c2')},{match:[route],stdout:page('later','c1')}],'first'),{rows:['later','first'],routes:[route,route+'&after=c1']});
  assert.deepEqual(await asked([{match:[route],stdout:page('later')}],'first'),{rows:['later'],routes:[route]});
  assert.equal((await asked([{match:[route+'&after=c1'],stdout:page('later','c1')},{match:[route],stdout:page('later','c1')}],'first')).routes.length,MAX_ACTIVITY_PAGES);
});

test('publication proof transport failures stay retryable, while definite client refusal stays a refusal',async()=>{
  for(const error of [Object.assign(new Error('bridge restarting'),{http_status:503}),new Error('socket closed')]){
    const id='job-proof-retry',job={request_id:id,status:'finished',report:{outcome:'failed',delegated_result:{requirements:{publication:'draft'}}}};
    let calls=0;
    const ops=createStewardOps({home:'/fixture',receipts:'/fixture',receiptFor:()=>({token:'fixture'}),request:async route=>{
      if(route.startsWith('/get?')) return job;
      assert.equal(route,'/publication/proof'); calls++; throw error;
    }},{policy:{repos:{}}});
    await assert.rejects(ops.materialize({id,clone:'/fixture',dryRun:true}),e=>e===error);
    assert.equal(calls,1);
  }
  const id='job-proof-absent', job={request_id:id,status:'finished',report:{outcome:'failed',delegated_result:{requirements:{publication:'draft'}}}};
  const ops=createStewardOps({home:'/fixture',receipts:'/fixture',receiptFor:()=>({token:'fixture'}),request:async route=>{
    if(route.startsWith('/get?')) return job;
    throw Object.assign(new Error('no proof'),{http_status:404});
  }},{policy:{repos:{}}});
  assert.equal((await ops.materialize({id,clone:'/fixture',dryRun:true})).reason,'report_not_completed');
});
