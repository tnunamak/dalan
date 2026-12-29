// A build delegated over ACP (T3 delegate_task to a worker provider) asks for a repository-backed patch or is refused at submit
// with a typed reason. It is never downgraded to a read-only job. See docs/design/target-architecture-v3.md,
// "Native-route build input".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { gitEnv } from '../src/git-env.mjs';
import { parsePrompt, mentionedRepos, buildIneligible, prepareAssignmentWithContext, materializeBuildResult, sha256, isBuild } from '../src/acp-bridge.mjs';
import { requirePublicationRoute } from '../src/delegated-frozen-requirements.mjs';
import { envelope, runtimeBlock } from './acp-t3-fixtures.mjs';
import { promptText } from '../integrations/t3/acp-kit/src/t3-envelope.mjs';

const ROLE = role => `Act as the ${role} sub-agent for this task.\n\n`;
const ATTRIBUTION = '[T3 Code: the agent in T3 thread "mcp:launch:abc" sent this message, not the user.]\n\n';

test('T3 role implementation asks for a build; other roles and explicit lines keep their meaning', () => {
  const sent = promptText([{ type: 'text', text: envelope(`${ATTRIBUTION}${ROLE('implementation')}Add a test for X.`) }]);
  const built = parsePrompt(sent);
  assert.equal(built.brief, '[dot-build]\nAdd a test for X.');
  assert.ok(isBuild(built.brief));
  // A build and a read of the same text are different work; a non-build role does not change identity.
  assert.notEqual(built.requestRoot, parsePrompt('Add a test for X.').requestRoot);
  assert.equal(parsePrompt(`${ROLE('review')}Add a test for X.`).requestRoot, parsePrompt('Add a test for X.').requestRoot);
  for (const role of ['research', 'review', 'design', 'test']) assert.equal(parsePrompt(`${ROLE(role)}Add a test.`).brief, 'Add a test.');
  assert.equal(parsePrompt(`${ROLE('implementation')}[dot-build] a.js\nfix`).brief, '[dot-build] a.js\nfix');
  assert.equal(parsePrompt(`${ROLE('implementation')}[dot-decision:dec_role1234]\npriority: background\nfix`).brief, '[dot-build]\nfix');
  assert.equal(parsePrompt(`${ROLE('implementation')}[dot-decision:dec_role1234]\nfix`).requestRoot, 'dec_role1234');
  for (const kept of [`[dalan-read] acme/x@${'a'.repeat(40)} a.js\nread`, 'Follow-up acp-0123456789abcdef\nnext', 'Correct acp-0123456789abcdef\nnew text', '[muse-build]\nx'])
    assert.equal(parsePrompt(`${ROLE('implementation')}${kept}`).brief, kept);
  // Only T3's leading preamble counts; the same words later are the requester's text.
  assert.equal(parsePrompt(`Quote: ${ROLE('implementation')}x`).brief, `Quote: ${ROLE('implementation')}x`);
});

