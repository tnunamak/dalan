#!/usr/bin/env node
// The owner's auto_draft setting, from a hand-over that says nothing about publication to one draft pull request opened by the steward, and
// every way in which the job stays a patch. The bridge is real and GitHub is a stand-in (scripts/lib/draft-bridge-fixture.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { draftBridge, draftBridgeMissing, REPO } from './lib/draft-bridge-fixture.mjs';

if (draftBridgeMissing) { console.log('SKIP automatic drafts: this computer cannot run host checks'); process.exit(0); }
const { config, data, bare, work, base, git, json, creates, moment, merged, lost, dalan, agentTool, task, db, branches, drafts, deliver, checked, publish, decideWhen, close } = await draftBridge();
try {
  const steward = (auto = { branches: ['main'] }) => ({ schema_version: 1, publish_since: '2026-01-01T00:00:00Z', repos: { [REPO]: { clone: work, publish: true, ...(auto ? { auto_draft: auto } : {}) } } });
  const receiptFile = path.join(config, 'service-install.json'), installed = fs.existsSync(receiptFile) ? JSON.parse(fs.readFileSync(receiptFile, 'utf8')) : {};
  const timer = on => json('service-install.json', { ...installed, steward: on });
  const silent = ({ publication: _, ...rest } = {}) => { const made = task(rest); delete made.publication; return made; };
  const submit = async (extra = {}, options = {}) => {
    const file = path.join(work, '..', 'job.json'); fs.writeFileSync(file, JSON.stringify({ ...silent(), ...extra }));
    const sent = dalan('submit', '--file', file, '--worker', 'dot', '--execution', 'host', '--consumer', 'owner-digest', ...(options.args ?? []));
    assert.equal(sent.code, 0, sent.err || sent.out); const answer = JSON.parse(sent.out); assert.equal(/public draft pull request/.test(sent.err), !!answer.automatic_draft, 'a person at the command line is told too'); return answer;
  };
  const tick = () => dalan('steward', 'tick');
  const ticked = () => { const run = tick(); assert.equal(run.code, 0, run.err || run.out); return JSON.parse(run.out); };
  const said = (pass, id) => pass.actions.filter(item => item.object === id).map(item => item.result).join('; ');
  const patchOf = (file, text) => `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${text}\n`;

  // Handed over while something was missing: each job is a patch, and turning the setting on later does not change that.
  json('steward.json', steward(null)); timer(true);
  const noKey = await submit(); assert.equal(noKey.automatic_draft, undefined, 'without the key no draft is promised');
  json('steward.json', steward()); timer(false);
  const noTimer = await submit(); assert.equal(noTimer.automatic_draft, undefined, 'without the timer no draft is promised');
  timer(true);
  const otherBranch = await submit({ inputs: [{ github_repo: REPO, base_sha: base, base_ref: 'release' }] }); assert.equal(otherBranch.automatic_draft, undefined);
  const refused = await submit({ publication: 'patch_only' }); assert.equal(refused.automatic_draft, undefined, 'patch_only refuses the draft');
  json('steward.json', { ...steward(), a_key_of_a_later_version: true });
  const unreadable = await submit(); assert.equal(unreadable.automatic_draft, undefined, 'a setting this version cannot read promises nothing, and the job is still handed over');
  json('steward.json', steward());

  // Every text of this job is private. None of it may reach GitHub.
  const words = { title: 'MARKTITLE plan', brief: 'MARKBRIEF: in a.txt, write after.', expected_output: 'MARKEXPECTED', request_id: 'MARKJOBID-automatic-1' };
  const own = await submit({ ...words, inputs: [{ github_repo: REPO, base_sha: base }] });
  assert.equal(own.automatic_draft?.target_branch, 'main', JSON.stringify(own)); assert.match(own.automatic_draft.note, /public draft pull request against main.*patch_only/);
  assert.equal((await submit({ ...words, inputs: [{ github_repo: REPO, base_sha: base }] })).automatic_draft?.target_branch, 'main', 'the same hand-over again says the same');
  // A version that does not know the setting must read this job as one that asked for nothing, so a return to it publishes nothing.
  { const d = db(), row = JSON.parse(d.prepare('SELECT fields FROM frozen_publication WHERE request_id=?').get(own.request_id).fields); d.close();
    assert.equal(row.publication, undefined); assert.deepEqual(row.owner_setting_draft, { base_ref: 'main' }); }
  const failing = await submit(), workflow = await submit({ output_paths: ['.github/workflows/new.yml'] });
  const patches = [noKey, noTimer, otherBranch, refused, unreadable];
  for (const job of patches) await deliver(job.request_id, 'after');
  await deliver(failing.request_id, 'broken');
  await deliver(workflow.request_id, '', { patch: patchOf('.github/workflows/new.yml', 'on: push') });
  await deliver(own.request_id, 'after', { summary: 'MARKSUMMARY', result: 'MARKREPORT', note: 'MARKNOTE' });
  for (const job of [...patches, workflow, own]) assert.equal(await checked(job.request_id), 'passed');
  assert.equal(await checked(failing.request_id), 'failed');

  // One pass: one draft, for the one job.
  const first = ticked();
  assert.match(said(first, own.request_id), /published draft receipt/, JSON.stringify(first));
  assert.equal(branches().length, 1); assert.equal(drafts().length, 1); assert.ok(drafts()[0].includes('--draft'));
  assert.equal(drafts()[0][drafts()[0].indexOf('--base') + 1], 'main');
  assert.match(said(first, workflow.request_id), /github_files_changed/); assert.match(said(first, failing.request_id), /check_failed/);
  assert.deepEqual(first.refused, [], 'a job that asked for nothing does not page the owner');
  const commit = git(bare, 'log', '-1', '--format=%an %ae %cn %ce %B', branches()[0]), shown = JSON.stringify(drafts()[0]) + commit + branches()[0];
  assert.doesNotMatch(shown, /MARK|WORKER PROSE|dalan get/i, 'no word of the request, the report or the job');
  const receipt = JSON.parse(dalan('get', own.request_id, '--peek').out);
  assert.ok(!shown.includes(receipt.report.receipt_id), 'no receipt of this bridge');
  assert.match(shown, /Change a\.txt/); assert.match(shown, /owner host checks: unit\): passed/);
  assert.equal(receipt.published_draft?.url, 'https://github.com/example-owner/example-repo/pull/1', 'the job shows its draft');
  assert.match(dalan('get', own.request_id, '--peek').out, /pull\/1/);
  const second = ticked(); assert.equal(drafts().length, 1, 'a later pass opens nothing'); assert.equal(branches().length, 1); assert.equal(said(second, own.request_id), '');
  console.log('PASS one draft without a private word, and each other job a patch');

  // max_open 1: the next job waits while that draft is open, and gets its place when it is merged. Its own way there is stopped halfway.
  json('steward.json', steward({ branches: ['main'], max_open: 1 }));
  const next = await submit(); assert.ok(next.automatic_draft); await deliver(next.request_id, 'after'); assert.equal(await checked(next.request_id), 'passed');
  assert.match(said(ticked(), next.request_id), /max_open_drafts_reached/); assert.equal(drafts().length, 1);
  fs.writeFileSync(merged, '');
  fs.writeFileSync(moment, JSON.stringify({ when: 'pushed', stop: true }));
  const cut = tick(); assert.notEqual(cut.code, 0, 'the pass was stopped right after the push');
  assert.equal(drafts().length, 1); assert.equal(branches().length, 2, 'the branch is there and the draft is not');
  fs.rmSync(merged);
  const resumed = ticked(); assert.equal(drafts().length, 2, JSON.stringify(resumed)); assert.equal(branches().length, 2);
  ticked(); assert.equal(drafts().length, 2, 'finished once');
  console.log('PASS waits for a free place, and a stop between the branch and the draft ends in one draft');

  // The setting is read again right before each write.
  const rest = [];
  for (const text of ['one', 'two']) { const job = await submit(); await deliver(job.request_id, text); rest.push(job); }
  for (const job of rest) assert.equal(await checked(job.request_id), 'passed');
  json('steward.json', steward()); fs.writeFileSync(merged, '');
  const before = branches(), unchanged = what => { assert.deepEqual(branches(), before, `${what}: no branch`); assert.equal(drafts().length, 2, `${what}: no pull request`); };
  fs.writeFileSync(moment, JSON.stringify({ when: 'read', file: path.join(config, 'steward.json'), text: JSON.stringify(steward(null)) }));
  const during = ticked(); assert.match(said(during, rest[0].request_id) + JSON.stringify(during.errors), /automatic_draft_off/); unchanged('the setting was taken out while the pass ran');
  const after = ticked(); for (const job of rest) assert.match(said(after, job.request_id), /stays a patch: automatic_draft_off/); unchanged('the setting is out');
  json('steward.json', steward()); ticked(); unchanged('back in, a job that became a patch stays one');
  console.log('PASS the setting taken out stops the next write');

  // GitHub opened the draft and its answer was lost.
  const quiet = await submit(); await deliver(quiet.request_id, 'four'); assert.equal(await checked(quiet.request_id), 'passed');
  fs.rmSync(merged); fs.writeFileSync(lost, ''); ticked(); ticked(); assert.equal(drafts().length, 3); assert.equal(branches().length, 3);
  console.log('PASS a lost answer is one draft');

  // Someone dealt with the result. It is never published on its own after that: not a draft that was asked for by name, and not when the
  // decision comes while the steward publishes.
  const silentOne = async text => { const job = await submit(); await deliver(job.request_id, text); assert.equal(await checked(job.request_id), 'passed'); return job.request_id; };
  const named = async text => { const job = await submit({ publication: 'draft' }); assert.equal(job.automatic_draft, undefined); await deliver(job.request_id, text); assert.equal(await checked(job.request_id), 'passed'); return job.request_id; };
  const count = (b, d, what) => { assert.equal(branches().length, b, `${what}: branches`); assert.equal(drafts().length, d, `${what}: drafts`); };
  fs.writeFileSync(merged, '');
  const declined = await named('five'); assert.equal(dalan('decide', declined, 'not_useful').code, 0);
  ticked(); count(3, 3, 'declined before the pass');
  for (const [make, text] of [[named, 'six'], [silentOne, 'seven']]) {
    const id = await make(text); decideWhen('read', id, 'not_useful'); ticked(); assert.ok(!fs.existsSync(moment)); count(3, 3, 'declined before the first write'); ticked(); count(3, 3, 'and later');
  }
  let sent = 3;
  for (const [make, text] of [[named, 'eight'], [silentOne, 'nine']]) for (const stop of [false, true]) {
    const id = await make(text + stop); decideWhen('pushed', id, 'applied', { stop }); const run = tick(); assert.equal(run.code !== 0, stop, run.err); sent++;
    const pass = stop ? ticked() : JSON.parse(run.out);
    assert.match(said(pass, id), stop ? /^no draft: .* may be on GitHub/ : /^no draft: .* stays on GitHub/, JSON.stringify(pass)); count(sent, 3, 'decided between the branch and the draft'); ticked(); count(sent, 3, 'and later');
  }
  // By hand it is a newer choice than the decision. A job that asked for nothing is not published by hand.
  fs.rmSync(merged); const byHand = await publish(declined); assert.match(byHand.pr_url ?? '', /\/pull\/1$/, JSON.stringify(byHand)); count(sent + 1, 4, 'by hand');
  const nothingAsked = await silentOne('ten'), answer = await publish(nothingAsked);
  assert.match(JSON.stringify(answer), /publication_intent_not_declared/); count(sent + 1, 4, 'nothing asked');
  fs.writeFileSync(merged, ''); ticked(); count(sent + 2, 5, 'the steward opens that one');
  // A patch that changes what runs on GitHub: not on its own, also when the draft was asked for by name. The owner is told once; by hand it goes.
  const wanted = await submit({ publication: 'draft', output_paths: ['.github/workflows/by-name.yml'] });
  await deliver(wanted.request_id, '', { patch: patchOf('.github/workflows/by-name.yml', 'on: push') }); assert.equal(await checked(wanted.request_id), 'passed');
  const lastPass = () => JSON.parse(fs.readFileSync(path.join(data, 'steward', 'last-pass.json'), 'utf8')).refused;
  const kept = ticked();
  assert.match(said(kept, wanted.request_id), /github_files_changed/); count(sent + 2, 5, 'files under .github by name');
  assert.deepEqual(lastPass().filter(item => item.object === wanted.request_id), [{ object: wanted.request_id, reason: 'github_files_changed' }], 'the bridge reads it there and tells the owner');
  ticked(); assert.deepEqual(lastPass(), [], 'told once'); count(sent + 2, 5, 'and later');
  fs.rmSync(merged); assert.match((await publish(wanted.request_id)).pr_url ?? '', /\/pull\/1$/); count(sent + 3, 6, 'files under .github by hand');
  // A worker the owner trusts: its check still counts. A pass is shown as a pass, and a failure is no draft.
  json('steward.json', steward({ branches: ['main'], trusted_workers: ['dot'] })); fs.writeFileSync(merged, '');
  const good = await submit(), bad = await submit(); assert.match(good.automatic_draft.note, /unless the owner's check fails/);
  await deliver(good.request_id, 'eleven'); await deliver(bad.request_id, 'broken'); assert.equal(await checked(good.request_id), 'passed'); assert.equal(await checked(bad.request_id), 'failed');
  const judged = ticked(); assert.match(said(judged, bad.request_id), /check_failed/); assert.match(said(judged, good.request_id), /published/); count(sent + 4, 7, 'trusted, with a check');
  assert.match(JSON.stringify(drafts().at(-1)), /owner host checks: unit\\): passed/); assert.doesNotMatch(JSON.stringify(drafts().at(-1)), /did not test it|own word/);
  console.log('PASS a decision stops the next write, and a person can still publish what was asked for');
} finally { await close(); }
console.log('automatic-draft-test: PASS');
