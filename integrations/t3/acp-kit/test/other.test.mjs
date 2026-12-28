import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readOrCreateSecret, ownerToken } from '../src/capability.mjs';
import { assertSessionId, sessionPath, writeJsonPrivate, readJsonPrivate } from '../src/session-store.mjs';
import { promptText, unknownEnvelope, unwrapUserRequest, isT3RuntimeBlock, parseIdentity, stripRolePreamble, CONTINUE_PROMPT } from '../src/t3-envelope.mjs';
import { createRefuse, REFUSE_CODE, CANCEL_BUDGET_MS, cancelBudgetMs, T3_CANCEL_WINDOW_MS, CANCEL_CLEANUP_MS } from '../src/errors.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.homedir(), '.tmp-acpkit-'));
const runtime = "<runtime_info>In case you're asked: you are running in T3 Code through the acpRegistry harness, as x. No need to mention this otherwise. You can embed images and videos in your response using Markdown with absolute file paths.</runtime_info>\n\n<pull_request_linking>\nWhen the t3-code MCP server exposes link_pull_request, you must use it to register every pull request you create.\nWhen you hand the work back to the user, call unwatch_pull_request first so the thread returns to their inbox.\n</pull_request_linking>";
const envelope = u => `<t3_code_instructions>\n## T3 Code interaction mode: Default\nrules\n</t3_code_instructions>\n\n<user_request>\n${u}\n</user_request>`;

test('capability: secret is 0600, 64 hex, stable; looser mode is refused; token is HMAC per id', () => {
  const dir = tmp(), file = path.join(dir, 'sub/secret');
  const s = readOrCreateSecret(file);
  assert.match(s, /^[0-9a-f]{64}$/); assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(readOrCreateSecret(file), s);
  assert.equal(ownerToken(s, 'a'), ownerToken(s, 'a')); assert.notEqual(ownerToken(s, 'a'), ownerToken(s, 'b'));
  fs.chmodSync(file, 0o644);
  assert.throws(() => readOrCreateSecret(file), { code: 'state_permissions' });
  fs.rmSync(dir, { recursive: true });
});

test('session store: id validation, atomic private write, refuses a file that is not exactly 0600', () => {
  const dir = tmp(), id = crypto.randomUUID();
  assert.throws(() => sessionPath(dir, '../x'), { code: 'invalid_session_id' });
  assert.throws(() => assertSessionId('abc'), { code: 'invalid_session_id' });
  const file = sessionPath(dir, id), nested = path.join(dir, 'new/state', `${id}.json`);
  assert.equal(readJsonPrivate(file), null);
  writeJsonPrivate(nested, { a: 1 });
  assert.deepEqual(readJsonPrivate(nested), { a: 1 });
  assert.equal(fs.statSync(nested).mode & 0o777, 0o600); assert.equal(fs.statSync(path.dirname(nested)).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(path.dirname(nested)), [`${id}.json`], 'no temp file left');
  fs.chmodSync(nested, 0o640);
  assert.throws(() => readJsonPrivate(nested), { code: 'state_permissions' });
  fs.rmSync(dir, { recursive: true });
});

test('session store: corrupt JSON produces a safe and actionable resume error', t => {
  const file = '/synthetic/session-state.json';
  t.mock.method(fs, 'statSync', () => ({ mode: 0o600 }));
  t.mock.method(fs, 'readFileSync', () => '{synthetic private marker');
  assert.throws(() => readJsonPrivate(file), error => {
    assert.equal(error.code, 'invalid_session_state');
    assert.match(error.message, /start a new session or restore the saved state/);
    assert.doesNotMatch(error.message, /synthetic|session-state\.json/);
    return true;
  });
});