test('a task in a T3 envelope of an unknown order is refused, never sent as another kind of work', () => {
  const rules = '<t3_code_rules>\n## T3 Code interaction mode: Default\nrules\n</t3_code_rules>';
  const orders = [task => `${rules}\n<user_request>\n${task}\n</user_request>`, task => `<user_request>\n${task}\n</user_request>\n${rules}`,
    task => `<user_request>\n${task}\n</user_request>\n## T3 Code interaction mode: Default\nrules`, task => `${task}\n\n${rules}`, task => `${rules}\n\n${task}`,
    task => `${task}\n\nrules\n\n[T3 Code 0123456789abcdef]`];
  for (const order of orders) for (const task of [`${ROLE('implementation')}fix`, '[dot-build]\nfix', `[dalan-read] acme/x@${'a'.repeat(40)} a.js\nread`, 'a question'])
    assert.throws(() => parsePrompt(promptText([{ type: 'text', text: order(task) }])), /cannot tell the task from T3 Code's own rules\. Nothing was sent/, order(task));
  const quoted = `Explain:\n${rules}\nWhat is it for?`;
  assert.equal(parsePrompt(quoted).brief, quoted, 'a question about the rules is a question');
  assert.throws(()=>parsePrompt(`Explain this quoted text:\n${rules}`),error=>
    /Nothing was sent.*dalan submit/.test(error.message)&&!/Update Dalan/.test(error.message));
});

test('a sender line before a T3 envelope keeps T3 rules out of the worker brief',()=>{
  const task=`${ROLE('implementation')}Add a test.`;
  const first=`<user_request>\n${task}\n</user_request>\n\n<t3_code_instructions>\nrules\n\n[T3 Code 0123456789abcdef]\n</t3_code_instructions>`;
  for(const wrapped of [envelope(task),first]) {
    const text=promptText([{type:'text',text:`${ATTRIBUTION}${wrapped}\n\n${runtimeBlock}`}]);
    assert.equal(parsePrompt(text).brief,'[dot-build]\nAdd a test.');
  }
  const changed=envelope(task).replaceAll('t3_code_instructions','t3_code_rules');
  const ambiguous=promptText([{type:'text',text:`${ATTRIBUTION}${changed}\n\n${runtimeBlock}`}]);
  assert.throws(()=>parsePrompt(ambiguous),/cannot tell the task/);
});

test('whole-repository links are counted; links into a repository are not', () => {
  assert.deepEqual(mentionedRepos('Repository: github.com/tnunamak/dalan, base current origin/main.'), ['tnunamak/dalan']);
  assert.deepEqual(mentionedRepos('See https://github.com/acme/app. Also https://github.com/acme/app.git and github.com/ACME/app'), ['acme/app']);
  assert.deepEqual(mentionedRepos('https://github.com/acme/app/blob/main/a.js https://github.com/acme/app/pull/3 github.com/acme/app/'), []);
  assert.deepEqual(mentionedRepos('mirror.github.com/a/b and x@github.com/a/b and notgithub.com/a/b'), []);
  assert.deepEqual(mentionedRepos('github.com/a/one and https://www.github.com/b/two'), ['a/one', 'b/two']);
});

const root = fs.mkdtempSync(join(process.env.TMPDIR || os.tmpdir(), 'acp-build-route-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const run = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', cwd, ...args], { encoding: 'utf8', env: gitEnv() });
  assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
};
// A checkout whose origin is a local bare repository; repoOf maps each bare path to a GitHub name.
function checkout(name, githubName) {
  const bare = join(root, `${name}.git`), work = join(root, name);
  assert.equal(spawnSync('git', ['init', '-q', '--bare', bare], { env: gitEnv() }).status, 0);
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', work], { env: gitEnv() }).status, 0);
  fs.writeFileSync(join(work, 'a.txt'), 'one\n');
  run(work, 'add', '.'); run(work, 'commit', '-qm', 'base'); run(work, 'remote', 'add', 'origin', bare); run(work, 'push', '-qu', 'origin', 'main');
  return { work, bare, githubName, head: () => run(work, 'rev-parse', 'HEAD') };
}
const own = checkout('own', 'acme/own');
const other = checkout('other', 'acme/waspflow');
const cfg = join(root, 'producer.json');
fs.writeFileSync(cfg, JSON.stringify({ repo_selection: { exclude: ['acme/excluded'] }, deny_path_terms: ['secret'] }));
const env = { DALAN_ACP_BUILD_OWNERS: 'acme', DALAN_ACP_REPO_CONFIG: cfg };
const repoOf = url => [own, other].find(c => c.bare === url)?.githubName ?? null;
const remoteSha = 'c'.repeat(40);
function resolver() {
  const calls = [];
  const resolveCommit = async (repo, ref) => { calls.push([repo, ref]); if (repo === 'acme/missing') throw new Error('not found'); return remoteSha; };
  return { calls, resolveCommit };
}
const prepare = (cwd, brief, options = {}) => prepareAssignmentWithContext({ cwd, requestId: 'build_route_1', brief, validUntil: '2099-01-01T00:00:00Z' }, { repoOf, ...options }, env);
const refused = code => error => { assert.equal(error.code, code, error.message); assert.equal(error.failure_type, 'admission_refused'); return true; };

