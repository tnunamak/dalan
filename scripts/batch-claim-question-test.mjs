#!/usr/bin/env node
// W2b: on batch-claim-v1 a hosted worker sees the typed question tools in its
// own tool list, asks directly, and the requester answers through the stdio
// work tools; the next claim carries the answer and consumes it.
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
const fetch = fetchForPublicHost('dot-bridge.example.test');
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DotBridgeAdapter } from './conformance/adapter-dot-bridge.mjs';
import { createRequesterWorkRoute, handleFrame } from '../src/mcp-stdio.mjs';

const adapter = new DotBridgeAdapter({ serverEnv: { DOT_BRIDGE_CATALOG_PROFILE: 'batch-claim-v1' } });
try {
  await adapter.init(); await adapter.reset();
  // 1. tools/list for the worker contains the question tools, and progress no
  // longer calls a QUESTION: note a way to ask the owner.
  const listed = await fetch(`http://127.0.0.1:${adapter.port}/${adapter.secret}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${adapter.token('W1')}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(listed.status, 200);
  const tools = (await listed.json()).result.tools;
  const names = tools.map(tool => tool.name);
  assert.ok(names.includes('ask_question'), 'batch-claim-v1 tools/list must contain ask_question');
  assert.ok(names.includes('consume_answer'), 'batch-claim-v1 tools/list must contain consume_answer');
  const progress = tools.find(tool => tool.name === 'progress');
  assert.doesNotMatch(progress.description, /QUESTION:.*forward/i);
  assert.match(progress.description, /ask_question/);

  // The requester offers the job through the stdio work route, wired to this
  // same bridge over its owner routes.
  const call = async (route, { method, token, payload }) => {
    const reply = await adapter.admin(method, route, payload, token);
    if (reply.error) throw Object.assign(new Error(reply.error), { code: reply.errorCode ?? reply.error, ...(reply.errorCode === 'owner_access_unavailable' ? { owner_access_unavailable: true } : {}) });
    return reply.value;
  };
  const requesterWork = createRequesterWorkRoute({ call, credential: () => 'owner-token-batch-question', answerReceiptsDir:path.join(adapter.home,'.local/share/dot-bridge/receipts') });
  const rpc = async (name, args) => {
    const frame = await handleFrame(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { requesterWork });
    assert.equal(frame.error, undefined, JSON.stringify(frame.error));
    return frame.result;
  };
  const id = adapter.requestId('batch_question');
  const handle = 'sg_' + 'B'.repeat(26);
  const offered = await rpc('dalan_work_offer', {
    subagent_id: handle,
    assignment: { schema_version: 1, request_id: id, brief: 'Batch question fixture', inputs: [], expected_output: 'one answer', execution_scope: 'read-only' },
  });
  assert.notEqual(offered.isError, true, JSON.stringify(offered));
  assert.equal(offered.structuredContent.request_id, id);

  // 2. A worker claims through the batch claim, then asks directly; the job parks.
  const batch = await adapter.mcp('W1', 'claim', { next: 1, claimant: 'W1', acquisition_id: 'batch-question-1' });
  assert.ok(batch.value?.claims?.[0]?.claim_id, JSON.stringify(batch));
  const grant = batch.value.claims[0];
  assert.equal(grant.request_id, id);
  assert.ok(Buffer.byteLength(JSON.stringify(grant)) < 600, 'the compact grant fits below 600 bytes');
  const briefBytes = Buffer.byteLength('Batch question fixture');
  assert.equal(Object.hasOwn(grant, 'brief_bytes'), false, 'the compact grant leaves the size to get');
  assert.doesNotMatch(JSON.stringify(grant), /ask_question|release your claim/i, 'the compact grant carries no question guidance');
  // The compact grant stays small and points at get; the get reply for the claim names the direct question tool.
  const read = await adapter.mcp('W1', 'get', { request_id: id, claim_id: grant.claim_id });
  assert.equal(read.value?.brief_bytes, briefBytes, 'get says how long the task is');
  assert.equal(Buffer.byteLength(read.value.assignment.brief), briefBytes);
  assert.match(read.value.guidance, /If the brief you see is shorter than brief_bytes, ask before you start\./);
  assert.ok(Object.keys(read.value).indexOf('brief_bytes') < Object.keys(read.value).indexOf('assignment'), 'the size stands before the task, where a cut answer still shows it');
  assert.match(read.value?.guidance ?? '', /ask the owner with ask_question/, JSON.stringify(read.value?.guidance));
  assert.doesNotMatch(read.value?.guidance ?? '', /list_tools and call_tool_write to ask/);
  const asked = await adapter.mcp('W1', 'ask_question', { request_id: id, claim_id: grant.claim_id, question_id: 'Q', text: 'Which option?' });
  assert.equal(asked.value?.question_id, 'Q', JSON.stringify(asked));
  assert.equal(adapter.q1('SELECT state FROM question_parks WHERE request_id=? AND question_id=?', id, 'Q')?.state, 'parked');
  // The reply was lost: the same ID with the same text gets the same answer, now and in every later state. Another text is refused.
  const askAgain = text => adapter.mcp('W1', 'ask_question', { request_id: id, claim_id: grant.claim_id, question_id: 'Q', text });
  const sameAnswer = async state => {
    const again = await askAgain('Which option?');
    assert.equal(again.value?.duplicate, true, JSON.stringify(again));
    assert.deepEqual([again.value.recorded, again.value.question_id, again.value.parked.expires_at, again.value.parked.state], [true, 'Q', asked.value.parked.expires_at, state]);
    assert.ok((await askAgain('Which other option?')).error, 'another text under the same ID is refused');
  };
  await sameAnswer('parked');
  assert.equal(adapter.q1('SELECT count(*) n FROM job_questions WHERE request_id=? AND question_id=?', id, 'Q').n, 1);

  // 3. The requester lists and answers the question; the park is input_ready.
  const questions = await rpc('dalan_work_questions', { subagent_id: handle, request_id: id });
  assert.notEqual(questions.isError, true, JSON.stringify(questions));
  assert.ok(questions.structuredContent.questions.some(q => q.question_id === 'Q'), JSON.stringify(questions.structuredContent));
  // v3 W2.3: the requester tool is a model's route. Without the owner's opt-in it is refused and the question stays parked.
  const refusedAnswer = await rpc('dalan_work_answer', { subagent_id: handle, request_id: id, question_id: 'Q', text: 'Use option A.' });
  assert.equal(refusedAnswer.isError, true, JSON.stringify(refusedAnswer));
  assert.equal(adapter.q1('SELECT state FROM question_parks WHERE request_id=? AND question_id=?', id, 'Q')?.state, 'parked');
  const operator = fs.readFileSync(path.join(adapter.home, '.config/dot-bridge/operator.key'), 'utf8').trim();
  await new Promise((resolve, reject) => {
    const body = JSON.stringify({ enabled: true });
    const req = http.request({ socketPath: adapter.socket, method: 'POST', path: '/clarification-optin', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-operator-key': operator } }, res => { res.resume(); res.on('end', () => res.statusCode === 200 ? resolve() : reject(new Error('opt-in refused'))); });
    req.on('error', reject); req.end(body);
  });
  const answered = await rpc('dalan_work_answer', { subagent_id: handle, request_id: id, question_id: 'Q', text: 'Use option B.' });
  assert.notEqual(answered.isError, true, JSON.stringify(answered));
  assert.equal(adapter.q1('SELECT state FROM question_parks WHERE request_id=? AND question_id=?', id, 'Q')?.state, 'input_ready');

  // 4. The asking run releases; the next batch claim gets the answer and consumes it.
  const released = await adapter.mcp('W1', 'release', { request_id: id, claim_id: grant.claim_id, epoch: grant.epoch });
  assert.equal(released.value?.released, true, JSON.stringify(released));
  await sameAnswer('input_ready');
  const nextBatch = await adapter.mcp('W1', 'claim', { next: 1, claimant: 'W1', acquisition_id: 'batch-question-2' });
  const next = nextBatch.value?.claims?.[0];
  assert.ok(next?.claim_id, JSON.stringify(nextBatch));
  assert.equal(next.request_id, id);
  assert.equal(next.parked_answer?.answer, 'Use option B.', JSON.stringify(next.parked_answer));
  await sameAnswer('input_ready');
  const consumed = await adapter.mcp('W1', 'consume_answer', { request_id: id, claim_id: next.claim_id, question_id: 'Q' });
  assert.equal(consumed.value?.answer, 'Use option B.', JSON.stringify(consumed));
  await sameAnswer('consumed');
  console.log('PASS batch-claim-v1 direct question parks, requester answers, next claim consumes');
} finally { await adapter.close(); }

// Strict protocol jobs must be admitted by their own server catalog.
const strictAdapter = new DotBridgeAdapter({ serverEnv: { DOT_BRIDGE_CATALOG_PROFILE: 'protocol-v0' } });
try {
  await strictAdapter.init(); await strictAdapter.reset();
  const submitted = await strictAdapter.invoke('owner', {
    v: 0, op: 'submit', job: 'J', key: 'strict-submit',
    body: {source:'git:BASE',scope:'read:fixture',policy:'P0',destination:'owner-inbox',retainUntil:1000},
  });
  assert.equal(submitted.reply?.ok, true, JSON.stringify(submitted));
  const strict = await strictAdapter.mcp('W2', 'claim', {
    request_id: strictAdapter.requestId('J'), claimant: 'W2', command_key: 'strict-claim', expected_revision: 1,
  });
  assert.ok(strict.value?.claim_id, JSON.stringify(strict));
  assert.doesNotMatch(strict.value.guidance ?? '', /ask_question|release your claim/i);
} finally { await strictAdapter.close(); }
