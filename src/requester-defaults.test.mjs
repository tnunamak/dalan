import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { completeRequest, pinRepositoryInputs } from './requester-defaults.mjs';
import { requesterErrorFields } from './requester-advice.mjs';
import { createRequesterWorkRoute, workOfferRepositoryRefusal } from './mcp-stdio.mjs';
import { isCommitSha } from './assignment-input.mjs';
import { bindingMismatch, validPrBase } from './publication-binding.mjs';

const SHA = 'b'.repeat(40);
const resolve = async (repo, ref) => { assert.equal(repo, 'o/r'); return ref === 'missing' ? Promise.reject(Object.assign(new Error('nope'), { code: 'base_unresolved' })) : SHA; };
// Use the actual resolver source with an inert replacement for its only process-launch import.
// Even a regression in fallback arguments cannot start gh, Git, a shell or a network connection.
function fallbackFixture(gitRows, ghReply = null, exported = 'resolveGithubCommit') {
  const source = readFileSync(new URL('./requester-defaults.mjs', import.meta.url), 'utf8');
  const importLine = "import { execFile } from 'node:child_process';";
  const shaImport = "import { isCommitSha } from './assignment-input.mjs';";
  const baseImport = "import { validPrBase } from './publication-binding.mjs';";
  assert.equal(source.split(importLine).length, 2);
  assert.equal(source.split(shaImport).length, 2);
  assert.equal(source.split(baseImport).length, 2);
  const calls = [];
  const execFile = (file, args, _options, callback) => {
    calls.push([file, ...args]);
    assert.ok(file === 'gh' || file === 'git');
    const reply = file === 'gh' ? ghReply : gitRows;
    callback(reply === null ? new Error('fixture command unavailable') : null, reply);
  };
  const resolve = runInNewContext(
    source.replace(importLine, '').replace(shaImport, '').replace(baseImport, '').replace(/^export /gm, '') + '\n' + exported + ';',
    { execFile, isCommitSha, validPrBase, process: { env: {} } },
  );
  return { calls, resolve };
}

const ALT_SHA = 'c'.repeat(40);
const refs = (...entries) => entries.map(([sha, name]) => sha + '\t' + name).join('\n') + '\n';
const fallbackRemote = 'https://github.com/o/r.git';

test('Git fallback refuses same-name branch and tag instead of taking the first row', async () => {
  for (const tagTip of [ALT_SHA, SHA]) {
    const entries = [[SHA, 'refs/heads/release'], [tagTip, 'refs/tags/release']];
    for (const order of [entries, [...entries].reverse()]) {
      const f = fallbackFixture(refs(...order));
      await assert.rejects(f.resolve('o/r', 'release'), { code: 'base_unresolved' });
      assert.deepEqual(f.calls[1], ['git', 'ls-remote', fallbackRemote,
        'refs/heads/release', 'refs/tags/release', 'refs/tags/release^{}']);
    }
  }
});

test('Git fallback resolves only the identified HEAD or exact branch, regardless of an unrelated first row', async () => {
  for (const ref of [undefined, 'HEAD']) {
    const f = fallbackFixture(refs([ALT_SHA, 'refs/heads/not-the-default'], [SHA.toUpperCase(), 'HEAD']));
    assert.equal(await f.resolve('o/r', ref), SHA);
    assert.deepEqual(f.calls[1], ['git', 'ls-remote', fallbackRemote, 'HEAD']);
  }
  for (const ref of ['release/fix', 'refs/heads/release/fix']) {
    const f = fallbackFixture(refs([ALT_SHA, 'refs/heads/mirror/release/fix'], [SHA, 'refs/heads/release/fix']));
    assert.equal(await f.resolve('o/r', ref), SHA);
  }
  const explicit = fallbackFixture(refs([ALT_SHA, 'refs/tags/topic'], [SHA, 'refs/heads/topic']));
  assert.equal(await explicit.resolve('o/r', 'refs/heads/topic'), SHA);
  assert.deepEqual(explicit.calls[1], ['git', 'ls-remote', fallbackRemote, 'refs/heads/topic']);
});