test('a read outside a repository works on the one repository the brief links', async () => {
  const empty = join(root, 'no-repository'); fs.mkdirSync(empty);
  for (const link of ['https://github.com/acme/waspflow', 'github.com/acme/waspflow.git']) {
    const { calls, resolveCommit } = resolver();
    const { assignment, repositoryContext } = await prepare(empty, `Review the parser in ${link}.`, { resolveCommit });
    assert.deepEqual(assignment.inputs, [{ github_repo: 'acme/waspflow', base_sha: remoteSha, head_sha: remoteSha }]);
    assert.equal(assignment.execution_scope, 'read-only');
    assert.deepEqual(calls, [['acme/waspflow', undefined]]);
    assert.doesNotMatch(repositoryContext, /Not included/);
  }
  // Two links, a repository that may not be read, and one that cannot be resolved: no repository, and the requester is told.
  for (const [brief, asked, names] of [
    ['Compare github.com/acme/waspflow and github.com/acme/two', [], 'acme/waspflow, acme/two'],
    ['Review github.com/acme/excluded', [], 'acme/excluded'],
    ['Review github.com/acme/missing', [['acme/missing', undefined]], 'acme/missing'],
  ]) {
    const { calls, resolveCommit } = resolver();
    const { assignment, repositoryContext } = await prepare(empty, brief, { resolveCommit });
    assert.deepEqual([assignment.inputs, calls], [[], asked], brief);
    assert.ok(repositoryContext.includes(`Not included: ${names}, which the brief only links.`), repositoryContext);
  }
});

test('a link in a read never replaces the current checkout, and the requester is told', async () => {
  const { calls, resolveCommit } = resolver();
  const { assignment, repositoryContext } = await prepare(own.work, 'Compare our parser with https://github.com/acme/waspflow (see https://github.com/acme/own/issues/5)', { resolveCommit });
  assert.deepEqual(assignment.inputs.map(input => input.github_repo), ['acme/own']);
  assert.deepEqual(calls, []);
  assert.match(repositoryContext, /Not included: acme\/waspflow, which the brief only links\. To have the worker read one, name it as owner\/repo@FULL_SHA\./);
  assert.doesNotMatch((await prepare(own.work, 'Review https://github.com/acme/own', { resolveCommit })).repositoryContext, /Not included/);
});

test('operator name terms can vary by repository without changing the default', async () => {
  const file = join(root, 'producer-repo-terms.json');
  const scopedEnv = {...env, DALAN_ACP_REPO_CONFIG: file};
  const config = {repo_selection: {exclude: ['acme/excluded']}, deny_path_terms: ['secret']};
  // The paths below are inert names; no file is opened or added to a repository.
  const hint = 'src/secret-store.mjs';
  const settings = terms => fs.writeFileSync(file, JSON.stringify({...config, deny_path_terms_by_repo: terms}));
  const {resolveCommit} = resolver();
  for (const key of ['acme/open', 'Acme/Open']) {
    settings({[key]: []});
    assert.equal(buildIneligible('acme/open', [hint], scopedEnv), null);
    assert.equal(buildIneligible('acme/other', [hint], scopedEnv), null, 'a name term never refuses a build; admission applies it to untracked paths only');
    const {assignment} = await prepareAssignmentWithContext({
      cwd: own.work, requestId: 'build_repo_terms_1',
      brief: `[dot-build] ${hint}\nRepository: github.com/acme/open\nReview the synthetic source module.`,
      validUntil: '2099-01-01T00:00:00Z',
    }, {repoOf, resolveCommit}, scopedEnv);
    assert.deepEqual(assignment.deny_path_terms, []);
    assert.ok(assignment.brief.startsWith(`[dot-build] ${hint}\n`), 'ordinary file hint remains');
  }

  for (const bad of [null, [], 'invalid', {'acme/open': 'secret'}, {'acme/open': ['']},
    {'acme/*': []}, {'acme/open': [], 'Acme/Open': ['secret']}]) {
    settings(bad);
    assert.match(buildIneligible('acme/open', [hint], scopedEnv), /repo exclusion config is malformed/);
  }
  fs.writeFileSync(file, JSON.stringify(config));
  assert.equal(buildIneligible('acme/open', [hint], scopedEnv), null);
});

