import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readOrCreateSecret, ownerToken } from '../src/capability.mjs';
import { assertSessionId, sessionPath, writeJsonPrivate, readJsonPrivate } from '../src/session-store.mjs';
import { promptText, unwrapUserRequest, isT3RuntimeBlock, parseIdentity, stripRolePreamble, CONTINUE_PROMPT } from '../src/t3-envelope.mjs';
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
  assert.equal(promptText([b('bare task'), b(oldInfo)]), 'bare task\n' + oldInfo);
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

const folderSentence = 'This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.';
const folders = ({ cwd = true, hidden = false, sentence = folderSentence } = {}) => [
  '<workspace_folders>', sentence, ...(cwd ? ['- Your working directory: /synthetic/project'] : []),
  '- Example source (Git repository): /synthetic/project/source', '- Example notes (folder): /synthetic/project/notes',
  ...(hidden ? ['- Not listed: 2 more'] : []), '</workspace_folders>',
].join('\n');

test('t3 envelope: multi-folder tail after runtime, linking and feedback is removed in every text-block arrangement', () => {
  const b = text => ({type:'text',text}), request = 'Repair the example, keeping <workspace_folders> in the test.';
  for (const wrap of [envelope, x => x]) for (const linking of [false,true]) for (const feedback of ['',...Object.values(feedback0118)]) for (const folder of [folders(),folders({cwd:false}),folders({hidden:true}),folders({hidden:true}).split('\n').filter(line => !line.includes('(Git repository)') && !line.includes('(folder)')).join('\n')]) {
    const tail = [info0118, ...(linking ? [linking0118] : [])].join('\n\n') + (feedback ? '\n'+feedback : '') + '\n\n'+folder;
    const head = wrap(request);
    assert.equal(promptText([b(head),b(tail)]), request, 'combined trailing text');
    assert.equal(promptText([b(head+'\n\n'+tail)]), request, 'combined request and tail');
    const parts = [head,info0118,...(linking?[linking0118]:[]),...(feedback?[feedback]:[]),folder].map(b);
    assert.equal(promptText(parts),request,'separate trailing text blocks');
  }
});

test('t3 envelope: a workspace folder list is not removed without its generated runtime context', () => {
  const b = text => ({type:'text',text}), folder = folders(), altered = folders({sentence:'A future folder sentence.'});
  for (const request of [folder, 'Read this example:\n\n'+folder, 'Read this example:\n'+folder+'\nthen continue.', 'Quoted:\n```\n'+folder+'\n```']) {
    assert.equal(promptText([b(request)]),request);
    assert.equal(promptText([b(envelope(request)),b(info0118+'\n\n'+folder)]),request);
  }
  assert.equal(promptText([b('keep'),b(folder)]),'keep\n'+folder);
  assert.equal(promptText([b(info0118),b(folder)]),info0118+'\n'+folder,'no user block precedes the tail');
  const quotedTail = 'Read this quoted example:\n```\n'+info0118+'\n\n'+folder+'\n```';
  assert.equal(promptText([b(quotedTail)]),quotedTail);
  assert.equal(promptText([b(envelope(quotedTail)),b(info0118+'\n\n'+folder)]),quotedTail);
  assert.equal(promptText([b('keep'),b(linking0118),b(folder)]),'keep\n'+linking0118+'\n'+folder,'linking by itself is no runtime anchor');
  assert.equal(isT3RuntimeBlock(folder),false); assert.equal(isT3RuntimeBlock(info0118+'\n\n'+folder),true);
  assert.equal(promptText([b('keep'),b(info0118+'\n\n'+altered)]),'keep\n'+info0118+'\n\n'+altered,'changed bare copy stays');
  assert.equal(promptText([b(envelope('keep')),b(info0118+'\n\n'+altered)]),'keep','known envelope permits a changed sentence');
  assert.equal(promptText([b('keep'),b('<runtime_info>unknown</runtime_info>\n\n'+folder)]),'keep\n<runtime_info>unknown</runtime_info>\n\n'+folder);
  const malformed = folder.replace('- Example notes','Example notes');
  assert.equal(promptText([b('keep'),b(info0118+'\n\n'+malformed)]),'keep\n'+info0118+'\n\n'+malformed);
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