test('Git fallback uses the exact ordinary tag or the paired peeled target for an annotated tag', async () => {
  for (const ref of ['release', 'refs/tags/release']) {
    const plain = fallbackFixture(refs([SHA, 'refs/tags/release']));
    assert.equal(await plain.resolve('o/r', ref), SHA);
    const tagged = fallbackFixture(refs([ALT_SHA, 'refs/tags/release'], [SHA, 'refs/tags/release^{}']));
    assert.equal(await tagged.resolve('o/r', ref), SHA);
  }
  const incompatibleName = fallbackFixture(refs([ALT_SHA, 'refs/heads/release'], [SHA, 'refs/tags/release']));
  assert.equal(await incompatibleName.resolve('o/r', 'refs/tags/release'), SHA);
  assert.deepEqual(incompatibleName.calls[1], ['git', 'ls-remote', fallbackRemote, 'refs/tags/release', 'refs/tags/release^{}']);
});

test('Git fallback resolves only the current exact pull head, never the pull merge ref', async () => {
  for (const ref of ['#42', 'pull/42', 'refs/pull/42/head']) {
    const f = fallbackFixture(refs([ALT_SHA, 'refs/pull/42/merge'], [SHA, 'refs/pull/42/head']));
    assert.equal(await f.resolve('o/r', ref), SHA);
    assert.deepEqual(f.calls, [
      ['gh', 'api', 'repos/o/r/pulls/42', '--jq', '.head.sha'],
      ['git', 'ls-remote', fallbackRemote, 'refs/pull/42/head'],
    ]);
  }
  const mergeOnly = fallbackFixture(refs([ALT_SHA, 'refs/pull/42/merge']));
  await assert.rejects(mergeOnly.resolve('o/r', '#42'), { code: 'base_unresolved' });
});

test('Git fallback refuses malformed, duplicate, incomplete and unrelated replies', async () => {
  for (const [ref, response] of [
    ['release', refs([ALT_SHA, 'refs/heads/other'])],
    ['release', refs([SHA, 'refs/heads/release'], [SHA, 'refs/heads/release'])],
    ['release', SHA + '\n'],
    ['release', refs(['not-a-full-object-id', 'refs/heads/release'])],
    ['release', refs([ALT_SHA, 'refs/tags/release^{}'])],
    ['release', refs([SHA, 'refs/heads/release'], [ALT_SHA, 'refs/tags/release^{}'])],
    ['release', refs([SHA, 'refs/heads/release']) + 'unparseable extra line\n'],
    ['refs/heads/unknown', ''],
    [undefined, refs([SHA, 'refs/heads/main'])],
    ['deadbeef', refs([SHA, 'refs/heads/deadbeef'])],
  ]) {
    const f = fallbackFixture(response);
    await assert.rejects(f.resolve('o/r', ref), { code: 'base_unresolved' });
  }
});

test('GitHub full-SHA response remains authoritative and invalid input starts neither command', async () => {
  const f = fallbackFixture(null, SHA.toUpperCase() + '\n');
  assert.equal(await f.resolve('o/r', 'deadbeef'), SHA);
  assert.deepEqual(f.calls, [['gh', 'api', 'repos/o/r/commits/deadbeef', '--jq', '.sha']]);
  const invalid = fallbackFixture(null);
  await assert.rejects(invalid.resolve('invalid repo', 'main'), { code: 'invalid_repo' });
  await assert.rejects(invalid.resolve('o/r', '--danger'), { code: 'invalid_base' });
  assert.deepEqual(invalid.calls, []);
});



test('a plain repository request gets a full commit, the whole repository and host tests', async () => {
  const { args, filled } = await completeRequest({ repo: 'o/r', assignment: { request_id: 'plain_request_01', inputs: [], execution_scope: 'implementation' } }, { resolve });
  assert.equal(args.base, SHA);
  assert.deepEqual(args.assignment.scope_paths, ['.']);
  assert.equal(args.execution, 'host');
  assert.equal(filled.length, 3);
});

test('explicit choices are kept, and a read-only job is not given host execution', async () => {
  const explicit = { repo: 'o/r', base: SHA, execution: 'worker', assignment: { inputs: [], scope_paths: ['src'], execution_scope: 'implementation' } };
  assert.deepEqual((await completeRequest(explicit, { resolve })).filled, []);
  const read = await completeRequest({ assignment: { inputs: [{ github_repo: 'o/r', base_sha: 'main' }], execution_scope: 'read-only' } }, { resolve });
  assert.equal(read.args.assignment.inputs[0].base_sha, SHA);
  assert.equal(read.args.execution, undefined);
  const attached = await completeRequest({ local_context_file: 'a.md', repo: 'o/r', base: SHA, assignment: { inputs: [], execution_scope: 'implementation' } }, { resolve });
  assert.equal(attached.args.assignment.scope_paths, undefined);
});