test('a build from a clean pushed checkout works in that checkout', async () => {
  const { calls, resolveCommit } = resolver();
  const { assignment, repositoryContext } = await prepare(own.work, '[dot-build]\nAdd a test.', { resolveCommit });
  assert.equal(assignment.execution_scope, 'implementation');
  assert.deepEqual(assignment.inputs, [{ github_repo: 'acme/own', base_sha: own.head(), head_sha: own.head() }]);
  assert.match(repositoryContext, /^Repository input: acme\/own at pushed commit/);
  assert.equal(assignment.publication, 'patch_only');
  assert.doesNotThrow(() => requirePublicationRoute(assignment));
  assert.match(repositoryContext, /Patch only; no branch or draft/);
  // Linking the checkout's own repository changes nothing and resolves nothing.
  const linked = await prepare(own.work, '[dot-build]\nIn github.com/acme/own and github.com/acme/elsewhere, add a test.', { resolveCommit });
  assert.deepEqual(linked.assignment.inputs, assignment.inputs);
  assert.deepEqual(calls, []);
});

test('a build that links another repository works on its default branch, whatever the current checkout holds', async () => {
  fs.writeFileSync(join(other.work, 'a.txt'), 'local only\n'); run(other.work, 'commit', '-qam', 'unpushed');
  try {
    for (const cwd of [other.work, undefined, join(root, 'missing-dir')]) {
      const { calls, resolveCommit } = resolver();
      const { assignment, repositoryContext } = await prepare(cwd, '[dot-build]\nRepository: github.com/acme/target, base current origin/main.\nAdd a test.', { resolveCommit });
      assert.deepEqual(calls, [['acme/target', undefined]]);
      assert.equal(assignment.execution_scope, 'implementation');
      assert.deepEqual(assignment.inputs, [{ github_repo: 'acme/target', base_sha: remoteSha, head_sha: remoteSha }]);
      assert.deepEqual(assignment.scope_paths, ['.']);
      assert.ok(assignment.brief.startsWith('[dot-build]\n'), 'no repository note or packed diff');
      assert.match(repositoryContext, /acme\/target at the default branch commit c{40}\./);
      assert.match(repositoryContext, /dalan apply <id> --dir <a checkout of acme\/target>/);
    }
  } finally { run(other.work, 'reset', '-q', '--hard', 'origin/main'); }
});

test('a patch-only result hands back the sealed patch without calling publication', async () => {
  const { assignment } = await prepare(own.work, '[dot-build]\nAdd a test.');
  const patch = Buffer.from('sealed patch fixture');
  const row = { request_id: assignment.request_id, assignment,
    report: { outcome: 'completed', workspace_evidence: { patch_artifact: {
      artifact_id: 'art_patch_only', size: patch.length, sha256: sha256(patch),
    } } } };
  let called = false;
  const result = await materializeBuildResult(row, 'Build finished.', patch, null, {}, {
    materializeResult: async () => { called = true; throw new Error('unexpected publication call'); },
  });
  assert.equal(called, false);
  assert.match(result, /art_patch_only/);
  assert.match(result, /dalan apply build_route_1/);
  assert.doesNotMatch(result, /Not published:/);
});

test('an explicit pin or pull request link selects the build base', async () => {
  const { calls, resolveCommit } = resolver();
  const sha = 'd'.repeat(40);
  const pinned = await prepare(other.work, `[dot-build]\nWork on acme/target@${sha}.`, { resolveCommit });
  assert.deepEqual(pinned.assignment.inputs, [{ github_repo: 'acme/target', base_sha: sha, head_sha: sha }]);
  const pr = await prepare(other.work, '[dot-build]\nFix the review comments on https://github.com/acme/target/pull/42', { resolveCommit });
  assert.deepEqual(pr.assignment.inputs, [{ github_repo: 'acme/target', base_sha: remoteSha, head_sha: remoteSha }]);
  assert.deepEqual(calls, [['acme/target', '#42']]);
  // A read of a pull request link keeps its old refusal: only builds resolve heads.
  await assert.rejects(prepare(other.work, 'Review https://github.com/acme/target/pull/42', { resolveCommit }), refused('unresolved_repo'));
  assert.deepEqual(calls, [['acme/target', '#42']]);
});

