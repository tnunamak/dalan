#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { spawnSync } from 'node:child_process';
import { gitEnv } from '../src/git-env.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareAssignment, prepareAssignmentWithContext, withoutNote, NO_REPO_NOTE, TEXT_ONLY_NOTE, namedRepoInputs, repoInputs, sha256 } from '../src/acp-bridge.mjs';
import { createHash } from 'node:crypto';
import { validateSubmission, submissionLimits, outputPathsHeading, allowListHeading, bridgeScopeNote } from '../src/submission-policy.mjs';
import { withoutBridgeSuffix, stripPacked } from '../src/acp-context.mjs';
// The bridge's output_paths block is a known suffix: the attach guard still recovers the requester's brief.
assert.equal(withoutBridgeSuffix(`Brief text\n\n${outputPathsHeading}\nnotes/a.md\nnotes/b.md`),'Brief text');
// Only builder-shaped suffixes strip: prose lines, a wrong note count, an inexact trailer and a
// trailing newline all keep the requester's text.
{
  const fakeAllow = `Brief text\n\n${allowListHeading}\ncheck the thing\n- item`;
  assert.equal(withoutBridgeSuffix(fakeAllow), fakeAllow, 'fake allow-list with prose lines');
  const fakeOutput = `Brief text\n\n${outputPathsHeading}\nwrite the summary here`;
  assert.equal(withoutBridgeSuffix(fakeOutput), fakeOutput, 'fake output block with prose');
  const wrongCount = 'Brief text\n\nBridge scope note: 2 sensitive file(s) are outside scope_paths; do not read them: codex-rs/core/.env.';
  assert.equal(withoutBridgeSuffix(wrongCount), wrongCount, 'note count must equal listed paths');
  assert.equal(withoutBridgeSuffix('Brief text\n\nBridge scope note: 1 sensitive file(s) are withheld from the workspace; do not read them: codex-rs/core/.env.'), 'Brief text', 'builder-shaped note strips');
  assert.equal(withoutBridgeSuffix(`Brief text\n\n${allowListHeading}\ndocs\n...and 3 more paths in scope_paths, all readable`), 'Brief text', 'exact allow-list trailer strips');
  const inexactTrailer = `Brief text\n\n${allowListHeading}\ndocs\n...and three more paths, all readable`;
  assert.equal(withoutBridgeSuffix(inexactTrailer), inexactTrailer, 'inexact allow-list trailer');
  const trailing = `Brief text\n\n${outputPathsHeading}\nnotes/a.md\n`;
  assert.equal(withoutBridgeSuffix(trailing), trailing, 'trailing newline is not stripped');
  // stripPacked's attach guard rejects a fake heading followed by arbitrary lines, and still
  // accepts a builder-shaped tail.
  const original = 'Original brief.';
  const packed = tail => `<!-- dot-context v1 ${createHash('sha256').update(original).digest('hex')} ${original.length} -->\nctx\n<!-- dot-context end -->\n\n${original}${tail}`;
  const fakeTail = packed(`\n\n${allowListHeading}\ncheck the thing\n- item`);
  assert.equal(stripPacked(fakeTail), fakeTail, 'stripPacked rejects a fake allow-list tail');
  assert.equal(stripPacked(packed(`\n\n${allowListHeading}\ndocs/guide.md`)), original, 'stripPacked accepts a builder-shaped tail');
  const fakeOutputTail = packed(`\n\n${outputPathsHeading}\nwrite the summary here`);
  assert.equal(stripPacked(fakeOutputTail), fakeOutputTail, 'stripPacked rejects a fake output tail');
}

