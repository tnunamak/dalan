#!/usr/bin/env node
// From a hand-over to an open draft pull request, and every way in which it must stay a patch (v3 Amendment 15).
// The bridge and the stand-in GitHub are in scripts/lib/draft-bridge-fixture.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { issuePublicationProof } from '../src/publication-proof.mjs';
import { draftBridge, draftBridgeMissing, REPO } from './lib/draft-bridge-fixture.mjs';

if (draftBridgeMissing) { console.log('SKIP publication proof: this computer cannot run host checks'); process.exit(0); }
const { home, config, data, bare, work, base, git, json, pull, moment, others, target, PERMISSION, permission, dalan, agentTool, task, db, write, branches, drafts, reset, deliver, checked, build, offer, publish, stop, close } = await draftBridge();
try {

  // Each fact on its own: with one false, the finished and tested job stays a patch. The same job is published at the end, so nothing
  // else was in the way.
  const job = await offer();
  assert.ok(job.request_id && !job.isError, JSON.stringify(job));
  assert.equal(job.execution, 'host', 'handed over through the plugin tool, it is tested by default');
  assert.equal(await build(job.request_id), 'passed');
  const stays = async (what, id, code) => {
    const answer = await publish(id), said = JSON.stringify(answer);
    assert.ok(!answer.pr_url, `${what}: ${said}`); assert.match(said, code, what);
    assert.deepEqual(branches(), [], `${what}: no branch`); assert.deepEqual(drafts(), [], `${what}: no pull request`);
  };
  for (const [what, value, code] of [
    ['another repository permitted', { ...PERMISSION, grant: ['repo:example-owner/other'] }, /no_standing_grant/],
    ['draft switched off', { ...PERMISSION, draft: false }, /"draft_not_allowed"/],
    ['permission without an audience', { ...PERMISSION, audience: undefined }, /permission_audience_unstated/],
    ['each pull request approved by hand', { ...PERMISSION, mode: 'per_pr' }, /"per_pr_unproved"/],
  ]) { reset(); permission(value); await stays(what, job.request_id, code); }
  reset(); fs.writeFileSync(target, JSON.stringify({ visibility: 'private' })); await stays('the repository is not public', job.request_id, /"publication_audience_unenforced"/);

  const withdrawn = when => fs.writeFileSync(moment, JSON.stringify({ when, file: path.join(config, 'materialize.json'), text: JSON.stringify({ ...PERMISSION, grant: ['repo:example-owner/other'] }) }));
  reset(); withdrawn('read'); await stays('permission withdrawn while it publishes', job.request_id, /no_standing_grant.*nothing pushed/);

  reset(); // Published when every fact holds.
  const done = await publish(job.request_id);
  assert.match(done.pr_url ?? '', /\/pull\/1$/, JSON.stringify(done));
  assert.equal(branches().length, 1); assert.equal(drafts().length, 1);
  const text = JSON.stringify(drafts()[0]);
  assert.ok(drafts()[0].includes('--draft')); assert.doesNotMatch(text, /WORKER PROSE/); assert.ok(!text.includes(home), 'no path of this computer');
  const again = await publish(job.request_id);
  assert.equal(again.pr_url, done.pr_url); assert.equal(drafts().length, 1, 'published again, it is the same pull request');
  console.log('PASS from the hand-over to one draft pull request');

  // What the job holds. The four jobs are worked on one after another and checked together.
  reset();
  const jobs = [
    ['the owner\'s check failed', 'broken', 'failed', /"check_failed"/],
    ['a private path in the change', `see ${os.homedir()}/notes`, 'passed', /"private_content"/],
    ['a key in the change', `ghp_${'a1B2'.repeat(9)}`, 'passed', /artifact_secret_content/],
    ['withdrawn between the branch and the draft', 'after', 'passed', null],
  ];
  for (const one of jobs) { const made = await offer({ title: `Tidy ${os.homedir()}/notes` }); assert.ok(made.request_id && !made.isError, JSON.stringify(made)); one.id = made.request_id; await deliver(one.id, one[1]); }
  for (const { id, 0: what, 2: state, 3: code } of jobs) { assert.equal(await checked(id), state, what); if (code) await stays(what, id, code); }
  {
    // Withdrawn between the branch and the draft: the draft is not opened. Given again, the same branch gets its one draft.
    const made = { request_id: jobs.at(-1).id }; withdrawn('pushed');
    const stopped = await publish(made.request_id);
    assert.ok(!stopped.pr_url); assert.match(JSON.stringify(stopped), /no_standing_grant.*no draft pull request was opened/); assert.equal(branches().length, 1); assert.deepEqual(drafts(), []);
    permission(PERMISSION); const finished = await publish(made.request_id);
    assert.match(finished.pr_url ?? '', /\/pull\/1$/); assert.equal(branches().length, 1); assert.equal(drafts().length, 1);
    assert.ok(JSON.stringify(drafts()[0]).includes(`Dalan patch ${made.request_id}`), 'a title with a private path is replaced'); assert.ok(!JSON.stringify(drafts()[0]).includes(os.homedir()));
  }
  // Content that is not from the one GitHub input: an inline diff, and the result of an earlier job.
  const diff = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+unpublished\n';
  // The agent's job is accepted as a patch, and the answer says why. The bridge holds patch_only, so it can never be published later.
  const cancel = id => assert.equal(dalan('cancel', id).code, 0);
  const patchInstead = (what, answer, why) => {
    assert.ok(!answer.isError && answer.request_id, `${what}: ${JSON.stringify(answer)}`);
    assert.deepEqual([answer.publication?.asked, answer.publication?.given], ['draft', 'patch_only'], what); assert.match(answer.publication.reason, why, what);
    assert.equal(JSON.parse(dalan('get', answer.request_id, '--peek').out).assignment.publication, 'patch_only', what);
    return answer.request_id;
  };
  reset(); cancel(patchInstead('an inline diff', await offer({ inputs: [{ github_repo: REPO, base_sha: base, base_ref: 'main', input_patch: diff }] }), /without an inline diff/));
  const follow = extra => agentTool('dalan_work_follow', { return_to: 'none', subagent_id: job.subagent_id, prior_request_id: job.request_id, assignment: task(extra) });
  cancel(patchInstead('a follow-up of an earlier job', await follow(), /continues an earlier job/));
  // The same follow-up without a draft is accepted, and stays the patch that was asked for.
  const patch = await follow({ publication: undefined }); assert.equal(await build(patch.request_id), 'passed'); await stays('no draft asked for', patch.request_id, /publication_intent_not_declared/);
  // Not permitted when handed over: a normal job that comes back tested, with the reason. The same offer again is the same job, and a
  // permission given afterwards does not turn it into a draft. The other hand-over tool does the same; the command line refuses.
  reset(); permission({ ...PERMISSION, grant: ['repo:example-owner/other'] });
  const plain = task(), made = await agentTool('dalan_work_offer', { return_to: 'none', worker: 'dot', assignment: plain });
  const unpermitted = patchInstead('no permission', made, /does not cover example-owner\/example-repo/); assert.equal(made.execution, 'host');
  const repeated = await agentTool('dalan_work_offer', { return_to: 'none', worker: 'dot', assignment: plain });
  assert.equal(patchInstead('the same offer again', repeated, /not possible for it here/), unpermitted); assert.equal(repeated.duplicate, true);
  const second = task(), submitted = () => agentTool('dalan_submit', { return_to: 'none', worker: 'dot', consumer: 'owner-digest', assignment: second });
  patchInstead('dalan_submit', await submitted(), /does not cover example-owner\/example-repo/); cancel(patchInstead('dalan_submit again', await submitted(), /not possible for it here/));
  // Another job under the same ID stays a conflict.
  assert.ok((await agentTool('dalan_work_offer', { return_to: 'none', worker: 'dot', assignment: { ...plain, brief: 'Something else.' } })).isError);
  assert.equal(await build(unpermitted), 'passed'); permission(PERMISSION); await stays('asked for when it was not permitted', unpermitted, /publication_not_requested/);

  // The worker was to open this draft itself, and an open pull request already holds the change: a person gets no second one either.
  reset(); const installFile = path.join(config, 'service-install.json'), installed = fs.existsSync(installFile) ? JSON.parse(fs.readFileSync(installFile, 'utf8')) : {};
  json('service-install.json', { ...installed, steward: true });
  json('steward.json', { schema_version: 1, publish_since: '2026-01-01T00:00:00Z', repos: { [REPO]: { clone: work, publish: true, auto_draft: { branches: ['main'], trusted_workers: ['dot'] } } } });
  const marked = await offer({ publication: 'draft' }); assert.equal(await build(marked.request_id), 'passed');
  assert.equal(JSON.parse(dalan('get', marked.request_id, '--peek').out).report.delegated_result.requirements.publication_asked, true);
  git(work, 'checkout', '-q', '-b', 'elsewhere', base); fs.writeFileSync(path.join(work, 'a.txt'), 'after\n'); git(work, 'commit', '-qam', 'the same change');
  git(work, 'push', '-q', bare, 'HEAD:refs/pull/7/head'); const theirs = git(work, 'rev-parse', 'HEAD'); git(work, 'checkout', '-q', 'main');
  fs.writeFileSync(others, JSON.stringify([{ number: 7, headRefOid: theirs }])); await stays('an open pull request holds it', marked.request_id, /already_in_pull_request/);
  fs.rmSync(others); assert.match((await publish(marked.request_id)).pr_url ?? '', /\/pull\/1$/, 'and without that pull request it is published');

  // The issuer alone, on the Store's own row of the published job: one record changed at a time turns the yes into a no.
  await stop();
  const store = new Store(path.join(data, 'bridge.db'), { publicationBar: () => null });
  try {
    const got = store.get(job.request_id), ask = (change = g => g, bar = () => null, effect = 'draft', extra = null) => {
      const row = structuredClone(got); change(row); return issuePublicationProof({ db: store.db, got: row, effect, bar, write: extra }); };
    assert.equal(store.publicationProof(job.request_id, 'draft').proof?.repo, REPO); assert.ok(ask().proof); 
    const first = ask(undefined, undefined, 'branch').proof; assert.equal(first.effect, 'branch', 'a draft gets its branch first, and that proof says so'); assert.equal(first.bound_to_write, false);
    for (const [code, change] of [
      ['result_not_current', g => { g.status = 'claimed'; }], ['result_not_current', g => { g.revised_by = 'other'; }], ['result_not_current', g => { g.cancellation_requested = true; }],
      ['result_not_current', g => { g.authority_revoked = true; }], ['result_not_current', g => { g.report.outcome = 'failed'; }], ['result_not_current', g => { g.report.late = true; }],
      ['result_not_current', g => { g.report.result_authority = false; }], ['result_not_current', g => { g.report.result_authority = null; }], ['result_not_current', g => { g.report.late = 1; }], ['result_not_current', g => { g.cancellation_requested = 1; }],
      ['check_receipt_absent', g => { g.assignment.inputs[0].base_sha = null; g.report.delegated_result.candidate.base_sha = null; }], ['publication_not_requested', g => { g.report.delegated_result.requirements.publication = 'patch_only'; }],
      ['publication_not_requested', g => { g.publication_source = null; }], ['publication_not_requested', g => { g.publication_source.operation = 'branch'; }],
      ['publication_binding_unavailable', g => { g.publication_source.base_ref = null; }],
      ['content_origin_not_public', g => { g.assignment.inputs.push(g.assignment.inputs[0]); }], ['content_origin_not_public', g => { g.assignment.inputs[0].input_patch = diff; }],
      ['check_receipt_absent', g => { g.report.delegated_result.verification.checks[0].state = 'failed'; }], ['check_receipt_absent', g => { g.report.delegated_result.receipts.e5_check_runs[0].exit_code = 1; }], ['check_receipt_absent', g => { g.report.delegated_result.candidate.patch_sha256 = '0'.repeat(64); }], ['check_receipt_absent', g => { delete g.report.delegated_result.verification; }],
      ['relationship_ended', g => { g.publication_authority.ended = true; }], ['no_work_grant', g => { g.publication_authority = null; }], [/relationship_scope|no_work_grant/, g => { g.publication_authority.publish_grant = ['repo:example-owner/other']; }],
    ]) assert.match(ask(change).code ?? 'a proof', code instanceof RegExp ? code : new RegExp(`^${code}$`), change.toString());
    // Dealt with: the steward's question gets a no, a person's does not.
    for (const [decision, automatic, code] of [['not_useful', true, 'result_already_decided'], ['applied', true, 'result_already_decided'], ['stale', true, 'result_already_decided'], ['applied', false, undefined], ['accepted', true, undefined], [undefined, true, undefined]])
      assert.equal(issuePublicationProof({ db: store.db, got, effect: 'draft', bar: () => null, decision, automatic }).code, code, `${decision} ${automatic}`);
    { const bySetting = structuredClone(got); bySetting.report.delegated_result.requirements.publication_by = 'owner_setting';
      const setting = extra => issuePublicationProof({ db: store.db, got: bySetting, effect: 'draft', bar: () => null, autoDraft: () => ({ branches: ['main'] }), ...extra });
      assert.ok(setting({ automatic: true }).proof); assert.equal(setting({ automatic: true, decision: 'applied' }).code, 'result_already_decided');
      // The setting is gone: a draft that only the setting asked for stays a patch, and one that the requester asked for too is an ordinary one.
      assert.equal(setting({ automatic: true, autoDraft: () => null }).code, 'automatic_draft_off');
      bySetting.report.delegated_result.requirements.publication_asked = true;
      const ordinary = setting({ automatic: true, autoDraft: () => null }); assert.equal(ordinary.proof?.untested, false, JSON.stringify(ordinary));
      delete bySetting.report.delegated_result.requirements.publication_asked;
      // Not marked: a person or an agent.
      for (const effect of ['branch', 'draft']) for (const decision of [undefined, 'accepted', 'applied']) assert.equal(setting({ effect, decision }).code, 'publication_intent_not_declared'); }
    for (const code of ['no_standing_grant', 'draft_not_allowed', 'permission_audience_unstated', 'route_unqualified', 'draft_route_unfenced']) assert.equal(ask(undefined, () => ({ code })).code, code);
    const branchOnly = g => { g.publication_source.operation = 'branch'; g.report.delegated_result.requirements.publication = 'branch'; };
    assert.equal(ask(branchOnly).code, 'publication_not_requested', 'a job that asked for a branch gets no draft');
    for (const table of ['job_revisions(request_id,prior_id,input_revision,at)', 'job_follows(request_id,prior_id,at)', 'submit_supersedes(request_id,target_id,created_at)']) {
      const values = table.includes('input_revision') ? [job.request_id, patch.request_id, 1, 'x'] : [job.request_id, patch.request_id, 'x'];
      store.db.exec('BEGIN'); store.db.prepare(`INSERT INTO ${table} VALUES(${values.map(() => '?')})`).run(...values);
      try { assert.equal(ask().code, 'content_origin_not_public', table); } finally { store.db.exec('ROLLBACK'); }
    }
    // What is sent must be the checked tree on the checked base, to the job's own repository and branch.
    const write = change => { const w = { repo: REPO, fields: ['', '', ...REPO.split('/'), '', '', 'refs/heads/main', base], binding: { outgoing: { tree: got.report.delegated_result.candidate.git_tree, parent: base } } }; change?.(w); return ask(undefined, undefined, 'draft', w); };
    assert.equal(write().proof.bound_to_write, true);
    for (const [code, change] of [['destination_not_input', w => { w.repo = 'example-owner/other'; }], ['destination_not_input', w => { w.fields[3] = 'other'; }], ['destination_not_input', w => { w.fields[6] = 'refs/heads/release'; }],
      ['destination_not_input', w => { w.fields[7] = '0'.repeat(40); }], ['check_receipt_absent', w => { w.binding.outgoing.tree = '0'.repeat(40); }], ['check_receipt_absent', w => { w.binding.outgoing.parent = '0'.repeat(40); }], ['check_receipt_absent', w => { w.binding = null; }]])
      assert.equal(write(change).code, code, change.toString());
    assert.equal(new Store(path.join(data, 'bridge.db')).publicationProof(job.request_id, 'draft').code, 'w4_class_missing', 'a Store without the owner rule proves nothing');
  } finally { store.close?.(); }
  console.log('PASS each recorded fact is needed for the proof');
} finally {
  await close();
}
console.log('publication-proof-test: PASS');
