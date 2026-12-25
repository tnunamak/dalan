#!/usr/bin/env node
// The end of a sign-in reaches a request that is already under way: one held open with its body unsent, and a call that waits
// for work or for a program. For a lender and for an ordinary worker, against real Dalan processes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, describe } from 'node:test';
import { openSession } from '../src/demo-worker.mjs';
import { scratchDir } from '../src/test-support/scratch.mjs';
import { every, until } from '../src/test-support/until.mjs';
import { appWorld, heldRequest, job, lender, pairHostedWorker, pass, rpc, session, submitJob, toolBody } from '../src/test-support/app-line-fixture.mjs';

const cleanups = [];
const hooks = { after: fn => cleanups.push(fn) };
const cleanUp = async () => { while (cleanups.length) await cleanups.pop()(); };
async function approved(app, one = lender()) {
  const answer = await app.approve(one);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return { one, approval: answer };
}
async function inWorld(options) {
  const world = await appWorld(hooks, options);
  const app = await world.start();
  await app.standing();
  return { world, app };
}
const workPath = world => `/${world.secret()}/mcp`;
const BRIEF = 'WORDS-WRITTEN-AFTER-THE-END', NOTE = 'NOTE-OF-THE-OWNER';
// A request per tool that could give a lender something, each held open before the end. The job does not exist yet.
async function holdCalls(world, token, later, messageId) {
  const held = {};
  for (const [name, args] of Object.entries({
    get: { request_id: later }, claim: { request_id: later, claimant: 'lender' }, ack_message: { message_id: messageId },
    list_tools: {}, list_pending: {},
  })) held[name] = await heldRequest(world, workPath(world), { token, body: toolBody(name, args) });
  return held;
}
async function allRefused(world, held, later) {
  for (const [name, request] of Object.entries(held)) {
    const reply = await request.finish();
    assert.equal(reply.status, 401, `${name}: ${reply.status} ${reply.text.slice(0, 300)}`);
    for (const secret of [BRIEF, NOTE]) assert.ok(!reply.text.includes(secret), `${name} gave ${secret}`);
  }
  assert.equal(job(world, later).status, 'queued', 'nobody took the job');
}
async function noteFor(world, who, token) {
  world.must('tell', NOTE, '--worker', who.one.worker);
  const listed = await rpc(world, workPath(world), token, 'tools/call', { name: 'list_pending', arguments: {} });
  assert.ok(listed.text.includes(NOTE), listed.text.slice(0, 500));
  return /(msg_[A-Za-z0-9_-]+)/.exec(listed.text)[1];
}

describe('a request held open while its sign-in ends', () => {
  after(cleanUp);

  test('nothing that the lender asked for before the end is answered after it', async () => {
    const { world, app } = await inWorld();
    const who = await approved(app);
    const token = await pass(world, who.approval, who.one);
    const held = await holdCalls(world, token, 'job-after-the-end', await noteFor(world, who, token));
    await app.ask('end', { click: who.one.click });
    submitJob(world, who.one.worker, BRIEF, 'job-after-the-end');
    await allRefused(world, held, 'job-after-the-end');
  });

  test('nothing is answered after the app sends a line that makes Dalan refuse every lender', async () => {
    const { world, app } = await inWorld();
    const who = await approved(app);
    const token = await pass(world, who.approval, who.one);
    const held = await holdCalls(world, token, 'job-while-refused', await noteFor(world, who, token));
    assert.equal((await app.ask('end', { click: 'short' })).lenders_refused, true);
    submitJob(world, who.one.worker, BRIEF, 'job-while-refused');
    await allRefused(world, held, 'job-while-refused');
  });

  // The claim is taken up, and the store refuses the revoked connection itself.
  test('an ordinary paired worker whose sign-in is revoked claims nothing', async () => {
    const { world } = await inWorld();
    const token = await pairHostedWorker(world, 'local');
    const id = submitJob(world, 'local');
    const held = await heldRequest(world, workPath(world), { token, body: toolBody('claim', { request_id: id, claimant: 'me' }) });
    world.must('connect', 'revoke', 'local');
    const reply = await held.finish();
    assert.equal(reply.status, 200, reply.text.slice(0, 300));
    assert.match(reply.text, /connection_not_live/);
    assert.equal(job(world, id).status, 'queued');
  });

  test('a held request whose sign-in stands is answered as before', async () => {
    const { world, app } = await inWorld();
    const who = await approved(app);
    const token = await pass(world, who.approval, who.one);
    const held = await heldRequest(world, workPath(world), { token, body: toolBody('get', { request_id: 'job-while-let-in' }) });
    submitJob(world, who.one.worker, BRIEF, 'job-while-let-in');
    const reply = await held.finish();
    assert.equal(reply.status, 200, reply.text.slice(0, 300));
    assert.ok(reply.text.includes(BRIEF));
  });
});