test('a read-only request leaves scope to the bridge, and a build that only adds files gets the whole repository', async () => {
  // An explicit "." reads every file and is refused when the repository holds a secret file; left out, the bridge withholds them.
  const read = await completeRequest({ repo: 'o/r', assignment: { request_id: 'whole_repo_review_01', inputs: [], execution_scope: 'read-only' } }, { resolve });
  assert.equal(read.args.assignment.scope_paths, undefined);
  assert.ok(read.filled.includes('scope_paths: whole repository (secret files stay withheld)'));
  const head = await completeRequest({ repo: 'o/r', base: '#12', assignment: { request_id: 'pr_head_review_01', inputs: [], execution_scope: 'read-only', scope_paths: [] } }, { resolve });
  assert.equal(head.args.base, SHA);
  assert.equal(head.args.assignment.scope_paths, undefined);
  const adds = await completeRequest({ repo: 'o/r', assignment: { request_id: 'new_files_01', inputs: [], execution_scope: 'implementation', output_paths: ['docs/new.md'] } }, { resolve });
  assert.deepEqual(adds.args.assignment.scope_paths, ['.']);
  assert.deepEqual(adds.args.assignment.output_paths, ['docs/new.md']);
});

test('M-509 the default branch is read once, name and commit together, from GitHub or from one ls-remote --symref', async () => {
  const api = fallbackFixture(null, 'trunk ' + SHA.toUpperCase() + '\n', 'resolveGithubDefaultBranch');
  // The resolver runs in its own realm: copy its answer before comparing.
  assert.deepEqual({ ...await api.resolve('o/r') }, { branch: 'trunk', sha: SHA });
  assert.equal(api.calls.length, 1);
  assert.deepEqual(api.calls[0].slice(0, 7), ['gh', 'api', 'graphql', '-f', 'owner=o', '-f', 'name=r']);
  const symref = 'ref: refs/heads/release/2\tHEAD\n' + SHA + '\tHEAD\n';
  for (const ghReply of [null, '../x ' + SHA + '\n', 'trunk not-a-sha\n']) {
    const git = fallbackFixture(symref, ghReply, 'resolveGithubDefaultBranch');
    assert.deepEqual({ ...await git.resolve('o/r') }, { branch: 'release/2', sha: SHA }, String(ghReply));
    assert.deepEqual(git.calls[1], ['git', 'ls-remote', '--symref', fallbackRemote, 'HEAD']);
  }
  // No name (a remote without a symref row), no commit, or nothing at all: unresolved, never a guess.
  for (const rows of [SHA + '\tHEAD\n', 'ref: refs/heads/main\tHEAD\n', null]) {
    await assert.rejects(fallbackFixture(rows, null, 'resolveGithubDefaultBranch').resolve('o/r'), { code: 'base_unresolved' });
  }
  const invalid = fallbackFixture(null, null, 'resolveGithubDefaultBranch');
  await assert.rejects(invalid.resolve('invalid repo'), { code: 'invalid_repo' });
  assert.deepEqual(invalid.calls, []);
});

