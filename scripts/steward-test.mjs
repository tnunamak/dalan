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
import { runStewardPass } from '../src/steward.mjs';
import { applySealedPatchToBranch, mergeInputs } from '../src/steward-git.mjs';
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
const check = (name, state = 'failed') => ({ name, state, detailsUrl: null, jobId: '1' });
const pull = (id, headSha, extra = {}) => ({ number: 1, head: `dalan/${id}`, headSha, base: 'main', state: 'open', merged: false, mergeable: 'mergeable', url: `https://github.com/${REPO}/pull/${extra.number ?? 1}`, checks: [], ...extra });

function world({ repos, start = '2026-12-14T00:00:00Z' }) {
  const w = { clock: new Date(start), jobs: new Map(), owned: new Set(), pulls: new Map(), baseFailing: new Set(), calls: { materialize: [], submit: [], applyFix: [], decide: [], baseFailures: [], failureBrief: 0, getJob: [], scan: [], mergeInputs: [] },
    baseTip: sha('base-tip-1'), evidence: true,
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
    ['offbase', Object.assign(new Error('not on ship'), { local_code: 'base_not_on_pr_base' })],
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
  const fixId = `steward-fix-1-${head.slice(0, 7)}`;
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

test('a close without a merge records not_useful once for the patch and each applied fix; a later merge still records applied', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-closed-1', { checks: [check('unit')] });
  await w.pass();
  const fixId = `steward-fix-1-${head.slice(0, 7)}`;
  w.finishFix(fixId, head);
  await w.pass();
  assert.equal(w.calls.applyFix.length, 1);
  w.pulls.set(REPO, [pull('job-closed-1', sha('x'), { state: 'closed' })]);
  const closed = await w.pass();
  const note = 'pull request #1 closed without merge';
  assert.deepEqual(w.calls.decide.map(call => [call[0], call[1], call[2]]).sort(), [[fixId, 'not_useful', note], ['job-closed-1', 'not_useful', note]].sort());
  assert.equal(closed.counts.decided, 2);
  // A repeat pass writes nothing.
  const rows = JSON.stringify(w.record.all());
  const again = await w.pass();
  assert.equal(w.calls.decide.length, 2);
  assert.deepEqual(again.actions, []);
  assert.equal(JSON.stringify(w.record.all()), rows);
  // Reopened and merged: applied is appended, once.
  w.pulls.set(REPO, [pull('job-closed-1', sha('y'), { merged: true, state: 'merged' })]);
  await w.pass();
  await w.pass();
  assert.deepEqual(w.calls.decide.slice(2).map(call => [call[0], call[1]]).sort(), [[fixId, 'applied'], ['job-closed-1', 'applied']].sort());
  assert.equal(w.calls.decide.length, 4);

  // A pull request the steward never published or fixed gets no decision when it closes.
  const other = world({ repos: { [REPO]: repoEntry() } });
  other.pulls.set(REPO, [pull('job-unknown-1', sha('z'), { state: 'closed' })]);
  await other.pass();
  assert.deepEqual(other.calls.decide, []);

  // A dry run reports and writes nothing.
  const dry = world({ repos: { [REPO]: repoEntry() } });
  dry.addJob(finishedJob('job-dry-close-1'));
  await dry.pass();
  dry.pulls.set(REPO, [pull('job-dry-close-1', sha('q'), { state: 'closed' })]);
  const preview = await dry.pass({ dryRun: true });
  assert.deepEqual(preview.actions.map(item => item.result), ['would_record_not_useful']);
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

const fixKey = head => `fix:${REPO}#1:${head.slice(0, 7)}`;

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
  assert.equal(sent.request_id, `steward-fix-1-${head.slice(0, 7)}`);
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
  assert.equal(body.request_id, `steward-fix-1-${vhead.slice(0, 7)}`);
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
  const fixId = `steward-fix-1-${head.slice(0, 7)}`;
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
  const fixId = `steward-fix-1-${head.slice(0, 7)}`;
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
  v.finishFix(`steward-fix-1-${vhead.slice(0, 7)}`, sha('some other commit'));
  const result = await v.pass();
  assert.equal(v.calls.applyFix.length, 0);
  assert.ok(result.actions.some(item => item.action === 'fix_stale'));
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
  w.baseFailing = new Set(['unit']);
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
  assert.equal(sent.request_id, `steward-merge-1-${head.slice(0, 7)}`);
  // The job starts from the tip of the base branch, and its brief names the branch head to bring in.
  assert.deepEqual(sent.inputs, [{ github_repo: REPO, base_sha: w.baseTip }]);
  assert.ok(sent.brief.startsWith(`Apply the changes of pull request https://github.com/${REPO}/pull/1 (branch dalan/job-conflict-1, head ${head}) on top of this commit, keeping the branch's intent where both sides changed the same lines.`));
  assert.match(sent.brief, /- a\.txt/);
  assert.equal(JSON.parse(w.record.get(`merge:${REPO}#1:${head.slice(0, 7)}`).detail).expected_head, head);
  await w.pass();
  assert.equal(w.calls.submit.length, 1);
  assert.equal(w.calls.mergeInputs.length, 1);
});

test('a finished merge job is pushed as a merge of the branch head and the base tip, and is stale only if the head moved', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  const head = await publishAndWatch(w, 'job-mergeapply-1', { mergeable: 'conflicting', checks: [check('unit', 'passed')] });
  await w.pass();
  const mergeId = `steward-merge-1-${head.slice(0, 7)}`;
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
  stale.finishFix(`steward-merge-1-${shead.slice(0, 7)}`, stale.baseTip);
  const moved = sha('someone pushed after the job was sent');
  stale.record.addPushed(REPO, 1, moved);
  stale.pulls.set(REPO, [pull('job-mergestale-2', moved, { mergeable: 'conflicting', checks: [check('unit', 'passed')] })]);
  const result = await stale.pass();
  assert.equal(stale.calls.applyFix.length, 0);
  assert.ok(result.actions.some(item => item.action === 'fix_stale'));
});

