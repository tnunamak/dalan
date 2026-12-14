import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { materialize } from '../src/patch-apply.mjs';
import { loadStewardPolicy, validateStewardPolicy } from '../src/steward-policy.mjs';
import { acquirePassLock, openRecord, readLastPass } from '../src/steward-record.mjs';
import { checkKey, requestIdFor, runStewardPass } from '../src/steward.mjs';
import { applySealedPatchToBranch, baseTipOrNull, changesOnBase, mergeInputs } from '../src/steward-git.mjs';
import { failureBrief, failureExcerpt, isStandIn, normalizeCheck, stripAbsolutePaths } from '../src/steward-github.mjs';
import { createStewardOps, stewardCommand } from '../src/steward-cli.mjs';
import { ownerStatuses, scanOwnerReceipts } from '../src/steward-receipts.mjs';
import { ownerReceiptFile } from '../src/paths.mjs';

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
  request_id: id, status: 'finished', assignment: { inputs: [{ github_repo: repo, base_sha: base }], execution_scope: scope },
  report: { outcome: 'completed', created_at: at, workspace_evidence: { base_sha: base, patch_artifact: { artifact_id: `art_${id}`, size: 10, sha256: 'f'.repeat(64) } } } });
const check = (name, state = 'failed', workflow = null) => ({ name, workflow, state, detailsUrl: null, jobId: '1' });
const pull = (id, headSha, extra = {}) => ({ number: 1, head: `dalan/${id}`, headSha, base: 'main', state: 'open', merged: false, mergeable: 'mergeable', url: `https://github.com/${REPO}/pull/${extra.number ?? 1}`, checks: [], ...extra });