// A click makes a worker that waits for nothing. An owner can set the two waiting settings on it by hand, as on any worker.
async function waitingLender(setting, env = {}) {
  let { world, app } = await inWorld({ env });
  const who = await approved(app);
  await app.stop();
  const file = world.workersFile(), config = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(config.workers[who.one.worker], setting);
  fs.writeFileSync(file, JSON.stringify(config));
  app = await world.start();
  await app.standing([who.one.click]);
  return { world, app, who, token: await pass(world, who.approval, who.one) };
}
const refuseEveryone = async app => assert.equal((await app.ask('end', { click: 'short' })).lenders_refused, true);

describe('a call that waits for work while its sign-in ends', () => {
  after(cleanUp);

  test('a finish that waits for the next job hands none to a lender who is refused meanwhile', async () => {
    const { world, app, who, token } = await waitingLender({ finish_handoff: { wait_ms: 20_000 } });
    const first = submitJob(world, who.one.worker);
    const call = await session(world, who.approval, token);
    const { claim_id } = await call('claim', { request_id: first, claimant: 'lender' });
    const finishing = rpc(world, workPath(world), token, 'tools/call', { name: 'finish', arguments: { request_id: first, claim_id, outcome: 'completed', summary: 'Green.', result: 'Green.' } });
    await until(() => job(world, first).status === 'finished', every(20), { timeoutMs: 10_000, label: 'the finish to be stored' });
    await refuseEveryone(app);
    const next = submitJob(world, who.one.worker, BRIEF);
    const reply = await finishing;
    assert.ok(!reply.text.includes(BRIEF), reply.text.slice(0, 600));
    assert.equal(reply.status, 401, reply.text.slice(0, 300));
    assert.equal(job(world, next).status, 'queued', 'the job was not taken for the refused lender');
  });

  test('a list that waits for work shows none to a lender who is refused meanwhile', async () => {
    const { world, app, who, token } = await waitingLender({ pending_wait: { max_wait_ms: 20_000 } }, { DALAN_CATALOG_PROFILE: 'batch-claim-v1' });
    const seen = world.log().length;
    const listing = rpc(world, workPath(world), token, 'tools/call', { name: 'list_pending', arguments: { wait_ms: 20_000, free_slots: 1 } });
    await until(() => world.log().slice(seen).includes('"tool":"list_pending"'), every(20), { timeoutMs: 10_000, label: 'the list to reach Dalan' });
    await refuseEveryone(app);
    submitJob(world, who.one.worker, BRIEF);
    const reply = await listing;
    assert.ok(!reply.text.includes(BRIEF), reply.text.slice(0, 600));
    assert.equal(reply.status, 401, reply.text.slice(0, 300));
  });
});

