// W3-09, W3-11, W3-37: what publication needs from a job is frozen with the job at admission: the declared publication intent (plan or
// no plan), the branch the requester named at submit, and the owner's base_advance as it stood then. A later edit changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { materialize } from '../src/patch-apply.mjs';
import { pinRepositoryInputs } from '../src/requester-defaults.mjs';
import { installFixturePublisher } from './lib/publisher-fixture.mjs';

const REPO = 'example-owner/example-repo', BASE = 'a'.repeat(40), subject = 'fixture-subject', worker = 'dot';
function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-w3-frozen-'));
  const store = new Store(join(dir, 'bridge.sqlite'), options);
  t.after(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, dir };
}
const job = (id, extra = {}, input = {}) => ({ schema_version: 1, request_id: id, brief: 'Change line five', inputs: [{ github_repo: REPO, base_sha: BASE, ...input }],
  execution_scope: 'implementation', expected_output: 'a patch', scope_paths: ['a.txt'], ...extra });
const submit = (store, payload) => store.submit(payload, { mode: 'none' }, null, 'fixture-owner', false, null, 'normal', null, payload, null, worker, 'host');
// Admit, claim and finish one job, and return the record a requester or the owner publishes from.
const finished = (store, payload) => {
  submit(store, payload);
  const claim = store.claim(payload.request_id, 'fixture', subject, 10, null, worker, 'first', 10000);
  store.finish(payload.request_id, claim.claim_id, 'completed', 'done', 'result', subject, null, worker);
  return store.get(payload.request_id);
};

test('W3-09 the declared publication intent is frozen with the job when the repository has no owner plan', t => {
  const { store } = fixture(t); // no owner verification plan at all
  for (const publication of ['patch_only', 'branch', 'draft']) {
    const record = finished(store, job('intent_' + publication, { publication }));
    assert.equal(record.report.delegated_result.requirements.publication, publication, publication + ' is kept, plan or no plan');
    assert.equal(record.report.delegated_result.requirements.plan, undefined, 'there is still no plan');
  }
  const silent = finished(store, job('intent_silent'));
  assert.equal(Object.hasOwn(silent.report.delegated_result.requirements ?? {}, 'publication'), false, 'nothing declared stays absent');
});