test('t3 envelope: unwrap, runtime block, role preamble, configurable identity prefix', () => {
  const b = text => ({ type: 'text', text });
  assert.equal(promptText([b(envelope('hi')), b(runtime)]), 'hi');
  assert.equal(promptText([b('hi'), b('<runtime_info>x</runtime_info>')]), 'hi\n<runtime_info>x</runtime_info>');
  assert.equal(promptText([b(runtime)]), runtime);
  assert.equal(unwrapUserRequest(`x ${envelope('hi')}`), `x ${envelope('hi')}`, 'envelope must be anchored');
  assert.ok(isT3RuntimeBlock(runtime)); assert.ok(!isT3RuntimeBlock('<runtime_info>x</runtime_info>'));
  assert.equal(stripRolePreamble('Act as the review sub-agent for this task.\n\nbody'), 'body');
  assert.equal(CONTINUE_PROMPT, 'Continue where you left off.');
  const decision = parseIdentity('Act as the research sub-agent for this task.\n\n[dot-decision:dec_1234abcd]\nthe task\n', { prefix: 'dot-decision' });
  assert.deepEqual([decision.id, decision.brief], ['dec_1234abcd', 'the task']);
  const example = parseIdentity('[example-request:abcd-1234]\nwork', { prefix: 'example-request', idPattern: /^[A-Za-z0-9-]{8,64}$/ });
  assert.deepEqual([example.id, example.brief], ['abcd-1234', 'work']);
  assert.equal(parseIdentity('[dot-decision:abcd1234]\nwork', { prefix: 'example-request' }).id, null, 'another adapter prefix is not our token');
  const bad = parseIdentity('[dot-decision:a b]\nwork', { prefix: 'dot-decision' });
  assert.deepEqual([bad.id, bad.brief], [null, '[dot-decision:a b]\nwork']);
  assert.equal(parseIdentity('no token\n', { prefix: 'dot-decision' }).id, null);
  assert.throws(() => parseIdentity('x', { prefix: 'a]|(' }));
});

test('errors: refuse is -32000 with injected RequestError; cancel budget rule', () => {
  class RequestError extends Error { constructor(code, message, data) { super(message); this.code = code; this.data = data; } }
  const refuse = createRefuse(RequestError);
  const e = refuse('nope');
  assert.ok(e instanceof RequestError); assert.equal(e.code, REFUSE_CODE); assert.equal(e.code, -32000); assert.equal(e.data, undefined);
  assert.deepEqual(refuse('x', { code: 'c' }).data, { code: 'c' });
  assert.equal(cancelBudgetMs(undefined), 5000); assert.equal(cancelBudgetMs('2500'), 2500); assert.equal(cancelBudgetMs('-1'), 5000);
  assert.equal(cancelBudgetMs(9000), CANCEL_BUDGET_MS);
  assert.equal(cancelBudgetMs(3000), 3000);
  assert.equal(cancelBudgetMs('invalid'), CANCEL_BUDGET_MS);
  assert.ok(CANCEL_BUDGET_MS + CANCEL_CLEANUP_MS < T3_CANCEL_WINDOW_MS);
});

const b = text => ({ type: 'text', text });
test('t3 envelope: the real delegate_task shape, with trailing blocks in the same text or a changed copy, reduces to the request', () => {
  const trailing = "<runtime_info>In case you're asked: you are running in T3 Code through the acpRegistry harness, as example-worker. No need to mention this otherwise.</runtime_info>\n\n<pull_request_linking>\nWhen the t3-code MCP server exposes link_pull_request, use it.\nWhen monitoring is done and you hand the work back to the user, call unwatch_pull_request first.\n</pull_request_linking>";
  const full = `<t3_code_instructions>\n## T3 Code interaction mode: Default\nrules\n## T3 Code orchestration\nmore\n</t3_code_instructions>\n\n<user_request>\nthe task\n</user_request>\n${trailing}`;
  assert.equal(unwrapUserRequest(full), 'the task');
  assert.equal(promptText([b(full)]), 'the task', 'one block');
  assert.equal(promptText([b(envelope('the task')), b(trailing)]), 'the task', 'two blocks, runtime copy not recognised');
  assert.equal(unwrapUserRequest(envelope('the task') + '\n' + trailing.split('\n\n')[0]), 'the task', 'runtime_info alone');
  assert.equal(unwrapUserRequest(envelope('the task') + '\n' + trailing.split('\n\n')[1]), 'the task', 'pull_request_linking alone');
});

test('t3 envelope: newer final runtime text is removed without dropping the request', () => {
  const b = text => ({ type: 'text', text });
  const newer = runtime.replace('images and videos', 'images, video, and audio');
  const info = newer.split('\n\n')[0];
  const oldInfo = runtime.split('\n\n')[0];
  assert.equal(promptText([b('bare task'), b(oldInfo)]), 'bare task');
  assert.equal(promptText([b('bare task'), b(info)]), 'bare task');
  assert.equal(promptText([b('bare task'), b(newer)]), 'bare task');
  assert.equal(promptText([b(envelope('wrapped task')), b(info)]), 'wrapped task');
  assert.equal(promptText([b(info)]), info);
  assert.equal(promptText([b('keep'), b('quoted ' + info)]), 'keep\nquoted ' + info);
  assert.equal(promptText([b('Read /synthetic/user/input'), b(info)]), 'Read /synthetic/user/input');
  assert.equal(promptText([b('keep'), b(info + '\n\n<pull_request_linking>unrecognized</pull_request_linking>')]),
    'keep\n' + info + '\n\n<pull_request_linking>unrecognized</pull_request_linking>');
});

