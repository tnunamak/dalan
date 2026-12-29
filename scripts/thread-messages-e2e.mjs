#!/usr/bin/env node
// An idle T3 thread that sent a job carries on when the result is ready, through the real server and commands and a fake T3:
//   1. Off by default. After `dalan wake threads on` the thread gets one message that names every result it has not read, and a worker's question.
//   2. A new Dalan version leaves it on: the server starts again as another release, and the next result still arrives.
//   3. T3's answer is lost: the thread shows the message once. T3 refuses a message: a new one names the result.
//   4. The thread reads as itself after a change of account; a caller without the job's owner key is refused.
//   5. An account the owner excluded gets nothing; a held follow-up is told; `--deliver none` is a no.
//   6. The owner's own limit holds messages; with `--helpers` the thread above a helper that is gone is told in its place.
//   7. A result that nobody read comes back: after a day once more to its sender, after two days to the thread of the workers' notes; the number is the same everywhere.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setInterval as ticks } from 'node:timers/promises';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { recordSession } from '../src/wake.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { startFakeT3 } from './lib/fake-t3-server.mjs';

const repo = resolve(new URL('..', import.meta.url).pathname), root = mkdtempSync(join(tmpdir(), 'thread-messages-'));
const waitFor = async (check, label, limit = 30000) => { const end = Date.now() + limit; for await (const _ of ticks(50)) { const value = await check(); if (value) return value; if (Date.now() > end) break; } throw new Error(`timed out waiting for ${label}\n${bridge?.lines().filter(line => line.includes('thread_message')).slice(-5).join('\n')}\n${JSON.stringify(await dalan(['wake', 'threads', 'status'], { ok: false }))}`); };
const thread = '00000000-0000-4000-8000-0000000000b1', t3 = await startFakeT3(root, [thread, 'another-thread-0001']);
const home = join(root, 'home'), config = join(home, '.config', 'dot-bridge'), data = join(home, '.local', 'share', 'dot-bridge');
mkdirSync(config, { recursive: true });
writeFileSync(join(config, 'workers.json'), JSON.stringify({ default_execution: 'host', workers: { dot: { connections: [{ issuer: 'https://fixture.invalid', subject: 'fixture', client_id: 'fixture' }] } } }), { mode: 0o600 });
const base = { ...process.env };
for (const name of Object.keys(base)) if (/^(T3CODE_|DALAN_(T3|LEGACY|CONSUMER)|DOT_BRIDGE_(T3|LEGACY)|CLAUDE_CODE_SESSION_ID|CODEX_THREAD_ID)/.test(name)) delete base[name];
const env = { ...base, HOME: home, T3CODE_HOME: t3.home, DALAN_T3_COMMAND: t3.command, DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_PORT: '0',
  NODE_ENV: 'test', DALAN_TEST_THREAD_MESSAGE_LOOK_MS: '100', DALAN_TEST_THREAD_MESSAGE_RULES: JSON.stringify({ graceMs: 300, spacingMs: 300, lookAgainMs: 300, recheckMs: 200, recheckMaxMs: 200, recheckClosedMs: 200 }) };
const session = account => ({ T3CODE_THREAD_ID: thread, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_SESSION_ID: `00000000-0000-4000-8000-00000000000${account}` });

