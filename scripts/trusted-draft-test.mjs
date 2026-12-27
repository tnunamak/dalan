#!/usr/bin/env node
// The owner names a trusted worker (steward.json auto_draft.trusted_workers): its finished change becomes a draft pull request although
// Dalan did not test it, and each gate that still keeps it a patch. No job here gets a check of the owner; a failed check of a trusted
// worker is in automatic-draft-test.mjs. The bridge is real and GitHub is a stand-in (scripts/lib/draft-bridge-fixture.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { issuePublicationProof } from '../src/publication-proof.mjs';
import { untestedResultProblem } from '../src/owner-check-receipt.mjs';
import { ownerSettingDraftTarget } from '../src/delegated-frozen-requirements.mjs';
import { draftBridge, draftBridgeMissing, REPO } from './lib/draft-bridge-fixture.mjs';

if (draftBridgeMissing) { console.log('SKIP trusted drafts: this computer cannot run the bridge of this test'); process.exit(0); }
const { config, data, bare, work, base, git, json, moment, others, dalan, task, branches, drafts, deliver, publish, stop, close } = await draftBridge();
try {
  const steward = auto => ({ schema_version: 1, publish_since: '2026-01-01T00:00:00Z', repos: { [REPO]: { clone: work, publish: true, auto_draft: { branches: ['main'], max_open: 50, ...auto } } } });
  const trust = (...names) => json('steward.json', steward(names.length ? { trusted_workers: names } : {}));
  const receiptFile = path.join(config, 'service-install.json'), installed = fs.existsSync(receiptFile) ? JSON.parse(fs.readFileSync(receiptFile, 'utf8')) : {};
  json('service-install.json', { ...installed, steward: true });
  const submit = async (extra = {}, execution = 'worker') => {
    const job = { ...task(), ...extra }; if (extra.publication === undefined) delete job.publication;
    const file = path.join(work, '..', 'job.json'); fs.writeFileSync(file, JSON.stringify(job));
    const sent = dalan('submit', '--file', file, '--worker', 'dot', '--execution', execution, '--consumer', 'owner-digest');
    assert.equal(sent.code, 0, sent.err || sent.out); return JSON.parse(sent.out);
  };
  const ticked = (...args) => { const run = dalan('steward', 'tick', ...args); assert.equal(run.code, 0, run.err || run.out); return JSON.parse(run.out); };
  const said = (pass, id) => pass.actions.filter(item => item.object === id).map(item => item.result).join('; ');
  const patchOf = (file, text) => `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${text}\n`;
  const add = (id, file, text = 'new', extra = {}) => deliver(id, '', { patch: patchOf(file, text), ...extra });
  const count = (n, what) => { assert.equal(branches().length, n, `${what}: branches`); assert.equal(drafts().length, n, `${what}: drafts`); };

  // A policy from before keeps its meaning, and another worker's name trusts nobody here.
  const untrusted = [];
  for (const names of [[], ['muse']]) for (const execution of ['none', 'worker']) { trust(...names); const job = await submit({}, execution); assert.equal(job.automatic_draft, undefined, `${names} ${execution}`); untrusted.push(job); }
  trust('dot');
  // Every text of this job is private, except the two known commands that the worker says it ran: `a.txt` is in the repository at the base commit.
  const own = await submit({ title: 'MARKTITLE', brief: 'MARKBRIEF: write after.', expected_output: 'MARKEXPECTED', request_id: 'MARKJOBID-trusted-1' });
  assert.equal(own.automatic_draft?.target_branch, 'main', JSON.stringify(own)); assert.match(own.automatic_draft.note, /unless the owner's check fails.*commands the worker says it ran.*patch_only/);
  const none = await submit({}, 'none'); assert.ok(none.automatic_draft);
  const refused = await submit({ publication: 'patch_only' }); assert.equal(refused.automatic_draft, undefined, 'the requester can still refuse');
  const adds = file => submit({ output_paths: [file] });
  const workflow = await adds('.github/workflows/new.yml'), action = await adds('tools/act/action.yml'), home = await adds('new/a'), declined = await adds('new/b');
  for (const job of [...untrusted, refused]) await deliver(job.request_id, 'after');
  await deliver(own.request_id, 'after', { summary: 'MARKSUMMARY', result: 'MARKREPORT', note: 'MARKNOTE', runs: [
    { command: 'npm test', exit_code: 0, output_tail: 'MARKOUTPUT' }, { command: 'node --check ./a.txt', exit_code: 1, output_tail: '' }, { command: 'node --check MARKFILE.mjs', exit_code: 1, output_tail: '' }, { command: 'grep "MARKQUOTE" a.txt', exit_code: 1, output_tail: '' }, { command: 'echo MARKJOBID-trusted-1', exit_code: 0, output_tail: '' }] });
  await deliver(none.request_id, 'other');
  await add(workflow.request_id, '.github/workflows/new.yml', 'on: push'); await add(action.request_id, 'tools/act/action.yml', 'name: x');
  await add(home.request_id, 'new/a', `see ${os.homedir()}/notes`); await add(declined.request_id, 'new/b');
  assert.equal(dalan('decide', declined.request_id, 'not_useful').code, 0);

  // A dry run lists them and sends nothing.
  const dry = ticked('--dry-run');
  assert.equal(said(dry, own.request_id), 'would_publish', JSON.stringify(dry)); assert.equal(said(dry, workflow.request_id), 'would_not_publish: github_files_changed');
  assert.equal(said(dry, home.request_id), 'would_not_publish: private_content'); assert.equal(said(dry, declined.request_id), ''); count(0, 'dry run');

  const first = ticked(), title = draft => draft[draft.indexOf('--title') + 1], body = draft => draft[draft.indexOf('--body') + 1];
  count(2, JSON.stringify(first));
  assert.match(said(first, own.request_id), /published/); assert.match(said(first, none.request_id), /published/);
  assert.match(said(first, workflow.request_id), /github_files_changed/); assert.match(said(first, action.request_id), /github_files_changed/); assert.match(said(first, home.request_id), /private_content/);
  assert.deepEqual(first.refused, [], 'nobody is paged for a job that asked for nothing');
  for (const draft of drafts()) assert.ok(draft.includes('--draft'));
  const mine = drafts().find(draft => /npm test/.test(JSON.stringify(draft))), shown = JSON.stringify(mine);
  assert.ok(mine, JSON.stringify(drafts())); assert.equal(title(mine), 'Change a.txt');
  assert.match(body(mine), /Dalan did not test it\./); assert.match(body(mine), /worker's own word\. Dalan did not run or check it\.\n\n- `npm test`: exit 0\n- `node --check \.\/a\.txt`: exit 1\n- 3 more, not shown here/); assert.match(body(mine), /Dalan verification: not_run/);
  assert.doesNotMatch(shown, /passed the owner's check|owner host checks/); assert.doesNotMatch(shown, /MARK|WORKER PROSE/);
  assert.match(body(drafts().find(draft => draft !== mine)), /named no command that it ran/);
  for (const branch of branches()) assert.doesNotMatch(git(bare, 'log', '-1', '--format=%B', branch), /MARK|npm test|passed/);
  ticked(); count(2, 'a later pass');
  console.log('PASS two drafts of a trusted worker, in its own word, and each other job a patch');

  // The change is there already: in an open pull request with another commit and more changes, and on the target branch.
  const elsewhere = (file, extra) => { git(work, 'checkout', '-q', '--detach', base); fs.mkdirSync(path.join(work, 'new'), { recursive: true }); for (const name of [file, extra]) fs.writeFileSync(path.join(work, name), 'new\n');
    git(work, 'add', 'new'); git(work, 'commit', '-qm', 'someone else'); return git(work, 'rev-parse', 'HEAD'); };
  const pr = elsewhere('new/pr', 'new/more'); git(work, 'push', '-q', bare, `${pr}:refs/pull/7/head`); fs.writeFileSync(others, JSON.stringify([{ number: 7, headRefOid: pr }]));
  const inPull = await adds('new/pr'), fresh = await adds('new/fresh'); await add(inPull.request_id, 'new/pr'); await add(fresh.request_id, 'new/fresh', 'new', { runs: [{ command: 'node --check new/fresh', exit_code: 0, output_tail: '' }] });
  const second = ticked(); assert.match(said(second, inPull.request_id), /stays a patch: already_in_pull_request/, JSON.stringify(second)); assert.match(said(second, fresh.request_id), /published/); count(3, 'in an open pull request');
  assert.match(body(drafts().find(draft => title(draft) === 'Change new/fresh')), /run or check it\.\n\n- 1 more, not shown here/, 'a file that only the patch adds is not in the repository yet');
  fs.writeFileSync(others, 'not an answer');
  const unread = await adds('new/unread'); await add(unread.request_id, 'new/unread');
  assert.match(said(ticked(), unread.request_id), /^waiting: open_pulls_unread/); count(3, 'GitHub does not say what is open');
  fs.rmSync(others);
  const landed = elsewhere('new/main', 'new/also'); git(work, 'push', '-q', bare, `${landed}:refs/heads/main`); git(work, 'checkout', '-q', 'main');
  const onMain = await adds('new/main'); await add(onMain.request_id, 'new/main');
  assert.match(said(ticked(), onMain.request_id), /stays a patch: already_on_target/); count(3, 'on the target branch');
  console.log('PASS nothing is opened for a change that is there already');

  // Each worker here was told to open the pull request itself. One that could not: Dalan opens it. One that did: nothing is opened twice.
  const could = await adds('new/could'), couldNot = await adds('new/not');
  assert.match(couldNot.automatic_draft?.note ?? '', /If it opens none, Dalan opens it/);
  await add(could.request_id, 'new/could', 'new', { result: `PR: https://github.com/${REPO}/pull/9\nDone.` });
  await add(couldNot.request_id, 'new/not', 'new', { result: 'I may not push here. The patch is complete.' });
  assert.ok(JSON.parse(dalan('get', couldNot.request_id).out).worker_push?.branch.endsWith(`/${couldNot.request_id}`), 'the worker was told to push');
  const asked = ticked('--dry-run'); assert.equal(said(asked, couldNot.request_id), 'would_publish', JSON.stringify(asked)); assert.equal(said(asked, could.request_id), '');
  assert.match(said(ticked(), couldNot.request_id), /published/); count(4, 'only the change without a pull request');
  // Also when the sender asked for the draft by name and somebody publishes the result by hand.
  const byName = await submit({ output_paths: ['new/named'], publication: 'draft' }), link = `https://github.com/${REPO}/pull/9`;
  await add(byName.request_id, 'new/named', 'new', { result: `PR: ${link}\nDone.` });
  const tool = await publish(byName.request_id); assert.equal(tool.reason, 'worker_opened_pull_request', JSON.stringify(tool)); assert.equal(tool.worker_pull_request, link);
  const hand = dalan('materialize', byName.request_id, '--dir', work); assert.match(hand.out, /"refusal": ?"worker_opened_pull_request"/); assert.ok(hand.out.includes(link)); count(4, 'by hand');
  assert.equal(said(ticked(), byName.request_id), ''); count(4, 'nor by the steward');
  console.log('PASS a worker that was told to push and could not still gets its draft');

  // Git fails once while the text of the draft is written: nothing is pushed, and the next pass opens the draft with its whole text.
  const flaky = await adds('new/flaky'); await add(flaky.request_id, 'new/flaky', 'new', { runs: [{ command: 'node --check a.txt', exit_code: 0, output_tail: '' }] });
  fs.writeFileSync(moment, JSON.stringify({ when: 'base file', fail: true }));
  const failed = JSON.parse(dalan('steward', 'tick').out); assert.ok(!fs.existsSync(moment)); count(4, 'Git failed');
  assert.match(JSON.stringify(failed.errors), /look for a file at the base commit failed/); assert.doesNotMatch(said(failed, flaky.request_id), /refused|stays a patch/, JSON.stringify(failed));
  json('steward.json', steward({ trusted_workers: ['dot'], max_open: 49 })); // a changed policy ends the hour that a failed draft waits
  assert.match(said(ticked(), flaky.request_id), /published/); count(6, 'the pass after it, with the one that waited for GitHub');
  assert.match(body(drafts().find(draft => title(draft) === 'Change new/flaky')), /- `node --check a\.txt`: exit 0/);
  console.log('PASS a Git that fails once delays a draft and changes nothing in it');

  // Trust taken back while the pass runs, right before the first write; and before the pass.
  const late = await adds('new/late'); await add(late.request_id, 'new/late');
  fs.writeFileSync(moment, JSON.stringify({ when: 'read', file: path.join(config, 'steward.json'), text: JSON.stringify(steward({})) }));
  dalan('steward', 'tick'); assert.ok(!fs.existsSync(moment)); count(6, 'trust taken back during the pass');
  ticked(); count(6, 'and later');
  console.log('PASS trust taken back stops the next write');

  // The issuer alone: only the worker that filed the report counts, and only when no check judged the result.
  await stop();
  const store = new Store(path.join(data, 'bridge.db'), { publicationBar: () => null });
  try {
    const got = store.get(fresh.request_id), setting = { branches: ['main'], trusted_workers: ['dot'] };
    const ask = (change = () => {}, options = {}) => { const row = structuredClone(got); change(row); return issuePublicationProof({ db: store.db, got: row, effect: 'draft', bar: () => null, automatic: true, autoDraft: () => setting, ...options }); };
    assert.equal(ask().proof?.untested, true);
    const verification = change => row => change(row.report.delegated_result.verification);
    for (const [what, change, options, code = 'check_receipt_absent'] of [
      ['no trusted worker', undefined, { autoDraft: () => ({ branches: ['main'] }) }], ['another trusted worker', undefined, { autoDraft: () => ({ ...setting, trusted_workers: ['muse'] }) }],
      ['another worker finished it', row => { row.report.worker = 'muse'; }], ['the check failed', verification(v => { v.state = 'failed'; })], ['one check failed', verification(v => { v.checks = [{ state: 'failed' }]; })],
      ['the check still runs', verification(v => { v.reason = 'verification_pending'; })], ['a pass without its receipt', verification(v => { v.state = 'passed'; })],
      ['another patch', row => { row.report.delegated_result.candidate.patch_sha256 = '0'.repeat(64); }], ['no candidate', row => { row.report.delegated_result.candidate.state = 'missing'; }],
      ['a person asks', undefined, { automatic: false }, 'publication_intent_not_declared'], ['a person asks for an untested draft that the requester asked for too', row => { row.report.delegated_result.requirements.publication_asked = true; }, { automatic: false }], ['asked for by name', row => { delete row.report.delegated_result.requirements.publication_by; }],
      ['the worker opened one', row => { row.worker_published = [{ kind: 'pull_request' }]; }, {}, 'worker_opened_pull_request'],
      ['the worker opened one and a person asks for the draft that the requester asked for too', row => { row.worker_published = [{ kind: 'pull_request' }]; row.report.delegated_result.requirements.publication_asked = true; }, { automatic: false }, 'worker_opened_pull_request'],
      ['the setting names another branch', undefined, { autoDraft: () => ({ ...setting, branches: ['next'] }) }, 'automatic_draft_off'],
      ['the setting names another branch, and the requester asked too', row => { row.report.delegated_result.requirements.publication_asked = true; }, { autoDraft: () => ({ ...setting, branches: ['next'] }) }], ['decided', undefined, { decision: 'applied' }, 'result_already_decided'], ['corrected', row => { row.revised_by = 'other'; }, {}, 'result_not_current'],
      ['no grant', row => { row.publication_authority = null; }, {}, 'no_work_grant'],
    ]) assert.equal(ask(change, options).code, code, what);
    const tree = got.report.delegated_result.candidate.git_tree, write = outgoing => ask(undefined, { write: { repo: REPO, fields: ['', '', ...REPO.split('/'), '', '', 'refs/heads/main', base], binding: { outgoing } } });
    assert.equal(write({ tree, parent: base }).proof?.bound_to_write, true); assert.equal(write({ tree: '0'.repeat(40), parent: base }).code, 'check_receipt_absent', 'only the sealed change is sent');
    assert.equal(untestedResultProblem(undefined, {}), 'check_receipt_absent');
    const admitted = (extra, worker = 'dot', assignment = {}) => ownerSettingDraftTarget({ ...got.assignment, ...assignment }, { setting, bar: () => null, worker, execution: 'none', requirements: null, ...extra });
    assert.equal(admitted(), 'main');
    for (const [what, value] of [['another worker', admitted({}, 'muse')], ['continues a job', admitted({ continues: true })], ['not permitted', admitted({ bar: () => ({ code: 'x' }) })], ['asked for a patch', admitted({}, 'dot', { publication: 'patch_only' })],
      ['read-only', admitted({}, 'dot', { execution_scope: 'read-only' })], ['an inline diff', admitted({}, 'dot', { inputs: [{ ...got.assignment.inputs[0], input_patch: 'x' }] })]]) assert.equal(value, null, what);
  } finally { store.close?.(); }
  console.log('PASS each fact is needed for the proof of an untested result');
} finally { await close(); }
console.log('trusted-draft-test: PASS');