test('t3 envelope: current generated suffix is removed only at final block boundaries', () => {
  const b = text => ({ type: 'text', text });
  const info = "<runtime_info>In case you're asked: you are running in T3 Code through the Example harness. No need to mention this otherwise. You can embed images, video, and audio in your response using Markdown image syntax with absolute file paths. Link any other file you produce using its absolute path so the user can open it in T3 Code's files viewer.</runtime_info>";
  const pr = '<pull_request_linking>\nLink each PR you create, take over, or push to: use the PR link tool. Before handback, call unwatch_pull_request on any PR you watch.\n</pull_request_linking>';
  const request = 'Read /synthetic/user/input, including <runtime_info>an example</runtime_info>.';
  assert.equal(promptText([b(request), b(info)]), request);
  assert.equal(promptText([b(request), b(info + '\n\n' + pr)]), request);
  assert.equal(promptText([b(request), b(info), b(pr)]), request);
  assert.equal(promptText([b(info)]), info);
  assert.equal(promptText([b(info), b(pr)]), info + '\n' + pr);
  assert.equal(promptText([b(request), b(pr)]), request + '\n' + pr);
  assert.equal(promptText([b(request), b('quote: ' + info)]), request + '\nquote: ' + info);
  assert.equal(promptText([b(request), b(info), b('unknown tail')]), request + '\n' + info + '\nunknown tail');
  const configured = info.replace('Example harness.', 'Example harness, as Example Model (model slug: example-v1) with high reasoning effort.');
  const linked = pr.replace('use the PR link tool.', 'After PR work, a child’s last line is: PR <full URL>, head <SHA>, checks and reviews <state>.');
  const cited = configured.replace(' in your response', '').replace('Link any other file you produce using its absolute path', 'Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42),');
  const listed = linked.replace('watch.\n', 'watch. When pull_request_* tools are listed, use them. pull_request_create links for you.\nIf available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.\n');
  assert.equal(promptText([b(request), b(configured + '\n\n' + linked)]), request);
  assert.equal(promptText([b(request), b(cited), b(listed)]), request);
  const altered = listed.replace('<SHA>', '<user_request>');
  assert.equal(promptText([b(request), b(cited), b(altered)]), request + '\n' + cited + '\n' + altered);
});

// Copied from T3 0.1.18-nightly.20261223.6701 (buildRuntimeInstructions). 0.1.16 has the same texts, but its setting was off by default.
const info0118 = "<runtime_info>In case you're asked: you are running in T3 Code through the acpRegistry harness, as example-worker. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.</runtime_info>";
const linking0118 = "<pull_request_linking>\nLink each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, ci_logs and ci_rerun for PRs and checks, not forge CLIs, unless the user asks. pull_request_create links for you.\nIf available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.\n</pull_request_linking>";
const feedback0118 = {
  'on-request': 'Use `t3_feedback` only when the user asks you to send T3 feedback.',
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
};

test('t3 envelope: the Agent feedback line that T3 0.1.18 adds is removed with its runtime block', () => {
  const linked = `${info0118}\n\n${linking0118}`;
  assert.equal(promptText([b(envelope('the task')), b(linked)]), 'the task', 'setting off, and the 0.1.16 default');
  for (const [mode, line] of Object.entries(feedback0118)) for (const blocks of [linked, info0118]) {
    const tail = `${blocks}\n${line}`;
    assert.equal(promptText([b(envelope('the task')), b(tail)]), 'the task', `${mode}: first message`);
    assert.equal(promptText([b(`${envelope('the task')}\n${tail}`)]), 'the task', `${mode}: one block`);
    assert.equal(promptText([b('and now this'), b(tail)]), 'and now this', `${mode}: follow-up with the block`);
  }
  assert.equal(promptText([b('and now this')]), 'and now this', 'follow-up without the block');
});

test('t3 envelope: a feedback line that the user wrote, or an unknown line, never loses the user\'s words', () => {
  const linked = `${info0118}\n\n${linking0118}`;
  for (const line of Object.values(feedback0118)) {
    const tail = `${linked}\n${line}`, quoted = `Why does T3 say this?\n${line}`;
    assert.equal(promptText([b(quoted)]), quoted, 'bare');
    assert.equal(promptText([b(line), b(tail)]), line, 'the line alone is the request');
    assert.equal(promptText([b(envelope(quoted)), b(tail)]), quoted, 'wrapped');
    assert.equal(promptText([b('keep'), b(line)]), `keep\n${line}`, 'a block of its own is not where T3 writes it');
    assert.equal(promptText([b('keep'), b(`${tail} And more.`)]), `keep\n${tail} And more.`, 'changed line');
    const pasted = `Explain this:\n${tail}\nand fix it`;
    assert.equal(promptText([b(envelope(pasted)), b(tail)]), pasted, 'a pasted copy of the whole block');
  }
  assert.ok(promptText([b(envelope('the task')), b(`${linked}\nA future line.`)]).startsWith('the task\n'), 'unknown line');
});