test('a brief that names the current checkout builds there; a pin cited for reference does not move the build', async () => {
  const { calls, resolveCommit } = resolver();
  const cited = await prepare(own.work, `[dot-build]\nIn github.com/acme/own, port the fix from acme/target@${'e'.repeat(40)}.`, { resolveCommit });
  assert.deepEqual(cited.assignment.inputs, [{ github_repo: 'acme/own', base_sha: own.head(), head_sha: own.head() }]);
  const head = await prepare(own.work, `[dot-build]\nBuild on acme/own@${own.head()}.`, { resolveCommit });
  assert.deepEqual(head.assignment.inputs, cited.assignment.inputs);
  // A pin of the checkout's own repository at another commit, or its pull request, keeps the earlier refusal.
  await assert.rejects(prepare(own.work, `[dot-build]\nBuild on acme/own@${'f'.repeat(40)}.`, { resolveCommit }), refused('unresolved_repo'));
  await assert.rejects(prepare(own.work, '[dot-build]\nFix https://github.com/acme/own/pull/7', { resolveCommit }), refused('unresolved_repo'));
  // A pin of one repository and a link to another, neither the checkout, are ambiguous.
  await assert.rejects(prepare(other.work, `[dot-build]\nPort acme/one@${'e'.repeat(40)} into github.com/acme/two.`, { resolveCommit }), refused('ambiguous_repo'));
  assert.deepEqual(calls, []);
});

// Publication requests appear in the ACP prompt header, not inferred from prose or checkout state.
for (const mode of ['branch', 'draft']) {
  const typedPublicationRefusal = error => error.failure_type === 'admission_refused' &&
    error.code === 'publication_route_unqualified' && error.message.includes(mode) &&
    /unavailable.*patch_only/i.test(error.message);
  test(`ACP prompt requesting ${mode} receives a typed refusal before preparation`, () => {
    const prompt = promptText([{ type: 'text', text: envelope(`${ATTRIBUTION}${ROLE('implementation')}publication: ${mode}\nAdd a test.`) }]);
    assert.throws(() => parsePrompt(prompt), typedPublicationRefusal);
  });
  test(`ACP preparation rejects structured ${mode} instead of substituting patch-only`, async () => {
    await assert.rejects(prepareAssignmentWithContext({
      cwd: own.work, requestId: 'build_publish', brief: '[dot-build]\nAdd a test.', publication: mode,
      validUntil: '2099-01-01T00:00:00Z',
    }, { repoOf }, env), typedPublicationRefusal);
  });
}

test('explicit patch_only is accepted without interpreting later brief prose as a publication directive', async () => {
  const parsed = parsePrompt('publication: patch_only\n[dot-build]\nAssess publication: draft behavior.');
  assert.equal(parsed.brief, '[dot-build]\nAssess publication: draft behavior.');
  const { assignment } = await prepare(own.work, parsed.brief);
  assert.equal(assignment.publication, 'patch_only');
});

test('a build that cannot get a published repository is refused at submit with a typed reason', async () => {
  const { resolveCommit } = resolver();
  fs.writeFileSync(join(own.work, 'a.txt'), 'dirty\n');
  try {
    await assert.rejects(prepare(own.work, '[dot-build]\nAdd a test.', { resolveCommit }), error =>
      refused('build_input_unpublished')(error) && /commit your changes first/.test(error.message) && /cannot be sent to a worker/.test(error.message));
    await assert.rejects(prepare(own.work, '[dot-build]\nAdd a test.', { resolveCommit }), error =>
      /dalan submit/.test(error.message)&&!/owner\/repo@FULL_SHA/.test(error.message));
    // Naming the checkout's own repository does not skip its local work.
    await assert.rejects(prepare(own.work, '[dot-build]\ngithub.com/acme/own: add a test.', { resolveCommit }), refused('build_input_unpublished'));
  } finally { run(own.work, 'checkout', '-q', '--', '.'); }
  fs.writeFileSync(join(own.work, 'a.txt'), 'two\n'); run(own.work, 'commit', '-qam', 'unpushed');
  try {
    await assert.rejects(prepare(own.work, '[dot-build]\nAdd a test.', { resolveCommit }), error =>
      refused('build_input_unpublished')(error) && /git push origin HEAD:refs\/heads\/main, then delegate again/.test(error.message));
  } finally { run(own.work, 'reset', '-q', '--hard', 'origin/main'); }
  await assert.rejects(prepare(undefined, '[dot-build]\nAdd a test.', { resolveCommit }), refused('build_needs_repository'));
  await assert.rejects(prepare(other.work, '[dot-build]\nPort github.com/acme/one into github.com/acme/two', { resolveCommit }), refused('ambiguous_repo'));
  await assert.rejects(prepare(other.work, '[dot-build]\nWork in github.com/elsewhere/app', { resolveCommit }), refused('repo_not_allowed'));
  await assert.rejects(prepare(other.work, '[dot-build]\nWork in github.com/acme/excluded', { resolveCommit }), refused('repo_not_allowed'));
  await assert.rejects(prepare(other.work, '[dot-build]\nWork in github.com/acme/missing', { resolveCommit }), refused('base_unresolved'));
});