function world({ repos, start = '2026-12-14T00:00:00Z' }) {
  const w = { clock: new Date(start), jobs: new Map(), owned: new Set(), pulls: new Map(), baseFailing: new Set(), calls: { materialize: [], submit: [], applyFix: [], decide: [], baseFailures: [], failureBrief: 0, getJob: [], scan: [], mergeInputs: [], changesOnBase: [] },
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
  w.applyImpl = async ({ beforePush, expectedSha }) => { const result = sha(`fixed-${expectedSha}-${w.calls.applyFix.length}`); beforePush(result); return { sha: result, pushed: true }; };
  w.ops = {
    scanReceipts: async ({ sinceMs, settled }) => { w.calls.scan.push({ sinceMs, settled }); return [...w.jobs.keys()].filter(id => !settled.has(id)).map(id => ({ id, capability: 'c'.repeat(64) })); },
    statuses: async items => items.map(item => ({ id: item.id, status: w.jobs.get(item.id).status })),
    getJob: async id => { w.calls.getJob.push(id); if (!w.jobs.has(id)) throw new Error(`no job ${id}`); return structuredClone(w.jobs.get(id)); },
    getPull: async (repo, number) => (w.pulls.get(repo) ?? []).find(item => item.number === number) ?? null,
    owns: id => w.owned.has(id),
    listPulls: async repo => structuredClone(w.pulls.get(repo) ?? []),
    baseFailures: async (repo, branch) => { w.calls.baseFailures.push([repo, branch]); return w.baseFailing; },
    failureBrief: async () => { w.calls.failureBrief++; return w.evidence ? { text: 'FAILED: expected 1 to equal 2 at src/a.test.js:3', evidence: true } : { text: '### unit\n(the log could not be read: HTTP 404)', evidence: false }; },
    mergeInputs: async () => { w.calls.mergeInputs.push(true); return { baseTip: w.baseTip, paths: ['a.txt'] }; },
    baseTip: async () => { w.calls.baseTip = (w.calls.baseTip ?? 0) + 1; return w.closedBaseTip; },
    changesOnBase: async (repo, entry, item, tip) => { w.calls.changesOnBase.push(item.number); assert.equal(tip, w.closedBaseTip); return w.onBase; },
    grantFingerprint: () => w.grant,
    materialize: async args => { w.calls.materialize.push(args); return w.materializeImpl(args); },
    authorizeFix: () => ({ push: true, reason: 'standing_grant' }),
    applyFix: async args => { w.calls.applyFix.push(args); return w.applyImpl(args); },
    submit: async ({ payload, worker, execution }) => {
      w.calls.submit.push({ payload, worker, execution });
      if (w.failSubmit-- > 0) throw new Error('bridge is not running');
      const body = JSON.parse(payload), existing = w.submitted.get(body.request_id);
      if (existing && existing !== payload) throw new Error('same request ID with a different job');
      w.submitted.set(body.request_id, payload);
      if (!w.jobs.has(body.request_id)) { w.jobs.set(body.request_id, { request_id: body.request_id, status: 'queued', assignment: { inputs: body.inputs } }); w.owned.add(body.request_id); }
    },
    decide: async (id, word, note) => { w.calls.decide.push([id, word, note]); },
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
  assert.deepEqual(w.calls.materialize, [{ id: 'job-alpha-1', clone: '/work/widget', prBase: null }]);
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
  assert.deepEqual(w.calls.materialize, [{ id: 'job-keep-1', clone: '/work/widget', prBase: 'ship' }]);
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

  for (const [reason, terminal] of [['relationship_ended', true], ['patch_outside_scope', true], ['report_not_completed', true], ['no_work_grant', false], ['per_pr_approval_required', false]]) {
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
  assert.equal(w.calls.scan[0].sinceMs, Date.parse('2026-12-01T00:00:00Z') - 48 * 3600 * 1000);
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
  const pass = () => runStewardPass({ policy, record, ops, now: () => new Date('2026-12-14T00:00:00Z') });
  // Nothing has finished: one scan, one owner-states call, no job is fetched.
  await pass();
  assert.deepEqual(batches, [130]);
  assert.deepEqual(fetched, []);
  // The oldest job finishes last, after 129 newer ones were submitted.
  states.set(ids[0], 'finished');
  await pass();
  assert.deepEqual(published, [ids[0]]);
  assert.deepEqual(fetched, [ids[0]]);
  // Settled, it drops out of the scan: the next pass asks about 129 receipts and fetches nothing.
  await pass();
  assert.deepEqual(batches, [130, 130, 129]);
  assert.deepEqual(fetched, [ids[0]]);
  // Many finish at once and each is fetched about once.
  for (const id of ids.slice(1, 11)) states.set(id, 'finished');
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

// ---------------------------------------------------------------- decide

test('a merge records applied once for the patch job and each applied fix', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-merge-1', { checks: [check('ci')] });
  await w.pass();
  const fixId = jobId('fix', head);
  w.finishFix(fixId, head);
  await w.pass();
  assert.equal(w.calls.applyFix.length, 1);
  w.pulls.set(REPO, [pull('job-merge-1', sha('final'), { merged: true, state: 'merged' })]);
  const merged = await w.pass();
  assert.deepEqual(w.calls.decide.map(call => call[0]).sort(), [fixId, 'job-merge-1'].sort());
  assert.ok(w.calls.decide.every(call => call[1] === 'applied' && call[2] === `merged in https://github.com/${REPO}/pull/1`));
  assert.equal(merged.counts.decided, 2);
  await w.pass();
  assert.equal(w.calls.decide.length, 2);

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
  w.pulls.set(REPO, [pull('job-closed-1', sha('x'), { state: 'closed' })]);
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
  // The base moves on (the pull request was folded into another one that merged): applied, for the patch and the applied fix.
  w.closedBaseTip = sha('closed-base-2');
  w.onBase = true;
  const landed = await w.pass();
  assert.deepEqual(w.calls.changesOnBase, [1, 1, 1]);
  const note = 'pull request #1 closed; its changes are on main';
  assert.deepEqual(w.calls.decide.map(call => [call[0], call[1], call[2]]).sort(), [[fixId, 'applied', note], ['job-closed-1', 'applied', note]].sort());
  assert.equal(landed.counts.decided, 2);
  // A repeat pass asks git nothing and writes nothing.
  const rows = JSON.stringify(w.record.all());
  const again = await w.pass();
  assert.deepEqual(again.actions, []);
  assert.equal(w.calls.changesOnBase.length, 3);
  assert.equal(w.calls.decide.length, 2);
  assert.equal(JSON.stringify(w.record.all()), rows);
  // Reopened and merged later: nothing more, applied is already recorded.
  w.pulls.set(REPO, [pull('job-closed-1', sha('y'), { merged: true, state: 'merged' })]);
  await w.pass();
  assert.equal(w.calls.decide.length, 2);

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
  dry.pulls.set(REPO, [pull('job-dry-close-1', sha('q'), { state: 'closed' })]);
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
  w.pulls.set(REPO, [pull('job-decide-1', sha('x'), { merged: true, state: 'merged' })]);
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
  const ok = await w.pass();
  assert.deepEqual(ok.errors, []);
  assert.equal(w.calls.submit.length, 2);
  assert.equal(w.calls.submit[0].payload, w.calls.submit[1].payload);
  assert.equal(w.calls.failureBrief, 1);
  const sent = JSON.parse(w.calls.submit[1].payload);
  assert.equal(sent.request_id, jobId('fix', head));
  assert.deepEqual(sent.inputs, [{ github_repo: REPO, base_sha: head }]);
  assert.equal(sent.execution_scope, 'implementation');
  assert.deepEqual(sent.scope_paths, ['.']);
  assert.match(sent.brief, /expected 1 to equal 2/);
  assert.deepEqual([w.calls.submit[1].worker, w.calls.submit[1].execution], ['builder', 'host']);
  assert.equal(ok.counts.fix_submitted, 1);
  // Same head, fix still running: nothing more is sent.
  await w.pass();
  await w.pass();
  assert.equal(w.calls.submit.length, 2);
  assert.equal(w.record.get(fixKey(head)).state, 'done');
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

  // A merge job carries the conflict itself and needs no log.
  const m = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  await publishAndWatch(m, 'job-noevidence-3', { mergeable: 'conflicting', checks: [check('unit', 'passed')] });
  m.evidence = false;
  assert.equal((await m.pass()).counts.fix_submitted, 1);
});

test('a finished fix is pushed only while the branch is still at its base', async () => {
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
  assert.equal(applied.counts.fix_applied, 1);
  const newHead = JSON.parse(w.record.get(`apply:${fixId}`).detail).sha;
  assert.ok(w.record.isPushed(REPO, 1, newHead));
  // The new head, still unchecked, is waited on and no second fix job appears.
  w.pulls.set(REPO, [pull('job-apply-1', newHead, { checks: [{ ...check('unit'), state: 'pending' }] })]);
  const waiting = await w.pass();
  assert.equal(waiting.counts.waiting, 1);
  assert.equal(w.calls.submit.length, 1);
  assert.equal(w.calls.applyFix.length, 1);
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

test('conflicts with the base branch get a merge job pinned to the base branch tip', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-conflict-1', { mergeable: 'conflicting', checks: [check('unit', 'passed')] });
  const pass = await w.pass();
  assert.equal(pass.counts.fix_submitted, 1);
  const sent = JSON.parse(w.calls.submit[0].payload);
  assert.equal(sent.request_id, jobId('merge', head));
  // The job starts from the tip of the base branch, and its brief names the branch head to bring in.
  assert.deepEqual(sent.inputs, [{ github_repo: REPO, base_sha: w.baseTip }]);
  assert.ok(sent.brief.startsWith(`Apply the changes of pull request https://github.com/${REPO}/pull/1 (branch dalan/job-conflict-1, head ${head}) on top of this commit, keeping the branch's intent where both sides changed the same lines.`));
  assert.match(sent.brief, /- a\.txt/);
  assert.equal(JSON.parse(w.record.get(fixKey(head, 'merge')).detail).expected_head, head);
  await w.pass();
  assert.equal(w.calls.submit.length, 1);
  assert.equal(w.calls.mergeInputs.length, 1);
});

test('a finished merge job is pushed as a merge of the branch head and the base tip, and is stale only if the head moved', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-mergeapply-1', { mergeable: 'conflicting', checks: [check('unit', 'passed')] });
  await w.pass();
  const mergeId = jobId('merge', head);
  w.finishFix(mergeId, w.baseTip);
  // The base branch moved on again since the job was submitted: that is fine, CI will check the result.
  const applied = await w.pass();
  assert.equal(applied.counts.fix_applied, 1);
  const call = w.calls.applyFix[0];
  assert.equal(call.expectedSha, head);
  assert.equal(call.treeBase, w.baseTip);
  assert.deepEqual(call.parents, [head, w.baseTip]);
  assert.match(call.message, /^Merge main into dalan\/job-mergeapply-1/);

  // The branch head moved before the merge was applied: stale, nothing pushed.
  const stale = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const shead = await publishAndWatch(stale, 'job-mergestale-2', { mergeable: 'conflicting', checks: [check('unit', 'passed')] });
  await stale.pass();
  stale.finishFix(jobId('merge', shead), stale.baseTip);
  const moved = sha('someone pushed after the job was sent');
  stale.record.addPushed(REPO, 1, moved);
  stale.pulls.set(REPO, [pull('job-mergestale-2', moved, { mergeable: 'conflicting', checks: [check('unit', 'passed')] })]);
  const result = await stale.pass();
  assert.equal(stale.calls.applyFix.length, 0);
  assert.ok(result.actions.some(item => item.action === 'fix_stale'));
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
  const next = JSON.parse(w.record.get(`apply:${jobId('fix', head)}`).detail).sha;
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
  assert.deepEqual(Object.keys(last.counts).sort(), ['decided', 'fix_applied', 'fix_submitted', 'needs_owner', 'published', 'waiting']);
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

test('a fix or merge job that ends without a patch hands the pull request to the owner and is not sent again', async () => {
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
  // A merge job is handled the same way.
  const m = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(m, 'job-nopatch-merge', { mergeable: 'conflicting', checks: [check('unit', 'passed')] });
  await m.pass();
  const mergeId = jobId('merge', head);
  m.jobs.set(mergeId, finishNoPatch('cancelled', mergeId));
  assert.equal((await m.pass()).counts.needs_owner, 1);
  await m.pass();
  assert.equal(m.calls.submit.length, 1);
  assert.equal(m.record.get(`pr:${REPO}#1`).detail, 'needs_owner');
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
  // Any other error is tried again, five times at most, then the owner is told.
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-apply-flaky', { checks: [check('unit')] });
  await w.pass();
  const id = jobId('fix', head);
  w.finishFix(id, head);
  w.applyImpl = async () => { throw new Error('the push failed: network is down'); };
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

  // One pull request whose fix cannot be pushed does not stop the next one in the same pass.
  const v = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  v.addJob(finishedJob('job-two-a')); v.addJob(finishedJob('job-two-b'));
  await v.pass();
  const headA = sha('head-job-two-a'), headB = sha('head-job-two-b');
  v.pulls.set(REPO, [pull('job-two-a', headA, { number: 1, checks: [check('unit')] }), pull('job-two-b', headB, { number: 2, checks: [check('unit')] })]);
  await v.pass();
  assert.equal(v.calls.submit.length, 2);
  v.finishFix(jobId('fix', headA, 1), headA);
  v.finishFix(jobId('fix', headB, 2), headB);
  v.applyImpl = async ({ expectedSha, beforePush }) => {
    if (expectedSha === headA) throw new Error('the push failed');
    const result = sha('fixed-b'); beforePush(result); return { sha: result, pushed: true };
  };
  const both = await v.pass();
  assert.equal(both.errors.length, 1);
  assert.equal(both.counts.fix_applied, 1);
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
  assert.notEqual(requestIdFor('merge', 'Acme/Widget', 1, head), requestIdFor('merge', 'acme/widget', 1, head), 'the hash covers the exact name');
  const long = requestIdFor('merge', `${'o'.repeat(39)}/${'r'.repeat(100)}`, 123456789, head);
  assert.match(long, /^[-\w]{8,128}$/);
  assert.equal(long.length, 128);
  assert.ok(long.endsWith(`-123456789-${head.slice(0, 12)}`));
  // Two repositories with the same pull request number and head each get their own job.
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }), 'other/widget': repoEntry({ repair: repair() }) } });
  w.owned.add('job-shared-1');
  for (const repo of [REPO, 'other/widget']) {
    w.record.addPushed(repo, 1, head);
    w.pulls.set(repo, [pull('job-shared-1', head, { checks: [check('unit')] })]);
  }
  await w.pass();
  const ids = w.calls.submit.map(call => JSON.parse(call.payload).request_id);
  assert.deepEqual(ids.sort(), [jobId('fix', head, 1, REPO), jobId('fix', head, 1, 'other/widget')].sort());
  // Repositories whose slugs are the same, with the same pull request number and head, each get their own job too.
  const twins = world({ repos: { 'a-b/c': repoEntry({ repair: repair() }), 'a/b-c': repoEntry({ repair: repair() }) } });
  twins.owned.add('job-twins-1');
  for (const repo of ['a-b/c', 'a/b-c']) {
    twins.record.addPushed(repo, 1, head);
    twins.pulls.set(repo, [pull('job-twins-1', head, { checks: [check('unit')] })]);
  }
  const twinPass = await twins.pass();
  assert.deepEqual(twinPass.errors, []);
  assert.equal(new Set(twins.calls.submit.map(call => JSON.parse(call.payload).request_id)).size, 2);
  // A job whose repository name is too long to fit whole is still found from its key alone.
  const LONG = `${'o'.repeat(39)}/${'r'.repeat(100)}`;
  const v = world({ repos: { [LONG]: repoEntry({ repair: repair() }) } });
  v.owned.add('job-long-name');
  v.record.addPushed(LONG, 1, head);
  v.pulls.set(LONG, [pull('job-long-name', head, { checks: [check('unit')] })]);
  await v.pass();
  const sent = JSON.parse(v.calls.submit[0].payload).request_id;
  assert.equal(sent.length, 128);
  v.record.settle(`fix:${LONG}#1:${head.slice(0, 12)}`, 'done', '{}');
  v.finishFix(sent, head);
  await v.pass();
  assert.equal(v.calls.applyFix.length, 1);
});

