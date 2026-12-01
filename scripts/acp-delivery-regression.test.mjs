import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getEventListeners } from 'node:events';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { CONTINUE_PROMPT } from '../src/acp-bridge.mjs';

const source = fs.readFileSync(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
function section(start, end) {
  const at = source.indexOf(start);
  const until = source.indexOf(end, at + start.length);
  assert.ok(at >= 0 && until > at);
  return source.slice(at, until);
}

test('retry budgets ignore wall-clock corrections', async () => {
  let waits = 0, now = 0;
  const waitLoop = runInNewContext(section('async function waitLoop', '// Progress stays') + '\nwaitLoop', {
    call: async () => ({status: 'timeout'}),
    readRowOrThrow: async () => ({status: 'queued'}),
    relayProgress: async () => {},
    heartbeat: async () => { waits++; now += 5; },
    Date: {now: () => waits * 10_000},
    performance: {now: () => now},
    HEARTBEAT_MS: 1000, BREAK_WAIT_MS: 15,
  });
  assert.equal((await waitLoop({}, {abort: new AbortController(), pending: {rid: 'fixture'}}, async () => {})).resumable, true);
  assert.equal(waits, 3);
});

test('abortable sleep removes its listener on timer settlement', async () => {
  const sleep = runInNewContext(section('const sleep =', '// ---------------------------------------------------------------- durable session state') + '\nsleep', {setTimeout, clearTimeout});
  const active = new AbortController();
  await sleep(1, active.signal);
  assert.equal(getEventListeners(active.signal, 'abort').length, 0);
  const aborted = new AbortController();
  aborted.abort();
  const unusedTimer = () => assert.fail('pre-aborted sleep allocated a timer');
  const abortedSleep = runInNewContext(section('const sleep =', '// ---------------------------------------------------------------- durable session state') + '\nsleep', {setTimeout: unusedTimer, clearTimeout});
  await abortedSleep(60_000, aborted.signal);
});

test('persists each delivered progress event before sending the next', async () => {
  const ctl = {pending: {progress_count: 0}};
  const receipts = [];
  const relay = runInNewContext(section('async function relayProgress', 'async function handleQuestions') + '\nrelayProgress', {
    publishPending: () => receipts.push(ctl.pending.progress_count),
  });
  const seen = [];
  const row = {progress: [{note: 'one'}, {note: 'two'}]};
  await assert.rejects(relay({}, ctl, async (_, text) => {
    if (text.startsWith('two')) throw new Error('interrupted');
    seen.push(text.trim());
  }, row), /interrupted/);
  await relay({}, ctl, async (_, text) => seen.push(text.trim()), row);
  assert.deepEqual(seen, ['one', 'two']);
  assert.deepEqual(receipts, [1, 2]);
});

test('retains an unresolved question when the result arrives', async () => {
  const copies = [];
  const ctl = {abort: new AbortController(), pending: {rid: 'fixture'}};
  let waits = 0;
  const waitLoop = runInNewContext(section('async function waitLoop', '// Progress stays') + '\nwaitLoop', {
    call: async () => ({status: waits++ === 0 ? 'question' : 'finished'}),
    readRowOrThrow: async () => ({status: 'finished', report: {receipt_id: 'receipt'}}),
    relayProgress: async () => {},
    handleQuestions: async () => { throw new Error('questions unavailable'); },
    resultText: async () => 'result',
    trackBuild: () => {},
    publishPending: () => copies.push(structuredClone(ctl.pending)),
    acp: {RequestError: class extends Error {}}, sleep: async () => {}, HEARTBEAT_MS: 1000,
  });
  await waitLoop({}, ctl, async () => {});
  assert.equal(copies.at(-1).terminal.question_delivery_unknown, true);
});

test('records an uncertain terminal delivery when notify fails and marks a deliberate retry sent', async () => {
  const handlers = new Map();
  const state = {id: 'fixture', ctl: null, completed: []};
  let saved = {completed: []};
  const agent = {onRequest(name, fn) { handlers.set(name, fn); return this; }};
  const acp = { methods: { agent: { session: {load: 'load', setConfigOption: 'config', prompt: 'prompt'} }, client: {session: {update: 'update'}} } };
  const saveSession = () => { saved = structuredClone({completed: state.completed}); };
  runInNewContext('agent' + section('  .onRequest(acp.methods.agent.session.load,', '  // Interrupt the requester') + ';\n' +
    section('function completedReplay', 'async function cancelYieldedSession'), {
    agent, acp, AbortController, CONTINUE_PROMPT, log: () => {}, readJsonPrivate: () => null,
    cancellationFile: () => '', touchSession: () => state, lockSession: async () => ({release() {}}),
    currentTurn: (s, ctl) => s.ctl === ctl, readSession: () => structuredClone(saved), promptText: value => value,
    saveSession, publishPending: saveSession, reportPresentPatches: async () => {},
    runTurn: async (s, ctl) => {
      ctl.pending = {work_id: 'fixture-work', original_prompt_request_id: 1, later_prompt_request_ids: [], later_host_task_ids: [], notes: [], terminal: {text: 'result'}};
      return {text: 'result'};
    },
  });
  const prompt = (text, requestId, notify) => handlers.get('prompt')({params: {sessionId: state.id, prompt: text}, requestId, client: {notify}});
  assert.equal((await prompt('new work', 1, async () => { throw new Error('notification failed'); })).stopReason, 'end_turn');
  assert.equal(saved.completed[0].terminal.delivery, 'unknown');
  const sent = [];
  assert.equal((await prompt('fixture-work', 2, async (_, {update}) => sent.push(update.content.text))).stopReason, 'end_turn');
  assert.equal(saved.completed[0].terminal.delivery, 'sent');
  assert.deepEqual(sent, ['result']);
});