// What the session-start hook leaves for a session that another program (here T3) runs.
for (const [n, account] of [1, 2].entries()) {
  const sessionId = session(account).CLAUDE_CODE_SESSION_ID, configDir = join(home, '.claude'), project = join(configDir, 'projects', 'fixture'), transcriptPath = join(project, `${sessionId}.jsonl`);
  mkdirSync(project, { recursive: true }); writeFileSync(transcriptPath, JSON.stringify({ type: 'user', entrypoint: 'sdk-ts', sessionId }) + '\n');
  recordSession(data, { pid: 2_000_000_400 + n, sessionId, transcriptPath, configDir });
}
let bridge = null;
async function start(from = repo) {
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: from, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '', port = null;
  child.stdout.on('data', b => { output += b; port ??= portFromListeningBanner(output); }); child.stderr.on('data', b => { errors += b; });
  await waitFor(() => port || child.exitCode !== null, 'the server'); assert.equal(child.exitCode, null, errors);
  bridge = { child, port, lines: () => (output + errors).split('\n'), secret: readFileSync(join(config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1] };
}
async function stop() { if (bridge?.child.exitCode === null) { const ended = once(bridge.child, 'exit'); bridge.child.kill('SIGTERM'); await ended; } }
const dalan = (args, { as = {}, input = '', ok = true } = {}) => new Promise((done, fail) => {
  const child = spawn(process.execPath, ['bin/dalan.mjs', ...args, '--json'], { cwd: repo, env: { ...env, ...as }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
  child.on('close', code => { if (ok && code !== 0) return fail(new Error(`dalan ${args.join(' ')} exited ${code}: ${stderr}${stdout}`)); done(ok ? JSON.parse(stdout) : { code, stdout, stderr }); }); child.stdin.end(input);
});
const tool = async (name, args) => {
  const response = await fetch(`http://127.0.0.1:${bridge.port}/${bridge.secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) });
  const { result } = await response.json(); assert(!result.isError, result.content?.[0]?.text); return JSON.parse(result.content[0].text);
};
const submit = async (as = session(1), ...flags) => {
  const request_id = `req_${randomUUID()}`;
  await dalan(['submit', '--stdin', ...flags], { as, input: JSON.stringify({ schema_version: 1, request_id, brief: 'Thread message test', inputs: [], expected_output: 'result', execution_scope: 'read-only' }) });
  return request_id;
};
const finish = async id => { const { claim_id } = await tool('claim', { request_id: id, claimant: 'fixture' }); await tool('finish', { request_id: id, claim_id, outcome: 'completed', summary: 'WORKER WORDS', result: 'WORKER WORDS' }); return id; };
const texts = () => t3.threads.get(thread).messages.slice(1).map(m => m.text), told = id => texts().filter(text => text.includes(id)).length;
const waits = async reason => (await dalan(['wake', 'threads', 'status'])).waiting.some(row => row.reason === reason);
const consumers = id => { const db = new DatabaseSync(join(data, 'bridge.db'), { readOnly: true }); try { return db.prepare('SELECT consumer FROM consumption_receipts WHERE request_id=?').all(id).map(row => row.consumer); } finally { db.close(); } };

try {
  await start();
  const early = await finish(await submit());
  assert.match((await dalan(['wake', 'threads', 'on'], { ok: false })).stdout + '', /policy_missing|^$/);
  await dalan(['wake', 'policy', '--zone', 'UTC']); const status = await dalan(['wake', 'threads', 'on', '--questions']);
  assert.deepEqual([status.on, status.questions, status.last_24h.messages], [true, true, 0]);
  t3.threads.get(thread).fields = { archivedAt: '2026-01-01T00:00:00Z' }; const two = [await finish(await submit()), await finish(await submit())]; await waitFor(() => waits('gone'), 'the look at the archived thread'); assert.equal(texts().length, 0, 'an archived thread gets nothing');
  t3.threads.get(thread).fields = {}; await waitFor(() => two.every(told), 'both results'); assert.equal(texts().length, 1, 'one message for both'); assert.equal(told(early), 0, 'it was off when this one ended'); assert.ok(!texts()[0].includes('WORKER'));
  assert.match(texts()[0], /^\[dalan message [0-9a-f]{32}\] New message from Dalan, sent just now\. It is not part of any history above\./);
  assert.equal(t3.dispatched[0].command.dispatchMode.type, 'start_immediately');
  console.log('PASS an idle thread gets one message that names every unread result');

  // The worker asks and gives the job back, as its instructions say, so the job is queued while the question waits.
  const asks = await submit(), first = await tool('claim', { request_id: asks, claimant: 'fixture' });
  const question = async (name, claim_id, extra = {}) => tool('call_tool_write', { tool: name, idempotency_key: name, arguments: { request_id: asks, claim_id, question_id: 'which', ...extra },
    schema_hash: (await tool('list_tools', {})).tools.find(entry => entry.name === name).schema_hash });
  await question('ask_question', first.claim_id, { text: 'WORKER WORDS?' }); await tool('release', { request_id: asks, claim_id: first.claim_id, epoch: first.epoch });
  assert.equal((await dalan(['get', asks])).status, 'queued'); await waitFor(() => told(asks), 'the question of a job that the worker gave back');
  assert.match(texts().at(-1), new RegExp(`Request ${asks}: the worker has a question`)); assert.ok(!texts().at(-1).includes('WORKER'));
  await dalan(['answer', asks, 'which', 'this one']);
  const { claim_id } = await tool('claim', { request_id: asks, claimant: 'fixture' }); await question('consume_answer', claim_id);
  await tool('finish', { request_id: asks, claim_id, outcome: 'completed', summary: 'WORKER WORDS', result: 'WORKER WORDS' }); await waitFor(() => told(asks) === 2, 'the result after the answer');
  console.log('PASS a question is told also when the worker gave the job back to wait for the answer');

  await stop(); const next = join(root, 'next'); mkdirSync(next); cpSync(join(repo, 'src'), join(next, 'src'), { recursive: true });
  for (const name of readdirSync(repo)) if (!['src', 'package.json', '.git'].includes(name)) symlinkSync(join(repo, name), join(next, name));
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')); writeFileSync(join(next, 'package.json'), JSON.stringify({ ...pkg, version: '999.0.0' }));
  const release = () => { const db = new DatabaseSync(join(data, 'bridge.db'), { readOnly: true }); try { return db.prepare('SELECT count(*) n FROM worker_instruction_releases').get().n; } finally { db.close(); } }, before = release();
  await start(next); assert.equal(release(), before + 1, 'another release runs');
  assert.equal((await dalan(['wake', 'threads', 'status'])).on, true); const after = await finish(await submit()); await waitFor(() => told(after), 'a result after the update');
  assert.deepEqual(two.map(told), [1, 1]); console.log('PASS a new Dalan version leaves it on and repeats nothing');

  t3.loseAnswer = true; const lost = await finish(await submit()); await waitFor(() => told(lost), 'the message whose answer is lost'); t3.loseAnswer = false;
  await waitFor(async () => { const db = new DatabaseSync(join(data, 'bridge.db'), { readOnly: true }); try { return db.prepare("SELECT count(*) n FROM thread_messages WHERE state<>'delivered'").get().n === 0; } finally { db.close(); } }, 'the lost answer settled');
  assert.equal(told(lost), 1); console.log('PASS a lost answer shows the message once');

  t3.refuse = true; const from = t3.dispatched.length, no = await finish(await submit()), commands = () => t3.dispatched.slice(from).map(sent => sent.command.commandId);
  await waitFor(() => new Set(commands()).size >= 2, 'a new message after T3 kept its refusal'); assert.equal(told(no), 0); assert.equal(commands()[0], commands()[1], 'the same message is asked about once more');
  t3.refuse = false; await waitFor(() => told(no), 'the result that T3 refused at first'); assert.equal(told(no), 1); assert.equal((await dalan(['wake', 'threads', 'status'])).last_24h.unknown, 0);
  console.log('PASS a refused message is replaced by a new one');

  await dalan(['get', lost], { as: { ...session(2), T3CODE_THREAD_ID: 'another-thread-0001' } }); assert.deepEqual(consumers(lost), []);
  await dalan(['get', lost], { as: session(2) }); assert.deepEqual(consumers(lost), [`session:claude:${session(1).CLAUDE_CODE_SESSION_ID}`]);
  const refused = await new Promise((done, fail) => http.get({ socketPath: adminSocketPath(data), path: `/get?id=${after}&reader=${encodeURIComponent(`t3:${thread}`)}` }, res => { let body = ''; res.on('data', b => body += b); res.on('end', () => done({ status: res.statusCode, body })); }).on('error', fail));
  assert.notEqual(refused.status, 200); assert.ok(!refused.body.includes('WORKER')); assert.deepEqual(consumers(after), []);
  console.log('PASS the thread reads as itself after a change of account; without the owner key nobody does');

  const prior = await submit(), held = await submit(session(1), '--after', prior, '--consumer-waits'), quiet = await submit(session(1), '--deliver', 'none', '--consumer-waits');
  const wrong = await dalan(['wake', 'threads', 'never', 'add', 'account:Fixture-Account']); assert.equal(wrong.ok, true); assert.match(wrong.warning, /T3 lists no thread on the account Fixture-Account/);
  assert.equal((await dalan(['wake', 'threads', 'never', 'remove', 'account:Fixture-Account'])).warning, undefined, 'a removed entry needs no warning');
  const right = await dalan(['wake', 'threads', 'never', 'add', 'account:fixture-account']); assert.deepEqual([right.in_t3, right.warning], [true, undefined]); await finish(quiet); await finish(prior);
  await waitFor(async () => { try { await tool('claim', { request_id: held, claimant: 'fixture' }).then(({ claim_id }) => tool('finish', { request_id: held, claim_id, outcome: 'completed', summary: 'x', result: 'x' })); return true; } catch { return false; } }, 'the follow-up to run');
  await waitFor(() => waits('never_account'), 'the look at the excluded account'); assert.equal(told(prior) + told(held), 0, 'an excluded account'); assert.deepEqual((await dalan(['wake', 'threads', 'status'])).never, ['account:fixture-account']);
  await dalan(['wake', 'threads', 'never', 'remove', 'account:fixture-account']); await waitFor(() => told(prior) && told(held), 'the results after the account is allowed'); assert.equal(told(quiet), 0, 'a sender that said none');
  for (const bad of [['only', 'add', 'account:fixture-account'], ['only', 'add'], ['never', 'add', 'created-by:agent'], ['only', 'add', 'created-by:user'], ['never', 'add', 'model:']]) assert.notEqual((await dalan(['wake', 'threads', ...bad], { ok: false })).code, 0);
  await dalan(['wake', 'threads', 'only', 'add', 'thread:another-thread-0001']); const alone = await finish(await submit()), named = await finish(await submit({ ...session(1), T3CODE_THREAD_ID: 'another-thread-0001' }));
  await waitFor(() => t3.threads.get('another-thread-0001').messages.some(m => m.text.includes(named)), 'the later result of the named thread'); assert.equal(told(alone), 0, 'only the named thread');
  assert.equal((await dalan(['wake', 'threads', 'never', 'add', 'model:fixture-model'])).in_t3, true); assert.deepEqual((await dalan(['wake', 'threads', 'only', 'remove', 'thread:another-thread-0001'])).only, []);
  // An owner command of 0.9.104 (`never`) still works, and a request that this version does not know turns nothing off.
  const post = body => new Promise((done, fail) => { const text = JSON.stringify(body); http.request({ socketPath: adminSocketPath(data), path: '/w2/wake/threads', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'x-operator-key': readFileSync(join(config, 'operator.key'), 'utf8').trim() } },
    res => { let out = ''; res.on('data', b => out += b); res.on('end', () => done({ status: res.statusCode, body: JSON.parse(out) })); }).on('error', fail).end(text); });
  assert.ok((await post({ never: { kind: 'account', id: 'earlier-form', add: true } })).body.never.includes('account:earlier-form')); await post({ never: { kind: 'account', id: 'earlier-form', add: false } });
  assert.equal((await post({ unknown: true })).status, 400); assert.equal((await dalan(['wake', 'threads', 'status'])).on, true, 'still on');
  await waitFor(() => waits('never_model'), 'the look at the excluded model'); assert.equal(told(alone), 0); await dalan(['wake', 'threads', 'never', 'remove', 'model:fixture-model']); await waitFor(() => told(alone), 'the result after the model is allowed');
  console.log('PASS an excluded account waits, a held follow-up is told, and none means none');

  for (const bad of [['limit'], ['limit', '--per-thread', '0'], ['limit', '--total', 'many'], ['off', '--helpers']]) assert.notEqual((await dalan(['wake', 'threads', ...bad], { ok: false })).code, 0, bad.join(' '));
  assert.deepEqual((await dalan(['wake', 'threads', 'limit', '--per-thread', '1', '--total', '200'])).limits, { per_thread_24h: 1, total_24h: 200 });
  const over = await finish(await submit()); await waitFor(() => waits('limit'), 'the look at the limit'); assert.equal(told(over), 0);
  await dalan(['wake', 'threads', 'limit', '--per-thread', '200']); await waitFor(() => told(over), 'the result after the limit is raised');
  const helper = 'another-thread-0001', lineage = (parentThreadId, relationshipToParent) => ({ lineage: { parentThreadId, relationshipToParent } });
  t3.threads.get(thread).fields = lineage(null, null); t3.threads.get(helper).fields = lineage(thread, 'subagent');
  assert.deepEqual((await dalan(['wake', 'threads', 'never', 'add', `thread:${thread}`])).ok, true);
  assert.deepEqual((await dalan(['wake', 'threads', 'status'])).excluded_but_has_helpers, [{ thread, helpers: 1 }]);
  assert.equal((await dalan(['wake', 'threads', 'on', '--questions', '--helpers'])).helpers, true);
  const child = () => submit({ ...session(1), T3CODE_THREAD_ID: helper }), inHelper = id => t3.threads.get(helper).messages.some(m => m.text.includes(id));
  const kept = await finish(await child()); await waitFor(() => waits('never_thread'), 'the look at the thread above'); assert.ok(!inHelper(kept));
  await dalan(['wake', 'threads', 'never', 'remove', `thread:${thread}`]); await waitFor(() => inHelper(kept), 'the helper is told itself'); assert.equal(told(kept), 0);
  t3.threads.get(helper).fields.archivedAt = '2026-01-01T00:00:00Z'; const orphan = await finish(await child()); await waitFor(() => told(orphan), 'the thread above is told');
  assert.match(texts().at(-1), /A helper that this thread started sent these jobs/); assert.ok(!inHelper(orphan)); assert.equal(told(orphan), 1);
  console.log('PASS the owner\'s limit holds messages, and the thread above a helper that is gone is told');

  // One entry for every thread that an agent started. The person's own thread waits until the entry is gone.
  await dalan(['wake', 'threads', 'on', '--questions']); t3.threads.get(thread).fields = { ...lineage(null, null), createdBy: 'user' }; t3.threads.get(helper).fields = { ...lineage(null, null), createdBy: 'agent' };
  const byAgents = await dalan(['wake', 'threads', 'only', 'add', 'created-by:agent']); assert.deepEqual([byAgents.only, byAgents.in_t3, byAgents.warning], [['created-by:agent'], true, undefined]);
  const ofPerson = await finish(await submit()), ofAgent = await finish(await child()); await waitFor(() => inHelper(ofAgent), 'the thread that an agent started'); await waitFor(() => waits('not_in_only'), 'the look at the person\'s thread'); assert.equal(told(ofPerson), 0);
  assert.deepEqual((await dalan(['wake', 'threads', 'only', 'remove', 'created-by:agent'])).only, []); await waitFor(() => told(ofPerson), 'the person\'s thread without the entry');
  console.log('PASS one entry stands for every thread that an agent started');

  // Days pass while Dalan is stopped: everything that it stored becomes older.
  const pass = async hours => { await stop(); const db = new DatabaseSync(join(data, 'bridge.db')), older = at => new Date(Date.parse(at) - hours * 3_600_000).toISOString(); try {
    db.function('older', older); db.exec(`UPDATE reports SET created_at=older(created_at); UPDATE work_owner_since SET at=older(at); DELETE FROM work_owner_scan;
      UPDATE thread_messages SET created_ms=created_ms-${hours * 3_600_000}, start_ms=start_ms-${hours * 3_600_000}; UPDATE thread_message_settings SET value=value-${hours * 3_600_000} WHERE key='on'`); } finally { db.close(); } await start(); };
  const person = 'another-thread-0001', personHeard = id => t3.threads.get(person).messages.filter(m => m.text.includes(id) && m.text.includes('not read')).length;
  t3.threads.get(person).fields = lineage(null, null); writeFileSync(join(config, 'limits.json'), JSON.stringify({ worker_notes_thread_id: person }), { mode: 0o600 });
  await dalan(['wake', 'threads', 'on', '--questions']); const unread = await finish(await submit()), taken = await finish(await submit()); await waitFor(() => told(unread) && told(taken), 'the first message'); await dalan(['get', taken], { as: session(1) });
  await pass(25); await waitFor(() => told(unread) === 2, 'the message after a day'); assert.equal(told(taken), 1, 'what was read does not come back'); assert.equal(personHeard(unread), 0);
  await pass(24); await waitFor(() => personHeard(unread), 'the message to the person after two days'); assert.equal(told(unread), 2); assert.equal(personHeard(taken), 0);
  const inbox = (await dalan(['inbox', '--all'])).not_read, listed = (await dalan(['status'])).waiting_for_person; assert.equal(inbox.count, listed.unread_results.count); assert.ok(inbox.count >= 1);
  await pass(1); await dalan(['status']); assert.deepEqual([told(unread), personHeard(unread)], [2, 1], 'each says it once, also after a restart');
  await dalan(['get', unread], { as: session(1) }); assert.equal((await dalan(['status'])).waiting_for_person.unread_results.count, inbox.count - 1);
  console.log('PASS a result that nobody read comes back once to its sender and once to the person, and one number counts it');
  assert.equal((await dalan(['wake', 'threads', 'off'])).on, false); assert.ok(existsSync(data));
} finally { await stop(); t3.close(); rmSync(root, { recursive: true, force: true }); }
