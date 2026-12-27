#!/usr/bin/env node
// A trusted worker learns from the job itself that it opens its own draft pull request, in every answer about a job it holds. The worker
// here takes jobs in batches and reads them with get. The bridge is real and GitHub is a stand-in (scripts/lib/draft-bridge-fixture.mjs).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { draftBridge, draftBridgeMissing, REPO } from './lib/draft-bridge-fixture.mjs';

if (draftBridgeMissing) { console.log('SKIP own draft instruction: this computer cannot run the bridge of this test'); process.exit(0); }
// The owner limits how long a run may take, and the drafts go to a branch with a longer name: both make the short grant longer.
const NEXT = 'one-dalan/next-133';
const { config, work, bare, base, git, json, dalan, task, db, worker, close } = await draftBridge({ env: { DALAN_CATALOG_PROFILE: 'batch-claim-v1' }, limits: { worker_run_cap_ms: { dot: 36_000_000 } } });
try {
  const trust = (...names) => json('steward.json', { schema_version: 1, publish_since: '2026-01-01T00:00:00Z', repos: { [REPO]: { clone: work, publish: true, auto_draft: { branches: ['main', NEXT], max_open: 50, ...(names.length ? { trusted_workers: names } : {}) } } } });
  const receiptFile = path.join(config, 'service-install.json'), installed = fs.existsSync(receiptFile) ? JSON.parse(fs.readFileSync(receiptFile, 'utf8')) : {};
  json('service-install.json', { ...installed, steward: true });
  const submit = async (publication, extra = {}) => {
    const job = { ...task(), ...extra }; if (publication) job.publication = publication; else delete job.publication;
    const file = path.join(work, '..', 'job.json'); fs.writeFileSync(file, JSON.stringify(job));
    const sent = dalan('submit', '--file', file, '--worker', 'dot', '--execution', 'worker', '--consumer', 'owner-digest');
    assert.equal(sent.code, 0, sent.err || sent.out); return job.request_id;
  };
  const stored = id => { const d = db(); try { return d.prepare('SELECT payload,payload_hash FROM assignments WHERE request_id=?').get(id); } finally { d.close(); } };
  const activity = id => { const d = db(); try { return d.prepare('SELECT lease_deadline_at,last_successful_work_at,last_progress_at FROM claims WHERE request_id=?').get(id); } finally { d.close(); } };
  let batch = 0;
  const claimNext = async () => { const reply = await worker('claim', { next: 1, claimant: 'dot', acquisition_id: `batch-${++batch}` }); assert.equal(reply.claims.length, 1, JSON.stringify(reply)); return reply.claims[0]; };
  const patch = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+after\n';
  const finish = (grant, result = 'Done.') => worker('finish', { request_id: grant.request_id, claim_id: grant.claim_id, outcome: 'completed', summary: 'Changed a.txt', result });
  const WORKER = 'dot', opposite = /do not push|owner publishes/i, NO_PUSH = /do not push a branch or open a pull request/;
  // What to do when `git push` has no sign-in: said in the job itself, and once more when the patch is there.
  const CONNECTOR = 'If git push has no sign-in on your machine, use your own GitHub connector: tree, commit, the same new branch, then the draft pull request. Compare the files on the branch with your patch before you report. If GitHub refuses the connector too, hand in the patch and start the report with No PR: <reason>.';
  const short = (id, target = 'main') => ({ opened_by: 'you', branch: `worker/${WORKER}/${id}`, target });
  const own = (id, target) => ({ ...short(id, target), base_sha: base, approved_by: 'owner' });
  git(work, 'push', '-q', bare, `main:refs/heads/${NEXT}`);

  // Silence and an explicit draft against a branch of the setting mean the same. Each answer names the same branch and target, in the job
  // itself, where the worker reads what to do.
  trust('dot');
  for (const [publication, target] of [[undefined, 'main'], ['draft', 'main'], ['draft', NEXT]]) {
    const id = await submit(publication, { inputs: [{ github_repo: REPO, base_sha: base, base_ref: target }] }), before = stored(id), grant = await claimNext(), what = `${publication ?? 'silent'}, ${target}`;
    assert.equal(grant.request_id, id); assert.deepEqual(grant.pull_request, short(id, target), `${what}: the short grant`); assert.ok(grant.run_cap_deadline_at, JSON.stringify(grant));
    assert.ok(Buffer.byteLength(JSON.stringify(grant)) < 600, `a grant stays under 600 bytes, not ${JSON.stringify(grant).length}: ${JSON.stringify(grant)}`); assert.doesNotMatch(JSON.stringify(grant), opposite);
    const held = activity(id);
    const byRequest = await worker('get', { request_id: id }); assert.deepEqual(activity(id), held, 'a read by request ID alone records no activity');
    for (const [how, got] of [['without claim_id', byRequest], ['with claim_id', await worker('get', { request_id: id, claim_id: grant.claim_id })]]) {
      const { added_by, workflows, without_sign_in, ...said } = got.assignment.pull_request;
      assert.deepEqual(said, own(id, target), `${what}, get ${how}`); assert.equal(added_by, 'Dalan'); assert.match(workflows, /you may read \.github\/workflows/); assert.equal(without_sign_in, CONNECTOR);
      assert.equal(got.assignment.publication, 'draft'); assert.deepEqual(Object.keys(got.assignment).slice(0, 4), ['schema_version', 'request_id', 'publication', 'pull_request']);
      assert.ok(got.guidance.startsWith('The owner wants you to push this change and to open its pull request yourself'), `${what}, get ${how}: first in the guidance`);
      assert.ok(got.guidance.includes(`named ${own(id).branch},`)); assert.doesNotMatch(JSON.stringify(got), opposite, `${what}, get ${how}`);
    }
    assert.equal(byRequest.claim_lease.mode, 'request_only');
    const applied = await worker('apply_patch', { request_id: id, claim_id: grant.claim_id, patch });
    assert.equal(applied.next, `Next: push this to ${own(id).branch} and open the draft pull request against ${target}, then finish with its link. ${CONNECTOR}`); assert.deepEqual(applied.pull_request, short(id, target));
    const saved = await worker('checkpoint', { request_id: id, claim_id: grant.claim_id, key: 'half', summary: 'Half done' });
    assert.equal(saved.next, undefined, 'a checkpoint without a patch says nothing more');
    // Uploaded files: a log says nothing new, the patch itself does.
    const upload = async (name, text) => (await worker('artifact_chunk', { request_id: id, claim_id: grant.claim_id, artifact_id: name, offset: 0, data_base64: Buffer.from(text).toString('base64'), final: true, sha256: createHash('sha256').update(text).digest('hex') })).artifact_id;
    const withLog = await worker('checkpoint', { request_id: id, claim_id: grant.claim_id, key: 'log', summary: 'The test log', artifact_ids: [await upload(`art_log_${id}`.slice(0, 60), 'ok 1\n')] });
    assert.equal(withLog.next, undefined);
    const withPatch = await worker('checkpoint', { request_id: id, claim_id: grant.claim_id, key: 'sealed', summary: 'The patch is sealed', artifact_ids: [await upload(`art_diff_${id}`.slice(0, 60), patch)] });
    assert.equal(withPatch.next, applied.next, 'a checkpoint that holds a patch says it once more'); assert.deepEqual(withPatch.pull_request, short(id, target));
    assert.deepEqual(stored(id), before, 'the stored job and its digest are what the sender sent');
    await finish(grant, `PR: https://github.com/${REPO}/pull/9\nDone.`);
  }
  console.log('PASS the job itself says which draft the worker opens, after a batch claim and in each get');

  // A finished change without a pull request says why, in the sender's own read and in the answer to a wait.
  const why = id => { const got = dalan('get', id, '--peek'), wait = dalan('wait', id, '--timeout', '5'); assert.equal(got.code, 0, got.err); assert.equal(JSON.parse(wait.out).no_pull_request, JSON.parse(got.out).no_pull_request); return JSON.parse(got.out).no_pull_request; };
  for (const [result, line] of [['No PR: main moved past the pinned commit\nThe patch is sealed.', `No pull request: the worker's reason: "main moved past the pinned commit"; Dalan tries to open the draft at its next pass.`],
    ['Done.', 'No pull request: the worker gave no reason; Dalan tries to open the draft at its next pass.']]) {
    const id = await submit(), grant = await claimNext();
    await worker('get', { request_id: id, claim_id: grant.claim_id });
    await worker('apply_patch', { request_id: id, claim_id: grant.claim_id, patch }); await finish(grant, result);
    assert.equal(why(id), line);
  }
  console.log('PASS a finished change without a pull request says why');

  // Where the worker opens nothing, it is told so, and no field says otherwise.
  const patchOnly = async (what, id) => {
    const grant = await claimNext(); assert.equal(grant.request_id, id, what); assert.equal(grant.pull_request, undefined, what);
    for (const args of [{}, { claim_id: grant.claim_id }]) {
      const got = await worker('get', { request_id: id, ...args });
      assert.equal(got.assignment.pull_request, undefined, what); assert.match(got.guidance, NO_PUSH, what); assert.doesNotMatch(got.guidance, /open its pull request yourself/, what);
    }
    return grant;
  };
  const only = await submit('patch_only'), onlyGrant = await patchOnly('patch only', only);
  await worker('apply_patch', { request_id: only, claim_id: onlyGrant.claim_id, patch }); await finish(onlyGrant);
  assert.equal(why(only), 'No pull request: patch only was asked for.');
  const unchanged = await submit('patch_only'); await finish(await patchOnly('patch only, and none came', unchanged));
  assert.equal(why(unchanged), undefined, 'the note about the missing patch says it');
  assert.match(JSON.parse(dalan('wait', unchanged, '--timeout', '5').out).implementation_patch_note, /^No patch came with this result/);
  trust('muse');
  await finish(await patchOnly('silent, a worker that is not trusted', await submit()));
  await finish(await patchOnly('explicit draft, a worker that is not trusted', await submit('draft')));
  console.log('PASS patch only and a worker that is not trusted are still told not to push');

  // Taken off the list between two runs of one job: the second run gets no instruction.
  trust('dot');
  const twice = await submit(), first = await claimNext(); assert.deepEqual(first.pull_request, short(twice));
  await worker('release', { request_id: twice, claim_id: first.claim_id, epoch: first.epoch, note: 'handing it back' });
  trust('muse');
  await patchOnly('taken off the list', twice);
  console.log('PASS the owner setting is read again for each run');
} finally { await close(); }
console.log('own-draft-instruction-test: PASS');