// A tool that the owner gave the worker runs a program on this computer. The stand-in here blocks on a named pipe until the
// test writes to it.
function blockedProgram() {
  const bin = scratchDir('app-held-bin-'), started = path.join(bin, 'started'), release = path.join(bin, 'release');
  assert.equal(spawnSync('mkfifo', [release]).status, 0);
  fs.writeFileSync(path.join(bin, 't3-post'), `#!/bin/sh\ncat >/dev/null\n: > '${started}'\nread -r _ < '${release}'\n`, { mode: 0o755 });
  return { env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
    running: () => until(() => fs.existsSync(started), every(20), { timeoutMs: 10_000, label: 'the program to start' }),
    release: () => fs.writeFileSync(release, 'go\n') };
}
async function postMessage(world, worker, token) {
  const spec = path.join(world.home, 'posts-a-message.json');
  fs.writeFileSync(spec, JSON.stringify({ name: 'post_message', description: 'Post a message to a thread.', class: 'write',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['question'] }, text: { type: 'string', maxLength: 200 } }, required: ['kind', 'text'] }, handler: { kind: 't3_post', thread_id: 'thread-fixed' } }));
  world.must('tool', 'add', '--file', spec);
  world.must('tool', 'grant', 'post_message', worker);
  const { tools } = await openSession(world.origin + workPath(world), token).then(call => call('list_tools', {}));
  return { reply: rpc(world, workPath(world), token, 'tools/call', { name: 'call_tool_write',
    arguments: { tool: 'post_message', arguments: { kind: 'question', text: 'Which colour?' }, schema_hash: tools.find(tool => tool.name === 'post_message').schema_hash, idempotency_key: 'ask-once' } }) };
}

describe('a call that takes long for another reason while its sign-in ends', () => {
  after(cleanUp);

  async function refusedWhileAProgramRuns(env) {
    const program = blockedProgram();
    const { world, app } = await inWorld({ env: { ...program.env, ...env } });
    const who = await approved(app);
    const token = await pass(world, who.approval, who.one);
    const posting = await postMessage(world, who.one.worker, token);
    await program.running();
    await refuseEveryone(app);
    program.release();
    return posting.reply;
  }
  test('it is not answered when the lender is refused while the program runs', async () => {
    const reply = await refusedWhileAProgramRuns();
    assert.equal(reply.status, 401, reply.text.slice(0, 300));
  });
  // With streamed replies the answer has begun before the program ends, so the refusal is the call's own answer.
  test('the same where replies are streamed: the call gets "connection inactive" and not its result', async () => {
    const reply = await refusedWhileAProgramRuns({ DALAN_TRIAL_SSE: '1' });
    assert.equal(reply.status, 200);
    assert.match(reply.text, /connection inactive/);
    assert.doesNotMatch(reply.text, /queued|sent/);
  });
});