test('checks that are still running are waited on', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair() }) } });
  await publishAndWatch(w, 'job-wait-1', { checks: [check('unit'), check('slow', 'pending')], mergeable: 'conflicting' });
  const pass = await w.pass();
  assert.deepEqual(w.calls.submit, []);
  assert.equal(pass.counts.waiting, 1);
});

test('the attempt budget ends in needs_owner, once', async () => {
  const w = world({ repos: { [REPO]: repoEntry({ repair: repair({ max_fix_attempts: 1 }) }) } });
  const head = await publishAndWatch(w, 'job-budget-1', { checks: [check('unit')] });
  await w.pass();
  w.finishFix(`steward-fix-1-${head.slice(0, 7)}`, head);
  await w.pass();
  const next = JSON.parse(w.record.get(`apply:steward-fix-1-${head.slice(0, 7)}`).detail).sha;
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
    { name: 'unit', state: 'failed', detailsUrl: 'https://github.com/a/b/actions/runs/9/job/77', jobId: '77' });
  assert.equal(normalizeCheck({ __typename: 'CheckRun', name: 'x', status: 'IN_PROGRESS', conclusion: '' }).state, 'pending');
  assert.equal(normalizeCheck({ __typename: 'CheckRun', name: 'x', status: 'COMPLETED', conclusion: 'SKIPPED' }).state, 'passed');
  assert.equal(normalizeCheck({ __typename: 'StatusContext', context: 'legacy', state: 'FAILURE' }).state, 'failed');
  assert.equal(stripAbsolutePaths('error in /home/runner/work/widget/widget/src/a.js:3 and /Users/ann/code/x/b.js'), 'error in src/a.js:3 and code/x/b.js');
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

function conflictFixture(name) {
  const { bare, clone } = repoFixture(name);
  const branch = 'dalan/job-merge-1';
  git(clone, 'checkout', '-q', '-b', branch);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'branch\n');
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
  const publish = async (id, base, prBase) => {
    const previous = { git: process.env.DALAN_GIT, gh: process.env.DALAN_GH };
    process.env.DALAN_GIT = path.join(dir, 'git'); process.env.DALAN_GH = path.join(dir, 'gh');
    try {
      const got = job(id, base, patchAtShip);
      return await materialize({ id, got, grantFile, dir: clone, standingOnly: true, fetchBase: true, prBase, recheck: async () => structuredClone(got), download: async () => patchAtShip });
    } finally {
      for (const [name, value] of [['DALAN_GIT', previous.git], ['DALAN_GH', previous.gh]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  };
  return { bare, clone, main, shipBase, trace, publish };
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