// The resume/attach path needs the admitted lists, not only the prose.
{
  const original='Prepare the fixture note.';
  const packed=`<!-- dot-context v1 ${createHash('sha256').update(original).digest('hex')} ${original.length} -->\nfixture context\n<!-- dot-context end -->\n\n${original}`;
  const scope_paths=['docs/first draft.md'],output_paths=['docs/new note.md'];
  const suffix=`\n\n${allowListHeading}\n${scope_paths[0]}\n\n${outputPathsHeading}\n${output_paths[0]}`;
  assert.equal(withoutNote(packed+suffix,{scope_paths,output_paths}),original,'restore original prose with the admitted unusual path lists');
  assert.equal(withoutNote(packed+suffix,{scope_paths,output_paths:[]}),packed+suffix,'mismatched lists cannot validate the packed tail');
  const name='docs/fixture, and 7 more';
  const note=bridgeScopeNote([{path:name}],true);
  assert.equal(withoutBridgeSuffix(original+note),original,'a literal filename ending like a list marker is still a full name');
}
// Exercise only artifact completion with inert emitters and a deterministic clock.
{
  const source = fs.readFileSync(new URL('../src/acp-bridge.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('const MAX_ARTIFACT_BYTES');
  const end = source.indexOf('\n// ---------------------------------------------------------------- brief and ids', start);
  const req = new EventEmitter(), res = new EventEmitter();
  let deadline, timeoutCleared = false, destroyed = 0, hashes = 0;
  req.setTimeout = () => {};
  req.end = () => {};
  req.destroy = () => { destroyed += 1; req.emit('error', new Error('fixture close')); };
  const read = runInNewContext(source.slice(start, end).replace(/^export /gm, '') + '\nadminArtifact', {
    http: { request(_options, respond) { respond(res); return req; } },
    setTimeout(callback, ms) { deadline = { callback, ms }; return 1; },
    clearTimeout(id) { timeoutCleared = id === 1; },
    Buffer, createHash() { return { update() { hashes += 1; }, digest() { return 'fixture'; } }; },
  });
  res.statusCode = 200; res.headers = { 'x-artifact-sha256': 'fixture' };
  const pending = read('/fixture', 'art_fixture', 'fixture', 5000, 25);
  res.emit('data', Buffer.from('a'));
  res.emit('data', Buffer.from('b'));
  assert.equal(deadline?.ms, 25, 'artifact read has a fixed wall deadline');
  deadline.callback();
  assert.equal(await pending, null);
  assert.equal(destroyed, 1);
  assert.equal(timeoutCleared, true);
  const hashedBeforeDeadline = hashes;
  res.emit('data', Buffer.from('late'));
  res.emit('end');
  assert.equal(hashes, hashedBeforeDeadline, 'late completion does not hash or return bytes');
}

// The bridge's output_paths block is a known suffix: the attach guard still recovers the requester's brief.
assert.equal(withoutBridgeSuffix(`Brief text\n\n${outputPathsHeading}\nnotes/a.md\nnotes/b.md`),'Brief text');

const namedSha = 'a'.repeat(40), namedAllowed = new Set(['acme/packer', 'acme/other']);
const namedPinned = { inputs: [{ github_repo: 'acme/packer', base_sha: namedSha, head_sha: namedSha }] };
assert.deepEqual(namedRepoInputs(`Inspect acme/packer@${namedSha}.`, namedAllowed), namedPinned);
assert.deepEqual(namedRepoInputs(`acme/private@${namedSha}`, namedAllowed), { refused: 'repo_not_allowed', repo: 'acme/private' });
assert.deepEqual(namedRepoInputs('acme/packer@abcd123', namedAllowed), { refused: 'short_sha' });
assert.deepEqual(namedRepoInputs(`acme/packer@${namedSha} and acme/other@${'b'.repeat(40)}`, namedAllowed), namedPinned);
assert.deepEqual(namedRepoInputs('Review https://github.com/acme/other/pull/19', namedAllowed), { needs_head: true, repo: 'acme/other', pr: 19 });
assert.equal(namedRepoInputs('Plain prose, without a repository pointer.', namedAllowed), null);
assert.equal(namedRepoInputs(`Email someone@example.invalid; compare ./acme/packer@${namedSha} and assets/build@stable.`, namedAllowed), null);

const root = fs.mkdtempSync(join(tmpdir(), 'acp-packer-')), originalHome = process.env.HOME;
process.env.HOME = join(root, 'home');
process.env.DALAN_HOME = process.env.HOME;
fs.mkdirSync(process.env.HOME);
const bare = join(root, 'origin.git'), work = join(root, 'work');
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=test', '-C', work, ...args], { encoding: 'utf8', env: gitEnv() });
  assert.equal(r.status, 0, r.stderr);return r.stdout.trim();
};
const write = (file, text) => { fs.mkdirSync(join(work, file, '..'), { recursive: true });fs.writeFileSync(join(work, file), text); };
const options = { repoOf: () => 'acme/packer' }; // GitHub identification alone is injected; all Git/policy work is real.
const request = { cwd: work, requestId: 'packer_test_1', brief: 'Review the local changes.', validUntil: '2099-01-01T00:00:00Z' };
const pack = async (extra = {}) => prepareAssignment({ ...request, ...extra }, options);
const extractDiff = brief => {
  const m = /\n(`{3,})diff\n/.exec(brief);assert.ok(m, `fenced diff: ${brief}`);
  return brief.slice(m.index + m[0].length, brief.indexOf(`\n${m[1]}\n`, m.index + m[0].length) + 1);
};
const scan = base => ({
  files: git('ls-tree', '-r', '--name-only', base).split('\n').filter(Boolean), diff: '', diffFiles: [], symlinks: [],
});
const admitted = assignment => validateSubmission(assignment, { excludeSensitive: true, scanInput: input => scan(input.base_sha) });
function pass(label) { console.log(`PASS packer: ${label}`); }

try {
  assert.equal(spawnSync('git', ['init', '-q', '--bare', bare], { env: gitEnv() }).status, 0);
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', work], { env: gitEnv() }).status, 0);
  write('a.txt', 'base\n');write('remove.txt', 'delete me\n');write('src/neighbor.mjs','export {};\n');
  for(const name of ['first','second','third','fourth']) write(`src/${name}.mjs`,'export {};\n');
  git('add', '.');git('commit', '-qm', 'base');git('remote', 'add', 'origin', bare);git('push', '-qu', 'origin', 'main');
  const base = git('rev-parse', 'HEAD');
  const clean = await pack();
  assert.deepEqual(clean.inputs, [{ github_repo: 'acme/packer', base_sha: base, head_sha: base }]);
  assert.equal(clean.brief, request.brief);assert.equal(clean.execution_scope, 'read-only');
  assert.equal(admitted(clean), clean);pass('clean pushed checkout is unchanged');

  // Treat a misspelled first-line build directive as an error, not as a read job.
  await assert.rejects(pack({ brief: '[muse-build] a.txt\n\nUpdate the fixture.' }), /unsupported.*muse-build.*dot-build/i);
  const discussion = await pack({ brief: 'Explain why [muse-build] is not a build directive.' });
  assert.equal(discussion.execution_scope, 'read-only');
  assert.equal(discussion.brief, 'Explain why [muse-build] is not a build directive.');
  assert.equal((await pack({ brief: 'Review the fixture only.' })).execution_scope, 'read-only');
  pass('unsupported first-line build marker cannot silently select read-only');

  // Scoped review must use the pinned source, never the dirty checkout fallback.
  {
    const pin = `acme/packer@${base}`;
    const scopedFiles=['a.txt','remove.txt','src/first.mjs','src/second.mjs','src/third.mjs','src/fourth.mjs'];
    const line=`[dalan-read] ${pin} ${scopedFiles.join(' ')}`;
    const allow = { ...options, allowedRepos: namedAllowed };
    const pinnedRequest = { ...request, brief: `${line}\n\nReview the supplied files.` };
    const marker = 'fixture-local-text-not-in-configured-base';
    const assertNoLocalMarker = value => assert.ok(!JSON.stringify(value).includes(marker), 'local marker in pinned assignment');
    const cleanScoped = await prepareAssignment(pinnedRequest, allow);
    assert.throws(() => assertNoLocalMarker({ ...cleanScoped, brief: `${cleanScoped.brief}\n${marker}` }), /local marker/);
    assertNoLocalMarker(cleanScoped);
    write('a.txt', `${marker}\n`);
    try {
      const scoped = await prepareAssignment(pinnedRequest, allow);
      assert.deepEqual(scoped, cleanScoped);
      assert.deepEqual(scoped.inputs, [{ github_repo: 'acme/packer', base_sha: base, head_sha: base }]);
      assert.deepEqual(scoped.scope_paths,scopedFiles);
      assert.deepEqual(scoped.read_paths, scoped.scope_paths);
      assert.deepEqual(admitted(scoped).scope_paths,scopedFiles);
      assertNoLocalMarker(scoped);
      assert.equal(git('show', `${scoped.inputs[0].base_sha}:a.txt`), 'base');
      assert.throws(() => admitted({ ...scoped, brief: scoped.brief + '\n\nInspect src/neighbor.mjs.' }), /undeclared instruction path/i);
      for(const brief of ['[dalan-read] a.txt',`[dalan-read] acme/packer@${base.slice(0,7)} a.txt`,`Review this.\n${line}`,`${line}\n${line}`,`[dot-build] a.txt\n${line}`,`${line}\n[dot-build] a.txt`]) {
        await assert.rejects(prepareAssignment({...request,brief},allow),/first-line.*dalan-read/i);
      }
      for(const file of ['.','../a.txt','a.txt ./a.txt','src/*']) {
        await assert.rejects(prepareAssignment({...request,brief:`[dalan-read] ${pin} ${file}\nReview it.`},allow),/distinct repository-relative paths/);
      }
      await assert.rejects(prepareAssignment({ ...request, brief: `[dalan-read] acme/private@${base} a.txt\nReview it.` }, allow), /allowlist/);
      await assert.rejects(prepareAssignment({ ...request, brief: line },allow,{...process.env,DOT_ACP_TEXT_ONLY:'1'}),/no repository access/);
      const hard = await prepareAssignment({ ...request, brief: `[dalan-read] ${pin} .env\nReview it.` }, allow);
      assert.throws(() => admitted(hard), /sensitive path/i);
      const unsupported = await prepareAssignment({ ...request, cwd: undefined, brief: 'Explain the supplied text.' }, allow);
      assert.deepEqual(unsupported.inputs, []);
      assert.equal(unsupported.read_paths, undefined);
      assert.equal(unsupported.scope_paths, undefined);
      pass('explicit pinned native review keeps its read scope and refuses fallback');
    } finally { git('checkout', '--', 'a.txt'); }
  }

  const namedOptions = { ...options, allowedRepos: namedAllowed };
  write('a.txt', 'dirty named-context fixture\n');
  const explicit = await prepareAssignment({ ...request, brief: `Review acme/other@${namedSha}` }, namedOptions);
  assert.deepEqual(explicit.inputs, [{ github_repo: 'acme/other', base_sha: namedSha, head_sha: namedSha }]);
  assert.doesNotMatch(explicit.brief, /packed context|checkout is at pushed base/);
  for (const [brief, code] of [['Review acme/packer@abcd123', 'short_sha'],
      [`Review acme/private@${namedSha}`, 'repo_not_allowed']]) {
    await assert.rejects(prepareAssignment({ ...request, brief }, namedOptions),
      error => error.code === code && error.message.includes('File it as a backlog row instead, or name owner/repo@FULL_SHA'));
  }
  // Production passes no allowedRepos: a named repository is allowed when its owner is configured and no exclusion covers it.
  const cfg = join(root, 'producer.json');
  fs.writeFileSync(cfg, JSON.stringify({ repo_selection: { exclude: ['acme/secrets'] }, deny_path_terms: ['secret'] }));
  const env = { DALAN_ACP_BUILD_OWNERS: 'acme,Example-Org', DALAN_ACP_REPO_CONFIG: cfg };
  const viaOwners = await prepareAssignment({ ...request, brief: `Review Example-Org/data-connectors@${namedSha}` }, options, env);
  assert.deepEqual(viaOwners.inputs, [{ github_repo: 'Example-Org/data-connectors', base_sha: namedSha, head_sha: namedSha }]);
  for (const brief of [`Review other-owner/repo@${namedSha}`, `Review acme/secrets@${namedSha}`]) {
    await assert.rejects(prepareAssignment({ ...request, brief }, options, env), error => error.code === 'repo_not_allowed');
  }
  await assert.rejects(prepareAssignment({ ...request, brief: `Review acme/packer@${namedSha}` }, options, { DALAN_ACP_REPO_CONFIG: cfg }),
    error => error.code === 'repo_not_allowed', 'no configured owners allows nothing');
  pass('a named repository is allowed by the configured owners and exclusions when no list is given');
  const none = await prepareAssignment({ ...request, cwd: undefined }, namedOptions);
  assert.deepEqual(none.inputs, []);
  assert.ok(none.brief.startsWith(TEXT_ONLY_NOTE));
  git('restore', 'a.txt');

  // Build scopes can express a feature without enumerating its directory.
  {
    const buildEnv = { ...process.env, DALAN_ACP_BUILD_OWNERS: 'acme', DALAN_ACP_REPO_CONFIG: cfg };
    const scope = async paths => prepareAssignment({ ...request, brief: `[dot-build] ${paths}\nImplement the fixture feature and run its tests.` }, options, buildEnv);
    const files = ['a.txt','remove.txt','src/first.mjs','src/second.mjs','src/third.mjs','src/fourth.mjs'];
    assert.deepEqual((await scope(files.join(' '))).scope_paths, ['.']);
    assert.deepEqual((await scope('src/')).scope_paths, ['.']);
    assert.deepEqual((await prepareAssignment({ ...request, brief: '[dot-build]\nImplement the feature.' }, options, buildEnv)).scope_paths, ['.']);
    const withExcludedHints=await scope('.env fixtures/secret-store.txt src/');
    assert.equal(withExcludedHints.brief.split('\n',1)[0],'[dot-build] fixtures/secret-store.txt src/','a name term never drops a hint; the hard-sensitive .env hint is dropped');
    assert.deepEqual(withExcludedHints.scope_paths,['.']);
    const wholeRepo = await scope('.');
    assert.deepEqual(wholeRepo.scope_paths, ['.']);
    assert.equal(wholeRepo.execution_scope, 'implementation');
    const checked = validateSubmission(wholeRepo, { scanInput: input => {
      const tree = scan(input.base_sha);
      return {...tree, files:[...tree.files,'.env','fixtures/secret-store.txt']};
    } });
    assert.deepEqual(checked.scope_paths, ['.']);
    assert.ok(checked.scope_excluded.some(file=>file.path==='.env'));
    assert.ok(!checked.scope_excluded.some(file=>file.path==='fixtures/secret-store.txt'),'a tracked file is not withheld by a name term');
    pass('feature scopes admit six paths, directories and repository roots while excluding hard-sensitive paths');
  }

  write('a.txt', 'committed\n');git('commit', '-qam', 'local commit');
  const build = { brief: '[dot-build] a.txt\nUpdate the fixture.' };
  const packBuild = () => prepareAssignment({...request,...build},options,{DALAN_ACP_BUILD_OWNERS:'acme',DALAN_ACP_REPO_CONFIG:cfg});
  await assert.rejects(packBuild(), /push this branch first: git push origin HEAD:refs\/heads\/main,/);
  git('switch', '--detach', 'HEAD');
  const branchShort = git('rev-parse', '--short=12', 'HEAD');
  await assert.rejects(packBuild(), error => error.message.includes('git push origin HEAD:refs/heads/dalan/' + branchShort + ',')
    && /HEAD is detached.*push it as a new branch first/.test(error.message) && !/push this branch first/.test(error.message));
  git('switch', 'main');
  write('a.txt', 'worktree change\n');
  await assert.rejects(packBuild(), /commit your changes first/);
  git('restore', 'a.txt');
  pass('build checkout refusal distinguishes tracked changes, branch and detached HEAD');
  write('a.txt', 'staged\n');git('add', 'a.txt');write('a.txt', 'final worktree\n');
  write('new.txt', 'untracked text\n```\n');fs.unlinkSync(join(work, 'remove.txt'));
  const indexBefore = git('diff', '--cached');
  const packed = await pack(), diff = extractDiff(packed.brief);
  assert.equal(packed.inputs[0].base_sha, base);assert.equal(packed.inputs[0].head_sha, base);
  assert.match(diff, /-base\n\+final worktree/);assert.match(diff, /\+untracked text/);assert.match(diff, /deleted file mode/);
  assert.match(packed.brief, /checkout is at pushed base/);assert.match(packed.brief, /````diff/);
  assert.equal(git('diff', '--cached'), indexBefore, 'index was not changed');
  assert.equal(withoutNote(packed.brief), request.brief);admitted(packed);
  const check = spawnSync('git', ['-C', bare, 'apply', '--numstat', '-'], { input: diff, encoding: 'utf8', env: gitEnv() });
  assert.equal(check.status, 0, check.stderr);pass('committed, staged, unstaged, deleted and untracked text form a complete diff without index mutation');

  // Recreate the requester's final text state from the pushed base with the actual patch, rather than trusting strings.
  const checkout = join(root, 'apply');git('worktree', 'add', '--detach', checkout, base);
  const apply = spawnSync('git', ['-C', checkout, 'apply', '-'], { input: diff, encoding: 'utf8', env: gitEnv() });
  assert.equal(apply.status, 0, apply.stderr);
  for (const file of ['a.txt', 'new.txt']) assert.deepEqual(fs.readFileSync(join(checkout, file)), fs.readFileSync(join(work, file)));
  assert.ok(!fs.existsSync(join(checkout, 'remove.txt')));git('worktree', 'remove', '--force', checkout);
  pass('packed patch applies to the pinned base and recreates requester text');

  write('.env.production', 'DO_NOT_INLINE_ENV\n');write('release.key', 'DO_NOT_INLINE_KEY\n');
  write('auth-helper.mjs', 'export const helper = 1; // AUTH_HELPER_CODE\n');write('safe.txt', `ghp_${'X'.repeat(30)}\n`);
  write('signing/release.sh', 'printf RELEASE_SOURCE_CODE\n');
  write('image.bin', Buffer.from([0, 255, 1, 2]));write('untracked.bin', Buffer.from([0, 255, 3]));
  git('add', '.env.production', 'release.key', 'auth-helper.mjs', 'image.bin');
  fs.symlinkSync('/outside/requester', join(work, 'link.txt'));
  const {assignment: safe, repositoryContext: visibility} = await prepareAssignmentWithContext(request, options);
  for (const file of ['.env.production', 'release.key', 'safe.txt']) assert.ok(safe.brief.includes(`omitted: ${file} (sensitive)`), file);
  // a code file named for what it handles is not sensitive by name: it is packed
  assert.ok(!safe.brief.includes('omitted: auth-helper.mjs') && safe.brief.includes('AUTH_HELPER_CODE'), 'auth-helper.mjs omitted');
  assert.ok(!safe.brief.includes('omitted: signing/release.sh') && safe.brief.includes('RELEASE_SOURCE_CODE'), 'signing script omitted');
  assert.match(safe.brief, /omitted: image.bin \(binary\)/);assert.match(safe.brief, /omitted: untracked.bin \(binary\)/);assert.match(safe.brief, /omitted: link.txt \(symlink\)/);
  assert.match(visibility, /3 uncommitted files: "\.env\.production", "image\.bin", "release\.key"/);
  assert.match(visibility, /3 untracked files: "link\.txt", "safe\.txt", "untracked\.bin"/);
  assert.match(visibility, /1 unpushed commit touching 1 path: "a\.txt"/);
  assert.doesNotMatch(visibility, /new\.txt|auth-helper\.mjs|final worktree|ghp_X/);
  assert.doesNotMatch(safe.brief, /DO_NOT_INLINE|ghp_X|outside\/requester/);assert.match(safe.brief, /\+final worktree/);admitted(safe);
  await assert.rejects(pack({ brief: 'Read .env.production for this review.' }), /hard sensitive path/);
  assert.throws(() => admitted({ ...safe, brief: safe.brief + '\nRead .env.production.' }), /hard sensitive path/);
  assert.throws(() => admitted({ ...safe, scope_paths: ['.env.production'] }), /hard sensitive path/);
  pass('sensitive paths/content, binary and symlink data are omitted; an unsafe requester brief is still refused');

  fs.mkdirSync(join(process.env.HOME, '.config/dot-bridge'), { recursive: true });
  const policy = join(process.env.HOME, '.config/dot-bridge/submission-policy.json');
  fs.writeFileSync(policy, JSON.stringify({ version: 1, sensitive_paths: ['custom.txt'], exceptions: [] }), { mode: 0o600 });
  write('custom.txt', 'CUSTOM_DO_NOT_INLINE');
  const custom = await pack();assert.match(custom.brief, /omitted: custom.txt \(sensitive\)/);assert.doesNotMatch(custom.brief, /CUSTOM_DO_NOT_INLINE/);admitted(custom);
  pass('host policy sensitive_paths use the same exclusion rules');

  // Mixed source directory pack: ordinary allowed source survives with exact
  // bytes, while owner-sensitive, inherited (under an owner-sensitive
  // directory) and known credential-containing files stay withheld from both
  // the transferred brief and the patch input inside it.
  {
    fs.writeFileSync(policy, JSON.stringify({ version: 1, sensitive_paths: ['custom.txt', 'mixed/owner-only'], exceptions: [] }), { mode: 0o600 });
    const exact = 'export const exact = "keep  spaces";\n// trailing space \n';
    write('mixed/allowed.mjs', exact);
    write('mixed/.env', 'MIXED_DO_NOT_INLINE_ENV\n');
    write('mixed/owner-only/inherited.txt', 'MIXED_DO_NOT_INLINE_INHERITED\n');
    write('mixed/known.txt', `ghp_${'Y'.repeat(30)}\n`);
    const mixed = await pack(), mixedDiff = extractDiff(mixed.brief);
    assert.ok(mixedDiff.includes('+export const exact = "keep  spaces";\n+// trailing space \n'),
      'allowed source survives with exact bytes');
    for (const file of ['mixed/.env', 'mixed/owner-only/inherited.txt', 'mixed/known.txt']) {
      assert.ok(mixed.brief.includes(`omitted: ${file} (sensitive)`), file);
    }
    assert.doesNotMatch(mixed.brief, /MIXED_DO_NOT_INLINE|ghp_Y/);
    assert.doesNotMatch(mixedDiff, /MIXED_DO_NOT_INLINE|ghp_Y|mixed\/\.env|owner-only|known\.txt/);
    admitted(mixed);
    fs.rmSync(join(work, 'mixed'), { recursive: true, force: true });
    fs.writeFileSync(policy, JSON.stringify({ version: 1, sensitive_paths: ['custom.txt'], exceptions: [] }), { mode: 0o600 });
    pass('mixed directory pack keeps allowed source exact and withholds sensitive, inherited and credential files');
  }

  const again = await pack();write('new.txt', 'different context\n');const changed = await pack();
  assert.notEqual(changed.brief, again.brief);
  assert.equal(sha256(withoutNote(again.brief)), sha256(withoutNote(changed.brief)));
  assert.notEqual(sha256(withoutNote((await pack({ brief: 'Another request.' })).brief)), sha256(request.brief));
  assert.notEqual(withoutNote(changed.brief + '\nforged trailing instructions'), request.brief);
  pass('attach identity depends only on requester text and rejects arbitrary trailing instructions');

  write('huge.txt', 'é'.repeat(10000));const huge = await pack();
  assert.deepEqual(huge.inputs, []);assert.ok(huge.brief.startsWith(NO_REPO_NOTE));
  assert.match(huge.brief, /changed: huge.txt/);assert.match(huge.brief, /changed: a.txt/);assert.match(huge.brief, /omitted: \.env.production \(sensitive\)/);
  assert.doesNotMatch(huge.brief, /```diff|é/);assert.equal(withoutNote(huge.brief), request.brief);validateSubmission(huge);
  pass('oversize UTF-8 diff falls back to text-only with changed file names and stable identity');
  fs.unlinkSync(join(work, 'huge.txt'));
  const near = await pack({ brief: 'é'.repeat(7800) });assert.deepEqual(near.inputs, []);validateSubmission(near);
  assert.ok(Buffer.byteLength(near.brief) <= submissionLimits.brief);
  await assert.rejects(pack({ brief: 'é'.repeat(8200) }), /brief is [\d,]+ bytes: .*the limit is 16,384; cut at least [\d,]+ bytes/);
  pass('the original brief, context framing and fallback share the 16 KiB byte limit');

  // Many individually safe file names can make the fallback too large; report the remainder, never truncate a name.
  for (let i = 0; i < 200; i++) write(`many/${String(i).padStart(3, '0')}-${'x'.repeat(90)}.txt`, 'text\n');
  const many = await pack();assert.deepEqual(many.inputs, []);assert.match(many.brief, /more changed file names exceed/);validateSubmission(many);
  pass('a large changed-file list also respects the brief cap');
  git('clean', '-fdq');git('reset', '--hard', 'HEAD');

  // Scope narrowing can use much more instruction space than the single directory scope submitted by the adapter.
  write('.env.base', 'BASE_ENV_DO_NOT_INLINE\n');
  for (let i = 0; i < 180; i++) {
    const dir = `wide/${String(i).padStart(3, '0')}-${'d'.repeat(90)}`;
    write(`${dir}/file.txt`, 'base text\n');write(`${dir}/.env`, 'BASE_ENV_DO_NOT_INLINE\n');
  }
  git('add', '.');git('commit', '-qm', 'wide pushed tree');git('push', '-q', 'origin', 'main');
  write('a.txt', 'wide local edit\n');
  const short = await pack(), narrowed = admitted(short);
  assert.ok(narrowed.scope_paths.length > 170);assert.match(narrowed.brief, /Bridge scope note:/);
  assert.equal(withoutNote(narrowed.brief), request.brief);
  assert.throws(() => admitted({ ...short, brief: short.brief + 'x'.repeat(6000) }), /task instructions: .*UTF-8 bytes exceeds/);
  const instructionCap = await pack({ brief: 'x'.repeat(6000) });
  assert.deepEqual(instructionCap.inputs, []);validateSubmission(instructionCap);
  pass('scope narrowing and its appended note count toward the 24 KiB cap; stored packing still strips to requester text');
  git('reset', '--hard', 'HEAD');

  git('rm', 'a.txt');write('a.txt', 'recreated as untracked\n');
  const recreated = await pack(), recreatedDiff = extractDiff(recreated.brief);
  const recreatedCheckout = join(root, 'recreated');git('worktree', 'add', '--detach', recreatedCheckout, 'HEAD');
  const recreatedApply = spawnSync('git', ['-C', recreatedCheckout, 'apply', '-'], { input: recreatedDiff, encoding: 'utf8', env: gitEnv() });
  assert.equal(recreatedApply.status, 0, recreatedApply.stderr);
  assert.deepEqual(fs.readFileSync(join(recreatedCheckout, 'a.txt')), fs.readFileSync(join(work, 'a.txt')));
  git('worktree', 'remove', '--force', recreatedCheckout);git('reset', '--hard', 'HEAD');
  pass('a staged deletion recreated as an untracked file reconstructs the requester state');

  // A name scope paths cannot hold is omitted without echoing it or calling it sensitive (R-106); a name that is not UTF-8 is
  // counted, never dropped without a trace (R-107).
  write('star*name.txt', 'STAR_NAME_BODY\n');write('line\nbreak.txt', 'LINE_BREAK_BODY\n');
  fs.writeFileSync(Buffer.concat([Buffer.from(work + '/bad-'), Buffer.from([0xff]), Buffer.from('.txt')]), 'BAD_NAME_BODY\n');
  write('a.txt', 'dirty beside odd names\n');
  const odd = await pack();
  assert.ok(odd.brief.includes('omitted: (unrepresentable file name)'), 'unrepresentable name is labelled as such');
  assert.ok(!odd.brief.includes('star*name.txt') && !odd.brief.includes('line\nbreak.txt'), 'the raw name is not echoed');
  assert.doesNotMatch(odd.brief, /omitted: [^\n]*\(sensitive\)/, 'an invalid name is not called sensitive');
  assert.ok(!/STAR_NAME_BODY|LINE_BREAK_BODY|BAD_NAME_BODY/.test(odd.brief), 'omitted files carry no content');
  assert.ok(odd.brief.includes('omitted: 1 file names not representable'), 'the non-UTF-8 name is counted');
  admitted(odd);
  for (const name of ['star*name.txt', 'line\nbreak.txt']) fs.rmSync(join(work, name));
  fs.rmSync(Buffer.concat([Buffer.from(work + '/bad-'), Buffer.from([0xff]), Buffer.from('.txt')]));
  git('checkout', '--', 'a.txt');
  pass('invalid and non-UTF-8 file names are omitted visibly, never echoed raw or labelled sensitive');

  // A pushed base holding a non-UTF-8 name cannot be scanned in full, so no diff is sent.
  const oddPath = Buffer.concat([Buffer.from(work + '/tree-'), Buffer.from([0xfe]), Buffer.from('.txt')]);
  const preOdd = git('rev-parse', 'HEAD');
  fs.writeFileSync(oddPath, 'TREE_BODY\n');
  git('add', '-A');git('commit', '-qm', 'non-UTF-8 name');git('push', '-q', 'origin', 'main');
  write('a.txt', 'dirty over odd base\n');
  const oddBase = await pack();
  assert.match(oddBase.brief, /Context not packed: the pinned base has file names that cannot be scanned/);
  assert.ok(!oddBase.brief.includes('dirty over odd base'));
  git('reset', '-q', '--hard', preOdd);git('push', '-qf', 'origin', 'main');
  pass('a pinned base holding a non-UTF-8 file name sends no diff');

  // A newer pushed side-branch ancestor wins over an older main ref. An unrelated remote must not qualify.
  git('update-ref', 'refs/remotes/origin/side', 'HEAD');const newest = git('rev-parse', 'HEAD');
  write('a.txt', 'ahead again\n');git('commit', '-qam', 'ahead again');
  assert.equal((await pack()).inputs[0].base_sha, newest);
  git('update-ref', 'refs/remotes/elsewhere/main', 'HEAD');
  assert.equal((await pack()).inputs[0].base_sha, newest);pass('newest pushed ancestor is selected across origin branches, excluding unrelated remotes');

  git('update-ref', '-d', 'refs/remotes/origin/main');git('update-ref', '-d', 'refs/remotes/origin/side');
  const unavailable = await pack();assert.deepEqual(unavailable.inputs, []);assert.ok(unavailable.brief.startsWith(NO_REPO_NOTE));
  assert.deepEqual((await repoInputs(work)).inputs, []);pass('no origin ancestor and a non-GitHub origin retain the text-only fallback');
} finally {
  delete process.env.DALAN_HOME;
  if (originalHome === undefined) delete process.env.HOME;else process.env.HOME = originalHome;
  fs.rmSync(root, { recursive: true, force: true });
}
