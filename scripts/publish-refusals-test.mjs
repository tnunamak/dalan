#!/usr/bin/env node
// Every refusal before a publication write names its cause, writes nothing, and keeps the patch (v3:469, v3:491).
// Offline: a local bare repository stands in for GitHub (a git wrapper maps the GitHub push URL to it) and a fake gh records every call.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { materialize, publicationBudget, publicationReasonHelp, REFUSED_BEFORE_WRITE, verifyDisclosedObjects, w4DisclosureGate, approvedHeadProblem, validateMaterializeApproval, parseMaterializeCommand } from '../src/patch-apply.mjs';
import { gitEnv } from '../src/git-env.mjs';
import { evaluateFrozenAdmission, freezePublication, publicFrozenRequirements, requirePublicationTarget } from '../src/delegated-frozen-requirements.mjs';
import { publicationBase } from '../src/publication-binding.mjs';
import { reasonsFromError } from '../src/work-order.mjs';
import { buildAssignment } from '../src/acp-bridge.mjs';
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';
import { publisherAttestationFile, publisherCredentialDir, publisherGitEnv, readPublisherCredential } from '../src/publisher-credential.mjs';
import { testLedger } from './lib/test-ledger.mjs';

// W3-09: the requester states the publication intent at admission, and the bridge freezes it with the owner check plan (v3:551).
{
  const repo = 'example-owner/example-repo';
  const owner = { [repo]: { verification_plan: { id: 'plan', version: 1, checks: ['unit'] }, checks: { unit: { argv: ['node', '--test', 'scripts/example-test.mjs'] } } } };
  const job = extra => ({ execution_scope: 'implementation', inputs: [{ github_repo: repo, base_sha: 'a'.repeat(40) }], ...extra });
  const admit = (assignment, config = owner, execution = 'host') => evaluateFrozenAdmission(assignment, { execution, readConfig: () => config });
  for (const publication of ['patch_only', 'branch', 'draft']) {
    assert.equal(freezePublication(job({ publication })).publication, publication, publication + ' is frozen');
    assert.equal(publicFrozenRequirements(admit(job({ publication })), freezePublication(job({ publication }))).publication, publication, publication + ' is shown with the plan');
  }
  const silent = freezePublication(job({}));
  assert.equal(Object.hasOwn(silent, 'publication'), false, 'nothing declared stays absent, never a default');
  assert.equal(Object.hasOwn(publicFrozenRequirements(admit(job({})), silent), 'publication'), false);
  assert.throws(() => admit(job({ publication: 'pull_request' })), error => error.code === 'invalid_publication');
  assert.throws(() => freezePublication(job({ publication: 'pull_request' })), error => error.code === 'invalid_publication');
  assert.equal(reasonsFromError(Object.assign(new Error('x'), { code: 'invalid_publication' }))[0].field, 'publication');
  // Without a plan there is no check receipt to commit: the work is still admitted (the intent is frozen apart from the plan, W3-09),
  // and publication later refuses check_receipt_absent.
  for (const [config, execution] of [[{}, 'host'], [owner, 'worker']]) {
    for (const publication of ['patch_only', 'branch', 'draft']) assert.equal(admit(job({ publication }), config, execution), null, publication + ' without a plan is admitted, not committed');
  }
  // M-509 (v3:577): a branch or a draft needs a selected target: the requester's base_ref or the owner's enrolled pr_base. Neither is
  // refused at admission with a one-line fix; a job that is not to be published needs none.
  for (const publication of ['branch', 'draft']) {
    assert.throws(() => requirePublicationTarget(job({ publication })), error => error.code === 'publication_binding_unavailable' &&
      error.fix === 'CLI: dalan submit --base BRANCH; MCP: set base_ref on the repository input; ACP: use a named checkout branch or ask the owner for pr_base; steward: set pr_base in steward.json' && /never targets the repository's default branch/.test(error.message), publication);
    assert.throws(() => requirePublicationTarget(job({ publication }), { ownerPrBase: '../x' }), error => error.code === 'publication_binding_unavailable', 'an invalid owner value binds nothing');
    // R-029: an owner binding that exists but is invalid is named as the owner's to fix, not reported as "this job names none".
    // lb91-043: an empty pr_base ('') is a binding the owner wrote, so it is invalid like any other present value, not absent.
    for (const invalid of ['not a branch', '']) assert.throws(() => requirePublicationTarget(job({ publication }), { ownerPrBase: invalid }), error => error.code === 'publication_binding_unavailable' &&
      /pr_base in steward\.json/.test(error.message) && !/names none/.test(error.message) && /owner: set pr_base in steward\.json/.test(error.fix) && /dalan submit --base BRANCH/.test(error.fix), 'an invalid owner binding names the owner config: ' + JSON.stringify(invalid));
    for (const absent of [undefined, null]) assert.throws(() => requirePublicationTarget(job({ publication }), { ownerPrBase: absent }), error => error.fix === 'CLI: dalan submit --base BRANCH; MCP: set base_ref on the repository input; ACP: use a named checkout branch or ask the owner for pr_base; steward: set pr_base in steward.json', 'an absent binding keeps the requester fix');
    assert.equal(requirePublicationTarget({ ...job({ publication }), inputs: [{ github_repo: repo, base_sha: 'a'.repeat(40), base_ref: 'main' }] }, { ownerPrBase: 'not a branch' }), undefined, 'the requester base still wins');
    assert.equal(requirePublicationTarget({ ...job({ publication }), inputs: [{ github_repo: repo, base_sha: 'a'.repeat(40), base_ref: 'main' }] }), undefined);
    assert.equal(requirePublicationTarget(job({ publication }), { ownerPrBase: 'main' }), undefined);
  }
  // R-143: the owner binding that admitted the job is frozen with it, so a later steward.json change cannot refuse it at publication.
  for (const publication of ['branch', 'draft']) {
    const frozen = freezePublication(job({ publication }), { ownerPrBase: 'release' });
    assert.equal(frozen.owner_pr_base, 'release', publication);
    const shown = publicFrozenRequirements(admit(job({ publication })), frozen);
    assert.equal(publicationBase({ frozen: shown, defaultPrBase: null }), 'release', 'the owner removed pr_base after admission; the job still has its target');
    assert.equal(publicationBase({ frozen: shown, defaultPrBase: 'main' }), 'release', 'and a changed one does not move it');
    assert.equal(publicationBase({ prBase: 'hotfix', frozen: shown, defaultPrBase: 'main' }), 'hotfix', '--base stays the owner override');
  }
  assert.equal(Object.hasOwn(freezePublication(job({ publication: 'patch_only' }), { ownerPrBase: 'release' }), 'owner_pr_base'), false);
  assert.equal(Object.hasOwn(freezePublication({ ...job({ publication: 'branch' }), inputs: [{ github_repo: repo, base_sha: 'a'.repeat(40), base_ref: 'main' }] }, { ownerPrBase: 'release' }), 'owner_pr_base'), false, 'a requester-named base needs no owner binding');
  assert.equal(publicationBase({ frozen: { pr_base: 'main', owner_pr_base: 'release' } }), 'main');
  assert.equal(publicationBase({ frozen: null, defaultPrBase: 'main' }), 'main', 'a job admitted before the freeze keeps reading the steward');
  for (const extra of [{ publication: 'patch_only' }, {}]) assert.equal(requirePublicationTarget(job(extra)), undefined);
  // R-027: a plan_unavailable marker is shown with its reason, as a record or as the reader's separate reason; a plan is unchanged.
  assert.deepEqual(publicFrozenRequirements({ repo, plan_unavailable: 'owner_plan_invalid' }), { plan_unavailable: 'owner_plan_invalid' });
  assert.deepEqual(publicFrozenRequirements(null, null, 'owner_verification_config_unavailable'), { plan_unavailable: 'owner_verification_config_unavailable' });
  assert.deepEqual(publicFrozenRequirements(null, freezePublication(job({ publication: 'branch' })), 'owner_plan_invalid').plan_unavailable, 'owner_plan_invalid');
  assert.equal(publicFrozenRequirements(null, null, 'stale_foreign'), null, 'a reason no reader recognizes is not shown');
  assert.equal(publicFrozenRequirements({ repo, plan: { id: 'p', version: 1, checks: [] }, acceptance: [] }, null, 'owner_plan_invalid').plan_unavailable, undefined, 'a real plan wins');
  assert.throws(() => requirePublicationTarget(job({ publication: 'pull_request' })), error => error.code === 'invalid_publication', 'an unknown intent keeps its own refusal');
  // The editor adapter declares a branch for every build it sends, and nothing for a read-only job.
  assert.equal(buildAssignment({ requestId: 'acp_build_1', brief: '[dot-build] x', inputs: [], build: true }).publication, 'branch');
  assert.equal(Object.hasOwn(buildAssignment({ requestId: 'acp_read_1', brief: 'x', inputs: [] }), 'publication'), false);
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-refusals-')));
const remote = 'https://github.com/example-owner/example-repo.git';
const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
try {
  process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME);
  const bare = path.join(root, 'remote.git'), work = path.join(root, 'work'), trace = path.join(root, 'trace.log');
  git(root, 'init', '--bare', '-b', 'main', bare);
  git(root, 'init', '-b', 'main', work);
  git(work, 'config', 'user.name', 'Fixture'); git(work, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\ntwo\n');
  git(work, 'add', '.'); git(work, 'commit', '-m', 'base'); git(work, 'remote', 'add', 'origin', bare); git(work, 'push', 'origin', 'main');
  const base = git(work, 'rev-parse', 'HEAD');
  const diffOf = change => { change(); git(work, 'add', '-A'); const d = git(work, 'diff', '--cached', '--binary') + '\n'; git(work, 'reset', '-q', '--hard', base); return Buffer.from(d); };
  const regular = diffOf(() => fs.writeFileSync(path.join(work, 'a.txt'), 'one\nTWO\n'));
  const symlink = diffOf(() => fs.symlinkSync('a.txt', path.join(work, 'link.txt')));
  // W3-21: a delta that declares attributes (filter, textconv, eol) changes how Git reads the very bytes Dalan scanned.
  const attributes = diffOf(() => fs.writeFileSync(path.join(work, '.gitattributes'), '*.txt filter=evil diff=evil eol=crlf\n'));
  const nestedAttributes = diffOf(() => { fs.mkdirSync(path.join(work, 'sub')); fs.writeFileSync(path.join(work, 'sub', '.gitattributes'), 'a.txt eol=crlf\n'); });
  const gitlink = Buffer.from(`diff --git a/sub b/sub\nnew file mode 160000\nindex 0000000..${base}\n--- /dev/null\n+++ b/sub\n@@ -0,0 +1 @@\n+Subproject commit ${base}\n`);
  // The change and its exact reversal: applied in order, the tree equals the base.
  const reverse = Buffer.from(regular.toString().replace('-two\n+TWO', '-TWO\n+two').replace(/index ([0-9a-f]+)\.\.([0-9a-f]+)/, 'index $2..$1'));
  const noop = Buffer.concat([regular, reverse]);
  git(work, 'remote', 'set-url', 'origin', remote);

  process.env.DALAN_GIT = path.join(root, 'git-stub'); process.env.DALAN_GH = path.join(root, 'gh-stub');
  executable(process.env.DALAN_GIT, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['git',...args])+'\\n');
    const e=process.env;fs.appendFileSync(${JSON.stringify(trace)}+'.env',JSON.stringify(['git',args,e.GH_CONFIG_DIR??null,e.GIT_CONFIG_GLOBAL??null,'GH_TOKEN' in e,'SSH_AUTH_SOCK' in e,e.GIT_SSH_COMMAND??null])+'\\n');
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(remote)}?${JSON.stringify(bare)}:a),{stdio:'inherit'});process.exit(r.status??1);`);
  executable(process.env.DALAN_GH, `const fs=require('node:fs');const a=process.argv.slice(2);${ghTargetStub()}
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['gh',...a])+'\\n');
    fs.appendFileSync(${JSON.stringify(trace)}+'.env',JSON.stringify(['gh',a,process.env.GH_CONFIG_DIR??null,null,'GH_TOKEN' in process.env,'SSH_AUTH_SOCK' in process.env,null])+'\\n');
    if(a[0]==='auth') process.exit(0);
    if(a[0]==='repo') console.log('main'); else process.exit(1);`);
  const grantFile = path.join(process.env.HOME, 'materialize.json');
  installFixturePublisher(grantFile);
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'standing', grant: ['org:example-owner'] }), { mode: 0o600 });
  const authority = { relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner'] };
  const passed = { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] };
  const makeRow = (id, patch, opts = {}) => bindCheckReceipts(makeRawRow(id, patch, opts));
  const makeRawRow = (id, patch, { outcome = 'completed', verification = passed, base_sha = base, scope = ['a.txt', 'link.txt', 'sub'], publication = 'branch' } = {}) => ({ request_id: id, status: 'finished', publication_authority: authority,
    assignment: { execution_scope: 'implementation', scope_paths: scope, title: 'Change a', inputs: [{ github_repo: 'example-owner/example-repo', base_sha }] },
    report: { outcome, summary: 'Changed a.txt', created_at: '2026-12-14T10:00:00.000Z', receipt_id: 'receipt_' + id, delegated_result: { ...(publication === null ? {} : { requirements: { publication, pr_base: 'main' } }), verification },
      workspace_evidence: { patch_artifact: { artifact_id: 'artifact-' + id, size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } });
  const writes = () => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').split('\n').filter(l => /^\["git".*"push"|^\["gh","pr","create"/.test(l)).length : 0;
  const publish = (row, patch, extra = {}) => materialize({ id: row.request_id, got: row, dir: work, grantFile, download: async () => patch, recheck: async () => row, ledger: testLedger(), timeoutMs: 120000, ...extra });
  const refusedShape = (value, refusal, label) => {
    assert.equal(value.outcome, REFUSED_BEFORE_WRITE, label + ': outcome'); assert.equal(value.refusal, refusal, label + ': cause');
    assert.equal(value.patch_available, true, label + ': the patch is kept');
  };
  // A refusal returned as a decision.
  const returned = async (row, patch, refusal, extra) => {
    const before = writes(); const result = await publish(row, patch, extra);
    assert.equal(result.published, false); assert.equal(result.reason, refusal); refusedShape(result, refusal, row.request_id);
    assert.equal(writes(), before, row.request_id + ': nothing written');
  };
  // A refusal thrown before a write.
  const thrown = async (row, patch, refusal, pattern, extra) => {
    const before = writes();
    await assert.rejects(publish(row, patch, extra), error => { refusedShape(error, refusal, row.request_id); assert.match(error.message, pattern); return true; });
    assert.equal(writes(), before, row.request_id + ': nothing written');
  };

  // W3-13: a result the worker did not complete is never published, on the standing path or with the owner's --approve.
  await returned(makeRow('refuse_blocked_1', regular, { outcome: 'blocked' }), regular, 'report_not_completed');
  await returned(makeRow('refuse_blocked_2', regular, { outcome: 'blocked' }), regular, 'report_not_completed', { standingOnly: true });
  // W3-13: a completed report that arrived late, or that the bridge marks non-authoritative, is not published either.
  { const late = makeRow('refuse_late_1', regular); late.report.late = true; await returned(late, regular, 'report_not_completed');
    const notAuthoritative = makeRow('refuse_late_2', regular); notAuthoritative.report.result_authority = false; await returned(notAuthoritative, regular, 'report_not_completed'); }
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'per_pr', grant: ['org:example-owner'] }), { mode: 0o600 });
  await returned(makeRow('refuse_blocked_3', regular, { outcome: 'blocked' }), regular, 'report_not_completed', { approve: true });
  // The preview of a per_pr job names the missing owner check before the owner approves, not after.
  await returned(makeRow('refuse_check_preview_1', regular, { verification: null }), regular, 'check_receipt_absent');
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'standing', grant: ['org:example-owner'] }), { mode: 0o600 });
  // A failed owner check is the reason given even when a draft was required and none is allowed: the real blocker comes first.
  await returned(makeRow('refuse_check_order_1', regular, { verification: { state: 'failed' } }), regular, 'check_failed', { requireDraft: true });
  // W3-12/-41: no passed owner check, a failed one, and a change outside the job's scope all return the same refusal shape.
  await returned(makeRow('refuse_check_1', regular, { verification: { state: 'failed' } }), regular, 'check_failed');
  await returned(makeRow('refuse_check_2', regular, { verification: null }), regular, 'check_receipt_absent');
  await returned(makeRow('refuse_scope_1', regular, { scope: ['b.txt'] }), regular, 'patch_outside_scope');
  // W3-12: a passed state is not a receipt. The owner check receipt must be this job's, report's, artifact's, base's and tree's, under the
  // frozen plan id and version, and from a run that passed. Each break below refuses check_receipt_absent with nothing written.
  {
    const broken = (label, change) => { const row = makeRow('refuse_receipt_' + label, regular); change(row.report.delegated_result, row); return row; };
    for (const [label, change] of [
      ['none', r => { delete r.receipts; }],
      ['empty', r => { r.receipts.e5_check_runs = []; }],
      ['no_plan', r => { delete r.requirements.plan; }],
      ['no_candidate', r => { delete r.candidate; }],
      ['other_artifact', r => { r.candidate.patch_sha256 = 'f'.repeat(64); }],
      ['other_base', r => { r.candidate.base_sha = 'e'.repeat(40); }],
      ['other_job', r => { r.candidate.request_id = 'other_job'; }],
      ['other_report', r => { r.candidate.report_id = 'receipt_other'; }],
      ['other_tree', r => { r.receipts.e5_check_runs[0].candidate_tree_digest = 'd'.repeat(64); }],
      ['other_plan_id', r => { r.receipts.e5_check_runs[0].plan_id = 'other-plan'; }],
      ['other_plan_version', r => { r.receipts.e5_check_runs[0].plan_version = 2; }],
      ['plan_not_frozen', r => { r.verification.plan = { ...r.verification.plan, version: 2 }; }],
      ['other_run', r => { r.receipts.e5_check_runs[0].run_id = 'run-elsewhere'; }],
      ['run_not_passed', r => { r.receipts.e5_check_runs[0].state = 'failed'; }],
      ['exit_not_zero', r => { r.receipts.e5_check_runs[0].exit_code = 1; }],
      ['check_missing', r => { r.requirements.plan.checks = ['unit', 'lint']; }],
    ]) await returned(broken(label, change), regular, 'check_receipt_absent');
  }
  // W3-19 / R-05: with no W4 disclosure record, publish only to the pinned repository the job's input came from, and say so. The
  // gate reads the real destinations (the publisher push URL, the PR base/head repository, the binding/intent repositories),
  // computed inside materialize; any other one is w4_class_missing, zero writes. A checkout remote is not a destination:
  // an extra remote naming another repository does not refuse a publish whose one matching push URL is this repository.
  assert.deepEqual(w4DisclosureGate({}, { inputRepo: 'example-owner/example-repo', destinations: ['EXAMPLE-owner/example-repo'] }),
    { label: 'no W4 record', gate: 'on', opt_out: false, destinations: ['EXAMPLE-owner/example-repo'] }, 'destination gate is on by default, with an explicit no-opt-out receipt');
  // Head-bound approval: no named head keeps older approvals working; a moved head refuses; garbage never binds.
  assert.equal(approvedHeadProblem(null, 'a'.repeat(40)), null);
  assert.equal(approvedHeadProblem('a'.repeat(40), 'a'.repeat(40)), null);
  assert.equal(approvedHeadProblem('a'.repeat(40), 'b'.repeat(40)), 'approved_head_moved');
  assert.throws(() => validateMaterializeApproval({approve:true,approvedHeadSha:'main'}), /40-character head SHA/);
  assert.throws(() => validateMaterializeApproval({approvedHeadSha:'a'.repeat(40)}), /requires --approve/);
  {
    const id = 'fixture_cli_approval', exact = 'a'.repeat(40);
    assert.throws(() => parseMaterializeCommand([id,'--approve-head',exact]), /requires --approve/);
    assert.throws(() => parseMaterializeCommand([id,'--approve','--approve-head','main']), /40-character head SHA/);
    assert.throws(() => parseMaterializeCommand([id,'--approve','--dry-run']), /cannot be combined/);
    const requested = parseMaterializeCommand([id,'--approve','--approve-head',exact]);
    assert.equal(requested.id,id);
    assert.equal(requested.parsed.get('--approve'),true);
    assert.equal(requested.parsed.get('--approve-head'),exact);
  }
  {
    const row = makeRow('per_pr_exact_approval_fixture', regular), before = writes();
    fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'per_pr', grant: ['org:example-owner'] }), { mode: 0o600 });
    const preview = await publish(row, regular, { dryRun:true, ledger:{reserve:()=>assert.fail('preview reserved a publication')} });
    assert.match(preview.prepared_head_sha,/^[a-f0-9]{40}$/);
    assert.equal(preview.published,false);
    assert.equal(preview.destination_gate.phase,'preview');
    assert.equal(writes(),before);
    await assert.rejects(publish(row,regular,{approvedHeadSha:preview.prepared_head_sha}), /requires --approve/);
    const wrong=(preview.prepared_head_sha[0]==='a'?'b':'a')+preview.prepared_head_sha.slice(1);
    await assert.rejects(publish(row,regular,{approve:true,approvedHeadSha:wrong,ledger:{reserve:()=>assert.fail('mismatch reserved a publication')}}), error=>{
      assert.equal(error.local_code,'approved_head_moved');
      assert.equal(error.destination_gate.state,'on');
      return true;
    });
    assert.equal(writes(),before);
    const matched = await publish(row,regular,{approve:true,approvedHeadSha:preview.prepared_head_sha});
    assert.equal(matched.verified_head_sha,preview.prepared_head_sha);
    assert.equal(matched.approval.kind,'per_pr');
    assert.equal(matched.approval.destination_gate.opt_out,false);
    assert.equal(writes(),before+1);
    fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'standing', grant: ['org:example-owner'] }), { mode: 0o600 });
  }
  for (const destinations of [[], ['someone-else/example-repo'], ['example-owner/example-repo', 'example-owner/other-repo'], [undefined]]) {
    assert.deepEqual(w4DisclosureGate({}, { inputRepo: 'example-owner/example-repo', destinations }), { refusal: 'w4_class_missing' }, JSON.stringify(destinations));
  }
  for (const [label, url] of [['fork', 'https://github.com/someone-else/example-repo.git'], ['mirror', 'https://github.com/example-owner/example-repo-mirror.git'], ['other', 'git@github.com:example-owner/other-repo.git']]) {
    git(work, 'remote', 'add', 'elsewhere', url);
    const row = makeRow('refuse_w4_' + label, regular), before = structuredClone(row);
    const published = await publish(row, regular);
    assert.equal(published.published, true, label + ': an extra checkout remote is not a destination');
    assert.equal(published.disclosure, 'no W4 record');
    assert.deepEqual(row, before, 'a publication leaves the finished result as it was');
    git(work, 'remote', 'remove', 'elsewhere');
  }
  assert.match(publicationReasonHelp('w4_class_missing', 'refuse_w4_x1x1'), /no W4 disclosure record/);
  // R-05 integration: a real publish (through materialize/materializePatch) into a w4_class_missing refusal writes
  // nothing and leaves the result row unchanged. Seed the ledger by publishing once, then have peek report that same
  // adopted operation with a binding/intent naming another repository; the republication must refuse before any write.
  {
    const mutatePeek = (ledger, mutate) => ({ ...ledger, peek: async payload => { const reply = await ledger.peek(payload); if (reply?.op) mutate(reply.op); return reply; } });
    const adoptedRefusal = async (id, mutate, label) => {
      const ledger = testLedger(), row = makeRow(id, regular), kept = structuredClone(row);
      assert.equal((await publish(row, regular, { ledger, timeoutMs: 120000 })).published, true, label + ': seed publish');
      const before = writes();
      await assert.rejects(publish(row, regular, { ledger: mutatePeek(ledger, mutate), timeoutMs: 120000 }),
        error => { refusedShape(error, 'w4_class_missing', id); assert.match(error.message, /no W4 disclosure record/); return true; }, label);
      assert.equal(writes(), before, label + ': zero writes on the refused republication');
      assert.deepEqual(row, kept, label + ': result row unchanged');
    };
    await adoptedRefusal('refuse_w4_binding_1', op => { op.binding.repo_name_at_reserve = 'someone-else/example-repo'; }, 'adopted binding names another repository');
    await adoptedRefusal('refuse_w4_intent_base_1', op => { op.intent_fields[2] = 'someone-else'; }, 'adopted intent base names another repository');
    await adoptedRefusal('refuse_w4_intent_head_1', op => { op.intent_fields[4] = 'someone-else'; op.intent_fields[5] = 'other-repo'; }, 'adopted intent head names another repository');
    // An adopted op whose binding repository cannot be read refuses; it is never dropped from the destinations.
    await adoptedRefusal('refuse_w4_binding_unreadable_1', op => { delete op.binding.repo_name_at_reserve; }, 'adopted binding repository unreadable');
    // A legacy adopted op (before the binding migration, binding null) is gated on its own repository: another
    // repository refuses, and its own repository republishes.
    await adoptedRefusal('refuse_w4_legacy_repo_1', op => { op.binding = null; op.repo = 'someone-else/example-repo'; }, 'legacy adopted op names another repository');
    {
      const id = 'refuse_w4_legacy_same_1', ledger = testLedger(), row = makeRow(id, regular);
      assert.equal((await publish(row, regular, { ledger, timeoutMs: 120000 })).published, true, 'legacy: seed publish');
      const republished = await publish(row, regular, { ledger: mutatePeek(ledger, op => { op.binding = null; }), timeoutMs: 120000 });
      assert.equal(republished.published, true, 'a same-repository republish that adopts its own legacy op is not refused');
      assert.equal(republished.disclosure, 'no W4 record');
    }
    // A stale resolved earlier op naming another repository is not adopted, and (M-140) no second, unlinked branch of the same job is
    // started beside it either: refused before any write, with --new-operation as the fix. That explicit link is gated like any other.
    {
      const id = 'refuse_w4_stale_1', ledger = testLedger();
      const stale = { ...ledger, peek: async payload => payload.op_id === id + '~1'
        ? { ok: true, op: { op_id: id + '~1', generation: 1, intent_sha256: '0'.repeat(64), terminal: 'completed',
            intent_fields: ['example-owner', 'github.com', 'someone-else', 'other-repo', 'someone-else', 'other-repo', 'refs/heads/main', base, id, 1, base],
            binding: { repo_name_at_reserve: 'someone-else/other-repo', effect: { selected: 'branch' } } } }
        : ledger.peek(payload) };
      const before = writes();
      await assert.rejects(publish(makeRow(id, regular), regular, { ledger: stale, timeoutMs: 120000 }),
        error => { refusedShape(error, 'earlier_publication_differs', id); assert.match(error.message, /--new-operation/); return true; }, 'a stale op of the same job');
      await assert.rejects(publish(makeRow(id, regular), regular, { ledger: stale, timeoutMs: 120000, newOperation: true }),
        error => { refusedShape(error, 'w4_class_missing', id); return true; }, 'a new operation linked to an op naming another repository');
      assert.equal(writes(), before, 'zero writes');
    }
    // R-05-P2 (1): the first destination gate runs before anything is written, ahead of the checkout's own prerequisite checks. A
    // disclosure record that appears after the early materialize gate (here, while the patch downloads) is refused there: with that
    // gate gone, the same publish stops later on the two matching push URLs instead.
    {
      const id = 'refuse_w4_first_gate_1', row = makeRow(id, regular), before = writes();
      git(work, 'remote', 'add', 'elsewhere', remote);
      try {
        const download = async () => { row.report.delegated_result.disclosure = { class: 'appeared_mid_publish' }; return regular; };
        await assert.rejects(publish(row, regular, { download }),
          error => { refusedShape(error, 'w4_class_missing', id); assert.match(error.message, /no W4 disclosure record.*nothing pushed/); return true; },
          'a record appearing before the first write is refused by the first destination gate');
      } finally { git(work, 'remote', 'remove', 'elsewhere'); }
      assert.equal(writes(), before, 'first gate: zero writes');
    }
    // R-05-P2 (2): the gate on a linked earlier publication record. An earlier op of this job on another base (an owner_base link)
    // whose binding and intent name another repository refuses before any write; with that gate gone, the link is made and the
    // branch is pushed.
    {
      const id = 'refuse_w4_owner_base_1', ledger = testLedger();
      const otherBase = { ...ledger, peek: async payload => payload.op_id === id + '~1'
        ? { ok: true, op: { op_id: id + '~1', generation: 1, intent_sha256: '0'.repeat(64), terminal: 'completed',
            intent_fields: ['example-owner', 'github.com', 'someone-else', 'other-repo', 'someone-else', 'other-repo', 'refs/heads/release', base, id, 1, base],
            binding: { repo_name_at_reserve: 'someone-else/other-repo', effect: { selected: 'branch' } } } }
        : ledger.peek(payload) };
      const before = writes();
      await assert.rejects(publish(makeRow(id, regular), regular, { ledger: otherBase, timeoutMs: 120000 }),
        error => { refusedShape(error, 'w4_class_missing', id); assert.match(error.message, /nothing pushed/); return true; },
        'an owner_base link to an earlier op naming another repository');
      assert.equal(writes(), before, 'owner_base link: zero writes');
    }
    // The push-phase and pr-phase gates re-judge the disclosure state at each write: a record appearing mid-publish
    // (seen at the recheck) refuses that write. Push phase: nothing written. Pr phase: the branch exists, no draft.
    {
      const row = makeRow('refuse_w4_push_phase_1', regular), kept = structuredClone(row), before = writes();
      let calls = 0;
      await assert.rejects(publish(row, regular, { timeoutMs: 120000, recheck: async () => { if (++calls === 1) row.report.delegated_result.disclosure = 'appeared'; return row; } }),
        error => { refusedShape(error, 'w4_class_missing', row.request_id); assert.match(error.message, /nothing pushed/); return true; });
      assert.equal(writes(), before, 'push-phase gate: zero writes');
      delete row.report.delegated_result.disclosure; assert.deepEqual(row, kept, 'push-phase gate: result row unchanged');
    }
    fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
    {
      const row = makeRow('refuse_w4_pr_phase_1', regular, { publication: 'draft' }), before = writes();
      const draftsBefore = fs.readFileSync(trace, 'utf8').split('\n').filter(l => l.startsWith('["gh","pr","create"')).length;
      let calls = 0;
      await assert.rejects(publish(row, regular, { timeoutMs: 120000, routeQualified: () => true,
        recheck: async () => { if (++calls === 2) row.report.delegated_result.disclosure = 'appeared'; return row; } }),
        error => { assert.equal(error.local_code, 'w4_class_missing'); assert.match(error.message, /the branch was pushed, so it exists, but no draft pull request was opened/); return true; });
      assert.equal(writes(), before + 1, 'pr-phase gate: only the branch push was written');
      assert.equal(fs.readFileSync(trace, 'utf8').split('\n').filter(l => l.startsWith('["gh","pr","create"')).length, draftsBefore, 'pr-phase gate: no draft opened');
    }
    fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'standing', grant: ['org:example-owner'] }), { mode: 0o600 });
  }
  // W3-25: a patch that leaves the base tree unchanged is no_change: no push and no pull request.
  {
    const before = writes();
    await assert.rejects(publish(makeRow('refuse_noop_1', noop), noop), error => error.outcome === 'no_change' && error.refusal === 'no_change' && error.patch_available === true && /changes nothing/.test(error.message));
    assert.equal(writes(), before);
  }
  // W3-26: a symlink or a submodule commit (gitlink) stays a patch, with the missing capability named.
  await thrown(makeRow('refuse_symlink_1', symlink), symlink, 'unsupported_entry:symlink', /cannot publish a symlink entry/);
  await thrown(makeRow('refuse_gitlink_1', gitlink), gitlink, 'unsupported_entry:gitlink', /cannot publish a gitlink entry/);
  // W3-21: a .gitattributes change (any directory) stays a patch, named unsupported_entry:attributes, with nothing written.
  await thrown(makeRow('refuse_attributes_1', attributes, { scope: ['.gitattributes'] }), attributes, 'unsupported_entry:attributes', /cannot publish an attributes entry/);
  await thrown(makeRow('refuse_attributes_2', nestedAttributes, { scope: ['sub'] }), nestedAttributes, 'unsupported_entry:attributes', /cannot publish an attributes entry/);
  // W3-05: a SHA-256 repository and a forge other than GitHub are named shortfalls.
  await thrown(makeRow('refuse_sha256_1', regular, { base_sha: 'a'.repeat(64) }), regular, 'unsupported_object_format', /SHA-256/);
  git(work, 'remote', 'set-url', 'origin', 'https://gitlab.com/example-owner/example-repo.git');
  await thrown(makeRow('refuse_host_1', regular), regular, 'unsupported_host', /GitHub only/);
  // W3-03: a sole push URL to another owner's copy is a fork checkout, refused unsupported_fork (not w4_class_missing:
  // a checkout remote is not a destination), zero writes.
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/someone-else/example-repo.git');
  await thrown(makeRow('refuse_fork_1', regular), regular, 'unsupported_fork', /a fork of example-owner\/example-repo/);
  git(work, 'remote', 'set-url', 'origin', remote);
  // W3-07: a request that needs a draft, on a grant without drafts, is refused before any write.
  await thrown(makeRow('refuse_draft_1', regular, { publication: 'draft' }), regular, 'draft_not_allowed', /needs a draft pull request/, { requireDraft: true });
  // --branch-only on a grant that allows drafts publishes the branch and opens no draft; it cannot be combined with --require-draft.
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  {
    const drafts = () => fs.readFileSync(trace, 'utf8').split('\n').filter(l => l.startsWith('["gh","pr","create"')).length, before = drafts();
    // W3-17: the owner's choice is allowed, but never silent: it is on the ledger record as consent and in the result.
    const consentLedger = testLedger();
    const branchOnly = await publish(makeRow('refuse_branchonly_1', regular, { publication: 'draft' }), regular, { branchOnly: true, routeQualified: () => true, ledger: consentLedger });
    assert.equal(branchOnly.published, true); assert.ok(!branchOnly.pr_url); assert.equal(drafts(), before, '--branch-only opens no draft');
    assert.equal(branchOnly.owner_narrowing, 'owner chose branch-only; the requester asked for a draft', 'W3-17 the result shows the narrowing');
    const consent = (await consentLedger.show(branchOnly.operation)).observations.filter(o => o.kind === 'owner_consent');
    assert.equal(consent.length, 1, 'W3-17 the ledger holds the owner consent for this intent');
    assert.deepEqual({ ...consent[0].data, note: undefined }, { consent: 'branch_only', declared: 'draft', published: 'branch', note: undefined });
    // A branch-only request that the requester declared as branch has no narrowing, so no consent is invented.
    const plainLedger = testLedger();
    const plain = await publish(makeRow('refuse_branchonly_2', regular, { publication: 'branch' }), regular, { branchOnly: true, routeQualified: () => true, ledger: plainLedger });
    assert.equal(plain.owner_narrowing, undefined); assert.equal((await plainLedger.show(plain.operation)).observations.filter(o => o.kind === 'owner_consent').length, 0);
  }
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'standing', grant: ['org:example-owner'] }), { mode: 0o600 });
  {
    const cli = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'dalan.mjs'), 'materialize', 'refuse_cli_flags_1', '--require-draft', '--branch-only'], { encoding: 'utf8', env: { ...process.env, DALAN_URL: 'http://127.0.0.1:9' } });
    assert.notEqual(cli.status, 0); assert.match(cli.stderr + cli.stdout, /\[--require-draft \| --branch-only\]/, 'the two flags are one choice');
  }
  // R-089: the two earlier-publication refusals name their fix in the CLI "Not published:" line, as publish-pr.md promises.
  assert.match(publicationReasonHelp('earlier_publication_unresolved', 'refuse_earlier_1'), /Fix: .*dalan publication resolve.*--new-operation/);
  assert.match(publicationReasonHelp('earlier_publication_differs', 'refuse_earlier_1'), /Fix: .*--new-operation/);
  // W3-09: publish only what the requester declared at admission.
  await returned(makeRow('refuse_intent_1', regular, { publication: null }), regular, 'publication_intent_not_declared');
  assert.match(publicationReasonHelp('publication_intent_not_declared', 'refuse_intent_1'), /dalan submit --publication branch \(or draft\), or with "publication": "branch" \(or "draft"\) in the assignment or the dalan_submit tool/);
  await returned(makeRow('refuse_intent_2', regular, { publication: null }), regular, 'publication_intent_not_declared', { standingOnly: true });
  await returned(makeRow('refuse_intent_3', regular, { publication: 'patch_only' }), regular, 'publication_not_requested');
  await returned(makeRow('refuse_intent_4', regular, { publication: 'branch' }), regular, 'draft_not_requested', { requireDraft: true });
  // A declared draft is a required draft: on a grant without drafts it is refused, not turned into a branch.
  await thrown(makeRow('refuse_intent_5', regular, { publication: 'draft' }), regular, 'draft_not_allowed', /needs a draft pull request/);
  // A declared branch never opens a pull request, even on a grant that allows drafts.
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  {
    const drafts = () => fs.readFileSync(trace, 'utf8').split('\n').filter(l => l.startsWith('["gh","pr","create"')).length, before = drafts();
    const branch = await publish(makeRow('refuse_intent_6', regular, { publication: 'branch' }), regular, { routeQualified: () => true });
    assert.equal(branch.published, true); assert.ok(!branch.pr_url); assert.equal(drafts(), before, 'a declared branch opens no pull request');
  }
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'standing', grant: ['org:example-owner'] }), { mode: 0o600 });
  // v3:571, Amendment 8: publication uses only the dedicated publisher login, in single custody, and only for the repositories it names.
  {
    const dir = publisherCredentialDir(grantFile), attestation = publisherAttestationFile(grantFile), kept = fs.readFileSync(attestation);
    fs.renameSync(attestation, attestation + '.away');
    await returned(makeRow('refuse_publisher_1', regular), regular, 'publisher_credential_missing');
    await returned(makeRow('refuse_publisher_2', regular), regular, 'publisher_credential_missing', { standingOnly: true });
    fs.renameSync(attestation + '.away', attestation);
    fs.chmodSync(dir, 0o755);
    await returned(makeRow('refuse_publisher_3', regular), regular, 'publisher_credential_missing');
    fs.chmodSync(dir, 0o700); fs.chmodSync(path.join(dir, 'hosts.yml'), 0o644);
    await returned(makeRow('refuse_publisher_4', regular), regular, 'publisher_credential_missing');
    fs.chmodSync(path.join(dir, 'hosts.yml'), 0o600);
    // gh login without --insecure-storage keeps the token in the system keyring, outside the folder lent commands cannot read.
    const hosts = fs.readFileSync(path.join(dir, 'hosts.yml'));
    fs.writeFileSync(path.join(dir, 'hosts.yml'), 'github.com:\n    user: fixture\n    git_protocol: https\n', { mode: 0o600 });
    await returned(makeRow('refuse_publisher_6', regular), regular, 'publisher_credential_missing');
    fs.writeFileSync(path.join(dir, 'hosts.yml'), hosts, { mode: 0o600 });
    installFixturePublisher(grantFile, ['example-owner/other-repo']);
    await returned(makeRow('refuse_publisher_5', regular), regular, 'publisher_credential_scope');
    // R-126: a publisher.json written for an older shape is invalid, not missing: the refusal says so and names the field.
    const older = JSON.parse(kept); delete older.custody; delete older.permissions;
    fs.writeFileSync(attestation, JSON.stringify(older), { mode: 0o600 });
    const stale = await publish(makeRow('refuse_publisher_7', regular), regular);
    assert.equal(stale.reason, 'publisher_attestation_invalid'); assert.equal(stale.decision.field, 'custody');
    assert.match(publicationReasonHelp('publisher_attestation_invalid', 'refuse_publisher_7'), /custody, principal, credential_kind[^]*permissions/);
    fs.writeFileSync(attestation, kept, { mode: 0o600 });
    assert.ok(readPublisherCredential(grantFile)?.covers('Example-Owner/Example-Repo'), 'repository names compare case-insensitively');
    assert.match(publicationReasonHelp('publisher_credential_missing', 'refuse_publisher_1'), /publisher-gh folder beside materialize\.json/);
    // TXT: only the --dir placeholder is replaced; the literal GH_CONFIG_DIR in the same hint stays intact.
    {
      const hint = publicationReasonHelp('publisher_credential_missing', 'refuse_publisher_1', '/home/me/my repo');
      assert.match(hint, /GH_CONFIG_DIR=<that folder> gh auth login/); assert.doesNotMatch(hint, /GH_CONFIG_\/home/);
      assert.match(hint, /dalan apply refuse_publisher_1 --dir \/home\/me\/my repo;/, 'the placeholder after --dir names the directory');
      assert.match(publicationReasonHelp('publisher_credential_missing', 'x1x1x1x1'), /--dir DIR;/, 'the default keeps the placeholder');
    }
    assert.match(publicationReasonHelp('publisher_credential_scope', 'refuse_publisher_5'), /adds the repository to the publisher token/);
  }
  // The same work with nothing wrong publishes: the refusals above are the cause, not the fixture. A shared login in the environment
  // (a token, an ssh agent) is never used: every gh and network git call sees the publisher folder only, and git reaches GitHub over HTTPS.
  fs.writeFileSync(trace + '.env', '');
  git(work, 'remote', 'set-url', 'origin', 'git@github.com:example-owner/example-repo.git');
  process.env.GH_TOKEN = 'shared-login-fixture'; process.env.SSH_AUTH_SOCK = path.join(root, 'agent.sock');
  const ok = await publish(makeRow('refuse_none_1', regular, { publication: 'branch' }), regular);
  delete process.env.GH_TOKEN; delete process.env.SSH_AUTH_SOCK;
  assert.equal(ok.published, true); assert.equal(ok.outcome, undefined);
  assert.equal(ok.disclosure, 'no W4 record', 'a same-repository publication with no W4 record says so');
  {
    const same = makeRow('refuse_w4_same', regular), kept = structuredClone(same);
    const sameResult = await publish(same, regular);
    assert.equal(sameResult.disclosure, 'no W4 record', 'a same-repository publication is labelled');
    assert.deepEqual(same, kept, 'a publication never changes the finished result or its checks');
  }
  {
    const calls = fs.readFileSync(trace + '.env', 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const network = calls.filter(([tool, args]) => tool === 'gh' || ['push', 'fetch', 'ls-remote'].includes(args.find(arg => !arg.startsWith('-') && !['core.hooksPath=/dev/null'].includes(arg))));
    assert.ok(network.some(([, args]) => args.includes('push')) && network.some(([tool]) => tool === 'gh'), 'the publish pushed and asked gh');
    for (const [tool, args, ghConfig, gitGlobal, token, agent, ssh] of network) {
      assert.equal(ghConfig, publisherCredentialDir(grantFile), tool + ' ' + args.join(' ') + ': the publisher folder only');
      assert.equal(token, false, 'no token from the environment'); assert.equal(agent, false, 'no ssh agent');
      if (tool === 'git') { assert.equal(gitGlobal, '/dev/null'); assert.equal(ssh, 'false'); assert.ok(args.includes(remote), 'git reaches GitHub by the HTTPS URL: ' + args.join(' ')); }
    }
  }
  // W3-27: the publish enumerated the objects the push discloses from the object graph, not only from the changed-path list.
  {
    const enumerated = fs.readFileSync(trace, 'utf8').split('\n').filter(l => l.startsWith('["git"')).map(l => JSON.parse(l))
      .filter(a => a.includes('rev-list') && a.includes('--objects'));
    assert.ok(enumerated.some(a => a.includes(ok.verified_head_sha) && a[a.indexOf('--not') + 1] === base), 'rev-list --objects HEAD --not BASE ran for the published head');
  }
  // W3-27: an object reachable from the new commit but outside the changed-blob list is scanned like any other; one that cannot be
  // qualified is content_unqualified and nothing is published. (Dalan's own commit never has one, so build one by hand.)
  {
    const disc = path.join(root, 'disclosed'), run = (...a) => { const r = spawnSync('git', ['-C', disc, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    fs.mkdirSync(disc); run('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(disc, 'a.txt'), 'one\n'); run('add', '.'); run('commit', '-qm', 'base');
    const parent = run('rev-parse', 'HEAD'), budget = publicationBudget(20000), env = gitEnv();
    const next = (name, body) => { fs.writeFileSync(path.join(disc, name), body); run('add', '-A'); run('commit', '-qm', name); return run('rev-parse', 'HEAD'); };
    const clean = next('fine.txt', 'plain text\n');
    const blob = run('rev-parse', clean + ':fine.txt');
    assert.deepEqual(verifyDisclosedObjects(disc, { head: clean, parent, expectedBlobs: [blob], budget, env }), { objects: 3, extra_blobs: 0 }, 'commit, tree and the one expected blob');
    assert.equal(verifyDisclosedObjects(disc, { head: clean, parent, expectedBlobs: [], budget, env }).extra_blobs, 1, 'a blob outside the list is found and scanned');
    const leak = next('leak.txt', 'token ' + 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8' + '\n');
    assert.throws(() => verifyDisclosedObjects(disc, { head: leak, parent, expectedBlobs: [], budget, env }), error => error.publicationCode === 'content_unqualified', 'an unlisted secret blob is refused');
    const named = next('ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8', 'x\n');
    assert.throws(() => verifyDisclosedObjects(disc, { head: named, parent, expectedBlobs: [run('rev-parse', named + ':' + 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'), blob, run('rev-parse', named + ':leak.txt')], budget, env }), error => error.publicationCode === 'content_unqualified', 'a secret in a new tree entry name is refused');
    fs.writeFileSync(path.join(disc, 'bin.dat'), Buffer.from([0, 1, 2, 3])); run('add', '-A'); run('commit', '-qm', 'bin');
    assert.throws(() => verifyDisclosedObjects(disc, { head: run('rev-parse', 'HEAD'), parent, expectedBlobs: [], budget, env }), error => error.publicationCode === 'content_unqualified', 'unscannable bytes are content_unqualified');
  }
  // The publisher git environment on a real git: a url.insteadOf to ssh in the global config is not read, one in the checkout's own
  // config cannot reach ssh, and the publisher gh is the one credential helper, whatever helper the checkout names.
  {
    const home = path.join(root, 'publisher-home'), clone = path.join(root, 'publisher-clone'), helperLog = path.join(root, 'helper.log');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, '.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n[credential]\n\thelper = store\n');
    const fakeGh = path.join(root, 'fake-gh');
    executable(fakeGh, `require('node:fs').appendFileSync(${JSON.stringify(helperLog)},JSON.stringify([process.argv.slice(2),process.env.GH_CONFIG_DIR])+'\\n');if(process.argv[4]==='get'&&!require('node:fs').readFileSync(0,'utf8').includes('nothing-here'))console.log('username=x-access-token\\npassword=publisher-fixture');`);
    const credential = readPublisherCredential(grantFile);
    // The test runner sets GIT_CONFIG_GLOBAL=/dev/null; point it at the fixture's global config so git really reads the rewrite.
    const callerEnv = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') };
    const env = publisherGitEnv(credential, { ...callerEnv, GH_TOKEN: 'shared-login-fixture' }, fakeGh);
    const realGit = (args, options = {}) => spawnSync('git', args, { encoding: 'utf8', env, ...options });
    assert.equal(spawnSync('git', ['ls-remote', '--get-url', remote], { encoding: 'utf8', env: callerEnv }).stdout.trim(), 'git@github.com:example-owner/example-repo.git', 'the fixture global config does rewrite');
    assert.equal(realGit(['ls-remote', '--get-url', remote]).stdout.trim(), remote, 'the publisher env ignores the global rewrite');
    assert.equal(spawnSync('git', ['init', '-q', clone]).status, 0);
    assert.equal(spawnSync('git', ['-C', clone, 'config', 'url.git@github.com:.insteadOf', 'https://github.com/']).status, 0);
    assert.equal(spawnSync('git', ['-C', clone, 'config', 'credential.helper', '!f() { echo username=shared; echo password=shared-login; }; f']).status, 0);
    const viaSsh = realGit(['-C', clone, 'ls-remote', remote]);
    assert.notEqual(viaSsh.status, 0); assert.match(viaSsh.stderr, /transport 'ssh' not allowed/, 'a rewrite to ssh is refused, not used');
    const filled = realGit(['-C', clone, 'credential', 'fill'], { input: 'protocol=https\nhost=github.com\npath=example-owner/example-repo.git\n\n' });
    assert.equal(filled.status, 0, filled.stderr); assert.match(filled.stdout, /password=publisher-fixture/);
    const helpers = fs.readFileSync(helperLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(helpers.map(([args, dir]) => [args.slice(0, 2).join(' '), dir]), [['auth git-credential', credential.dir]], 'only the publisher gh is asked, with the publisher folder');
    assert.doesNotMatch(filled.stdout, /shared-login/, 'the checkout\'s own helper was never asked');
    // When the publisher gh has nothing to give, git does not fall back to an askpass program the checkout names.
    const askLog = path.join(root, 'askpass.log'), askpass = path.join(root, 'askpass');
    executable(askpass, `require('node:fs').appendFileSync(${JSON.stringify(askLog)},'asked\\n');console.log('shared-login');`);
    assert.equal(spawnSync('git', ['-C', clone, 'config', 'core.askPass', askpass]).status, 0);
    const unfilled = realGit(['-C', clone, 'credential', 'fill'], { input: 'protocol=https\nhost=nothing-here.example\n\n' });
    assert.notEqual(unfilled.status, 0, 'no publisher credential here means no credential at all');
    assert.equal(fs.existsSync(askLog), false, 'the checkout\'s askpass program was never run');
  }
  // TXT part 2: workers are told an earlier unverified stop is no reason to withhold finish, and only what the code guarantees:
  // the bridge starts a check only when its unit can start (host_busy otherwise), records a check it did not run as not run
  // (host_busy, host_stop_unverified), and holds the claim slot until every stop is verified (chargesWithoutStopProof).
  {
    const workspace = fs.readFileSync(new URL('../src/workspace.mjs', import.meta.url), 'utf8');
    const guidance = /const CHECK_GUIDANCE='((?:[^'\\]|\\.)*)';/.exec(workspace)?.[1] ?? '';
    assert.match(guidance, /a check still running then is recorded as not run\. An earlier check whose stop is not verified \(stop_verified null or false, host_stop_unverified\) is not a reason to withhold finish or run_check: the bridge starts only a check it can safely start, records any check it does not run as not run, and holds the slot until every stop is verified\. Finish with your patch and name the unverified stop in the report\./);
  }
  console.log('publish refusals: ok');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