test('conflicts get their merge job even while checks run or fail, and before any fix job', async () => {
  const pending = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(pending, 'job-order-1', { mergeable: 'conflicting', checks: [check('unit', 'passed'), check('slow', 'pending')] });
  const first = await pending.pass();
  assert.equal(first.counts.fix_submitted, 1);
  assert.equal(JSON.parse(pending.calls.submit[0].payload).request_id, jobId('merge', head));
  const both = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const bothHead = await publishAndWatch(both, 'job-order-2', { mergeable: 'conflicting', checks: [check('unit')] });
  await both.pass();
  assert.deepEqual(both.calls.submit.map(call => JSON.parse(call.payload).request_id), [jobId('merge', bothHead)]);
  assert.equal(both.calls.failureBrief, 0);
  assert.equal(both.calls.baseFailures.length, 0);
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

test('a merge patch that drops the branch\'s changes is refused: nothing is pushed and the owner is told', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-drop-1', { mergeable: 'conflicting', checks: [check('unit', 'passed')] });
  await w.pass();
  const id = jobId('merge', head);
  w.finishFix(id, w.baseTip);
  w.applyImpl = async () => { throw Object.assign(new Error('the merge patch drops changes to b.txt'), { local_code: 'merge_drops_changes', paths: ['b.txt'] }); };
  const pass = await w.pass();
  assert.deepEqual(pass.errors, []);
  assert.equal(pass.counts.needs_owner, 1);
  assert.equal(pass.actions.find(item => item.action === 'needs_owner').result, 'the merge patch drops changes to b.txt');
  assert.equal(w.record.get(`apply:${id}`).state, 'terminal');
  assert.equal(w.record.get(`pr:${REPO}#1`).detail, 'needs_owner');
  assert.equal(w.record.pushedFor(REPO, 1).length, 1, 'only the published head was ever recorded as pushed');
  await w.pass();
  assert.equal(w.calls.applyFix.length, 1);
  assert.equal(w.calls.submit.length, 1);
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
    return { states: payload.items.map(item => item.id === ids[1] ? { request_id: item.id, error: 'not_owned' } : { request_id: item.id, status: 'claimed' }) };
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
  assert.deepEqual(batches, [3, 2], 'the second pass does not ask about it again');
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

test('a crash loop reaches the caps, and a refused fix shows in the record', async () => {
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

  // A fix the grant does not let the steward push is a retry row, visible in status, tried again when the grant changes.
  const v = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(v, 'job-noauth-1', { checks: [check('unit')] });
  await v.pass();
  const id = jobId('fix', head);
  v.finishFix(id, head);
  let allowed = false, asked = 0;
  v.ops.authorizeFix = () => { asked++; return allowed ? { push: true, reason: 'standing_grant' } : { push: false, reason: 'no_standing_grant' }; };
  const refused = await v.pass();
  assert.equal(refused.counts.waiting, 1);
  assert.equal(v.record.get(`apply:${id}`).state, 'retry');
  assert.equal(JSON.parse(v.record.get(`apply:${id}`).detail).reason, 'no_standing_grant');
  assert.equal(v.record.stateCounts().retry, 1);
  v.advance(30 * 60 * 1000);
  await v.pass();
  assert.equal(asked, 1);
  allowed = true; v.grant = 'grant-2';
  assert.equal((await v.pass()).counts.fix_applied, 1);
  assert.equal(v.record.get(`apply:${id}`).state, 'done');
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

function fakeGh(replies) {
  const dir = scratch('gh'), trace = path.join(dir, 'trace.log'), file = path.join(dir, 'gh');
  fs.writeFileSync(file, `#!${process.execPath}
const fs=require('node:fs'); const args=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(args)+'\\n');
const replies=${JSON.stringify(replies)};
const hit=replies.find(r=>r.match.every(token=>args.includes(token)));
if(!hit){ process.stderr.write('no reply for '+args.join(' ')); process.exit(9); }
if(hit.stderr) process.stderr.write(hit.stderr);
if(hit.stdout!==undefined) process.stdout.write(typeof hit.stdout==='string'?hit.stdout:JSON.stringify(hit.stdout));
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
  const row = (number, state = 'OPEN') => ({ number, headRefName: `dalan/job-list-${String(number).padStart(4, '0')}`, headRefOid: sha(number), baseRefName: 'main', state, mergedAt: state === 'MERGED' ? '2026-12-01T00:00:00Z' : null, url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', statusCheckRollup: [] });
  const open = Array.from({ length: 450 }, (_, i) => row(i + 1));
  const gh = fakeGh([
    { match: ['open'], stdout: [...open, { ...row(9999), headRefName: 'feature/not-ours' }] },
    { match: ['closed'], stdout: [row(500, 'CLOSED'), row(1, 'CLOSED')] },
    { match: ['merged'], stdout: [row(501, 'MERGED')] },
  ]);
  const { listDalanPulls } = await import('../src/steward-github.mjs');
  const pulls = await gh.use(() => listDalanPulls(REPO));
  assert.equal(pulls.length, 452, 'older open pull requests are not dropped; a number seen twice counts once');
  assert.deepEqual(pulls.filter(item => item.number > 450).map(item => [item.number, item.state, item.merged]), [[500, 'closed', false], [501, 'merged', true]]);
  assert.equal(pulls.find(item => item.number === 1).state, 'open');
  const asked = gh.calls().map(args => [args[args.indexOf('--state') + 1], args[args.indexOf('--limit') + 1]]);
  assert.deepEqual(asked, [['open', '1000'], ['closed', '200'], ['merged', '200']]);
  assert.ok(gh.calls().slice(1).every(args => !args.at(-1).includes('statusCheckRollup')), 'decisions need no checks');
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

test('a sealed patch is pushed onto a branch only while the lease holds', () => {
  const { bare, clone } = repoFixture('lease');
  const base = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', `${base}:refs/heads/dalan/job-lease-1`);
  const patch = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'a.txt'), 'one\ntwo\n'));
  const worktrees = git(clone, 'worktree', 'list', '--porcelain');
  const seen = [];
  const input = { clone, remote: 'origin', branch: 'dalan/job-lease-1', expectedSha: base, patchBytes: patch, message: 'Fix CI', commitDate: '1760000000 +0000', beforePush: sha => seen.push(sha) };
  const first = applySealedPatchToBranch(input);
  assert.equal(first.pushed, true);
  assert.deepEqual(seen, [first.sha]);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/dalan/job-lease-1'), first.sha);
  assert.equal(git(bare, 'rev-parse', `${first.sha}^`), base);
  assert.equal(git(bare, 'show', `${first.sha}:a.txt`), 'one\ntwo');
  assert.equal(git(bare, 'log', '-1', '--format=%an <%ae> %s', first.sha), 'Fixture Owner <owner@example.test> Fix CI');
  assert.equal(git(clone, 'status', '--porcelain'), '');
  assert.equal(git(clone, 'worktree', 'list', '--porcelain'), worktrees);

  // The same fix again builds the same commit, finds it on the branch, and pushes nothing.
  seen.length = 0;
  assert.deepEqual(applySealedPatchToBranch(input), { sha: first.sha, already: true });
  assert.deepEqual(seen, []);

  // A person moves the branch: the lease refuses the push and nothing is forced.
  const other = scratch('other');
  git(other, 'clone', '-q', bare, '.');
  git(other, 'config', 'user.name', 'Someone'); git(other, 'config', 'user.email', 'someone@example.test');
  git(other, 'checkout', '-q', '-b', 'edit', `origin/dalan/job-lease-1`);
  fs.writeFileSync(path.join(other, 'b.txt'), 'theirs\n');
  git(other, 'add', '.'); git(other, 'commit', '-qm', 'theirs');
  git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/dalan/job-lease-1');
  const moved = git(bare, 'rev-parse', 'refs/heads/dalan/job-lease-1');
  const secondPatch = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'c.txt'), 'three\n'));
  const stale = applySealedPatchToBranch({ ...input, patchBytes: secondPatch, expectedSha: base });
  assert.deepEqual(stale, { stale: true });
  assert.equal(git(bare, 'rev-parse', 'refs/heads/dalan/job-lease-1'), moved);

  // The lease itself, not only the check before it, is what stops a racing push.
  const racing = applySealedPatchToBranch({ ...input, patchBytes: secondPatch, expectedSha: moved, beforePush: () => {
    git(other, 'commit', '-q', '--allow-empty', '-m', 'raced');
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/dalan/job-lease-1');
  } });
  assert.deepEqual(racing, { stale: true });
  assert.equal(git(bare, 'log', '-1', '--format=%s', 'refs/heads/dalan/job-lease-1'), 'raced');
});

test('a sealed patch that does not apply or changes nothing is refused before any push', () => {
  const { bare, clone } = repoFixture('refuse');
  const base = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', `${base}:refs/heads/dalan/job-refuse-1`);
  const input = { clone, remote: 'origin', branch: 'dalan/job-refuse-1', expectedSha: base, message: 'Fix', commitDate: '1760000000 +0000' };
  const bad = Buffer.from('diff --git a/zzz.txt b/zzz.txt\n--- a/zzz.txt\n+++ b/zzz.txt\n@@ -1 +1 @@\n-nothing\n+something\n');
  assert.throws(() => applySealedPatchToBranch({ ...input, patchBytes: bad }), /does not apply/);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/dalan/job-refuse-1'), base);
  assert.throws(() => applySealedPatchToBranch({ ...input, branch: 'main', patchBytes: bad }), /dalan branch/);
  const secret = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'k.txt'), '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n'));
  assert.throws(() => applySealedPatchToBranch({ ...input, patchBytes: secret }), /scan/);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/dalan/job-refuse-1'), base);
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
  const ask = () => changesOnBase({ clone, remote: 'origin', baseTip: baseTipOrNull({ clone, remote: 'origin', base: 'main' }), number: 7, headSha: head });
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
  const tip = baseTipOrNull({ clone, remote: 'origin', base: 'main' });
  assert.equal(changesOnBase({ clone, remote: 'origin', baseTip: tip, number: 8, headSha: 'f'.repeat(40) }), null);
  assert.equal(changesOnBase({ clone, remote: 'origin', baseTip: tip, number: 7, headSha: 'nope' }), null);
  assert.equal(baseTipOrNull({ clone, remote: 'origin', base: 'gone' }), null);
});

function conflictFixture(name, { branchAlsoAdds = false } = {}) {
  const { bare, clone } = repoFixture(name);
  const branch = 'dalan/job-merge-1';
  git(clone, 'checkout', '-q', '-b', branch);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'branch\n');
  if (branchAlsoAdds) fs.writeFileSync(path.join(clone, 'b.txt'), 'only on the branch\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-qam', 'branch work');
  const head = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  git(clone, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'main\n');
  git(clone, 'commit', '-qam', 'main moved');
  git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const baseTip = git(clone, 'rev-parse', 'HEAD');
  const mergeTree = (cwd, a, b) => spawnSync('git', ['-C', cwd, 'merge-tree', '--write-tree', '--name-only', '--no-messages', a, b], { encoding: 'utf8' });
  return { bare, clone, branch, head, baseTip, mergeTree };
}

test('a merge patch is committed with two parents, so a merge of the result with the base is clean', () => {
  const { bare, clone, branch, head, baseTip, mergeTree } = conflictFixture('merge');
  assert.equal(mergeTree(bare, baseTip, head).status, 1, 'the branch conflicts with the base before the fix');
  const found = mergeInputs({ clone, remote: 'origin', base: 'main', branch });
  assert.equal(found.baseTip, baseTip);
  assert.deepEqual(found.paths, ['a.txt']);
  // The worker's patch is made against the tip of the base branch and holds everything the pull request changes.
  const patch = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'a.txt'), 'main and branch\n'));
  const seen = [];
  const input = { clone, remote: 'origin', branch, expectedSha: head, treeBase: baseTip, parents: [head, baseTip], patchBytes: patch, message: 'Merge main', commitDate: '1760000000 +0000', beforePush: value => seen.push(value) };
  const result = applySealedPatchToBranch(input);
  assert.equal(result.pushed, true);
  assert.deepEqual(seen, [result.sha]);
  assert.equal(git(bare, 'rev-parse', `${result.sha}^1`), head);
  assert.equal(git(bare, 'rev-parse', `${result.sha}^2`), baseTip);
  assert.equal(git(bare, 'show', `${result.sha}:a.txt`), 'main and branch');
  assert.equal(git(bare, 'rev-parse', `refs/heads/${branch}`), result.sha);
  const after = mergeTree(bare, baseTip, result.sha);
  assert.equal(after.status, 0, `merging into the base is clean: ${after.stdout}`);
  // A repeat finds its own commit on the branch.
  assert.deepEqual(applySealedPatchToBranch(input), { sha: result.sha, already: true });
});

test('a merge patch is not pushed over a branch that moved, and its parents are checked', () => {
  const { bare, clone, branch, head, baseTip } = conflictFixture('mergestale');
  const patch = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'a.txt'), 'main and branch\n'));
  const other = scratch('other');
  git(other, 'clone', '-q', bare, '.');
  git(other, 'config', 'user.name', 'Someone'); git(other, 'config', 'user.email', 'someone@example.test');
  git(other, 'checkout', '-q', '-b', 'edit', `origin/${branch}`);
  fs.writeFileSync(path.join(other, 'b.txt'), 'theirs\n');
  git(other, 'add', '.'); git(other, 'commit', '-qm', 'theirs');
  git(other, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  const moved = git(bare, 'rev-parse', `refs/heads/${branch}`);
  const input = { clone, remote: 'origin', branch, expectedSha: head, treeBase: baseTip, parents: [head, baseTip], patchBytes: patch, message: 'Merge main', commitDate: '1760000000 +0000' };
  assert.deepEqual(applySealedPatchToBranch(input), { stale: true });
  assert.equal(git(bare, 'rev-parse', `refs/heads/${branch}`), moved);
  assert.throws(() => applySealedPatchToBranch({ ...input, parents: [baseTip] }), /up to two parent commits/);
  assert.throws(() => applySealedPatchToBranch({ ...input, treeBase: 'nope' }), /up to two parent commits/);
});

test('a merge patch that leaves out a change of the branch is refused before any push; a conflict resolved either way is allowed', () => {
  const { bare, clone, branch, head, baseTip } = conflictFixture('mergedrop', { branchAlsoAdds: true });
  const input = { clone, remote: 'origin', branch, expectedSha: head, treeBase: baseTip, parents: [head, baseTip], message: 'Merge main', commitDate: '1760000000 +0000' };
  // Resolves the conflict in a.txt but never brings in b.txt, which the branch added and the base does not have.
  const dropsB = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'a.txt'), 'main and branch\n'));
  const seen = [];
  assert.throws(() => applySealedPatchToBranch({ ...input, patchBytes: dropsB, beforePush: value => seen.push(value) }),
    error => error.local_code === 'merge_drops_changes' && /^the merge patch drops changes to b\.txt$/.test(error.message) && error.paths.join() === 'b.txt');
  assert.deepEqual(seen, [], 'it never got as far as the push');
  assert.equal(git(bare, 'rev-parse', `refs/heads/${branch}`), head);
  // The conflicting file may end as the base has it (a choice for that file); the other change must still come in.
  const keepsBaseForA = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'b.txt'), 'only on the branch\n'));
  const ok = applySealedPatchToBranch({ ...input, patchBytes: keepsBaseForA });
  assert.equal(ok.pushed, true);
  assert.equal(git(bare, 'show', `${ok.sha}:a.txt`), 'main');
  assert.equal(git(bare, 'show', `${ok.sha}:b.txt`), 'only on the branch');
});

test('a merge is refused when the merge base cannot be found, not let through unchecked', () => {
  const { bare, clone } = repoFixture('nobase');
  const baseTip = git(clone, 'rev-parse', 'HEAD');
  // A branch with its own history: it shares no commit with the base branch.
  git(clone, 'checkout', '-q', '--orphan', 'unrelated');
  fs.writeFileSync(path.join(clone, 'z.txt'), 'unrelated\n');
  git(clone, 'add', 'z.txt'); git(clone, 'commit', '-qm', 'unrelated root');
  const head = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', `${head}:refs/heads/dalan/job-orphan-1`);
  git(clone, 'checkout', '-q', 'main');
  const patch = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'z.txt'), 'unrelated\n'));
  const seen = [];
  assert.throws(() => applySealedPatchToBranch({ clone, remote: 'origin', branch: 'dalan/job-orphan-1', expectedSha: head, treeBase: baseTip, parents: [head, baseTip], patchBytes: patch,
    message: 'Merge main', commitDate: '1760000000 +0000', beforePush: value => seen.push(value) }),
  error => error.local_code === 'merge_drops_changes' && error.message === 'the merge base could not be found');
  assert.deepEqual(seen, []);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/dalan/job-orphan-1'), head);
});

// ---------------------------------------------------------------- materialize into a named base branch

function materializeFixture() {
  const { bare, clone } = repoFixture('prbase');
  const main = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-q', '-b', 'ship');
  fs.writeFileSync(path.join(clone, 'ship.txt'), 'ship only\n');
  git(clone, 'add', '.'); git(clone, 'commit', '-qm', 'ship work');
  const shipBase = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/ship');
  git(clone, 'checkout', '-q', 'main');
  const url = `https://github.com/${REPO}.git`;
  git(clone, 'remote', 'set-url', 'origin', url);
  const patchAtShip = (() => {
    git(clone, 'checkout', '-q', '--detach', shipBase);
    const patch = patchOf(clone, () => fs.writeFileSync(path.join(clone, 'new.txt'), 'hello\n'));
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
    process.exit(spawnSync('git',mapped,{stdio:'inherit'}).status??1);`);
  executable(path.join(dir, 'gh'), `
    const fs=require('node:fs'),{execFileSync}=require('node:child_process'); const args=process.argv.slice(2);
    if(args[0]==='repo'&&args[1]==='view') console.log('main');
    else if(args[0]==='pr'&&args[1]==='create'){ fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(args)+'\\n');
      fs.writeFileSync(${JSON.stringify(head)},JSON.stringify({head:args[args.indexOf('--head')+1],base:args[args.indexOf('--base')+1]}));
      console.log('https://github.com/${REPO}/pull/5'); }
    else if(args[0]==='api'){ const p=JSON.parse(fs.readFileSync(${JSON.stringify(head)},'utf8'));
      const sha=execFileSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+p.head],{encoding:'utf8'}).trim();
      console.log(['${REPO}',sha,p.head,'${REPO}',p.base,'open','true'].join(' ')); }
    else process.exit(1);`);
  const grantFile = path.join(dir, 'materialize.json');
  fs.writeFileSync(grantFile, JSON.stringify({ mode: 'standing', grant: [`repo:${REPO}`] }), { mode: 0o600 });
  const job = (id, base, patch) => ({ request_id: id, status: 'finished', publication_authority: { relationship_id: 'rel_1', ended: false, publish_grant: [`repo:${REPO}`] },
    assignment: { title: 'Add new file', inputs: [{ github_repo: REPO, base_sha: base }], execution_scope: 'implementation', scope_paths: ['.'] },
    report: { outcome: 'completed', created_at: '2026-12-14T00:00:00.000Z', receipt_id: 'receipt-1', summary: 'Added a file.',
      workspace_evidence: { base_sha: base, patch_artifact: { artifact_id: 'art_fixture1', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } });
  const publish = async (id, base, prBase, extra = {}) => {
    const previous = { git: process.env.DALAN_GIT, gh: process.env.DALAN_GH };
    process.env.DALAN_GIT = path.join(dir, 'git'); process.env.DALAN_GH = path.join(dir, 'gh');
    try {
      const got = job(id, base, patchAtShip);
      return await materialize({ id, got, grantFile, dir: clone, standingOnly: true, fetchBase: true, prBase, ...extra, recheck: async () => structuredClone(got), download: async () => patchAtShip });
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
  assert.equal(git(f.bare, 'rev-parse', 'refs/heads/dalan/job-shipped-1^'), f.shipBase);
  assert.equal(git(f.bare, 'show', 'refs/heads/dalan/job-shipped-1:new.txt'), 'hello');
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
  assert.notEqual(git(f.clone, 'for-each-ref', '--format=%(refname)', 'refs/dalan'), '');
});

test('an unattended publication leaves FETCH_HEAD alone, and a base branch that cannot be fetched is a wait', async () => {
  const f = materializeFixture();
  // The job's base commit is only on the remote: drop it from the clone so the publication has to fetch it.
  const forget = fixture => { git(fixture.clone, 'branch', '-D', 'ship'); git(fixture.clone, 'update-ref', '-d', 'refs/remotes/origin/ship'); git(fixture.clone, 'reflog', 'expire', '--expire=now', '--all'); git(fixture.clone, 'gc', '-q', '--prune=now'); };
  forget(f);
  assert.notEqual(spawnSync('git', ['-C', f.clone, 'cat-file', '-e', `${f.shipBase}^{commit}`]).status, 0);
  const fetchHead = path.join(f.clone, '.git', 'FETCH_HEAD');
  fs.writeFileSync(fetchHead, 'the owner\'s own fetch\n');
  const result = await f.publish('job-quiet-1', f.shipBase, null, { quietFetch: true });
  assert.equal(result.published, true);
  assert.equal(fs.readFileSync(fetchHead, 'utf8'), 'the owner\'s own fetch\n');
  // Without the option the manual path is as it was: the fetch writes FETCH_HEAD.
  const g = materializeFixture();
  forget(g);
  fs.writeFileSync(path.join(g.clone, '.git', 'FETCH_HEAD'), 'the owner\'s own fetch\n');
  await g.publish('job-loud-1', g.shipBase, null);
  assert.notEqual(fs.readFileSync(path.join(g.clone, '.git', 'FETCH_HEAD'), 'utf8'), 'the owner\'s own fetch\n');
  // A transient failure fetching the base branch is not the job's fault: it can be tried again.
  const h = materializeFixture();
  fs.writeFileSync(path.join(h.dir, 'fail-base-fetch'), '');
  await assert.rejects(() => h.publish('job-flaky-base-1', h.shipBase, 'ship'), error => error.local_code === 'base_commit_unavailable' && /could not be fetched/.test(error.message));
  assert.equal(git(h.bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan'), '');
});

test('materialize still targets the default branch when no base is named', async () => {
  const f = materializeFixture();
  const result = await f.publish('job-default-1', f.shipBase, null).catch(error => error);
  // The job's base lives on ship only, and a default-branch pull request is not checked for that: it opens against main as before.
  assert.equal(result.published, true);
  const args = JSON.parse(fs.readFileSync(f.trace, 'utf8').trim());
  assert.equal(args[args.indexOf('--base') + 1], 'main');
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
  w.owned.add('job-hand-1');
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
  await refuse(`${REPO}#2`, /not dalan\/<request id>/);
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
  assert.match(plain.result, /adopted acme\/widget#1: its head [a-f0-9]{7} now counts as Dalan's/);
  // The next pass repairs it like any other, and a person's later push still ends the steward's work.
  const after = await stewardCommand(['tick', '--json'], deps, seams);
  assert.deepEqual(after.result.actions.map(item => item.action), ['submit_fix']);
  assert.equal(w.calls.submit.length, 1);
  const stranger = sha('a person pushed after the adoption');
  w.pulls.set(REPO, [pull('job-hand-1', stranger, { checks: [check('unit')] })]);
  const handed = await stewardCommand(['tick', '--json'], deps, seams);
  assert.deepEqual(handed.result.actions.map(item => item.action), ['human_owned']);
  // A pass that is running blocks the command.
  const release = acquirePassLock(dataDir);
  await assert.rejects(() => stewardCommand(['adopt', `${REPO}#1`], deps, seams), /another steward pass is running/);
  release();
});