test('a read keeps its previous repository rules and says it returns no patch', async () => {
  const { calls, resolveCommit } = resolver();
  const read = await prepare(other.work, 'Review github.com/acme/target and explain X.', { resolveCommit });
  assert.equal(read.assignment.execution_scope, 'read-only');
  assert.deepEqual(read.assignment.inputs, [{ github_repo: 'acme/waspflow', base_sha: other.head(), head_sha: other.head() }]);
  assert.match(read.repositoryContext, /Read-only: the worker answers in text and changes no files\. For a patch, delegate with role implementation/);
  assert.deepEqual(calls, []);
});

test('ambiguous explicit build pins and malformed chosen heads are refused before constructing the assignment',async()=>{
  const {calls,resolveCommit}=resolver(),sha='a'.repeat(40),otherSha='b'.repeat(40);
  for(const brief of [
    `Move acme/one@${sha} into acme/two@${otherSha}.`,
    `Compare acme/one@${sha} with acme/one@${otherSha}.`,
    `Use https://github.com/acme/one/pull/7 and https://github.com/acme/two/pull/8.`,
  ])await assert.rejects(prepare(undefined,'[dot-build]\n'+brief,{resolveCommit}),refused('ambiguous_repo'));
  assert.deepEqual(calls,[],'do not resolve any candidate on ambiguity');
  await assert.rejects(prepare(undefined,'[dot-build]\nWork in github.com/acme/one.',
    {resolveCommit:async()=> 'not-a-exact-head'}),refused('base_unresolved'));
});

test('untracked work and a detached checkout never create an implicit native build',async()=>{
  const {calls,resolveCommit}=resolver(),inert=join(own.work,'portable-inert-note.txt');
  fs.writeFileSync(inert,'fixture only, never package me\n');
  try {
    for(const brief of ['Add the fixture.', 'Work in github.com/acme/own.', `Use acme/own@${own.head()}.`])
      await assert.rejects(prepare(own.work,'[dot-build]\n'+brief,{resolveCommit}),error=>
        refused('build_input_unpublished')(error)&&!error.message.includes('never package me')&&!error.message.includes(inert));
    const external=await prepare(own.work,'[dot-build]\nWork in github.com/acme/target.',{resolveCommit});
    assert.equal(external.assignment.inputs[0].base_sha,remoteSha);
    assert.doesNotMatch(external.assignment.brief,/never package me/);
  } finally {fs.unlinkSync(inert);}
  run(own.work,'checkout','-q','--detach');
  try {
    await assert.rejects(prepare(own.work,'[dot-build]\nAdd a fixture.',{resolveCommit}),refused('build_needs_repository'));
  } finally {run(own.work,'checkout','-q','main');}
  assert.deepEqual(calls,[['acme/target',undefined]]);
});

test('build repository refusals happen before an exact commit resolver runs', async () => {
  const { calls, resolveCommit } = resolver();
  const options = { resolveCommit, allowedRepos: ['acme/excluded', 'acme/target'] };
  await assert.rejects(prepare(undefined, '[dot-build]\nRepository github.com/acme/excluded', options), refused('repo_not_allowed'));
  await assert.rejects(prepare(undefined, '[dot-build]\nFix https://github.com/acme/excluded/pull/42', options), refused('repo_not_allowed'));
  await assert.rejects(prepare(undefined, `[dot-build]\nUse acme/target@${'d'.repeat(40)} or acme/target@${'e'.repeat(40)}`, options), refused('ambiguous_repo'));
  assert.deepEqual(calls, []);
});

test('an implicit build rejects a checkout with untracked local inputs', async () => {
  const { calls, resolveCommit } = resolver();
  const file=join(own.work,'fixture-untracked.txt');
  fs.writeFileSync(file,'inert local text');
  try {
    await assert.rejects(prepare(own.work,'[dot-build]\nAdd a test.',{resolveCommit}),refused('build_input_unpublished'));
    assert.deepEqual(calls,[]);
  } finally { fs.unlinkSync(file); }
});