test('W3-09 without a plan, materialize still refuses check_receipt_absent and writes nothing', async t => {
  const { store, dir } = fixture(t);
  const record = finished(store, job('intent_nocheck', { publication: 'draft' }));
  const grantFile = join(dir, 'materialize.json');
  installFixturePublisher(grantFile);
  writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  const patch = Buffer.from('diff --git a/a.txt b/a.txt\n');
  const got = { ...record, status: 'finished', publication_authority: { relationship_id: 'rel', ended: false, publish_grant: ['org:example-owner'] },
    report: { ...record.report, outcome: 'completed', created_at: '2026-12-14T10:00:00.000Z',
      workspace_evidence: { base_sha: BASE, patch_artifact: { artifact_id: 'art', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } };
  let downloaded = 0;
  const result = await materialize({ id: got.request_id, got, dir, grantFile, download: async () => { downloaded++; return patch; }, recheck: async () => got, routeQualified: () => true });
  assert.equal(result.reason, 'check_receipt_absent', 'the missing check receipt is the reason, not an undeclared intent');
  assert.equal(result.published, false); assert.equal(downloaded, 0, 'nothing was even fetched, let alone pushed');
});

test('W3-37 base_advance is frozen at admission from the owner configuration then, and a later edit has no effect', t => {
  let configured = 'archive_only';
  const { store } = fixture(t, { readBaseAdvance: repo => (repo === REPO ? configured : undefined) });
  const first = finished(store, job('advance_1', { publication: 'draft' }));
  configured = 'refuse'; // the owner edits steward.json after admission
  assert.equal(store.get('advance_1').report.delegated_result.requirements.base_advance, 'archive_only');
  const second = finished(store, job('advance_2', { publication: 'draft' }));
  assert.equal(second.report.delegated_result.requirements.base_advance, 'refuse', 'a job admitted later sees the later choice');
  configured = undefined;
  assert.equal(finished(store, job('advance_3', { publication: 'branch' })).report.delegated_result.requirements.base_advance, 'allow_same_ref', 'no choice: the displayed default (v3:595)');
  assert.equal(first.report.delegated_result.requirements.base_advance, 'archive_only');
});

test('W3-37 an owner file that cannot be read freezes the conservative value', t => {
  const { store } = fixture(t, { readBaseAdvance: () => { throw new Error('steward.json: must be mode 0600'); } });
  assert.equal(finished(store, job('advance_bad', { publication: 'draft' })).report.delegated_result.requirements.base_advance, 'refuse');
});

test('W3-11 the branch the requester named at submit is frozen with the job, and a bad name never is', t => {
  const { store } = fixture(t);
  const named = finished(store, job('base_named', { publication: 'draft' }, { base_ref: 'v3-all' }));
  assert.equal(named.report.delegated_result.requirements.pr_base, 'v3-all');
  assert.equal(Object.hasOwn(finished(store, job('base_unnamed', { publication: 'draft' })).report.delegated_result.requirements, 'pr_base'), false);
  for (const bad of ['../x', 'a..b', 'x.lock', '-x', 7, 'a b']) {
    assert.throws(() => submit(store, job('base_bad_' + String(bad).replace(/\W/g, ''), { publication: 'draft' }, { base_ref: bad })), error => error.code === 'invalid_base_ref', String(bad));
  }
  // The same request ID with a different branch is changed intent, never a quiet replacement.
  assert.throws(() => submit(store, job('base_named', { publication: 'draft' }, { base_ref: 'main' })));
});

test('W3-11 the requester tools keep the branch they resolved to a commit', async () => {
  const resolve = async (repo, ref) => (ref === undefined || ref === 'main' ? 'b' : 'c').repeat(40);
  const pinned = async inputs => (await pinRepositoryInputs(inputs, { resolve })).inputs;
  assert.deepEqual(await pinned([{ github_repo: REPO, base_sha: 'v3-all' }]), [{ github_repo: REPO, base_sha: 'c'.repeat(40), base_ref: 'v3-all' }]);
  assert.deepEqual(await pinned([{ repo: REPO, ref: 'feature/x' }]), [{ github_repo: REPO, base_sha: 'c'.repeat(40), base_ref: 'feature/x' }]);
  // A job that cannot publish (nameDefault off: read-only) gets no base for a commit or the default branch.
  assert.deepEqual(await pinned([{ github_repo: REPO, base_sha: BASE }]), [{ github_repo: REPO, base_sha: BASE }], 'a commit names no branch');
  assert.deepEqual(await pinned([{ repo: REPO }]), [{ github_repo: REPO, base_sha: 'b'.repeat(40) }], 'no base for a job that does not publish');
  assert.deepEqual(await pinned([{ github_repo: REPO, base_sha: '#12' }]), [{ github_repo: REPO, base_sha: 'c'.repeat(40) }], 'a pull request is not a branch to publish to');
  assert.equal((await pinned([{ github_repo: REPO, base_sha: 'v3-all', base_ref: 'other' }]))[0].base_ref, 'other', 'an explicit base_ref is kept as sent');
});

test('M-509 an implementation job submitted with no base branch freezes the default branch name at admission', async t => {
  const MAIN = 'd'.repeat(40);
  const defaultBranch = async repo => (repo === REPO ? { branch: 'trunk', sha: MAIN } : null);
  const offline = async () => { throw Object.assign(new Error('offline'), { code: 'base_unresolved' }); };
  const resolve = async () => { throw new Error('a commit or the default branch needs no other lookup'); };
  const pinned = async (inputs, lookup = defaultBranch) => (await pinRepositoryInputs(inputs, { resolve, defaultBranch: lookup, nameDefault: true })).inputs;
  assert.deepEqual(await pinned([{ github_repo: REPO, base_sha: BASE }]), [{ github_repo: REPO, base_sha: BASE, base_ref: 'trunk' }], 'a commit gets the default branch as its base');
  assert.deepEqual(await pinned([{ repo: REPO }]), [{ github_repo: REPO, base_sha: MAIN, base_ref: 'trunk' }], 'no revision: the default branch commit and its name');
  assert.deepEqual(await pinned([{ github_repo: REPO, base_sha: BASE, base_ref: 'v3-all' }]), [{ github_repo: REPO, base_sha: BASE, base_ref: 'v3-all' }], 'a named base is kept');
  assert.deepEqual(await pinned([{ github_repo: REPO, base_sha: BASE }], offline), [{ github_repo: REPO, base_sha: BASE }], 'unreadable: admitted without a base');
  const { store } = fixture(t);
  const frozen = finished(store, job('base_default', { publication: 'draft' }, (await pinned([{ github_repo: REPO, base_sha: BASE }]))[0]));
  assert.equal(frozen.report.delegated_result.requirements.pr_base, 'trunk', 'frozen with the job, where publication reads it');
  const unbound = finished(store, job('base_offline', { publication: 'draft' }, (await pinned([{ github_repo: REPO, base_sha: BASE }], offline))[0]));
  assert.equal(Object.hasOwn(unbound.report.delegated_result.requirements, 'pr_base'), false);
});