test('M-509 an implementation job that names no base branch gets the default branch name as its base; a named branch is kept', async () => {
  const MAIN = 'd'.repeat(40);
  const lookups = [];
  const defaultBranch = async repo => { lookups.push(repo); assert.equal(repo, 'o/r'); return { branch: 'trunk', sha: MAIN }; };
  const build = extra => ({ repo: 'o/r', ...extra, assignment: { inputs: [], execution_scope: 'implementation' } });
  // No revision: the default branch's commit and name come from the one lookup, and the requester is told which base was chosen.
  const plain = await completeRequest(build({}), { resolve: async () => { throw new Error('the default branch is read once'); }, defaultBranch });
  assert.equal(plain.args.base, MAIN); assert.equal(plain.args.base_ref, 'trunk');
  assert.ok(plain.filled.includes('base_ref: o/r default branch -> trunk (the pull request base)'), plain.filled.join('; '));
  // A full commit SHA is kept as sent; the default branch's name is still frozen as its base.
  const commit = await completeRequest(build({ base: SHA.toUpperCase() }), { resolve, defaultBranch });
  assert.equal(commit.args.base, SHA); assert.equal(commit.args.base_ref, 'trunk');
  // A named branch is kept, and the default branch is never read for it.
  lookups.length = 0;
  const named = await completeRequest(build({ base: 'release' }), { resolve, defaultBranch });
  assert.equal(named.args.base_ref, 'release'); assert.deepEqual(lookups, []);
  // A pull request names a revision, not a base branch: nothing is filled.
  assert.equal((await completeRequest(build({ base: '#12' }), { resolve, defaultBranch })).args.base_ref, undefined);
  // A read-only job never publishes: nothing is looked up or filled.
  const read = await completeRequest({ repo: 'o/r', base: SHA, assignment: { inputs: [], execution_scope: 'read-only' } }, { resolve, defaultBranch });
  assert.equal(read.args.base_ref, undefined); assert.deepEqual(lookups, []);
  // An unreadable default branch admits the job without a base: the commit still comes from the resolver.
  const offline = async () => { throw Object.assign(new Error('offline'), { code: 'base_unresolved' }); };
  const none = await completeRequest(build({}), { resolve, defaultBranch: offline });
  assert.equal(none.args.base, SHA); assert.equal(Object.hasOwn(none.args, 'base_ref'), false);
  // The same rule for a job that names its repository in inputs.
  const inputs = await completeRequest({ assignment: { inputs: [{ github_repo: 'o/r', base_sha: SHA }], execution_scope: 'implementation' } }, { resolve, defaultBranch });
  assert.deepEqual(inputs.args.assignment.inputs, [{ github_repo: 'o/r', base_sha: SHA, base_ref: 'trunk' }]);
  // A caller that brings its own resolver and no lookup gets none: nothing reaches GitHub behind a test's back.
  assert.equal((await completeRequest(build({ base: SHA }), { resolve })).args.base_ref, undefined);
});

test('a refusal the bridge answered is reported as declined, not uncertain', () => {
  const error = { kind: 'http', http_status: 400, request_certainty: 'declined', verdict: 'reject', reasons: [{ code: 'refused' }] };
  const fields = requesterErrorFields(error, { mutationSent: true, action: 'submit' });
  assert.equal(fields.request_certainty, 'declined');
  assert.equal(fields.code, 'owner_request_refused');
});

test('recovering a job the bridge never stored says so and that resubmitting is safe', async () => {
  const route = createRequesterWorkRoute({
    credential: () => 'owner-token',
    call: async path => {
      assert.match(path, /^\/get\?id=never_stored_01&peek=1&receive=recover&reader=[^&]+&subagent_id=sg_/);
      throw Object.assign(new Error('no job'), { kind: 'http', http_status: 404, code: 'unknown_request' });
    },
  });
  const reply = await route('dalan_work_recover', { subagent_id: 'sg_' + 'a'.repeat(43), request_id: 'never_stored_01' });
  assert.equal(reply.isError, undefined);
  assert.equal(reply.structuredContent.status, 'not_found');
  assert.equal(reply.structuredContent.request_certainty, 'absent');
  assert.equal(reply.structuredContent.requester_advice[0].code, 'unknown_request');
});

test('an unresolvable base refuses before anything is sent', async () => {
  let sent = 0;
  const route = createRequesterWorkRoute({ credential: () => 't', call: async () => { sent++; return {}; },
    complete: args => completeRequest(args, { resolve }) });
  const reply = await route('dalan_work_offer', { repo: 'o/r', base: 'missing', assignment: { schema_version: 1, request_id: 'unresolved_01', brief: 'x', inputs: [], expected_output: 'y', execution_scope: 'read-only' } });
  assert.equal(reply.isError, true);
  assert.equal(reply.structuredContent.code, 'base_unresolved');
  assert.equal(reply.structuredContent.request_certainty, 'not_sent');
  assert.equal(sent, 0);
});

test('a pull request number is a valid base reference', async () => {
  const seen = [];
  const { args } = await completeRequest({ repo: 'o/r', base: '#42', assignment: { inputs: [], execution_scope: 'implementation' } }, { resolve: async (repo, ref) => { seen.push(ref); return SHA; } });
  assert.deepEqual(seen, ['#42']);
  assert.equal(args.base, SHA);
});