// `dalan connect revoke` for a worker that signed in the ordinary way. Its call gets connection_not_live, not 401.
describe('an ordinary worker whose sign-in is revoked during a call', () => {
  after(cleanUp);
  const refusal = reply => {
    assert.equal(reply.status, 200, reply.text.slice(0, 300));
    for (const secret of [BRIEF, NOTE]) assert.ok(!reply.text.includes(secret), reply.text.slice(0, 600));
    const { result } = JSON.parse(reply.text);
    assert.equal(result?.isError, true, reply.text.slice(0, 300));
    const { error, message } = JSON.parse(result.content[0].text);
    assert.equal(error, 'connection_not_live');
    return message;
  };
  async function waitingWorker(setting, env = {}) {
    const world = await appWorld(hooks, { env });
    const file = world.workersFile(), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(config.workers.local, setting);
    fs.writeFileSync(file, JSON.stringify(config));
    await world.start({ line: false });
    return { world, token: await pairHostedWorker(world, 'local') };
  }

  test('a request held open is refused, and nothing is done for it', async () => {
    const { world, token } = await waitingWorker({});
    const message = await noteFor(world, { one: { worker: 'local' } }, token);
    const held = await holdCalls(world, token, 'job-after-the-end', message);
    world.must('connect', 'revoke', 'local');
    submitJob(world, 'local', BRIEF, 'job-after-the-end');
    for (const [name, request] of Object.entries(held)) {
      const text = refusal(await request.finish());
      if (name !== 'claim') assert.match(text, /was not carried out/, name);
    }
    assert.equal(job(world, 'job-after-the-end').status, 'queued', 'nobody took the job');
    world.must('connect', 'stop'); // the first sign-in's window is still open and cannot be extended
    const again = await pairHostedWorker(world, 'local');
    assert.ok((await rpc(world, workPath(world), again, 'tools/call', { name: 'list_pending', arguments: {} })).text.includes(NOTE), 'the note is still unread');
  });

  test('a request held open while the sign-in stands is answered', async () => {
    const { world, token } = await waitingWorker({});
    const held = await heldRequest(world, workPath(world), { token, body: toolBody('get', { request_id: 'job-while-let-in' }) });
    submitJob(world, 'local', BRIEF, 'job-while-let-in');
    const reply = await held.finish();
    assert.equal(reply.status, 200);
    assert.ok(reply.text.includes(BRIEF), reply.text.slice(0, 600));
  });

  test('a stored finish stays stored: the worker reads that, and the job is not offered again', async () => {
    const { world, token } = await waitingWorker({ finish_handoff: { wait_ms: 20_000 } });
    const first = submitJob(world, 'local');
    const { claim_id } = await openSession(world.origin + workPath(world), token).then(call => call('claim', { request_id: first, claimant: 'me' }));
    const finish = { request_id: first, claim_id, outcome: 'completed', summary: 'Green.', result: 'Green.' };
    const finishing = rpc(world, workPath(world), token, 'tools/call', { name: 'finish', arguments: finish });
    await until(() => job(world, first).status === 'finished', every(20), { timeoutMs: 10_000, label: 'the finish to be stored' });
    world.must('connect', 'revoke', 'local');
    const next = submitJob(world, 'local', BRIEF);
    assert.match(refusal(await finishing), /was carried out: do not send it again, and do not do its work again/);
    assert.equal(job(world, next).status, 'queued', 'the next job was not taken for the ended sign-in');
    // What the worker does next: it signs in again, looks, and finds the job finished.
    world.must('connect', 'stop'); // the first sign-in's window is still open and cannot be extended
    const call = await openSession(world.origin + workPath(world), await pairHostedWorker(world, 'local'));
    const seen = await call('get', { request_id: first });
    assert.equal(seen.status, 'finished');
    // Its report is there, and an ended claim does not get it back to read.
    assert.equal(seen.report, null);
    assert.match(seen.result_withheld, /does not authorize previous work or its receipt/);
    const offered = (await call('list_pending', {})).assignments.map(item => item.request_id);
    assert.deepEqual(offered, [next]);
  });

  test('a list that waits for work shows none', async () => {
    const { world, token } = await waitingWorker({ pending_wait: { max_wait_ms: 20_000 } }, { DALAN_CATALOG_PROFILE: 'batch-claim-v1' });
    const seen = world.log().length;
    const listing = rpc(world, workPath(world), token, 'tools/call', { name: 'list_pending', arguments: { wait_ms: 20_000, free_slots: 1 } });
    await until(() => world.log().slice(seen).includes('"tool":"list_pending"'), every(20), { timeoutMs: 10_000, label: 'the list to reach Dalan' });
    world.must('connect', 'revoke', 'local');
    submitJob(world, 'local', BRIEF);
    refusal(await listing);
  });

  test('a program that ran to its end is said to have run', async () => {
    const program = blockedProgram();
    const { world, token } = await waitingWorker({}, program.env);
    const posting = await postMessage(world, 'local', token);
    await program.running();
    world.must('connect', 'revoke', 'local');
    program.release();
    assert.match(refusal(await posting.reply), /was carried out: do not send it again/);
  });
});
