#!/usr/bin/env node
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OWNER_SETTING } from '../src/delegated-frozen-requirements.mjs';
import { changedFilesTitle } from '../src/public-text.mjs';
import { applyPatch, materializeDecision, publicationVerificationLine, ghLoginCount, checkReceiptProblem, w4DisclosureGate } from '../src/patch-apply.mjs';
import { readPublicationTarget, judgeTarget, patternMatches } from '../src/publication-target.mjs';
import { publicationBase } from '../src/publication-binding.mjs';
import { publisherCommitIdentity } from '../src/publisher-credential.mjs';
import { encodePublicationRef } from '../src/publication-ref.mjs';
import { assertPatchToApply } from '../src/patch-evidence-binding.mjs';
import { artifactSecretRule, artifactSecretRuleEpoch, registerSecret } from '../src/redaction.mjs';
import { buildResultText } from '../src/acp-bridge.mjs';
import { publisherRemote } from '../src/publisher-credential.mjs';
import { warnLater } from '../src/runs-later.mjs';
import { testLedger } from './lib/test-ledger.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';

// BEGIN isolated pre-open permission check
{
  const source = fs.readFileSync(new URL('../src/patch-apply.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('    let pr_url=null;'), end = source.indexOf('    // The existing scoped branch', start);
  assert.ok(start >= 0 && end > start);
  const AsyncFunction = (async () => {}).constructor;
  const body = new AsyncFunction('recheck', 'ghCmd', 'branch', 'repo', 'ghRepo', 'targetBase', 'title', 'summary', 'draft',
    source.slice(start, end) + 'return pr_url;');
  let opens = 0;
  await assert.rejects(body(async () => { throw new Error('approval withdrawn in fixture'); },
    () => { opens++; return 'https://github.com/example/repo/pull/1'; },
    'review-branch', 'example/repo', 'example/repo', 'main', 'Fixture', 'Fixture', true),
  /branch review-branch exists; draft pull request not confirmed. approval withdrawn/);
  assert.equal(opens, 0);
}
// END isolated pre-open permission check

const scratch = path.join(os.homedir(), '.tmp', 'dalan-integrator');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
const fixture = fs.mkdtempSync(path.join(scratch, 'patch-apply-default-'));
const repo = path.join(fixture, 'repo');
const globalConfig = path.join(fixture, 'global.gitconfig');
fs.mkdirSync(repo);
const git = (...args) => {
  const result = spawnSync('git', ['-C', repo, '-c', 'user.name=patch apply test', '-c', 'user.email=patch-apply@example.invalid', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

git('init', '--quiet', '-b', 'main');
fs.writeFileSync(path.join(repo, 'note.txt'), 'before\n');
git('add', 'note.txt');
git('commit', '-m', 'base', '--quiet');
const baseSha = git('rev-parse', 'HEAD');
fs.writeFileSync(path.join(repo, 'note.txt'), 'after \n');
const diff = spawnSync('git', ['-C', repo, 'diff', '--binary'], { encoding: 'utf8' });
assert.equal(diff.status, 0, diff.stderr);
const patch = Buffer.from(diff.stdout + '\n');
fs.writeFileSync(path.join(fixture, 'patch.diff'), patch);
fs.writeFileSync(path.join(repo, 'note.txt'), 'before\n');
const configured = spawnSync('git', ['config', '--file', globalConfig, 'apply.whitespace', 'error'], { encoding: 'utf8' });
assert.equal(configured.status, 0, configured.stderr);
const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
try {
  const visibleConfig = spawnSync('git', ['-C', repo, 'config', '--get', 'apply.whitespace'], { encoding: 'utf8' });
  assert.equal(visibleConfig.status, 0, visibleConfig.stderr);
  assert.equal(visibleConfig.stdout.trim(), 'error');
  const directApply = spawnSync('git', ['-C', repo, 'apply', '-'], { input: patch, encoding: 'utf8' });
  assert.notEqual(directApply.status, 0, 'Git itself must reject this patch with the configured policy');
  assert.match(directApply.stderr, /whitespace/i);
  assert.throws(() => applyPatch({ dir: repo, patch, sha256: digest(patch), baseSha }), /whitespace/i,
    'existing callers must inherit Git apply.whitespace=error from their configured global file');
  assert.equal(fs.readFileSync(path.join(repo, 'note.txt'), 'utf8'), 'before\n', 'a rejected patch leaves the checkout unchanged');
  console.log('patch-apply-default-test: existing callers retain inherited Git whitespace policy');
} finally {
  if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
  if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
}

// BEGIN inert materialize/rollback checks (no Git, download or worktree)
test('materialize rejects invalid or oversized sealed lengths before fixture I/O', async () => {
  const source = fs.readFileSync(new URL('../src/patch-apply.mjs', import.meta.url), 'utf8');
  const from = source.indexOf('export async function materialize('), end = source.indexOf('  const temp=fs.realpathSync', from);
  assert.ok(from >= 0 && end > from);
  const preflight = new Function('readMaterializeGrant', 'materializeDecision', 'publicationBudget',
    'MAX_MATERIALIZE_PATCH_BYTES', 'draftRouteQualified', 'publicationBar','publicationBase','OWNER_SETTING',
    source.slice(from, end).replaceAll(/^export /gm, '') + 'return budget; } return materialize;')(
    () => null, () => ({push: false}), () => 'before fixture I/O', 64 * 1024 * 1024, () => true, () => null,publicationBase,OWNER_SETTING,
  );
  const row = size => ({request_id: 'fixture', status: 'finished',
    report: {workspace_evidence: {patch_artifact: {artifact_id: 'fixture', size, sha256: 'a'.repeat(64)}}},
    assignment: {inputs: [{github_repo: 'fixture/repo', base_sha: 'b'.repeat(40)}]},
  });
  for (const size of [-1, 0, 1.5, '12', Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(preflight({id: 'fixture', got: row(size)}), /sealed patch/);
  await assert.rejects(preflight({id: 'fixture', got: row(64 * 1024 * 1024 + 1)}), /byte limit/);
  assert.equal(await preflight({id: 'fixture', got: row(64 * 1024 * 1024)}), 'before fixture I/O');
});
test('snapshot and rollback preserve filesystem uncertainty', () => {
  const source = fs.readFileSync(new URL('../src/patch-apply.mjs', import.meta.url), 'utf8');
  const from = source.indexOf('function statIfPresent(');
  const start = from >= 0 ? from : source.indexOf('// What the patch can touch');
  const end = source.indexOf('// The patch must apply onto the job', start);
  assert.ok(start >= 0 && end > start);
  const helpers = fake => new Function('fs', 'path', source.slice(start, end) + '\nreturn {snapshot,restore};')(fake, path);
  const denied = Object.assign(new Error('fixture read denied'), {code: 'EACCES'});
  assert.throws(() => helpers({lstatSync: () => { throw denied; }}).snapshot('/fixture', ['item.txt']), {code: 'EACCES'});
  const operations = [];
  const fake = {
    lstatSync: () => ({isDirectory: () => true}),
    rmSync: () => operations.push('recursive remove'),
    rmdirSync: () => {
      operations.push('remove empty directory only');
      throw Object.assign(new Error('synthetic directory was not empty'), {code: 'ENOTEMPTY'});
    },
  };
  assert.deepEqual(helpers(fake).restore({entries: [{target: '/fixture/item.txt', absent: true}], newDirs: []}), ['item.txt']);
  assert.deepEqual(operations, ['remove empty directory only']);
});
// END inert materialize/rollback checks

// Run the exact production materialize coordinator without giving it a checkout, provider,
// credential reader, or a transport. The two modeled writer calls occur only after its rechecks.
function materializeFenceProbe(changes = [], initial = {}, gates = null) {
  const source = fs.readFileSync(new URL('../src/patch-apply.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('export async function materialize(');
  const end = source.indexOf('// Only a matching GitHub push URL', start);
  assert.ok(start >= 0 && end > start);
  const bytes = Buffer.from('synthetic sealed fixture patch');
  const base = 'a'.repeat(40);
  const rawRow = {
    request_id: 'materialize_fixture', status: 'finished', publication_authority: { eligible: true },
    assignment: {
      execution_scope: 'implementation', scope_paths: ['item.txt'],
      inputs: [{ github_repo: 'fixture/repo', base_sha: base }],
    },
    report: {
      receipt_id: 'report_fixture', outcome: 'completed', late: false, result_authority: true,
      delegated_result: { requirements: { publication: 'branch', pr_base: 'main' }, verification: { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] } },
      workspace_evidence: {
        base_sha: base, diff_sha256: createHash('sha256').update(bytes).digest('hex'),
        patch_artifact: { artifact_id: 'artifact_fixture', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
      },
    },
  };
  const row = bindCheckReceipts(rawRow);
  const events = [], commitDates = [];
  let credentialReads=0;
  const selected = { ...row, ...initial };
  const materialize = new Function(
    'readMaterializeGrant', 'materializeDecision', 'publicationBudget', 'MAX_MATERIALIZE_PATCH_BYTES',
    'fs', 'os', 'path', 'createHash', 'listPatchFiles', 'writableScope', 'patchEditedFiles', 'materializePatch', 'publicationError',
    'publicationVerificationLine', 'recordPublication', 'PUBLICATION_LOG', 'draftRouteQualified', 'publicationBar', 'addsLocalIdentity', 'publicTitle', 'REFUSED_BEFORE_WRITE', 'readPublisherCredential', 'publisherAttestationProblem',
    'LEGACY_BASE_ADVANCE', 'sameRevision', 'publicationRouteReceipt', 'validPrBase', 'publicationBase', 'checkReceiptProblem', 'w4DisclosureGate', 'gitEnv', 'publisherProcessEnv', 'OWNER_SETTING', 'changedFilesTitle',
    source.slice(start, end).replaceAll(/^export /gm, '') + '\nreturn materialize;',
  )(
    () => gates ? (gates.policy ? { ...gates.policy, revision: { id: 'fixture-1', digest: 'fixture' } } : gates.policy) : ({}),
    gates ? materializeDecision : (_grant, _repo, _id, authority) => ({ push: authority?.eligible === true, branch: 'dalan/materialize_fixture' }),
    () => ({ read: fn => fn() }), 64 * 1024 * 1024,
    {
      mkdtempSync: () => { events.push('scratch'); return '/fixture'; },
      realpathSync: path => path, rmSync: () => {},
    },
    { tmpdir: () => '/fixture-root' }, path, createHash,
    () => ['item.txt'], assignment => file => assignment.scope_paths.includes(file), () => new Set(),
    async ({ recheck, commitDate }) => {
      commitDates.push(commitDate);
      await recheck('push');
      events.push('existing-writer:branch');
      await recheck('pr');
      events.push('existing-writer:draft');
      return { pr_url: 'fixture-result-no-provider' };
    },
    (publicationCode, message) => Object.assign(new Error(message), { publicationCode }),
    publicationVerificationLine, () => {}, 'materialize-audit.jsonl', () => true, () => null, () => false, title => title, 'refused_before_write',
    () => { credentialReads++; return gates?.missingCredential ? null : { dir: '/fixture-publisher', covers: () => true }; },
    () => null,
    'refuse', (a, b) => a?.digest === b?.digest, () => ({ state: 'qualified', receipt_id: null }), () => true, publicationBase, checkReceiptProblem, (_got,{destinations})=>destinations.every(repo=>typeof repo==='string')?
      {label:'exact inert fixture class'}:{refusal:'w4_class_missing'}, ()=>({}), ()=>({}),
    OWNER_SETTING, changedFilesTitle,
  );
  let checks = 0;
  const run = ({dryRun, approve, standingOnly} = {}) => materialize({
    id: selected.request_id, got: selected, grantFile: 'fixture-only', dryRun, approve, standingOnly, ledger: testLedger(),
    download: () => { events.push('download'); return bytes; },
    recheck: () => {
      const current = structuredClone(selected);
      changes[checks++]?.(current);
      return current;
    },
  });
  return { run, events, row, commitDates, credentialReads:()=>credentialReads };
}

test('only an approved publication accesses dedicated publisher custody',async()=>{
  const authority={relationship_id:'relationship-fixture',publish_grant:['repo:fixture/repo']};
  const policy={policy_revision:'fixture-1', audience: 'public',mode:'per_pr',draft:true,grant:['repo:fixture/repo']};
  for(const options of [{dryRun:true},{},{standingOnly:true}]){
    const probe=materializeFenceProbe([],{publication_authority:authority},{policy});
    const result=await probe.run(options);
    assert.equal(result.published,false);
    assert.equal(probe.credentialReads(),0);
  }
  const missing=materializeFenceProbe([],{publication_authority:authority},{policy,missingCredential:true});
  assert.equal((await missing.run({approve:true})).reason,'publisher_credential_missing');
  assert.equal(missing.credentialReads(),1);
  assert.equal(missing.events.some(e=>e.startsWith('existing-writer')),false);
});

test('a publication preview never writes, and a per-job approval cannot replace either grant', async () => {
  const covering = { relationship_id: 'relationship-fixture', publish_grant: ['repo:fixture/repo'] };
  const perJob = { policy_revision: 'fixture-1', audience: 'public', mode: 'per_pr', draft: true, grant: ['repo:fixture/repo'] };
  for (const policy of [perJob, { ...perJob, policy_revision: 'fixture-1', mode: 'standing' }]) {
    const probe = materializeFenceProbe([], { publication_authority: covering }, { policy });
    const preview = await probe.run({ dryRun: true });
    assert.equal(preview.reason, policy.mode === 'standing' ? 'standing_grant' : 'per_pr_approval_required');
    assert.deepEqual(preview.files, ['item.txt']);
    assert.equal(preview.published, false);
    assert.deepEqual(probe.events, ['scratch', 'download']);
  }

  for (const [policy, authority, reason] of [
    [null, covering, 'no_standing_grant'],
    [{ ...perJob, grant: ['repo:fixture/other'] }, covering, 'no_standing_grant'],
    [perJob, null, 'no_work_grant'],
    [perJob, { ...covering, publish_grant: ['repo:fixture/other'] }, 'no_work_grant'],
    [perJob, { ...covering, ended: true }, 'relationship_ended'],
  ]) {
    const probe = materializeFenceProbe([], { publication_authority: authority }, { policy });
    const result = await probe.run({ approve: true });
    assert.equal(result.reason, reason);
    assert.equal(result.decision.needs_approval, false);
    assert.equal(result.published, false);
    assert.deepEqual(probe.events, ['scratch', 'download']);
  }

  const waiting = materializeFenceProbe([], { publication_authority: covering }, { policy: perJob });
  assert.equal((await waiting.run()).reason, 'per_pr_approval_required');
  assert.deepEqual(waiting.events, ['scratch', 'download']);
  const approved = materializeFenceProbe([], { publication_authority: covering }, { policy: perJob });
  assert.equal((await approved.run({ approve: true })).published, true);
  assert.deepEqual(approved.events, ['scratch', 'download', 'existing-writer:branch', 'existing-writer:draft']);
});

test('publication needs the job\'s own passed owner check receipt, and refuses before any write without it (W3-12)', async () => {
  const covering = { relationship_id: 'relationship-fixture', publish_grant: ['repo:fixture/repo'] };
  const policy = { policy_revision: 'fixture-1', audience: 'public', mode: 'standing', grant: ['repo:fixture/repo'] };
  for (const [verification, reason] of [[undefined, 'check_receipt_absent'], [{ state: 'not_run', reason: 'owner_plan_not_recorded' }, 'check_receipt_absent'],
    [{ state: 'failed', checks: [{ check_id: 'unit', state: 'failed' }] }, 'check_failed']]) {
    const probe = materializeFenceProbe([], { publication_authority: covering }, { policy });
    const row = probe.row;
    const report = { ...row.report, delegated_result: verification === undefined ? undefined : { verification } };
    const gated = materializeFenceProbe([], { publication_authority: covering, report }, { policy });
    for (const options of [{}, { approve: true }, { standingOnly: true }]) {
      const result = await gated.run(options);
      assert.equal(result.reason, reason); assert.equal(result.published, false); assert.equal(result.decision.push, false);
    }
    assert.equal(gated.events.filter(event => event.startsWith('existing-writer')).length, 0, reason + ': no branch and no draft');
  }
  // A receipt that changes between the decision and the push stops the push.
  const flipped = materializeFenceProbe([current => { current.report.delegated_result.verification.state = 'failed'; }], { publication_authority: covering }, { policy });
  await assert.rejects(flipped.run(), /result changed before publication; nothing pushed/);
  assert.equal(flipped.events.filter(event => event.startsWith('existing-writer')).length, 0);
});

test('recording a decision and applying locally do not go through publication', async () => {
  const source = fs.readFileSync(new URL('../bin/dot-worker.mjs', import.meta.url), 'utf8');
  const decide = source.indexOf("    case 'decide':");
  const publish = source.indexOf("    case 'materialize':", decide);
  const apply = source.indexOf("    case 'apply':", publish);
  const end = source.indexOf("    case 'integrate':", apply);
  assert.ok(decide >= 0 && publish > decide && apply > publish && end > apply);
  const AsyncFunction = (async () => {}).constructor;
  const cli = new AsyncFunction('command', 'args', 'fakes', `const {
    fs, os, path, process, request, receipt, positionalRequestId, decideWords, option,
    parsedArgs, refuseParsedUnknown, refuseUnknownOptions, indexArtifacts, download, applyPatch, resolveUploadedApplyPatch,
    patchMatchesWorktree, worktreeRoot, listPatchFiles, warnLater, materialize, readMaterializeGrant, assertPatchToApply,
  } = fakes;
  const json = true;
  let result, plainOutput = false;
  switch (command) {
    ${source.slice(decide, publish)}
    ${source.slice(apply, end)}
  }
  return result;`);

  const {row} = materializeFenceProbe();
  const got = {...row, publication_authority: null};
  const id = got.request_id, dir = '/fixture/checkout', events = [];
  const unexpected = () => assert.fail('unexpected fixture operation');
  const fakes = {
    fs: { mkdtempSync: () => '/fixture/scratch', readFileSync: () => Buffer.from('synthetic sealed fixture patch'), rmSync: () => {} },
    os: { tmpdir: () => '/fixture' }, path,
    process: { cwd: () => dir, stdout: { isTTY: false } },
    receipt: () => ({}), positionalRequestId: value => value === id, decideWords: 'accepted',
    option: flag => { assert.equal(flag, '--dir'); return dir; },
    assertPatchToApply,
    parsedArgs: { unknown: [], positionals: [id, 'accepted'], tokens: [id, 'accepted'], has: () => false },
    refuseParsedUnknown: verb => { assert.equal(verb, 'decide'); },
    refuseUnknownOptions: verb => { assert.equal(verb, 'apply'); return id; },
    indexArtifacts: () => {}, download: () => { events.push('download-sealed'); },
    resolveUploadedApplyPatch: unexpected, patchMatchesWorktree: unexpected, worktreeRoot: unexpected,
    listPatchFiles: unexpected, warnLater: () => '', materialize: unexpected, readMaterializeGrant: unexpected,
    applyPatch: ({dir: checkout, checkOnly}) => {
      assert.equal(checkout, dir);
      events.push(checkOnly ? 'check-local' : 'write-local');
      return ['item.txt'];
    },
    request: async (route, method, body) => {
      if (route === '/get?id=' + id && method === 'GET') { events.push('get'); return got; }
      assert.equal(route, '/decide');
      assert.equal(method, 'POST');
      if (body?.phase === 'reserve') {
        assert.deepEqual(body, { id, decision: 'applied', phase: 'reserve', via: 'apply' });
        events.push('reserve');
        return { state: 'applying', attempt: 'fixture-attempt' };
      }
      if (body?.phase === 'confirm') {
        assert.deepEqual(body, { id, decision: 'applied', phase: 'confirm', via: 'apply', attempt: 'fixture-attempt' });
        events.push('confirm-applied');
        return { decision: 'applied' };
      }
      assert.deepEqual(body, { id, decision: 'accepted' });
      events.push('record-review');
      return { decision: 'accepted' };
    },
  };
  assert.deepEqual(await cli('decide', [id, 'accepted'], fakes), { decision: 'accepted' });
  assert.deepEqual(events.splice(0), ['record-review']);
  assert.deepEqual(await cli('apply', [id, '--dir', dir], fakes),
    { request_id: id, applied: true, dir, files: ['item.txt'], already_present: false, decision: 'applied' });
  assert.deepEqual(events, ['get', 'download-sealed', 'check-local', 'reserve', 'write-local', 'confirm-applied']);
});

test('materialize checks the exact sealed input at the existing branch cut, not just equal patch bytes', async () => {
  for (const drift of [
    row => { row.assignment.inputs[0].github_repo = 'fixture/different'; },
    row => { row.assignment.inputs[0].base_sha = 'c'.repeat(40); },
    row => { row.report.workspace_evidence.base_sha = 'c'.repeat(40); },
    row => { row.report.workspace_evidence.patch_artifact.artifact_id = 'same_bytes_other_artifact'; },
    row => { row.report.workspace_evidence.patch_artifact.size++; },
    row => { row.report.workspace_evidence.diff_sha256 = 'd'.repeat(64); },
    row => { row.report.receipt_id = 'another_result'; },
    row => { row.report.result_authority = false; },
    row => { row.cancellation_requested = true; },
    row => { row.authority_revoked = true; },
    row => { row.assignment.scope_paths = ['different.txt']; },
  ]) {
    const fixture = materializeFenceProbe([drift]);
    await assert.rejects(fixture.run(), { publicationCode: 'selection' });
    assert.deepEqual(fixture.events, ['scratch', 'download']);
  }
  const exact = materializeFenceProbe();
  assert.equal((await exact.run()).published, true);
  assert.deepEqual(exact.events, ['scratch', 'download', 'existing-writer:branch', 'existing-writer:draft']);
});

test('materialize checks scope again before a draft and keeps an already reached branch separate', async () => {
  const fixture = materializeFenceProbe([() => {}, row => { row.assignment.scope_paths = ['different.txt']; }]);
  await assert.rejects(fixture.run(), error => error.publicationCode === 'selection'
    && /branch was pushed.*no draft pull request was opened/u.test(error.message));
  assert.deepEqual(fixture.events, ['scratch', 'download', 'existing-writer:branch']);

  const revoked = materializeFenceProbe([() => {}, row => { row.publication_authority.eligible = false; }]);
  await assert.rejects(revoked.run(), { publicationCode: 'authority' });
  assert.deepEqual(revoked.events, ['scratch', 'download', 'existing-writer:branch']);
});

test('materialize refuses inconsistent original base pins before reading patch bytes', async () => {
  const row = materializeFenceProbe().row;
  row.report.workspace_evidence.base_sha = 'f'.repeat(40);
  const probe = materializeFenceProbe([], row);
  await assert.rejects(probe.run(), /one consistent pinned base/u);
  assert.deepEqual(probe.events, []);
});


const receiptTime = '2025-10-11T07:08:09.987Z';

test('materialize selects commit dates from the existing sealed report, not ambient operator clocks', async () => {
  const row = materializeFenceProbe().row;
  row.report.created_at = receiptTime;
  const selected = materializeFenceProbe([], row);
  assert.equal((await selected.run()).published, true);
  assert.deepEqual(selected.commitDates, [Math.floor(Date.parse(receiptTime) / 1000) + ' +0000']);

  const legacy = materializeFenceProbe();
  assert.equal((await legacy.run()).published, true);
  assert.deepEqual(legacy.commitDates, [null]);
});

test('materialize refuses a malformed recorded report time before download and legacy writer setup', async () => {
  for (const value of ['2025-02-30T00:00:00.000Z', '2025-10-11T07:08:09+00:00', 1760166489987]) {
    const row = materializeFenceProbe().row;
    row.report.created_at = value;
    const malformed = materializeFenceProbe([], row);
    await assert.rejects(malformed.run(), { publicationCode: 'selection' });
    assert.deepEqual(malformed.events, []);
  }
  const row = materializeFenceProbe().row;
  row.report.created_at = receiptTime;
  delete row.report.receipt_id;
  await assert.rejects(materializeFenceProbe([], row).run(), { publicationCode: 'selection' });
});

test('materialize will not carry a sealed time or captured draft text across a changed report selection', async () => {
  const row = materializeFenceProbe().row;
  row.report.created_at = receiptTime;
  row.assignment.title = 'Selected title';
  row.report.summary = 'Selected draft evidence';
  for (const change of [
    row => { row.report.created_at = '2025-10-11T07:08:10.000Z'; },
    row => { row.assignment.title = 'Different title'; },
    row => { row.report.summary = 'Different draft evidence'; },
  ]) {
    const stale = materializeFenceProbe([() => {}, change], row);
    await assert.rejects(stale.run(), { publicationCode: 'selection' });
    assert.deepEqual(stale.events, ['scratch', 'download', 'existing-writer:branch']);
  }
});

// The actual materializer runs against an injected command transcript. Every result is fictional;
// no command, remote, configuration file, credential reader, or endpoint is opened by this probe.
function preparedCommitProbe({ changedParent = false, changedTree = false, wrongChangedPath = false,
  priorTip = null, finalTip, listedDraft = true, loseDraftReply = false, rawChanges, actualChanges, objectBodies = new Map(), blobFailure, files = ['item.txt'], title = 'Fixture patch', description = 'Fixture',
  introduction = 'Fixture', selectionCut = () => {}, alterCommit = text => text, draftObservation = text => text, incorrectCommitOid = false } = {}) {
  const source = fs.readFileSync(new URL('../src/patch-apply.mjs', import.meta.url), 'utf8');
  const marker = source.indexOf('function githubPushRepo(');
  const end = source.indexOf('// git apply from a subdirectory', marker);
  assert.ok(marker >= 0 && end > marker);
  const base = 'a'.repeat(40), baseTree = 'b'.repeat(40), tree = 'c'.repeat(40);
  // W3 F2: the commit is the publisher login's (the attestation principal below), dated by the recorded result time.
  const author = 'fixture <fixture@users.noreply.github.com> 1700000000 +0000';
  const committer = author;
  const rawCommit = Buffer.from(alterCommit(
    [`tree ${tree}`,`parent ${base}`,`author ${author}`,`committer ${committer}`, '', title, '', introduction, ''].join('\n'),
  ));
  const head = incorrectCommitOid ? 'd'.repeat(40) :
    createHash('sha1').update('commit ' + rawCommit.length + '\0').update(rawCommit).digest('hex');
  const body = Buffer.from('sealed fixture patch');
  const commands = [];
  // The branch is named for the commit it holds: fixture owner and repository, base `main`, parent `base`, first publication.
  const legacyRef = 'refs/heads/dalan/fixture-request';
  const ref = encodePublicationRef(['fixture', 'github.com', 'fixture', 'repo', 'fixture', 'repo', 'refs/heads/main', base, 'fixture-request', 1, head]).ref;
  const seal = createHash('sha256').update(body).digest('hex');
  const row = stdout => ({ status: 0, pid: 4242, stdout, stderr: '' });
  let postCheck = false, remoteHead = priorTip === 'exact' ? head : priorTip;
  let remoteReads = 0, disclosed = [];
  const forgeCommands = [];
  const targetReads = [];
  const gitReply = (args, input, env, encoding) => {
    if (args.includes('--show-object-format')) return row('sha1');
    commands.push(args);
    if (args.includes('init')) return row('');
    if (args.includes('--git-path')) return row('/fixture/repo/.git/' + args.at(-1));
    // W3-27: the objects the push would newly disclose: the commit, the new tree and the changed blob.
    if (args.includes('rev-list') && args.includes('--objects')) return row([head, tree, ...disclosed.map(id => id + ' item.txt')].join('\n') + '\n');
    if (args.includes('cat-file') && args.includes('--batch-check') && input?.toString().split('\n').includes(head)) {
      return row(Buffer.from(head + ' commit ' + rawCommit.length + '\n' + tree + ' tree 40\n' + disclosed.map(id => id + ' blob 1\n').join('')));
    }
    if (args.includes('ls-tree')) return row(Buffer.from('item.txt\0'));
    if (args.includes('rev-parse') && args.includes('--show-toplevel')) return row('/fixture/repo');
    if(args.includes('--get-regexp')&&args.includes('--no-includes'))
      return row('remote.origin.url\nhttps://github.com/fixture/repo\0');
    if (args[0] === 'cat-file' && args[1] === 'commit') {
      assert.deepEqual(args, ['cat-file', 'commit', head]);
      assert.equal(encoding, 'buffer');
      assert.equal(env?.GIT_ALLOW_PROTOCOL, '');
      assert.equal(env?.GIT_NO_REPLACE_OBJECTS, '1');
      assert.equal(env?.GIT_NO_LAZY_FETCH, '1');
      return row(rawCommit);
    }
    if (args.includes('check-ref-format') || args.includes('worktree') || args.includes('read-tree')
        || args.includes('apply') || args.includes('commit') || args.includes('add')) return row('');
    if (args.includes('var')) return row(args.includes('GIT_AUTHOR_IDENT') ? author : committer);
    if (args.includes('write-tree')) return row(tree);
    if (args.includes('rev-parse') && args.some(arg => arg === base + '^{tree}')) return row(baseTree);
    if (args.includes('diff-tree')) {
      const changedPath = wrongChangedPath ? 'unapproved.txt' : 'item.txt';
      if (args.includes('--raw')) {
        const raw = actualChanges ? actualChanges(args, input) : Buffer.from(rawChanges ?? materializeRawChange({ name: changedPath }));
        // The new-side objects the fictional push discloses (W3-27): every non-deleted entry's object.
        disclosed = [...String(raw).matchAll(/:[0-7]{6} [0-7]{6} [0-9a-f]{40} ([0-9a-f]{40}) [AMD]/gu)].map(match => match[1]).filter(id => id !== '0'.repeat(40));
        return row(raw);
      }
      return row(Buffer.from(changedPath + '\0'));
    }
    if (args.includes('cat-file') && args.some(arg => arg === '--batch' || arg === '--batch-check')) {
      assert.equal(encoding, 'buffer');
      assert.equal(env?.GIT_ALLOW_PROTOCOL, '');
      assert.equal(env?.GIT_NO_REPLACE_OBJECTS, '1');
      assert.equal(env?.GIT_NO_LAZY_FETCH, '1');
      const selected = input.toString().trim().split('\n');
      if (actualChanges) return row(actualChanges(args, input));
      const frames = selected.flatMap(oid => {
        const body = objectBodies.get(oid) ?? (oid === preparedTestBlobOid(priorTestBlob) ? priorTestBlob : currentTestBlob);
        if (blobFailure === 'missing') return [Buffer.from(oid + ' missing\n')];
        const mode = blobFailure === 'wrong-type' ? 'commit' : 'blob';
        const size = blobFailure === 'oversize' ? 16 * 1024 * 1024 + 1 : body.length;
        const meta = Buffer.from(oid + ' ' + mode + ' ' + size + '\n');
        if (args.includes('--batch-check')) return [meta];
        if (blobFailure === 'truncated') return [meta, body.subarray(0, -1), Buffer.from('\n')];
        if (blobFailure === 'wrong-bytes') return [meta, Buffer.alloc(body.length, 'q'), Buffer.from('\n')];
        return [meta, body, Buffer.from('\n')];
      });
      return row(Buffer.concat(frames));
    }
    if (args.includes('fetch')) return row('');
    // The named base `main` (M-048): the pinned base is present, and the target branch is still at it, so nothing has moved.
    if (args[0] === 'cat-file' && args[1] === '-e') return row('');
    if (args.includes('rev-parse') && args.includes('--verify')) return row(base);
    if (args.includes('merge-base') || args.includes('update-ref')) return row('');
    if (args.includes('show')) {
      if (args.includes('--format=%P %T')) return row(base + ' ' + tree);
      return row([head, changedParent ? 'e'.repeat(40) : base, changedTree ? 'f'.repeat(40) : tree].join(' '));
    }
    if (args.includes('rev-parse') && args.includes('HEAD')) return row(postCheck ? 'e'.repeat(40) : head);
    // The target branch is not on this fictional remote, so nothing can have moved; the published branch's reads are counted below.
    if (args.includes('ls-remote') && args.at(-1) === 'refs/heads/main') return row('');
    if (args.includes('ls-remote')) {
      const observed = ++remoteReads === 2 && finalTip !== undefined ? finalTip : remoteHead;
      return row(observed ? observed + ' ' + ref : '');
    }
    if (args.includes('push')) {
      const selected = args.at(-1).split(':', 1)[0];
      remoteHead = selected === 'HEAD' ? (postCheck ? 'e'.repeat(40) : head) : selected;
      return row('');
    }
    throw new Error('unexpected synthetic Git command: ' + args.join(' '));
  };
  const producer = new Function(
    'path', 'materializeRepo', 'spawnSync', 'process', 'publisherGhEnv', 'publisherGitEnv', 'publisherRemote', 'gitEnv', 'fs', 'publicationError',
    'applyPatch', 'createHash', 'decodePatchPathOutput', 'artifactSecretRule', 'artifactSecretRuleEpoch',
    'redactSinkText', 'shellWord', 'prerequisiteError', 'BASE_ADVANCE', 'movedBaseLine', 'randomBytes', 'encodePublicationRef', 'ghLoginCount', 'refusedBeforeWrite',
    'readPublicationTarget', 'judgeTarget', 'grantError', 'publisherCommitIdentity', 'w4DisclosureGate', 'publisherExecutable', 'publisherProcessEnv',
    source.slice(marker, end).replaceAll('export function', 'function') + '\nreturn materializePatch;',
  )(
    path, /^[a-z]+\/[a-z]+$/u,
    (program, args) => {
      if (program === 'fixture-git') return gitReply(args);
      if (args[0] === 'auth') return row('Logged in to github.com account fixture');
      // The publication target reads (publisher login, visibility, branch rules, who opened the pull request) are not draft commands.
      if (args[0] === 'api') {
        const jq = args[args.indexOf('--jq') + 1];
        if (args[1] === 'user') return row('fixture');
        if (/\/(rules\/branches|branches)\//.test(args[1])) targetReads.push(args[1]);
        if (args[1] === 'graphql') return row('');
        if (jq.startsWith('.visibility')) return row('public 1001 2002');
        if (jq === 'length') return row('0');
        if (jq.startsWith('if .protected')) return row('false');
        if (jq === '.user.login') return row('fixture');
      }
      forgeCommands.push(args);
      if (args.includes('view')) return row('main');
      if (args.includes('create')) {
        if (loseDraftReply) return { status: 1, pid: 4242, stdout: '', stderr: '' };
        return row('https://github.com/fixture/repo/pull/1');
      }
      if (args.includes('list')) return row(listedDraft ? 'https://github.com/fixture/repo/pull/1' : '');
      if (args.includes('api')) return row(draftObservation('fixture/repo ' + remoteHead + ' ' + ref.slice('refs/heads/'.length) + ' fixture/repo main open true'));
      throw new Error('unexpected synthetic forge command');
    },
    { env: { DALAN_GIT: 'fixture-git', DALAN_GH: 'fixture-gh' } }, () => ({}), () => ({}), publisherRemote, () => ({}),
    { writeFileSync: () => {}, mkdirSync: () => {}, existsSync: () => false, copyFileSync: () => {} }, (publicationCode, message) => Object.assign(new Error(message), { publicationCode }),
    () => { commands.push(['old-working-tree-apply']); }, createHash, bytes => bytes.toString('utf8'), artifactSecretRule, artifactSecretRuleEpoch,
    text => text, text => text, (code, message) => Object.assign(new Error(code + ': ' + message), { local_code: code }),
    ['allow_same_ref', 'refuse'], () => '', () => Buffer.alloc(6), encodePublicationRef, ghLoginCount,
    (error, refusal) => Object.assign(error, { outcome: 'refused_before_write', refusal, patch_available: true }),
    readPublicationTarget, judgeTarget,
    (code, message) => Object.assign(new Error(code + ': ' + message), { local_code: code, outcome: 'refused_before_write', refusal: code, patch_available: true }),
    publisherCommitIdentity, (_got,{inputRepo,destinations})=>destinations.every(repo=>repo===inputRepo)?
      {label:'exact inert fixture class'}:{refusal:'w4_class_missing'}, (value,fallback)=>value??fallback, ()=>({}),
  );
  const run = () => producer({
    got:{report:{delegated_result:{candidate:{git_tree:tree,base_sha:base}}}},
    publisher: { dir: '/fixture-publisher', covers: () => true, attestation: { principal: 'fixture' } }, dir: '/fixture/repo', temp: '/fixture/private', body, sha256: seal, baseSha: base, files,
    commitDate: '1700000000 +0000', repo: 'fixture/repo', branch: 'dalan/fixture-request', baseAdvance: 'allow_same_ref', title, buildDescription: () => description, prBase: 'main', draft: true,
    introduction, budget: {
      remaining: () => 100, git: (_dir, args, input, env, encoding) => {
        if (args.includes('apply')) assert.deepEqual(input, body);
        return gitReply(args, input, env, encoding);
      },
    },
    rememberCleanup: () => {}, recheck: stage => { if (stage === 'push') postCheck = true; return selectionCut(stage); },
  });
  return { run, commands, forgeCommands, head, ref, targetReads };
}

test('materialize prepares only the sealed private index and pushes the captured immutable object', async () => {
  const fixture = preparedCommitProbe();
  assert.equal((await fixture.run()).verified_head_sha, fixture.head);
  assert.ok(fixture.commands.some(args => args.includes('worktree') && args.includes('--no-checkout')));
  assert.ok(fixture.commands.some(args => args.includes('apply') && args.includes('--cached') && args.includes('--check')));
  assert.ok(fixture.commands.some(args => args.includes('apply') && args.includes('--cached') && !args.includes('--check')));
  assert.ok(fixture.commands.some(args => args.includes('commit') && args.includes('--no-gpg-sign')));
  assert.ok(!fixture.commands.some(args => args.includes('old-working-tree-apply') || args.includes('-A')));
  assert.ok(fixture.commands.filter(args => args.includes('push')).some(args => args.includes(fixture.head + ':' + fixture.ref)));
  // R-123 (v3:561): the namespace is read for the branch really pushed (dalan/v1/<hash>), never for the legacy dalan/<request id> name.
  const pushed = fixture.ref.slice('refs/heads/'.length);
  assert.match(pushed, /^dalan\/v1\/[a-f0-9]{40}$/);
  assert.ok(fixture.targetReads.length >= 4, 'rules and the branch protected flag are read before and after the push');
  assert.ok(fixture.targetReads.every(route => route.endsWith('/branches/' + pushed) || route.endsWith('/rules/branches/' + pushed)), fixture.targetReads.join(' '));
});

test('materialize rejects a changed prepared tree, parent or unapproved path before a remote write', async () => {
  for (const change of [{ changedParent: true }, { changedTree: true }, { wrongChangedPath: true }]) {
    const fixture = preparedCommitProbe(change);
    await assert.rejects(fixture.run(), { publicationCode: 'selection' });
    assert.ok(!fixture.commands.some(args => args.includes('push')));
  }
});

// The read of the named base `main` into a private ref of prep.git (M-048) is the one fetch a run without a write makes.
const otherFetch = args => args.includes('fetch') && !args.some(arg => arg.startsWith('+refs/heads/main:refs/dalan/materialize-base/'));

test('materialize an exact existing branch can recover an observed draft without any new write', async () => {
  const f = preparedCommitProbe({ priorTip: 'exact' });
  assert.equal((await f.run()).verified_head_sha, f.head);
  assert.equal(f.forgeCommands.filter(args => args.includes('list')).length, 1);
  assert.equal(f.forgeCommands.filter(args => args.includes('create')).length, 0);
  assert.equal(f.commands.filter(args => args.includes('push') || otherFetch(args)).length, 0);
});

function assertUnverifiedBranchReadback(remoteError, expected, text) {
  const receipt = remoteError.remote_effect;
  assert.deepEqual(receipt.branch_readback, expected);
  assert.ok(Object.isFrozen(receipt) && Object.isFrozen(receipt.branch_readback));
  const rendered = buildResultText({request_id:'fixture-request'}, 'Fixture result.', null, null,
    {published:false, reason:'not confirmed', remote_effect:receipt});
  assert.match(rendered, text);
  assert.doesNotMatch(rendered, /Published by Dalan/);
}

test('materialize an equivalent but different existing commit never becomes the prepared object', async () => {
  const f = preparedCommitProbe({ priorTip: 'e'.repeat(40) });
  await assert.rejects(f.run(), error => {
    assertUnverifiedBranchReadback(error, {initial:'different_head',final:'not_observed'}, /Remote branch did not match the prepared commit/);
    return error.publicationCode === 'identity'
      && error.remote_effect?.branch_state === 'observed' && error.remote_effect.draft_attempted === false;
  });
  assert.ok(!f.forgeCommands.some(args => args.includes('create') || args.includes('list') || args.includes('api')));
  assert.ok(!f.commands.some(args => args.includes('push') || otherFetch(args)));
});

test('materialize an existing branch without visible draft does not start another write', async () => {
  const f = preparedCommitProbe({ priorTip: 'exact', listedDraft: false });
  await assert.rejects(f.run(), error => {
    assertUnverifiedBranchReadback(error, {initial:'exact_prepared_head',final:'not_observed'}, /Readback found the prepared commit/);
    return error.publicationCode === 'draft_unconfirmed'
      && error.remote_effect?.branch_state === 'observed' && error.remote_effect.draft_attempted === false;
  });
  assert.equal(f.forgeCommands.filter(args => args.includes('list')).length, 1);
  assert.ok(!f.forgeCommands.some(args => args.includes('create')));
});

test('materialize a fresh branch gets one draft attempt and a lost reply allows readback only', async () => {
  const matched = preparedCommitProbe({ loseDraftReply: true });
  assert.equal((await matched.run()).verified_head_sha, matched.head);
  assert.equal(matched.forgeCommands.filter(args => args.includes('create')).length, 1);
  assert.equal(matched.forgeCommands.filter(args => args.includes('list')).length, 1);

  const unknown = preparedCommitProbe({ loseDraftReply: true, listedDraft: false });
  await assert.rejects(unknown.run(), error => {
    assertUnverifiedBranchReadback(error, {initial:'not_observed',final:'not_observed'}, /Push command succeeded; remote head not independently verified/);
    return error.publicationCode === 'draft_unconfirmed'
      && error.remote_effect?.branch_state === 'push_succeeded' && error.remote_effect.draft_attempted === true;
  });
  assert.equal(unknown.forgeCommands.filter(args => args.includes('create')).length, 1);
  assert.equal(unknown.forgeCommands.filter(args => args.includes('list')).length, 1);
});

test('materialize records final head drift or unavailable readback without another operation', async () => {
  for (const [tip, final, wording] of [
    ['e'.repeat(40), 'different_head', /Final branch readback did not match the prepared commit/],
    ['', 'unconfirmed', /Earlier readback matched the prepared commit; final readback did not confirm it/],
  ]) {
    const f = preparedCommitProbe({priorTip:'exact',finalTip:tip});
    await assert.rejects(f.run(), error => {
      assertUnverifiedBranchReadback(error, {initial:'exact_prepared_head',final}, wording);
      return error.publicationCode === 'identity' && error.remote_effect?.draft_attempted === false;
    });
    assert.equal(f.commands.filter(args => args.includes('ls-remote') && args.at(-1) !== 'refs/heads/main').length,2);
    assert.equal(f.commands.filter(args => args.includes('push')).length,0);
    assert.equal(f.forgeCommands.filter(args => args.includes('create')).length,0);
  }
});

test('materialize preserves an exact independent draft observation after final branch drift', async () => {
  const f = preparedCommitProbe({priorTip:'exact',finalTip:'e'.repeat(40)});
  await assert.rejects(f.run(), error => {
    assertUnverifiedBranchReadback(error,{initial:'exact_prepared_head',final:'different_head'},/Readback found the expected open draft at the time checked/);
    assert.equal(error.remote_effect.draft_readback,'exact_open_draft');
    assert.equal(error.remote_effect.draft_attempted,false);
    const rendered=buildResultText({request_id:'fixture-request'},'Fixture result.',null,null,
      {published:false,reason:'not confirmed',remote_effect:error.remote_effect});
    assert.ok(!rendered.includes(f.head) && !rendered.includes('/pull/1'));
    return error.publicationCode==='identity';
  });
  assert.equal(f.commands.filter(args=>args.includes('ls-remote') && args.at(-1) !== 'refs/heads/main').length,2);
  assert.ok(!f.commands.some(args=>args.includes('push') || otherFetch(args)));
  assert.equal(f.forgeCommands.filter(args=>args.includes('api')).length,1);
  assert.ok(!f.forgeCommands.some(args=>args.includes('create')));
});

test('materialize distinguishes well-formed adverse draft identity from malformed readback', async () => {
  for(const [draftObservation,status,wording] of [
    [text=>text.replace(' main open true',' main closed false'),'different_identity_or_state',/Draft readback did not match the expected open draft/],
    [()=> 'incomplete fixture reply','unconfirmed',/Draft readback did not confirm the expected open draft/],
  ]) {
    const f=preparedCommitProbe({priorTip:'exact',draftObservation});
    await assert.rejects(f.run(), error=>{
      assertUnverifiedBranchReadback(error,{initial:'exact_prepared_head',final:'not_observed'},wording);
      assert.equal(error.remote_effect.draft_readback,status);
      return error.publicationCode==='identity';
    });
    assert.equal(f.forgeCommands.filter(args=>args.includes('api')).length,1);
    assert.ok(!f.forgeCommands.some(args=>args.includes('create')));
    assert.equal(f.commands.filter(args=>args.includes('ls-remote') && args.at(-1) !== 'refs/heads/main').length,1);
    assert.ok(!f.commands.some(args=>args.includes('push')));
  }
});

test('materialize distinguishes a refused approval cut from an unconfirmed draft attempt', async () => {
  const refused=preparedCommitProbe({priorTip:'exact',selectionCut:stage=>{
    if(stage==='pr') throw Object.assign(new Error('fictional approval withdrawn'),{publicationCode:'authority'});
  }});
  await assert.rejects(refused.run(),error=>error.publicationCode==='authority'
    && error.remote_effect?.draft_readback==='not_observed' && error.remote_effect?.draft_attempted===false);
  assert.ok(!refused.forgeCommands.some(args=>args.includes('list') || args.includes('create') || args.includes('api')));
  const lost=preparedCommitProbe({loseDraftReply:true,listedDraft:false});
  await assert.rejects(lost.run(),error=>error.publicationCode==='draft_unconfirmed'
    && error.remote_effect?.draft_readback==='unconfirmed' && error.remote_effect?.draft_attempted===true);
  assert.equal(lost.forgeCommands.filter(args=>args.includes('create')).length,1);
  assert.equal(lost.forgeCommands.filter(args=>args.includes('list')).length,1);
});

const priorTestBlob = Buffer.from('fictional original notes\n');
const currentTestBlob = Buffer.from('fictional updated notes\n');
function preparedTestBlobOid(bytes) {
  return createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}
function materializeRawChange({ oldMode = '100644', newMode = '100644', oldObject = preparedTestBlobOid(priorTestBlob),
  newObject = preparedTestBlobOid(currentTestBlob), status = 'M', name = 'item.txt' } = {}) {
  return ':' + oldMode + ' ' + newMode + ' ' + oldObject + ' ' + newObject + ' ' + status + '\0' + name + '\0';
}

test('materialize checks exact changed-entry metadata and accepts ordinary executable-bit changes', async () => {
  for (const rawChanges of [
    materializeRawChange({ newMode: '100755', newObject: preparedTestBlobOid(priorTestBlob) }),
    materializeRawChange({ oldMode: '000000', oldObject: '0'.repeat(40), status: 'A' }),
    materializeRawChange({ newMode: '000000', newObject: '0'.repeat(40), status: 'D' }),
  ]) {
    const fixture = preparedCommitProbe({ rawChanges });
    assert.equal((await fixture.run()).verified_head_sha, fixture.head);
    const operations = fixture.commands.find(args => args.includes('diff-tree'));
    assert.ok(operations?.includes('--raw') && operations.includes('--no-abbrev') && operations.includes('-z'));
  }
});

test('materialize keeps sealed patches with changed non-regular entries from outbound writes', async () => {
  for (const rawChanges of [
    materializeRawChange({ newMode: '120000', status: 'T' }),
    materializeRawChange({ oldMode: '120000', newMode: '120000' }),
    materializeRawChange({ newMode: '160000', status: 'T' }),
    materializeRawChange({ oldMode: '160000', newMode: '000000', newObject: '0'.repeat(40), status: 'D' }),
  ]) {
    const fixture = preparedCommitProbe({ rawChanges });
    await assert.rejects(fixture.run(), { publicationCode: 'content_unqualified' });
    assert.ok(!fixture.commands.some(args => args.includes('commit') || args.includes('ls-remote') || args.includes('push')));
    assert.ok(!fixture.forgeCommands.some(args => args.includes('create')));
  }
});

test('materialize refuses missing or inconsistent private tree evidence rather than assuming file content', async () => {
  for (const rawChanges of [
    '',
    materializeRawChange().slice(0, -1),
    materializeRawChange().replace('M\0', 'M\n\0'),
    materializeRawChange({ newMode: '000000' }),
    materializeRawChange({ newObject: '0'.repeat(40) }),
    materializeRawChange({ newObject: preparedTestBlobOid(priorTestBlob) }),
    materializeRawChange() + materializeRawChange(),
  ]) {
    const fixture = preparedCommitProbe({ rawChanges });
    await assert.rejects(fixture.run(), { publicationCode: 'content_unqualified' });
    assert.ok(!fixture.commands.some(args => args.includes('commit') || args.includes('ls-remote') || args.includes('push')));
  }
});

test('native local Git validates prepared mode-only bytes and withholds a changed link or LFS pointer', async () => {
  // Disposable object store only: no checkout hook or transport, no provider read or write.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-w3-mode-'));
  const run = (...args) => withInput(null, args);
  const withInput = (input, args) => {
    const result = spawnSync('git', ['-C', directory, '-c', 'core.hooksPath=/dev/null', ...args], {
      ...(input ? { input } : {}),
      env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' },
    });
    assert.equal(result.status, 0, result.stderr.toString());
    return result.stdout;
  };
  try {
    run('init', '--quiet');
    fs.writeFileSync(path.join(directory, 'item.txt'), 'fictional note\n');
    run('add', '--', 'item.txt');
    const baseTree = run('write-tree').toString().trim();
    let nativeCommandCount = 0;
    const actualChanges = (args, input) => {
      if (args.includes('cat-file')) return withInput(input, args);
      nativeCommandCount++;
      return run(...args.slice(0, -2), baseTree, run('write-tree').toString().trim());
    };
    run('update-index', '--chmod=+x', '--', 'item.txt');
    const ordinary = preparedCommitProbe({ actualChanges });
    assert.equal((await ordinary.run()).verified_head_sha, ordinary.head);
    fs.unlinkSync(path.join(directory, 'item.txt'));
    fs.symlinkSync('fictional-target', path.join(directory, 'item.txt'));
    run('add', '--', 'item.txt');
    const unsupported = preparedCommitProbe({ actualChanges });
    await assert.rejects(unsupported.run(), { publicationCode: 'content_unqualified' });
    fs.unlinkSync(path.join(directory, 'item.txt'));
    fs.writeFileSync(path.join(directory, 'item.txt'), 'version https://git-lfs.github.com/spec/v1\n'
      + 'oid sha256:' + '4'.repeat(64) + '\nsize 15\n');
    run('add', '--', 'item.txt');
    const pointer = preparedCommitProbe({ actualChanges });
    await assert.rejects(pointer.run(), { publicationCode: 'content_unqualified' });
    assert.equal(nativeCommandCount, 3);
    assert.ok(!pointer.commands.some(args => args.includes('commit') || args.includes('ls-remote') || args.includes('push')));
    assert.ok(!unsupported.commands.some(args => args.includes('commit') || args.includes('ls-remote') || args.includes('push')));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('materialize reads the exact prepared blobs with local-only Git, but deletion discloses no new blob', async () => {
  const plain = preparedCommitProbe();
  assert.equal((await plain.run()).verified_head_sha, plain.head);
  const reads = plain.commands.filter(args => args.includes('--batch-check') || args.includes('--batch'));
  const metadata=['cat-file','--batch-check'], bytes=['cat-file','--batch'];
  // First check changed blobs; then scan the complete closure while preparing
  // and again at both branch and draft dispatch cuts.
  assert.deepEqual(reads,[metadata,bytes,...Array.from({length:3},()=>[metadata,metadata,bytes]).flat()]);
  const remove = preparedCommitProbe({
    rawChanges: materializeRawChange({ newMode: '000000', newObject: '0'.repeat(40), status: 'D' }),
  });
  await remove.run();
  // Prepare and both dispatch cuts type the commit/tree. No deleted blob leaves.
  assert.deepEqual(remove.commands.filter(args => args.includes('--batch-check') || args.includes('--batch')),[metadata,metadata,metadata]);
});

test('materialize retains a sealed patch when its prepared bytes are a standard LFS pointer', async () => {
  const pointer = Buffer.from('version https://git-lfs.github.com/spec/v1\n'
    + 'oid sha256:' + '3'.repeat(64) + '\nsize 12\n');
  const oid = preparedTestBlobOid(pointer);
  const f = preparedCommitProbe({
    rawChanges: materializeRawChange({ newObject: oid }), objectBodies: new Map([[oid, pointer]]),
  });
  await assert.rejects(f.run(), { publicationCode: 'content_unqualified' });
  assert.ok(!f.commands.some(args => args.includes('commit') || args.includes('ls-remote') || args.includes('push')));
  assert.ok(!f.forgeCommands.some(args => args.includes('create')));
});

test('materialize fails closed on unverified or overbudget prepared blob bytes', async () => {
  for (const blobFailure of ['missing', 'wrong-type', 'oversize', 'truncated', 'wrong-bytes']) {
    const f = preparedCommitProbe({ blobFailure });
    await assert.rejects(f.run(), { publicationCode: 'content_unqualified' });
    assert.ok(!f.commands.some(args => args.includes('commit') || args.includes('ls-remote') || args.includes('push')));
    if (['missing', 'wrong-type', 'oversize'].includes(blobFailure)) {
      assert.ok(!f.commands.some(args => args.includes('--batch')), 'unqualified metadata must stop before object bytes');
    }
  }
});

test('materialize scans exact prepared bytes and outgoing text without repeating a matched value', async () => {
  const marker = ['fictional', 'private', 'W3', 'canary'].join('-');
  registerSecret(marker);
  const selected = Buffer.from('fixture prefix: ' + marker + '\n');
  assert.equal(artifactSecretRule(selected), 'registered_credential');
  const oid = preparedTestBlobOid(selected);
  for (const options of [
    { rawChanges: materializeRawChange({ newObject: oid }), objectBodies: new Map([[oid, selected]]) },
    { title: marker },
    { description: marker },
    { introduction: marker },
    { files: [marker], rawChanges: materializeRawChange({ name: marker }) },
  ]) {
    const f = preparedCommitProbe(options);
    await assert.rejects(f.run(), error => error.publicationCode === 'content_unqualified'
      && !String(error).includes(marker));
    assert.ok(!f.commands.some(args => args.includes('commit') || args.includes('ls-remote') || args.includes('push')));
    assert.ok(!f.forgeCommands.some(args => args.includes('create')));
  }
});

test('materialize keeps opaque bytes patch-only instead of declaring them scanned text', async () => {
  for (const blob of [Buffer.from([0xff, 0x41]), Buffer.from([0x41, 0, 0x42])]) {
    const oid = preparedTestBlobOid(blob);
    const f = preparedCommitProbe({
      rawChanges: materializeRawChange({ newObject: oid }), objectBodies: new Map([[oid, blob]]),
    });
    await assert.rejects(f.run(), { publicationCode: 'content_unqualified' });
    assert.ok(!f.commands.some(args => args.includes('commit') || args.includes('ls-remote') || args.includes('push')));
  }
});

test('materialize does not carry an older scan policy through branch or draft selection', async () => {
  for (const changedAt of ['push', 'pr']) {
    const f = preparedCommitProbe({ selectionCut: stage => {
      if (stage === changedAt) registerSecret(['fictional', 'next', 'scan', 'policy', stage].join('-'));
    } });
    await assert.rejects(f.run(), error => error.publicationCode === 'content_unqualified'
      && (changedAt === 'pr' ? error.remote_effect?.branch_state === 'push_succeeded'
        && error.remote_effect?.draft_attempted === false : error.remote_effect === undefined));
    assert.equal(f.commands.filter(args => args.includes('push')).length, changedAt === 'pr' ? 1 : 0);
    assert.ok(!f.forgeCommands.some(args => args.includes('create')));
  }
});

test('materialize verifies the raw unsigned commit before any scoped branch operation', async () => {
  const f = preparedCommitProbe();
  assert.equal((await f.run()).verified_head_sha, f.head);
  const read = f.commands.findIndex(args => args[0] === 'cat-file' && args[1] === 'commit');
  const firstRemote = f.commands.findIndex(args => args.includes('ls-remote'));
  assert.ok(read >= 0 && read < firstRemote);
});

test('materialize rejects a prepared commit that changed selected authorship, message or headers', async () => {
  for (const alterCommit of [
    text => text.replace('1700000000 +0000', '1800000000 +0000'),
    text => text.replace('committer fixture', 'committer Alternate fixture'),
    text => text.replace('author fixture', 'author Alternate fixture'),
    text => text.replace('Fixture patch', 'Alternate fixture title'),
    text => text.replace('\n\nFixture patch', '\nencoding ISO-8859-1\n\nFixture patch'),
    text => text.replace('\n\nFixture patch', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n fixture\n -----END PGP SIGNATURE-----\n\nFixture patch'),
  ]) {
    const f = preparedCommitProbe({ alterCommit });
    await assert.rejects(f.run(), { publicationCode: 'selection' });
    assert.ok(!f.commands.some(args => args.includes('ls-remote') || args.includes('push')));
    assert.ok(!f.forgeCommands.some(args => args.includes('create')));
  }
});

test('materialize does not publish when the observed commit OID does not match the exact object bytes', async () => {
  const f = preparedCommitProbe({ incorrectCommitOid: true });
  await assert.rejects(f.run(), { publicationCode: 'selection' });
  assert.ok(!f.commands.some(args => args.includes('ls-remote') || args.includes('push')));
});

test('native disposable Git produces the exact unsigned commit layout used for verification', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-w3-commit-'));
  try {
    const env={PATH:process.env.PATH,HOME:dir,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'',
      GIT_AUTHOR_NAME:'Fixture Author',GIT_AUTHOR_EMAIL:'author@example.invalid',GIT_AUTHOR_DATE:'1700000000 +0530',
      GIT_COMMITTER_NAME:'Fixture Committer',GIT_COMMITTER_EMAIL:'committer@example.invalid',GIT_COMMITTER_DATE:'1710000000 -0600'};
    const invoke=(args,environment=env)=>spawnSync('git',['-C',dir,'-c','core.hooksPath=/dev/null',...args],{env:environment});
    const git=(...args)=>{
      const result=invoke(args);
      assert.equal(result.status,0,result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git('init','--quiet');
    fs.writeFileSync(path.join(dir,'notes.txt'),'fictional base\n');
    git('add','--','notes.txt');
    git('commit','--quiet','--no-gpg-sign','-m','Fixture base');
    const parent=git('rev-parse','HEAD');
    fs.writeFileSync(path.join(dir,'notes.txt'),'fictional review notes\n');
    git('add','--','notes.txt');
    const tree=git('write-tree'), title='Fixture change', introduction='Local test only.';
    git('-c','i18n.commitEncoding=UTF-8','commit','--quiet','--no-gpg-sign','--cleanup=verbatim','-m',title,'-m',introduction);
    const head=git('rev-parse','HEAD');

    const source=fs.readFileSync(new URL('../src/patch-apply.mjs',import.meta.url),'utf8');
    const start=source.indexOf('function scanPublicationText('), end=source.indexOf('async function materializePatch(',start);
    assert.ok(start>=0&&end>start);
    const verify=new Function('createHash','publicationError','artifactSecretRule',
      source.slice(start,end).replaceAll('export function','function')+'\nreturn verifyPreparedCommit;')(
      createHash,(code,message)=>Object.assign(new Error(message),{publicationCode:code}),artifactSecretRule);
    verify(dir,{head,tree,parent,title,introduction,env,budget:{remaining:()=>100,
      git:(_dir,args,input,local,encoding)=>{
        assert.deepEqual(args,['cat-file','commit',head]);
        assert.equal(input,undefined);
        assert.equal(encoding,'buffer');
        assert.equal(local.GIT_ALLOW_PROTOCOL,'');
        return invoke(args,local);
      },
    }});
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('the publication branch\'s own protected flag protects the publication namespace (M-142, R-122)', () => {
  // `branch` is the answer of the branch endpoint's protected flag: 'true', 'false', 'absent' (404) or an error.
  // R-122: the publisher token has no administration read, so classic protection reads (the protection route, the repository's
  // patterns) are never made; the rulesets and the branch endpoint's flag are the whole certified read, and the push is the backstop.
  const reads = [];
  const ghFor = (branch) => (args) => {
    const route = args[1];
    reads.push(route);
    if (route === 'repos/fixture/repo') return 'public 1001 2002';
    if (route === 'repos/fixture/repo/rules/branches/dalan/fixture') return '0';
    if (route === 'repos/fixture/repo/branches/dalan/fixture') {
      if (branch === 'absent') throw new Error('gh: Not Found (HTTP 404)');
      if (branch === 'down') throw new Error('gh: HTTP 503');
      return branch;
    }
    if (route === 'user') return 'fixture';
    throw new Error('unexpected route ' + route);
  };
  const target = { repo: 'fixture/repo', branch: 'dalan/fixture' };
  const protectedRead = readPublicationTarget(ghFor('true'), target);
  assert.equal(protectedRead.classic_protection, true);
  assert.equal(judgeTarget(protectedRead, { principal: 'fixture' }).code, 'protected_namespace');
  const openRead = readPublicationTarget(ghFor('false'), target);
  assert.equal(openRead.classic_protection, false);
  assert.equal(judgeTarget(openRead, { principal: 'fixture' }), null);
  // An absent branch has no readable classic answer: it is recorded as unavailable, not attested unprotected, and may still be created.
  const absent = readPublicationTarget(ghFor('absent'), target);
  assert.equal(absent.classic_protection, null);
  assert.equal(absent.protection_sources.branch, 'absent');
  assert.equal(judgeTarget(absent, { principal: 'fixture' }), null);
  // A different failure is unavailable, never "protected" and never silently unprotected.
  assert.equal(readPublicationTarget(ghFor('down'), target).problem.code, 'namespace_unavailable');
  assert.equal(readPublicationTarget(ghFor('invalid'), target).problem.code, 'namespace_unavailable');
  assert.ok(reads.every(route => !route.endsWith('/protection') && route !== 'graphql'), 'no admin-gated classic read is attempted: ' + reads.join(' '));

  // The published branch is the content-addressed one, and a pattern for only that namespace protects it.
  const v1 = 'dalan/v1/' + 'a1'.repeat(20);
  assert.equal(patternMatches('dalan/v1/**', v1), true);
  assert.equal(patternMatches('dalan/v1/*', v1), true);
  assert.equal(patternMatches('dalan/*', v1), false, '`*` stops at a slash');
});

// R-112: a resumed apply of an artifact with no recorded digest is not refused for it. The first run wrote the files without a
// digest to compare (applyPatch skips the check), so the resume must not fail on a missing one and strand a partly applied tree.
test('a resumed apply confirms an already-present patch whose artifact records no sha256', async () => {
  const source = fs.readFileSync(new URL('../bin/dot-worker.mjs', import.meta.url), 'utf8')
    .replaceAll("'../src/patch-apply.mjs'", JSON.stringify(new URL('../src/patch-apply.mjs', import.meta.url).href));
  const apply = source.indexOf("    case 'apply':"), end = source.indexOf("    case 'integrate':", apply);
  assert.ok(apply >= 0 && end > apply);
  const AsyncFunction = (async () => {}).constructor;
  const cli = new AsyncFunction('command', 'args', 'fakes', `const {
    fs, os, path, process, request, receipt, positionalRequestId, option, refuseUnknownOptions, indexArtifacts, download,
    applyPatch, resolveUploadedApplyPatch, patchMatchesWorktree, worktreeRoot, listPatchFiles, warnLater, createHash, assertPatchToApply,
  } = fakes;
  const json = true;
  let result, plainOutput = false;
  switch (command) {
    ${source.slice(apply, end)}
  }
  return result;`);
  const checkout = path.join(fixture, 'resumed');
  fs.mkdirSync(checkout);
  const inCheckout = (...argv) => spawnSync('git', ['-C', checkout, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...argv], { encoding: 'utf8' });
  assert.equal(inCheckout('init', '-q', '-b', 'main').status, 0);
  fs.writeFileSync(path.join(checkout, 'item.txt'), 'one\n');
  assert.equal(inCheckout('add', '.').status, 0);
  assert.equal(inCheckout('commit', '-qm', 'base').status, 0);
  const base = inCheckout('rev-parse', 'HEAD').stdout.trim();
  const id = 'resume_fixture_1', events = [];
  const got = {
    request_id: id, apply: { state: 'applying' }, publication_authority: null,
    report: { workspace_evidence: { base_sha: base, patch_artifact: { artifact_id: 'artifact_fixture', size: 5 } } },
  };
  const fakes = {
    fs, os, path, createHash, assertPatchToApply, process: { cwd: () => checkout, stdout: { isTTY: false } },
    receipt: () => ({}), positionalRequestId: value => value === id, option: () => checkout,
    refuseUnknownOptions: () => id, indexArtifacts: () => {},
    download: (artifactId, file) => { fs.writeFileSync(file, 'patch'); },
    resolveUploadedApplyPatch: () => assert.fail('the recorded patch artifact is downloaded directly'),
    patchMatchesWorktree: () => true, worktreeRoot: () => checkout, listPatchFiles: () => ['package.json'], warnLater,
    applyPatch: () => assert.fail('an already-present tree is confirmed, never rewritten'),
    request: async (route, method, body) => {
      if (route === '/get?id=' + id) return got;
      assert.equal(route, '/decide');
      events.push(body.phase);
      return body.phase === 'reserve' ? { state: 'applying', attempt: 'fixture-attempt' } : { decision: 'applied' };
    },
  };
  const result = await cli('apply', [id, '--dir', checkout], fakes);
  assert.deepEqual(events, ['reserve', 'confirm']);
  assert.equal(result.already_present, true);
  assert.deepEqual(result.runs_later, ['package.json'], 'the run that wrote the patch may not have said so');
  assert.equal(result.decision, 'applied');
  // A recorded digest that does not match is still refused.
  got.report.workspace_evidence.patch_artifact.sha256 = 'f'.repeat(64);
  await assert.rejects(cli('apply', [id, '--dir', checkout], fakes), /sha256 does not match the recorded digest/);
});

// R-202: the digest and base gate of an already-present tree runs after the revision check, so an open apply keeps its recovery
// steps: a revised job still gets the undo steps, a partly changed tree still gets the restore steps, and a refused confirm names --release.
test('an open apply keeps its recovery steps when the base is missing or the job was revised', async () => {
  const source = fs.readFileSync(new URL('../bin/dot-worker.mjs', import.meta.url), 'utf8')
    .replaceAll("'../src/patch-apply.mjs'", JSON.stringify(new URL('../src/patch-apply.mjs', import.meta.url).href));
  const apply = source.indexOf("    case 'apply':"), end = source.indexOf("    case 'integrate':", apply);
  const AsyncFunction = (async () => {}).constructor;
  const cli = new AsyncFunction('command', 'args', 'fakes', `const {
    fs, os, path, process, request, receipt, positionalRequestId, option, refuseUnknownOptions, indexArtifacts, download,
    applyPatch, resolveUploadedApplyPatch, patchMatchesWorktree, worktreeRoot, listPatchFiles, warnLater, createHash, assertPatchToApply, quotePath,
  } = fakes;
  const json = true, cli = 'dalan';
  let result, plainOutput = false;
  switch (command) {
    ${source.slice(apply, end)}
  }
  return result;`);
  const checkout = path.join(fixture, 'open-recovery');
  fs.mkdirSync(checkout);
  const id = 'recovery_fixture_1', missingBase = 'f'.repeat(40);
  const run = (patchHere, { revised = false, sha256, applyFails = false } = {}) => cli('apply', [id, '--dir', checkout], {
    fs, os, path, createHash, assertPatchToApply, quotePath: value => value, process: { cwd: () => checkout, stdout: { isTTY: false } },
    receipt: () => ({}), positionalRequestId: value => value === id, option: () => checkout,
    refuseUnknownOptions: () => id, indexArtifacts: () => {},
    download: (artifactId, file) => { fs.writeFileSync(file, 'patch'); },
    resolveUploadedApplyPatch: () => assert.fail('the recorded patch artifact is downloaded directly'),
    patchMatchesWorktree: () => patchHere, worktreeRoot: () => checkout, listPatchFiles: () => ['item.txt'], warnLater,
    applyPatch: () => { throw new Error('not applied: git apply --check failed: item.txt does not match'); },
    request: async (route, method, body) => {
      if (route === '/get?id=' + id) return {
        request_id: id, apply: { state: 'applying' }, publication_authority: null, ...(revised ? { revised_by: { request_id: 'correction_fixture' } } : {}),
        report: { workspace_evidence: { base_sha: missingBase, patch_artifact: { artifact_id: 'artifact_fixture', size: 5, ...(sha256 ? { sha256 } : {}) } } },
      };
      assert.equal(route, '/decide');
      if (body.phase === 'reserve' && revised) throw Object.assign(new Error('stale_revision: revised by correction_fixture;'), { http_status: 400 });
      return body.phase === 'reserve' ? { state: 'applying', attempt: 'fixture-attempt' } : { decision: 'applied' };
    },
  });
  // (a) A revised job whose superseded patch is in the tree: undo steps, not a bare base error.
  await assert.rejects(run(true, { revised: true }), error => error.local_code === 'stale_revision' && /To undo it: git -C .* apply -R/.test(error.message) && /--release/.test(error.message));
  // (b) A partly changed tree with a base that is not here: the restore steps, not a generic base error.
  await assert.rejects(run(false), /matches neither the patch nor the base[\s\S]*To recover: \(1\) inspect them[\s\S]*--release/);
  // (c) The patch is in the tree but the base cannot be checked here: refused, and the message names --release.
  await assert.rejects(run(true), /not applied: [\s\S]*dalan apply recovery_fixture_1 --release/);
  // (d) A digest that does not match names --release too.
  await assert.rejects(run(true, { sha256: 'e'.repeat(64) }), /sha256 does not match the recorded digest[\s\S]*--release/);
});