test('a plain implementation offer is marked so the owner\'s landing tools open a pull request for it', async () => {
  const sent = [];
  const route = createRequesterWorkRoute({ credential: () => 'owner-token',
    call: async (path, { payload: body } = {}) => { sent.push({ path, body }); if (path === '/submit') return { subagent_id: body.subagent_id, request_id: body.assignment.request_id, status: 'queued' }; const handle = new URLSearchParams(path.split('?')[1]).get('id'); return { subagent_id: handle, work: [] }; },
    complete: args => completeRequest(args, { resolve }) });
  await route('dalan_work_offer', { repo: 'o/r', assignment: { schema_version: 1, request_id: 'plain_change_01', brief: 'Fix the typo.', inputs: [], expected_output: 'A patch.', execution_scope: 'implementation' } });
  const submit = sent.find(s => s.path === '/submit');
  assert.deepEqual(submit?.body?.meta, { objective_key: 'plain-request' });
  sent.length = 0;
  await route('dalan_work_offer', { repo: 'o/r', base: SHA, execution: 'worker', assignment: { schema_version: 1, request_id: 'explicit_change_01', brief: 'Fix it.', inputs: [], scope_paths: ['src'], expected_output: 'A patch.', execution_scope: 'implementation' } });
  assert.equal(sent.find(s => s.path === '/submit')?.body?.meta, undefined);
});

test('a job with no single pinned repository is refused with a named reason the asker can act on', async () => {
  const { reasonsFromError } = await import('./work-order.mjs');
  const [reason] = reasonsFromError(new Error('one pinned GitHub input required'));
  assert.equal(reason.code, 'missing_inputs');
  const fields = requesterErrorFields({ kind: 'http', http_status: 400, request_certainty: 'declined', verdict: reason.verdict, reasons: [reason] }, { mutationSent: true, action: 'submit' });
  assert.equal(fields.cause_code, 'missing_inputs');
  assert.notEqual(fields.error, 'No supported refusal detail was returned.');
});

test('only the plain read-only shape loses scope_paths; other read-only jobs and unknown kinds keep the whole repository, and a malformed scope is left to the bridge', async () => {
  const fill = async assignment => (await completeRequest({ repo: 'o/r', base: SHA, assignment: { inputs: [], ...assignment } }, { resolve })).args.assignment;
  assert.equal((await fill({ execution_scope: 'read-only' })).scope_paths, undefined);
  assert.deepEqual((await fill({ execution_scope: 'read-only', read_paths: ['docs'] })).scope_paths, ['.']);
  assert.deepEqual((await fill({ execution_scope: 'read-only', output_paths: ['notes.md'] })).scope_paths, ['.']);
  assert.deepEqual((await fill({ execution_scope: 'read-only', protocol: 'x' })).scope_paths, ['.']);
  assert.deepEqual((await fill({})).scope_paths, ['.']);
  assert.equal((await fill({ execution_scope: 'read-only', scope_paths: 'src' })).scope_paths, 'src');
});

test('a repository named by a branch is pinned to its commit before it is sent', async () => {
  const seen = [];
  const pin = async (repo, ref) => { seen.push([repo, ref]); if (ref === 'gone') throw Object.assign(new Error('nope'), { code: 'base_unresolved' }); return SHA; };
  const { inputs, filled } = await pinRepositoryInputs([
    { kind: 'repo', repo: 'https://github.com/o/r.git', ref: 'main' },
    { repo: 'o/r', ref: 'C'.repeat(40) },
    { github_repo: 'o/r', base_sha: 'main', head_sha: 'feature' },
    { github_repo: 'o/r', base_sha: SHA },
    { revision: 'abc' },
    { kind: 'repo', repo: 'o/r', ref: 'main', note: 'x' },
  ], { resolve: pin });
  // A branch name is pinned to its commit and kept beside it as base_ref, the branch the work was made on (W3-09, W3-11).
  assert.deepEqual(inputs, [
    { github_repo: 'o/r', base_sha: SHA, base_ref: 'main' },
    { github_repo: 'o/r', base_sha: 'c'.repeat(40) },
    { github_repo: 'o/r', base_sha: SHA, head_sha: SHA, base_ref: 'main' },
    { github_repo: 'o/r', base_sha: SHA },
    // Not a repository entry this tool can read: passed on for the bridge to refuse with its fix.
    { revision: 'abc' },
    { kind: 'repo', repo: 'o/r', ref: 'main', note: 'x' },
  ]);
  assert.deepEqual(seen, [['o/r', 'main'], ['o/r', 'main'], ['o/r', 'feature']]);
  assert.equal(filled.length, 3);
  await assert.rejects(pinRepositoryInputs([{ kind: 'repo', repo: 'o/r', ref: 'gone' }], { resolve: pin }), { code: 'base_unresolved' });
});