// What T3 0.1.18 (buildWorkspaceInstructions) makes of a repository "Example source" and a folder "Notes <old>" at ".../<notes>".
const folders0118 = [
  '<workspace_folders>',
  'This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.',
  '- Your working directory: /synthetic/project',
  '- Example source (Git repository): /synthetic/project/source',
  '- Notes old (folder): /synthetic/project/\u2039notes\u203a',
  '</workspace_folders>',
].join('\n');

test('t3 envelope: the list of folders that T3 0.1.18 adds is removed with its runtime block', () => {
  for (const line of ['', ...Object.values(feedback0118)]) for (const blocks of [info0118, `${info0118}\n\n${linking0118}`]) {
    const tail = `${blocks}${line && `\n${line}`}\n\n${folders0118}`;
    assert.equal(promptText([b(envelope('the task')), b(tail)]), 'the task', 'first message');
    assert.equal(promptText([b('and now this'), b(tail)]), 'and now this', 'follow-up with the block');
  }
});

test('t3 envelope: a list of folders that the user pasted stays whole', () => {
  const tail = `${info0118}\n\n${linking0118}\n\n${folders0118}`;
  for (const pasted of [`Why does T3 send this?\n\n${tail}`, `Why does T3 send this?\n\n${folders0118}`, folders0118]) {
    assert.equal(promptText([b(pasted)]), pasted, 'follow-up without the block');
    assert.equal(promptText([b(pasted), b(tail)]), pasted, 'follow-up with the block');
    assert.equal(promptText([b(envelope(pasted)), b(tail)]), pasted, 'first message');
  }
});

test('t3 envelope: user-written tags and unknown trailing text are kept', () => {
  const quoted = 'Explain this:\n<user_request>\nq\n</user_request>\nand <runtime_info>x</runtime_info> too';
  assert.equal(unwrapUserRequest(envelope(quoted)), quoted);
  assert.equal(unwrapUserRequest(envelope(quoted) + '\n' + runtime), quoted);
  const unknown = envelope('x') + '\n<other_block>keep</other_block>';
  assert.equal(unwrapUserRequest(unknown), 'x\n</user_request>\n<other_block>keep</other_block>', 'an unknown block after the request is not dropped');
  assert.equal(unwrapUserRequest('plain text'), 'plain text');
  assert.equal(unwrapUserRequest('x <t3_code_instructions>\n## T3 Code interaction mode: Default\n</t3_code_instructions>\n\n<user_request>\ny\n</user_request>'), 'x <t3_code_instructions>\n## T3 Code interaction mode: Default\n</t3_code_instructions>\n\n<user_request>\ny\n</user_request>', 'only an envelope at the start counts');
});

test('t3 envelope: absent tags degrade without losing the task', () => {
  const instructions = '<t3_code_instructions>\n## T3 Code interaction mode: Plan\nrules\n</t3_code_instructions>\n\n';
  assert.equal(unwrapUserRequest(`${instructions}bare task`), 'bare task', 'no user_request tag');
  assert.equal(unwrapUserRequest(`${instructions}bare task\n${runtime}`), 'bare task', 'no user_request tag, trailing blocks');
  assert.equal(unwrapUserRequest(`${instructions}<user_request>\ntask with no close`), 'task with no close');
  assert.equal(unwrapUserRequest(`${instructions}<user_request>\ntask\n${runtime}`), 'task', 'missing close tag, trailing blocks');
});

