import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { requesterRepositoryAllowance } from './requester-repo-policy.mjs';
import { runInNewContext } from 'node:vm';
import { completeRequest, pinRepositoryInputs, resolveGithubCommit } from './requester-defaults.mjs';
import { requesterErrorFields } from './requester-advice.mjs';
import { createRequesterWorkRoute, handleFrame, workOfferRepositoryRefusal } from './mcp-stdio.mjs';
import { isCommitSha } from './assignment-input.mjs';
import { callerHome } from './default-home.mjs';
import { ghLoginHome } from './gh-env.mjs';
import { neverAsk } from './git-env.mjs';
import { bindingMismatch, validPrBase } from './publication-binding.mjs';

const SHA = 'b'.repeat(40);
const resolve = async (repo, ref) => { assert.equal(repo, 'o/r'); return ref === 'missing' ? Promise.reject(Object.assign(new Error('nope'), { code: 'base_unresolved' })) : SHA; };
// Use the actual resolver source with an inert replacement for its only process-launch import.
// Even a regression in fallback arguments cannot start gh, Git, a shell or a network connection.
function fallbackFixture(gitRows, ghReply = null, { ghStderr = '', gitStderr = '', killed = false } = {}) {
  const source = readFileSync(new URL('./requester-defaults.mjs', import.meta.url), 'utf8');
  const importLine = "import { execFile } from 'node:child_process';";
  const shaImport = "import { isCommitSha } from './assignment-input.mjs';";
  const baseImport = "import { validPrBase } from './publication-binding.mjs';";
  const policyImport = "import { requesterRepositoryAllowance } from './requester-repo-policy.mjs';";
  const envImports = /^import \{ (?:callerHome|ghLoginHome|neverAsk) \} from .*$/gm;
  const localImport = "import { completeShortCommit, inspectLocalWork, shownFolder, workingTreeDiff, INPUT_PATCH_MAX_BYTES } from './local-work.mjs';";
  assert.equal(source.split(importLine).length, 2);
  assert.equal(source.split(shaImport).length, 2);
  assert.equal(source.split(baseImport).length, 2);
  assert.equal(source.split(localImport).length, 2);
  const calls = [];
  const execFile = (file, args, _options, callback) => {
    calls.push([file, ...args]);
    assert.ok(file === 'gh' || file === 'git');
    const reply = file === 'gh' ? (typeof ghReply === 'function' ? ghReply(args) : ghReply) : typeof gitRows === 'function' ? gitRows(args, _options) : gitRows;
    callback(reply === null ? Object.assign(new Error('fixture command unavailable'), { killed }) : null, file === 'gh' && ghStderr.startsWith('HTTP/') ? ghStderr : reply, file === 'gh' ? ghStderr : gitStderr);
  };
  const { resolve, change } = runInNewContext(
    source.replace(envImports, '').replace(importLine, '').replace(shaImport, '').replace(baseImport, '').replace(policyImport, '').replace(localImport, '').replace(/^export /gm, '') + '\n({ resolve: resolveGithubCommit, change: resolveGithubPullRequestChange });',
    { execFile, isCommitSha, validPrBase, completeShortCommit: async () => null, callerHome, ghLoginHome, neverAsk, process: { env: {} } },
  );
  return { calls, resolve, change };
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
      ['gh', 'api', 'repos/o/r/pulls/42', '--include', '--jq', '.head.sha'],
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

test('without internet the message blames the connection, not the name, and keeps the code', async () => {
  const offline = { ghStderr: 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com', gitStderr: "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com" };
  for (const [ref, named] of [[undefined, 'the default branch'], ['main', 'main'], ['#42', '#42'], ['deadbeef', 'deadbeef']]) {
    await assert.rejects(fallbackFixture(null, null, offline).resolve('o/r', ref), error => {
      assert.equal(error.message, `could not reach GitHub from this computer, so Dalan could not look up ${named} of o/r`);
      assert.deepEqual([error.code, error.unreachable], ['base_unresolved', true]);
      return true;
    });
  }
  // gh that is not signed in says so without the network; git then shows that there is none.
  await assert.rejects(fallbackFixture(null, null, { ...offline, ghStderr: 'To get started with GitHub CLI, please run:  gh auth login' }).resolve('o/r', 'main'), { unreachable: true }, 'not signed in and offline');
  await assert.rejects(fallbackFixture(null, null, { killed: true }).resolve('o/r', 'main'), { unreachable: true }, 'a lookup that ran out of time');
  // GitHub answered: the name is the problem, whatever the other command said.
  for (const [rows, stderr] of [['', offline], [null, { ...offline, gitStderr: 'remote: Repository not found.' }]]) {
    await assert.rejects(fallbackFixture(rows, null, stderr).resolve('o/r', 'main'), error => {
      assert.match(error.message, /^could not resolve main of o\/r to a pushed commit/);
      assert.equal(error.unreachable, undefined);
      return true;
    });
  }
});

test('GitHub full-SHA response remains authoritative and invalid input starts neither command', async () => {
  const f = fallbackFixture(null, SHA.toUpperCase() + '\n');
  assert.equal(await f.resolve('o/r', 'deadbeef'), SHA);
  assert.deepEqual(f.calls, [['gh', 'api', 'repos/o/r/commits/deadbeef', '--include', '--jq', '.sha']]);
  const invalid = fallbackFixture(null);
  await assert.rejects(invalid.resolve('invalid repo', 'main'), { code: 'invalid_repo' });
  await assert.rejects(invalid.resolve('o/r', '--danger'), { code: 'invalid_base' });
  assert.deepEqual(invalid.calls, []);
});



test('a plain repository request gets a full commit, the whole repository without choosing host execution', async () => {
  const { args, filled } = await completeRequest({ repo: 'o/r', assignment: { request_id: 'plain_request_01', inputs: [], execution_scope: 'implementation' } }, { resolve, localWork: async () => ({ inspected: false, reason: 'other_folder', folder: '/x' }) });
  assert.equal(args.base, SHA);
  assert.deepEqual(args.assignment.scope_paths, ['.']);
  assert.equal(args.execution, undefined);
  assert.equal(filled.length, 2);
});

const HEAD = 'd'.repeat(40);
const holding = (extra, same = true) => async () => ({ inspected: true, folder: '/work/r', head: HEAD, changed: [], commits: 0, untracked: [], submodules: [],
  branch: 'main', pushedBranch: true, defaultBranch: 'main', sameTree: async () => same, committed: async () => ['src/b.js'], ...extra });
const diffOf = extra => async () => ({ inspected: true, folder: '/work/r', base: SHA, files: ['src/a.js'], binary: [], submodules: [], untracked: ['notes.txt'], patch: 'diff --git a/src/a.js b/src/a.js\n', bytes: 40, ...extra });

test('a send with no revision that would leave work out is not sent: the reply names the folder, the work and the choices', async () => {
  const localWork = holding({ changed: ['src/a.js'], commits: 2, untracked: ['notes.txt'], branch: 'fix', pushedBranch: true });
  const top = value => `base "${value}"`, entry = key => value => `"${key}": "${value}" in assignment.inputs`;
  for (const [input, choice] of [
    [{ repo: 'o/r', assignment: { inputs: [], execution_scope: 'read-only' } }, top],
    [{ assignment: { inputs: [{ github_repo: 'o/r' }], execution_scope: 'read-only' } }, entry('base_sha')],
    [{ assignment: { inputs: [{ kind: 'repo', repo: 'o/r' }], execution_scope: 'read-only' } }, entry('ref')],
  ]) {
    const width = choice('working-tree').length + 2, line = (value, words) => `  ${choice(value).padEnd(width)}${words}`;
    await assert.rejects(completeRequest(input, { resolve: async () => assert.fail('nothing is resolved'), localWork,
      workingTree: async () => assert.fail('no diff is read to say what the choices are') }), error => {
      assert.equal(error.code, 'build_input_unpublished');
      assert.equal(error.request_certainty, 'not_sent');
      assert.equal(error.message, [
        'Not sent. Your folder /work/r has work that the job would not include: 2 commits, 1 file with uncommitted changes, 1 new file.',
        'Ask your user which one they want, then send again with it:',
        line('main', 'without that work'),
        line('fix', 'what GitHub has on your branch fix'),
        line('working-tree', 'with it: src/a.js, src/b.js'),
        '  Not included: notes.txt (new; git does not track it, so it is never sent)',
        '  To include a new file, add and commit it, or name what the job needs in the text.',
      ].join('\n'));
      return true;
    });
  }
  // A person at a command line is not told to ask a user.
  await assert.rejects(completeRequest({ repo: 'o/r' }, { resolve, localWork, say: value => `--base ${value}` }),
    error => /Send again with one of these:\n  --base main /.test(error.message) && !/Ask your user/.test(error.message));
  // A code change cannot carry a diff, so the second choice is to push.
  await assert.rejects(completeRequest({ repo: 'o/r', assignment: { inputs: [], execution_scope: 'implementation' } },
    { resolve, localWork, workingTree: async () => assert.fail('no diff is read for a change') }), /push your branch, then base "fix"  with your commits/);
});

test('a send from a folder with no work of its own says only what differs, and another folder says nothing', async () => {
  const input = { repo: 'o/r' };
  const base = async localWork => {
    const sent = await completeRequest(input, { resolve, localWork });
    assert.equal(sent.args.base, SHA);
    return sent.filled.filter(line => line.startsWith('base:') && !line.startsWith('base: default branch'));
  };
  assert.deepEqual(await base(holding()), [], 'the same files: nothing to say');
  assert.deepEqual(await base(holding({}, false)), [`base: The job uses main at ${SHA.slice(0, 7)}; your folder is at ddddddd`]);
  assert.deepEqual(await base(holding({ branch: 'fix' }, false)), [`base: The job uses main at ${SHA.slice(0, 7)}; your folder is at ddddddd; base "fix" uses your branch`]);
  assert.deepEqual(await base(async () => ({ inspected: false, folder: '/elsewhere', reason: 'other_folder' })), []);
  for (const [reason, why] of [['too_slow', 'it took too long'], ['unreadable', 'git could not read it']])
    assert.deepEqual(await base(async () => ({ inspected: false, folder: '/work/r', reason })),
      [`base: Dalan could not look at your folder, so it does not know whether something is missing (${why})`]);
  assert.match((await base(holding({ submodules: ['vendor/lib'] })))[0], /vendor\/lib \(submodule\): Dalan does not look inside/);
});

test('untracked files alone do not stop a send: they are named as files the worker does not see', async () => {
  const sent = await completeRequest({ repo: 'o/r' }, { resolve, localWork: holding({ untracked: ['notes.txt', 'scratch/'] }) });
  assert.equal(sent.args.base, SHA);
  assert.ok(sent.filled.includes('base: the worker does not see notes.txt, scratch/ in /work/r (git does not track them). ' +
    'To include one, commit and push it and start the job from that branch, or put what the job needs in the text.'), sent.filled.join('\n'));
  // A new folder is counted as a folder.
  await assert.rejects(completeRequest({ repo: 'o/r' }, { resolve, localWork: holding({ changed: ['a'], untracked: ['notes.txt', 'scratch/'] }) }),
    { message: /1 file with uncommitted changes, 1 new file, 1 new folder\./ });
});

test('a repeat of a job the bridge has is not stopped by what the folder holds now', async () => {
  const localWork = holding({ changed: ['src/a.js'] });
  const sent = await completeRequest({ repo: 'o/r' }, { resolve, localWork, accepted: async () => true });
  assert.equal(sent.args.base, SHA);
  await assert.rejects(completeRequest({ repo: 'o/r' }, { resolve, localWork, accepted: async () => false }), { code: 'build_input_unpublished' });
  // A diff that can no longer be built for it says that the job exists, not only that nothing was sent.
  await assert.rejects(completeRequest({ repo: 'o/r', base: 'working-tree' }, { resolve, workingTree: diffOf({ tooLarge: true }), accepted: async () => true }),
    { message: /already has a job with this ID/ });
});

test('a send in a preview, or with only changes that are not text, claims nothing it did not do', async () => {
  const lines = async (extra, local = {}) => (await completeRequest({ repo: 'o/r', base: 'working-tree' }, { resolve, workingTree: diffOf(extra), ...local })).filled.join('\n');
  assert.match(await lines({}, { preview: true }), /the job would carry your changes to src\/a\.js/);
  assert.doesNotMatch(await lines({}, { preview: true }), /\bsent your/);
  const binary = await lines({ files: [], binary: ['logo.bin'], patch: '', bytes: 0 });
  assert.match(binary, /no change that can travel as text/);
  assert.doesNotMatch(binary, /nothing tracked differs/);
});

test('base "working-tree" sends the pushed base and the diff, for a read-only job only', async () => {
  for (const input of [
    { repo: 'o/r', base: 'working-tree', assignment: { inputs: [], execution_scope: 'read-only' } },
    { assignment: { inputs: [{ github_repo: 'o/r', base_sha: 'working-tree' }], execution_scope: 'read-only' } },
    { assignment: { inputs: [{ repo: 'o/r', ref: 'working-tree' }], execution_scope: 'read-only' } },
  ]) {
    const { args, filled, excludeSensitive } = await completeRequest(input, { resolve: async () => assert.fail('the base is already a commit'), workingTree: diffOf() });
    assert.deepEqual(args.assignment.inputs, [{ github_repo: 'o/r', base_sha: SHA, head_sha: SHA, input_patch: 'diff --git a/src/a.js b/src/a.js\n' }]);
    assert.deepEqual(args.assignment.scope_paths, ['.']);
    assert.equal(args.repo, undefined);
    assert.equal(excludeSensitive, true);
    assert.ok(filled.some(line => line.startsWith('base: working-tree of /work/r ->')), filled.join('\n'));
    assert.ok(filled.includes('Not included: notes.txt (new; git does not track it, so it is never sent)'));
    assert.ok(filled.some(line => line.endsWith('; the job carries your changes to src/a.js (1 KB)')), filled.join('\n'));
  }
  const ask = (extra, assignment = { inputs: [], execution_scope: 'read-only' }) => completeRequest({ repo: 'o/r', base: 'working-tree', assignment }, { resolve, workingTree: diffOf(extra) });
  await assert.rejects(ask({}, { inputs: [], execution_scope: 'implementation' }), { code: 'working_tree_read_only' });
  await assert.rejects(ask({ tooLarge: true, bytes: 300000 }), { code: 'input_patch_too_large', message: /293 KB; a job carries at most 256 KB\. Push a branch instead/ });
  await assert.rejects(ask({ inspected: false, reason: 'other_folder' }), { code: 'working_tree_unavailable' });
  await assert.rejects(completeRequest({ assignment: { inputs: [{ github_repo: 'o/r', base_sha: 'working-tree', input_patch: 'x' }] } }, { resolve }), { code: 'working_tree_unavailable' });
});

const NOT_LOOKED = 'Dalan did not look at changes that are not committed, because this repository has its own Git filter setting.';
test('with a filter of the repository: working-tree is not offered and is refused, and a send says what was not looked at', async () => {
  const sent = await completeRequest({ repo: 'o/r' }, { resolve, localWork: holding({ unread: 'own_filter' }) });
  assert.ok(sent.filled.includes(`base: ${NOT_LOOKED}`), sent.filled.join('\n'));
  await assert.rejects(completeRequest({ repo: 'o/r' }, { resolve, localWork: holding({ unread: 'own_filter', commits: 1, branch: 'fix' }) }), error => {
    assert.doesNotMatch(error.message, /working-tree/);
    assert.match(error.message, /push your branch, then base "fix"/);
    assert.ok(error.message.includes(NOT_LOOKED));
    return true;
  });
  await assert.rejects(completeRequest({ repo: 'o/r', base: 'working-tree' }, { resolve, workingTree: diffOf({ inspected: false, reason: 'own_filter' }) }),
    { code: 'working_tree_unavailable', message: 'Not sent. This repository has its own Git filter setting, so Dalan cannot send your folder\'s work as it would be stored. Push a branch and send that.' });
});

test('where the settings could not be read, that is the reason given, never a filter', async () => {
  const why = 'Dalan could not read this repository\'s Git settings, so it did not look at changes that are not committed.';
  const sent = await completeRequest({ repo: 'o/r' }, { resolve, localWork: holding({ unread: 'settings_unread' }) });
  assert.ok(sent.filled.includes(`base: ${why}`), sent.filled.join('\n'));
  await assert.rejects(completeRequest({ repo: 'o/r' }, { resolve, localWork: holding({ unread: 'settings_unread', commits: 1 }) }),
    error => error.message.includes(why) && !/filter|working-tree/.test(error.message));
  await assert.rejects(completeRequest({ repo: 'o/r', base: 'working-tree' }, { resolve, workingTree: diffOf({ inspected: false, reason: 'settings_unread' }) }),
    { code: 'working_tree_unavailable', message: `Not sent. ${why} Push a branch and send that.` });
});

test('with something staged in a filtered repository, what was not looked at is what is not staged', async () => {
  await assert.rejects(completeRequest({ repo: 'o/r' }, { resolve, localWork: holding({ unread: 'own_filter', changed: ['a'] }) }),
    { message: /look at changes that are not staged, because this repository has its own Git filter setting\./ });
});

test('a refused working-tree is answered in the words of the caller', async () => {
  const refusals = [{ tooLarge: true, bytes: 999999 }, { notText: true }, { inspected: false, reason: 'other_folder' },
    { inspected: false, reason: 'nothing_pushed' }, { inspected: false, reason: 'unreadable' }];
  for (const extra of refusals) for (const [say, words] of [[undefined, /base "(?:BRANCH|working-tree)"/], [value => `--base ${value}`, /--base (?:BRANCH|working-tree)/]])
    await assert.rejects(completeRequest({ repo: 'o/r', base: 'working-tree' }, { resolve, say, workingTree: diffOf(extra) }), error => {
      assert.match(error.message, words, JSON.stringify(extra));
      assert.doesNotMatch(error.message, /assignment\.inputs|base_sha/);
      return true;
    });
});

test('a branch is offered only under a name that a send accepts', async () => {
  const offline = process.env.DALAN_TEST_NO_GITHUB;
  process.env.DALAN_TEST_NO_GITHUB = '1';
  try {
    for (const name of ['fix+1', 'user@fix', '_wip', 'a#1'])
      await assert.rejects(resolveGithubCommit('o/r', name), { code: 'base_unresolved' }, name);
  } finally { if (offline === undefined) delete process.env.DALAN_TEST_NO_GITHUB; else process.env.DALAN_TEST_NO_GITHUB = offline; }
  await assert.rejects(completeRequest({ repo: 'o/r', assignment: { inputs: [], execution_scope: 'implementation' } }, { resolve, localWork: holding({ commits: 1, branch: 'né' }) }), error => {
    assert.doesNotMatch(error.message, /"né"|push your branch/);
    assert.match(error.message, /push your work to a new branch, then base "BRANCH"/);
    return true;
  });
});

test('a job with two repositories is not offered working-tree', async () => {
  const inputs = [{ github_repo: 'o/r' }, { github_repo: 'o/r', base_sha: SHA }];
  await assert.rejects(completeRequest({ assignment: { inputs, execution_scope: 'read-only' } }, { resolve, localWork: holding({ changed: ['a'] }) }), error => {
    assert.doesNotMatch(error.message, /working-tree/);
    assert.match(error.message, /push your work to a new branch/);
    return true;
  });
});

test('with no default branch named by a remote, only HEAD is offered and nobody is told to push main', async () => {
  await assert.rejects(completeRequest({ repo: 'o/r', assignment: { inputs: [], execution_scope: 'implementation' } },
    { resolve, localWork: holding({ commits: 1, defaultBranch: null }) }), error => {
    assert.match(error.message, /base "HEAD"/);
    assert.doesNotMatch(error.message, /"main"|push your branch/);
    assert.match(error.message, /push your work to a new branch, then base "BRANCH"/);
    return true;
  });
});

// Each way a job can name its repository, how the words of a refusal are put into it, and how it is sent.
const CHOSEN = /^  (?:push your (?:branch|work to a new branch), then )?(?:base "([^"]+)"|--base (\S+)|"(base_sha|ref)": "([^"]+)"( in assignment\.inputs)?)(?=\s{2,}|$)/;
const tool = input => completeRequest(input, { resolve, localWork: holding({ changed: ['src/a.js'], commits: 1, branch: 'fix' }), workingTree: diffOf() });
const file = input => pinRepositoryInputs(input.assignment.inputs, { resolve, jobFile: true, localWork: holding({ changed: ['src/a.js'], commits: 1, branch: 'fix' }), workingTree: diffOf() });
const flags = input => completeRequest(input, { resolve, say: value => `--base ${value}`, localWork: holding({ changed: ['src/a.js'], commits: 1, branch: 'fix' }), workingTree: diffOf() });
const FORMS = {
  'tool with repo': [{ repo: 'o/r' }, tool],
  'tool with assignment.inputs': [{ assignment: { inputs: [{ github_repo: 'o/r' }] } }, tool],
  'tool with the older entry': [{ assignment: { inputs: [{ kind: 'repo', repo: 'o/r' }] } }, tool],
  'job file': [{ assignment: { inputs: [{ github_repo: 'o/r' }] } }, file],
  'job file, older form': [{ assignment: { inputs: [{ kind: 'repo', repo: 'o/r' }] } }, file],
  'terminal flags': [{ repo: 'o/r' }, flags],
};
test('every choice a refusal offers, followed word for word, is accepted', async () => {
  for (const [form, [input, send]] of Object.entries(FORMS)) {
    const refused = await send(structuredClone(input)).then(() => assert.fail(`${form}: not refused`), error => error.message);
    const lines = refused.split('\n').map(line => CHOSEN.exec(line)).filter(Boolean);
    assert.ok(lines.length >= 3, `${form}: ${refused}`);
    for (const [line, base, flag, key, value, inInputs] of lines) {
      const next = structuredClone(input), word = (base ?? flag ?? value).replace('BRANCH', 'fix');
      if (base !== undefined || flag !== undefined) { assert.ok(next.repo, `${form}: "${line.trim()}" does not fit this form`); next.base = word; }
      else {
        assert.ok(next.assignment?.inputs?.[0], `${form}: "${line.trim()}" does not fit this form`);
        assert.equal(Boolean(inInputs), send === tool, `${form}: ${line}`);
        next.assignment.inputs[0][key] = word;
      }
      const sent = await send(next).catch(error => assert.fail(`${form}: after "${line.trim()}": ${error.message}`));
      const inputs = sent.inputs ?? sent.args.assignment?.inputs;
      // Sent means the repository is pinned to a full commit.
      assert.match(sent.args?.base ?? inputs[0].base_sha, /^[a-f0-9]{40}$/, `${form}: after "${line.trim()}"`);
    }
  }
});

test('explicit revision skips inspection, including a typed head', async () => {
  const localWork = async () => assert.fail('explicit revision must not inspect working tree');
  for (const input of [
    { repo: 'o/r', base: 'main' },
    { assignment: { inputs: [{ github_repo: 'o/r', base_sha: SHA }] } },
    { assignment: { inputs: [{ github_repo: 'o/r', head_sha: SHA }] } },
    { assignment: { inputs: [{ kind: 'repo', repo: 'o/r', ref: 'main' }] } },
  ]) {
    await completeRequest(input, { resolve, localWork });
  }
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
  const head = await completeRequest({ repo: 'o/r', base: '#12', assignment: { request_id: 'pr_head_review_01', inputs: [], execution_scope: 'read-only', scope_paths: [] } }, { resolve: async () => assert.fail('head-only resolution'),
    resolveChange: async (repo, ref) => { assert.deepEqual([repo, ref], ['o/r', '#12']); return { base_sha: ALT_SHA, head_sha: SHA, files: 12 }; } });
  assert.equal(head.args.repo, undefined);
  assert.equal(head.args.base, undefined);
  assert.deepEqual(head.args.assignment.inputs, [{ github_repo: 'o/r', base_sha: ALT_SHA, head_sha: SHA }]);
  assert.match(head.filled.join('\n'), /base: #12 -> its change, 12 files \(/);
  // Where GitHub does not tell the change, the job still goes out with the head, and the reply says what is missing.
  const without = await completeRequest({ repo: 'o/r', base: '#12', assignment: { request_id: 'pr_head_review_02', inputs: [], execution_scope: 'read-only' } }, { resolve, resolveChange: async () => null });
  assert.equal(without.args.base, SHA);
  assert.match(without.filled.join('\n'), /gets only its finished files/);
  assert.equal(head.args.assignment.scope_paths, undefined);
  const adds = await completeRequest({ repo: 'o/r', assignment: { request_id: 'new_files_01', inputs: [], execution_scope: 'implementation', output_paths: ['docs/new.md'] } }, { resolve });
  assert.deepEqual(adds.args.assignment.scope_paths, ['.']);
  assert.deepEqual(adds.args.assignment.output_paths, ['docs/new.md']);
});

test('the change of a pull request starts at its merge base, not at the tip of the target branch', async () => {
  const tip = 'd'.repeat(40), pull = (more = {}) => JSON.stringify({ base: tip, head: SHA, files: 2, ...more });
  const f = fallbackFixture(null, args => args[1].includes('/pulls/') ? pull() : JSON.stringify({ base: ALT_SHA }));
  assert.deepEqual({ ...await f.change('o/r', '#42') }, { base_sha: ALT_SHA, head_sha: SHA, files: 2 });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1][2], `repos/o/r/compare/${tip}...${SHA}`);
  // No answer, no files, or a head that the target branch already has: there is no change to send.
  for (const reply of [null, 'not json', pull({ files: 0 }), args => args[1].includes('/pulls/') ? pull() : null, args => args[1].includes('/pulls/') ? pull() : JSON.stringify({ base: SHA })])
    assert.equal(await fallbackFixture(null, reply).change('o/r', '#42'), null);
});

test('the change of a pull request keeps to the allowed repositories and to the named paths', async () => {
  const input = { repo: 'o/r', base: '#42', assignment: { inputs: [], execution_scope: 'read-only', scope_paths: ['docs'] } };
  await assert.rejects(completeRequest(input, { allowRepository: () => false, resolveChange: async () => assert.fail('not allowed') }), { code: 'repo_not_allowed' });
  const { args } = await completeRequest(input, { allowRepository: () => true, resolveChange: async () => ({ base_sha: ALT_SHA, head_sha: SHA, files: 1 }) });
  assert.deepEqual(args.assignment.scope_paths, ['docs']);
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

for (const operation of ['offer', 'follow', 'correct']) {
  for (const [kind, sentVersion, echoed, remedy] of [
    ['missing', undefined, null, /Send schema_version 2/],
    ['newer', 9, 9, /dalan service update/],
    ['older', 0, 0, /Send schema_version 2/],
    ['noninteger', 1.5, null, /Send schema_version 2/],
    ['string', 'unexpected format text', null, /Send schema_version 2/],
  ]) {
    test(`MCP work ${operation}: ${kind} schema version refuses before preprocessing`, async () => {
      const calls = [];
      const never = stage => () => {
        calls.push(stage);
        throw new Error('fixture operation unexpectedly reached');
      };
      const route = createRequesterWorkRoute({
        complete: never('completion'), capture: never('context'), credential: never('credential'),
        homeCredential: never('home credential'), savedOwnerCredential: never('saved credential'),
        call: never('transport'), remember: never('remember'),
      });
      const assignment = {
        request_id: 'new_format_fixture', brief: 'Review.', execution_scope: 'read-only',
        inputs: [{ github_repo: 'fixture/repo', base_sha: 'main' }], expected_output: 'Report',
        ...(sentVersion === undefined ? {} : { schema_version: sentVersion }),
      };
      const args = { assignment, ...(operation === 'offer' ? {} : {
        subagent_id: 'sg_' + 'a'.repeat(43), prior_request_id: 'prior_format_fixture',
      }) };
      const reply = await handleFrame({
        id: 1, jsonrpc: '2.0', method: 'tools/call',
        params: { name: 'dalan_work_' + operation, arguments: args },
      }, { requesterWork: route });
      assert.deepEqual(calls, []);
      assert.equal(reply.result.isError, true);
      const { code, error, supported_versions, sent_version, dalan_version, fix, request_certainty, selected_worker } = reply.result.structuredContent;
      assert.equal(code, 'assignment_version_unsupported');
      assert.match(error, /assignment schema_version/);
      assert.deepEqual(supported_versions, [1, 2]);
      assert.equal(sent_version, echoed);
      assert.equal(dalan_version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
      assert.match(fix, remedy);
      assert.equal(request_certainty, 'not_sent');
      assert.equal(selected_worker, null);
      assert.doesNotMatch(JSON.stringify(reply), /unexpected format text/);
    });
  }
}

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
  assert.doesNotMatch(fields.error, /gave no reason/);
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

test('configured requester repo policy checks the complete plan before resolving any refs', async () => {
  const calls = [];
  const resolve = async (...args) => { calls.push(args); return SHA; };
  const allowRepository = name => name === 'o/r';
  await assert.rejects(completeRequest({repo:'o/r', base:'main',
    assignment:{inputs:[{kind:'repo',repo:'o/archive',ref:'main'}]}},
    {resolve,allowRepository}), {code:'repo_not_allowed'});
  assert.deepEqual(calls, []);
  assert.equal((await completeRequest({repo:'o/r',base:'main'},{resolve,allowRepository})).args.base,SHA);
  assert.deepEqual(calls,[['o/r','main']]);
});

test('the installed requester policy loader applies owner and repo exclusion independently', async t => {
  const root=mkdtempSync(join(tmpdir(),'fixture-requester-repo-policy-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const config=join(root,'producer.json');
  writeFileSync(config,JSON.stringify({repo_selection:{exclude:['o/archive-*']},deny_path_terms:[]}));
  const env={DALAN_ACP_BUILD_OWNERS:'o',DALAN_ACP_REPO_CONFIG:config};
  const seen=[];
  const opts={allowRepository:requesterRepositoryAllowance(env),resolve:async (...args)=>{seen.push(args);return SHA;}};
  for (const denied of ['o/archive-sample','unlisted-owner/r'])
    await assert.rejects(completeRequest({repo:denied,base:'main'},opts),{code:'repo_not_allowed'});
  assert.deepEqual(seen,[]);
  assert.equal((await completeRequest({repo:'o/r',base:'#8'},opts)).args.base,SHA);
  assert.deepEqual(seen,[['o/r','#8']]);
});

test('a short commit name that the network cannot complete is completed in the checkout, or the refusal says what to send', async () => {
  const withLocal = (answer, gitRows = () => null) => {
    const source = readFileSync(new URL('./requester-defaults.mjs', import.meta.url), 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '');
    return runInNewContext(source + '\nresolveGithubCommit', { execFile: (file, args, _options, callback) => callback(new Error('no gh here'), gitRows(args)), isCommitSha, completeShortCommit: answer, callerHome, ghLoginHome, neverAsk, process: { env: {} } });
  };
  assert.equal(await withLocal(async () => ({ sha: SHA }))('o/r', 'abc1234'), SHA);
  for (const [answer, why] of [[null, /o\/r to a pushed commit: send/], [{ problem: 'abc1 names 2 commits in ~/r' }, /\(abc1 names 2 commits in ~\/r\): send/]])
    await assert.rejects(withLocal(async () => answer)('o/r', 'abc1'), error => {
      assert.equal(error.code, 'base_unresolved');
      assert.match(error.message, why);
      assert.match(error.message, /send the full 40-character commit, or a branch name$/);
      return true;
    });
});

test('rate-limit and authentication errors survive the existing unsuccessful Git fallback', async () => {
  const reset = Math.floor(Date.now()/1000) + 1200;
  for (const [stderr, expected] of [
    [`HTTP/2 403 Forbidden\nx-ratelimit-remaining: 0\nx-ratelimit-reset: ${reset}\n\n`, /limit.*resets at.*(?:GMT|UTC|CST|CDT|EST|EDT|PST|PDT)/i],
    ['gh: API rate limit exceeded (HTTP 403)', /limit.*resets within an hour/i],
    ['gh: Bad credentials (HTTP 401)', /gh auth status.*gh auth login/i],
    ['gh: Forbidden (HTTP 403)', /cannot tell/i],
  ]) {
    const f = fallbackFixture(null, null, { ghStderr: stderr, gitStderr: 'fatal: fixture failure' });
    await assert.rejects(f.resolve('o/r','main'), e => e.code === 'base_unresolved' && expected.test(e.message));
  }
  await assert.rejects(fallbackFixture('', null, {ghStderr:'gh: Not Found (HTTP 404)'}).resolve('o/r','main'), {message:'could not resolve main of o/r to a pushed commit'});
});

test('fake gh and git processes: headers, fixed errors and missing ref at the real execFile boundary', async t => {
  const {spawnSync}=await import('node:child_process');
  const folder=mkdtempSync(join(tmpdir(),'dalan-gh-fixture-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  writeFileSync(join(folder,'gh'),`#!/bin/sh
case "$SCENARIO" in
 reset) printf 'HTTP/2 403 Forbidden\\r\\nx-ratelimit-remaining: 0\\r\\nx-ratelimit-reset: %s\\r\\n\\r\\n' "$RESET"; printf 'gh: API rate limit exceeded (HTTP 403) fixture-secret\\n' >&2;;
 noreset) printf 'gh: API rate limit exceeded (HTTP 403) fixture-secret\\n' >&2;;
 auth) printf 'gh: Bad credentials (HTTP 401) fixture-secret\\n' >&2;;
 missing) printf 'gh: Not Found (HTTP 404) fixture-secret\\n' >&2;;
 network) printf 'error connecting to api.github.com fixture-secret\\n' >&2;;
 *) printf 'gh: Forbidden (HTTP 403) fixture-secret\\n' >&2;;
esac
exit 1
`,{mode:0o700});
  writeFileSync(join(folder,'git'),`#!/bin/sh
case "$SCENARIO" in
 missing) exit 0;;
 auth) printf 'fatal: Authentication failed for https://fixture-secret@github.com/o/r\\n' >&2;;
 network) printf 'fatal: Could not resolve host: github.com fixture-secret\\n' >&2;;
 *) printf 'fatal: unable to access repository: HTTP 403 fixture-secret\\n' >&2;;
esac
exit 1
`,{mode:0o700});
  const entry=new URL('./requester-defaults.mjs',import.meta.url).href;
  for(const [SCENARIO,pattern] of [['reset',/resets at/],['noreset',/rate limit.*resets within an hour/],['auth',/gh auth status.*gh auth login/],['missing',/^could not resolve main of o\/r to a pushed commit$/],['network',/could not reach GitHub/],['ambiguous',/cannot tell/]]) await t.test(SCENARIO,()=>{
    const result=spawnSync(process.execPath,['--input-type=module','-e',`process.env.DALAN_TEST_NO_GITHUB='0'; const {resolveGithubCommit}=await import(${JSON.stringify(entry)}); try {await resolveGithubCommit('o/r','main');process.exitCode=2;} catch(e){console.log(JSON.stringify({code:e.code,message:e.message}));}`],{encoding:'utf8',env:{...process.env,SCENARIO,RESET:String(Math.floor(Date.now()/1000)+1200),PATH:folder+':'+process.env.PATH,NODE_OPTIONS:''}});
    assert.equal(result.status,0,SCENARIO);
    const value=JSON.parse(result.stdout);
    assert.equal(value.code,'base_unresolved');assert.match(value.message,pattern,SCENARIO);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-secret/);
  });
});