test('a full SHA in uppercase is lowercased; a pin that is not a string is left for the bridge to refuse', async () => {
  const pin = async () => { throw new Error('a full SHA must not be resolved'); };
  const upper = SHA.toUpperCase();
  const { inputs, filled } = await pinRepositoryInputs([
    { github_repo: 'o/r', base_sha: upper },
    { github_repo: 'o/r', base_sha: upper, head_sha: upper },
    { github_repo: 'o/r', base_sha: SHA, head_sha: upper },
    { github_repo: 'o/r', base_sha: SHA, head_sha: null },
    { github_repo: 'o/r', base_sha: 7 },
  ], { resolve: pin });
  assert.deepEqual(inputs, [
    { github_repo: 'o/r', base_sha: SHA },
    { github_repo: 'o/r', base_sha: SHA, head_sha: SHA },
    { github_repo: 'o/r', base_sha: SHA, head_sha: SHA },
    { github_repo: 'o/r', base_sha: SHA, head_sha: null },
    { github_repo: 'o/r', base_sha: 7 },
  ]);
  assert.equal(filled.length, 0);
  // Mixed: one resolved, one already pinned; an unresolvable one fails the whole list, so nothing partial is sent.
  const mixed = await pinRepositoryInputs([{ github_repo: 'o/r', base_sha: 'main' }, { github_repo: 'o/r', base_sha: upper }], { resolve: async () => SHA });
  assert.deepEqual(mixed.inputs, [{ github_repo: 'o/r', base_sha: SHA, base_ref: 'main' }, { github_repo: 'o/r', base_sha: SHA }]);
  await assert.rejects(pinRepositoryInputs([{ github_repo: 'o/r', base_sha: upper }, { kind: 'repo', repo: 'o/r', ref: 'gone' }],
    { resolve: async () => { throw Object.assign(new Error('nope'), { code: 'base_unresolved' }); } }), { code: 'base_unresolved' });
  const top = await completeRequest({ repo: 'o/r', base: upper }, { resolve: pin });
  assert.equal(top.args.base, SHA);
});

test('the offer preflight treats the older repository entry as a repository', () => {
  const alias = { kind: 'repo', repo: 'o/r', ref: 'main' };
  const offer = (inputs, extra = {}) => workOfferRepositoryRefusal({ assignment: { inputs, ...extra } });
  assert.equal(offer([alias], { scope_paths: ['src'] }), null);
  assert.equal(offer([{ repo: 'o/r' }], { read_paths: ['README.md'] }), null);
  assert.equal(offer([alias, { github_repo: 'o/r', base_sha: SHA }])?.code, 'multiple_repository_inputs');
  assert.equal(workOfferRepositoryRefusal({ repo: 'o/r', assignment: { inputs: [alias] } })?.code, 'invalid_repository_inputs');
  // An entry that is not the older shape still needs a repository before scoped work is sent.
  assert.equal(offer([{ kind: 'repo', repo: 'o/r', ref: 'main', note: 'x' }], { scope_paths: ['src'] })?.code, 'invalid_repository_inputs');
});

test('a re-reserve refuses when audience or qualification receipt changed, not when only the credential rotated', () => {
  const stored = { forge: 'github.com', base: { repo_id: 1 }, head: { repo_id: 1 }, policy_revision: null, base_advance: 'refuse',
    publisher: { principal: 'Bot', credential_id: 'cred-1' }, audience: { visibility: 'private' }, qualification: { receipt_id: 'receipt-1' } };
  assert.deepEqual(bindingMismatch(stored, structuredClone(stored)), []);
  const changed = (mutate) => { const fresh = structuredClone(stored); mutate(fresh); return bindingMismatch(stored, fresh); };
  assert.deepEqual(changed(f => { f.audience.visibility = 'public'; }), ['audience.visibility']);
  assert.deepEqual(changed(f => { f.qualification.receipt_id = 'receipt-2'; }), ['qualification.receipt_id']);
  assert.deepEqual(changed(f => { f.publisher.credential_id = 'cred-2'; }), []);
});