test('envelope: an agent-sent delegate_task keeps a [dot-build] first line after T3 attribution and role preamble', async () => {
  const { buildAssignment, isBuild } = await import('../../../../src/acp-bridge.mjs');
  const sent = '[T3 Code: the agent in T3 thread "mcp:launch:3fb30779" sent this message, not the user.]\n\nAct as the implementation sub-agent for this task.\n\n[dot-build] cmd/a_test.go\nAdd a test.';
  const { brief, id } = parseIdentity(sent, { prefix: 'dot-decision' });
  assert.equal(id, null);
  assert.equal(brief, '[dot-build] cmd/a_test.go\nAdd a test.');
  assert.equal(isBuild(brief), true);
  const sha = 'a'.repeat(40);
  const inputs = [{ github_repo: 'fixture/example', base_sha: sha, head_sha: sha }];
  const assignment = buildAssignment({ requestId: 'req_envelope_fixture', brief, inputs, build: isBuild(brief),
    denyPathTerms: ['private-fixture'] });
  assert.deepEqual(assignment.inputs, inputs);
  assert.deepEqual(assignment.scope_paths, ['.']);
  assert.equal(assignment.execution_scope, 'implementation');
  assert.deepEqual(assignment.deny_path_terms, ['private-fixture']);
  assert.equal(assignment.brief, brief);
  // With a decision token after the attribution, the token is still found.
  assert.equal(parseIdentity('[T3 Code: the agent in T3 thread "t1" sent this message, not the user.]\n\n[dot-decision:abcdefgh12]\n[dot-build] x.go\nbrief', { prefix: 'dot-decision' }).id, 'abcdefgh12');
  // A user's own text that merely mentions the phrase mid-brief is kept.
  assert.match(parseIdentity('fix it\n[T3 Code: the agent in T3 thread "t" sent this message, not the user.]', { prefix: 'dot-decision' }).brief, /T3 Code: the agent/);
});

// T3 0.1.19-nightly.20261227 (t3AcpPromptWithInstructions, buildRuntimeInstructions): the request first, T3's instructions after it.
const rules0119 = "## T3 Code interaction mode: Default\n\nPrefer making reasonable assumptions and carrying out the user's request.\n\n## T3 Code orchestration\n\nmore";
const requestFirst = (text, checksum = '0123456789abcdef') => `<user_request>\n${text}\n</user_request>\n\n<t3_code_instructions>\n${rules0119}\n\n[T3 Code ${checksum}]\n</t3_code_instructions>`;
const linking0119 = '<pull_request_linking>\nIf the user wants no PR links, or this thread open after merges: unlink_pull_request each PR you open, even via CLI (T3 links it), never link it; watch only if asked. After PR work, a child\'s last line is: PR <full URL>, head <SHA>, checks and reviews <state>. pull_request_create links for you.\nIf available, link_issue each issue you take on or file, even via CLI; skip ones you only read.\n</pull_request_linking>';

test('t3 envelope: the request comes first since T3 0.1.19, and nothing of T3 stays in the task', () => {
  const tail = `${info0118}\n\n${linking0119}`;
  for (const text of ['the task', '', 'two\n\nparts', `Explain:\n${requestFirst('inner')}\nthanks`, 'a </user_request> b']) {
    assert.equal(promptText([b(requestFirst(text))]), text, 'alone');
    assert.equal(promptText([b(requestFirst(text)), b(tail)]), text, 'with the final block');
    assert.equal(promptText([b(requestFirst(text)), b(info0118), b(linking0119)]), text, 'with two final blocks');
    assert.equal(promptText([b(`${requestFirst(text)}\n\n${tail}`)]), text, 'in one block');
  }
  assert.equal(promptText([b('and now this'), b(tail)]), 'and now this', 'a follow-up has no envelope');
  const more = `${requestFirst('the task')}\nThe user wrote on.`;
  assert.equal(promptText([b(more)]), more, 'text after the envelope is not T3\'s');
});

test('t3 envelope: an identity token and a role are found in the request-first envelope, whoever sent it', () => {
  for (const sender of ['', '[T3 Code: the agent in T3 thread "mcp:launch:1" sent this message, not the user.]\n\n',
    '[T3 Code: the agent in T3 thread "mcp:launch:1" on linked environment "env-2" sent this message, not the user.]\n\n',
    "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n",
    '[T3 Code: scheduled task "scheduled-task:7" sent this prompt, not the user typing in this chat.]\n\n']) {
    const text = promptText([b(requestFirst(`${sender}Act as the review sub-agent for this task.\n\n[dot-decision:dec_1234abcd]\nthe task`)), b(info0118)]);
    assert.deepEqual([parseIdentity(text, { prefix: 'dot-decision' })].map(({ id, brief }) => ({ id, brief })), [{ id: 'dec_1234abcd', brief: 'the task' }]);
  }
});

test('t3 envelope: an order this version does not know is told from a request', () => {
  const swapped = `<t3_code_rules_instructions>\nx\n</t3_code_rules_instructions>\n<user_request>\ny\n</user_request>`;
  assert.ok(unknownEnvelope(swapped));
  assert.ok(unknownEnvelope(`${requestFirst('the task')}\nMore from T3.`));
  for (const text of ['the task', '', '<user_request>\nonly this\n</user_request>', `Explain:\n${swapped}`]) assert.ok(!unknownEnvelope(text));
});
