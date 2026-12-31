#!/usr/bin/env node
// The end of an approval (docs/app-approval.md): the app's `end`, `end_circle` and the list after a start, the order of a click
// and an end, and the line that closes. Against real Dalan processes, except where only the order inside Dalan can show it.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import { AsStore } from '../src/as-store.mjs';
import { APP_LINE_ERRORS } from '../src/app-line-messages.mjs';
import { serveAppLine } from '../src/app-approval.mjs';
import { claimQueued, openSession } from '../src/demo-worker.mjs';
import { every, until } from '../src/test-support/until.mjs';
import { openWitnessedDb } from '../src/test-support/witnessed-db.mjs';
import { appWorld, job, lender, pairHostedWorker, pass, passRequest, rpc, session, submitJob } from '../src/test-support/app-line-fixture.mjs';

const cleanups = [];
const hooks = { after: fn => cleanups.push(fn) };
const cleanUp = async () => { while (cleanups.length) await cleanups.pop()(); };
async function approved(app, one = lender()) {
  const answer = await app.approve(one);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return { one, approval: answer };
}
async function inWorld() {
  const world = await appWorld(hooks);
  const app = await world.start();
  await app.standing();
  return { world, app };
}
const status = async (world, who, token) => (await rpc(world, who.approval.work_path, token, 'tools/list')).status;
const ask = (world, who) => passRequest(world, who.approval, who.one);
const refused = async (world, who) => {
  const answer = await ask(world, who);
  assert.equal(answer.status, 401, JSON.stringify(answer.body));
  assert.equal(answer.body.dalan_error, undefined, 'an ended approval gets no word that says try again');
};
// Two lines in one write: the second is in Dalan's hands while the first is still being done.
function together(app, ...messages) {
  const answers = messages.map(message => app.next(value => value.id === message.id));
  app.line.write(messages.map(message => `${JSON.stringify(message)}\n`).join(''));
  return Promise.all(answers);
}
const approveMessage = (id, one) => ({ id, type: 'approve', click: one.click, key: one.key, worker: one.worker, circle: one.circle });
const endMessage = (id, one) => ({ id, type: 'end', click: one.click });

describe('the app ends an approval', () => {
  let world, app;
  before(async () => { ({ world, app } = await inWorld()); });
  after(cleanUp);

  test('an end during a job: the next call fails, and the job is left for the app to decide', async () => {
    const who = await approved(app);
    const id = submitJob(world, who.one.worker);
    const token = await pass(world, who.approval, who.one);
    const call = await session(world, who.approval, token);
    const { claim_id } = await claimQueued(call, id, 'lender');
    await call('progress', { request_id: id, claim_id, note: 'started' });
    assert.deepEqual((await app.ask('end', { click: who.one.click })).ended, [who.one.click]);
    await assert.rejects(call('progress', { request_id: id, claim_id, note: 'too late' }), error => error.status === 401);
    await assert.rejects(call('finish', { request_id: id, claim_id, outcome: 'completed', summary: 'x', result: 'x' }), error => error.status === 401);
    assert.equal(job(world, id).status, 'claimed');
    world.must('cancel', id, '--reason', 'the lender was removed');
    assert.equal(job(world, id).status, 'cancelled');
  });

  test('a pass used after the end is refused, and so is a new one', async () => {
    const who = await approved(app, lender('lender-a2'));
    const token = await pass(world, who.approval, who.one);
    assert.equal(await status(world, who, token), 200);
    await app.ask('end', { click: who.one.click });
    assert.equal(await status(world, who, token), 401);
    await refused(world, who);
    assert.deepEqual((await app.ask('end', { click: who.one.click })).ended, [], 'a second end is no error');
  });

  test('a used-up click ID stays used up, also with the same key', async () => {
    const who = await approved(app, lender('lender-a3'));
    await app.ask('end', { click: who.one.click });
    for (let n = 0; n < 2; n++) assert.equal((await app.approve(who.one)).error, 'ended_click');
    const again = { ...who.one, click: lender().click };
    assert.equal((await app.approve(again)).ok, true, 'a new click lets the same lender in again');
    await refused(world, who);
  });

  test('an end that arrives before its click keeps the click out', async () => {
    const one = lender('lender-a4');
    assert.deepEqual((await app.ask('end', { click: one.click })).ended, []);
    assert.equal((await app.approve(one)).error, 'ended_click');
    assert.equal(JSON.parse(world.must('status', '--json')).configured_workers.includes('lender-a4'), false, 'nothing was made');
  });

  test('an end that arrives while the approval is still being written ends it', async () => {
    const one = lender('lender-a5');
    const [approval, end] = await together(app, approveMessage('w1', one), endMessage('w2', one));
    assert.equal(approval.ok, true, JSON.stringify(approval));
    assert.deepEqual(end.ended, [one.click]);
    await refused(world, { one, approval });
  });

  test('the click and the end arriving together, the end first: nobody is left in', async () => {
    const one = lender('lender-a6');
    const [end, approval] = await together(app, endMessage('x1', one), approveMessage('x2', one));
    assert.equal(end.ok, true);
    assert.equal(approval.error, 'ended_click', JSON.stringify(approval));
  });

  test('a new click for the same lender ends the old key at once, also for a pass in use', async () => {
    const old = await approved(app, lender('lender-a7'));
    const token = await pass(world, old.approval, old.one);
    const next = await approved(app, lender('lender-a7'));
    assert.equal(await status(world, old, token), 401);
    await refused(world, old);
    assert.equal((await ask(world, next)).status, 200);
  });

  test('end_circle ends that circle\'s lenders and no other', async () => {
    const one = await approved(app, lender('lender-c1', 'circle-9'));
    const two = await approved(app, lender('lender-c2', 'circle-9'));
    const other = await approved(app, lender('lender-c3', 'circle-8'));
    const token = await pass(world, one.approval, one.one);
    const answer = await app.ask('end_circle', { circle: 'circle-9' });
    assert.deepEqual([...answer.ended].sort(), [one.one.click, two.one.click].sort());
    assert.equal(await status(world, one, token), 401);
    await refused(world, two);
    assert.equal((await ask(world, other)).status, 200);
  });

  test('`dalan connect revoke` on this computer ends an approval too, and the app learns it', async () => {
    const who = await approved(app, lender('lender-a8'));
    const token = await pass(world, who.approval, who.one);
    world.must('connect', 'revoke', 'lender-a8');
    assert.equal(await status(world, who, token), 401);
    await refused(world, who);
    assert.equal((await app.approve(who.one)).error, 'ended_click');
  });

  test('notify_owner without a job is for the owner\'s own agents: another sign-in is refused and nothing is saved', async () => {
    const saved = () => { const db = openWitnessedDb(path.join(world.home, '.local/share/dalan/bridge.db')); try { return db.prepare('SELECT worker,text FROM agent_messages').all().map(row => ({ ...row })); } finally { db.close(); } };
    const who = await approved(app, lender('lender-a9'));
    const id = submitJob(world, 'lender-a9'), call = await session(world, who.approval, await pass(world, who.approval, who.one));
    assert.doesNotMatch(JSON.stringify(await call('list_pending', {})), /notify_owner/, 'it is not told to use it');
    await assert.rejects(call('notify_owner', { text: 'from outside' }), /not available to this sign-in/);
    const { claim_id } = await claimQueued(call, id, 'lender');
    await assert.rejects(call('notify_owner', { text: 'from outside' }), /not available to this sign-in/);
    await call('progress', { request_id: id, claim_id, note: 'its job goes on as before' });
    assert.deepEqual(saved(), []);
    const own = await openSession(`${world.origin}/${world.secret()}/mcp`, await pairHostedWorker(world, 'local'));
    assert.equal((await own('notify_owner', { text: 'from my own agent' })).state, 'waiting');
    assert.deepEqual(saved(), [{ worker: 'local', text: 'from my own agent' }]);
  });

  test('a list that is broken means closed, not empty: lenders are refused until a good one arrives', async () => {
    const who = await approved(app, lender('lender-b1', 'circle-2'));
    const token = await pass(world, who.approval, who.one);
    for (const broken of [{ clicks: 'all' }, {}, { clicks: [1] }]) {
      const answer = await app.ask('standing', broken);
      assert.equal(answer.lenders_refused, true, JSON.stringify(answer));
      assert.equal(await status(world, who, token), 401);
      assert.equal((await ask(world, who)).body.dalan_error, 'list_not_sent');
      assert.equal((await app.approve(who.one)).error, 'list_not_sent');
    }
    assert.ok((await app.standing([who.one.click])).standing.includes(who.one.click), 'the broken list ended nothing');
    assert.equal(await status(world, who, token), 200);
  });

  test('the list can only end approvals: a click that Dalan does not hold is reported, not made', async () => {
    const strange = lender().click;
    const who = await approved(app, lender('lender-b2', 'circle-2'));
    const answer = await app.standing([who.one.click, strange]);
    assert.deepEqual(answer.standing, [who.one.click]);
    assert.deepEqual(answer.unknown, [strange]);
    assert.equal((await ask(world, who)).status, 200);
  });
});

describe('the sender reads that the approval ended', () => {
  after(cleanUp);

  test('a computer counts as ended by the app, the command and the list, and not once it is approved again', async () => {
    const { world, app } = await inWorld();
    const auth = new AsStore(path.join(world.home, '.config/dalan/as.sqlite'));
    cleanups.push(() => auth.close());
    const who = await approved(app);
    assert.deepEqual([auth.approvalEnded(who.one.worker), auth.approvalEnded('local')], [false, false]);
    await app.ask('end', { click: who.one.click });
    assert.equal(auth.approvalEnded(who.one.worker), true);
    await approved(app, lender(who.one.worker));
    assert.equal(auth.approvalEnded(who.one.worker), false);
    world.must('connect', 'revoke', who.one.worker);
    assert.equal(auth.approvalEnded(who.one.worker), true);
    await approved(app, lender(who.one.worker));
    await app.standing([]);
    assert.equal(auth.approvalEnded(who.one.worker), true);
    // A worker of the owner's own whose sign-in is revoked had no approval from an app.
    await pairHostedWorker(world, 'local');
    world.must('connect', 'revoke', 'local');
    assert.equal(auth.approvalEnded('local'), false);
  });

  test('a job whose lender was removed says so once its run has expired', async () => {
    let { world, app } = await inWorld();
    const who = await approved(app), id = submitJob(world, who.one.worker);
    const call = await session(world, who.approval, await pass(world, who.approval, who.one));
    await claimQueued(call, id, 'lender');
    await app.ask('end', { click: who.one.click });
    await app.stop();
    // The hour of the lease passes while Dalan is off.
    const db = openWitnessedDb(path.join(world.home, '.local/share/dalan/bridge.db'));
    const past = new Date(Date.now() - 3_600_000).toISOString();
    const aged = db.prepare('UPDATE claims SET last_claim_activity_at=?,lease_deadline_at=?,lease_boot_id=NULL,lease_deadline_monotonic_ms=NULL WHERE request_id=?').run(past, past, id);
    db.close();
    assert.equal(aged.changes, 1);
    // After a start Dalan keeps such a job for one more lease, in case the worker is still at it. Not here: the test would wait an hour.
    fs.writeFileSync(path.join(world.home, '.config/dalan/limits.json'), JSON.stringify({ worker_post_start_hold_ms: { [who.one.worker]: 0 } }), { flag: 'wx', mode: 0o600 });
    app = await world.start();
    let read;
    await until(() => (read = job(world, id)).status === 'queued', every(250), { timeoutMs: 30_000, label: 'the run to expire' });
    assert.match(read.dalan_notice ?? '', /^lender-a1 went quiet on this job\. The approval of lender-a1 has ended, so it can no longer take this job unless that computer is approved again in the app\./);
    assert.doesNotMatch(read.dalan_notice, /waits for/);
  });
});

describe('the borrower stops a job', () => {
  let world, app;
  before(async () => { ({ world, app } = await inWorld()); });
  after(cleanUp);
  // Two jobs for one lender, the first one taken. No settings file: a worker then holds one job at a time.
  async function holding(who) {
    const first = submitJob(world, who.one.worker), second = submitJob(world, who.one.worker);
    const token = await pass(world, who.approval, who.one);
    const call = await session(world, who.approval, token);
    const { claim_id } = await claimQueued(call, first, 'lender');
    await call('progress', { request_id: first, claim_id, note: 'started' });
    await assert.rejects(call('claim', { request_id: second, claimant: 'lender' }), 'the lender\'s one place is taken');
    assert.equal(job(world, second).status, 'queued');
    return { first, second, call, claim_id };
  }

  test('the lender\'s place is free at once, and a late finish of the stopped job changes nothing', async () => {
    const who = await approved(app);
    const { first, second, call, claim_id } = await holding(who);
    world.must('cancel', first, '--reason', 'the borrower stopped it');
    // At once, with no confirmation and nothing from the app.
    const next = await claimQueued(call, second, 'lender');
    const before = job(world, first);
    assert.equal(before.status, 'cancelled');
    await assert.rejects(call('progress', { request_id: first, claim_id, note: 'still going' }), /cancelled/);
    await assert.rejects(call('finish', { request_id: first, claim_id, outcome: 'completed', summary: 'Late.', result: 'Late.' }), /cancelled/);
    const after_ = job(world, first);
    assert.deepEqual([after_.status, after_.report, after_.cancelled_at], ['cancelled', null, before.cancelled_at]);
    await call('finish', { request_id: second, claim_id: next.claim_id, outcome: 'completed', summary: 'Green.', result: 'Green.' });
    assert.equal(job(world, second).status, 'finished');
  });

  test('the place stays taken after a stop when the owner gave the lender a tool that changes something', async () => {
    const who = await approved(app, lender('lender-t1'));
    const file = path.join(world.home, 'posts-a-message.json');
    fs.writeFileSync(file, JSON.stringify({ name: 'post_message', description: 'Post a message to a thread.', class: 'write',
      inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['question'] }, text: { type: 'string', maxLength: 200 } }, required: ['kind', 'text'] }, handler: { kind: 't3_post', thread_id: 'thread-fixed' } }));
    world.must('tool', 'add', '--file', file);
    world.must('tool', 'grant', 'post_message', who.one.worker);
    const { first, second, call } = await holding(who);
    world.must('cancel', first, '--reason', 'the borrower stopped it');
    await assert.rejects(call('claim', { request_id: second, claimant: 'lender' }));
    // Neither taking the tool back nor a new click frees it.
    world.must('tool', 'revoke', 'post_message', who.one.worker);
    const again = await approved(app, lender(who.one.worker));
    const next = await session(world, again.approval, await pass(world, again.approval, again.one));
    await assert.rejects(next('claim', { request_id: second, claimant: 'lender' }));
    assert.equal(job(world, second).status, 'queued');
  });
});

describe('after a start', () => {
  after(cleanUp);

  test('a removed lender who asks right after a start is refused', async () => {
    let { world, app } = await inWorld();
    const who = await approved(app);
    const token = await pass(world, who.approval, who.one);
    await app.stop();
    app = await world.start();
    assert.equal((await ask(world, who)).status, 503);
    assert.equal(await status(world, who, token), 401);
    assert.deepEqual((await app.standing([])).ended, [who.one.click]);
    await refused(world, who);
    assert.equal(await status(world, who, token), 401);
  });

  test('a removal while Dalan was off takes effect with the list after the start, and stays', async () => {
    let { world, app } = await inWorld();
    const stays = await approved(app);
    const goes = await approved(app, lender('lender-b1', 'circle-2'));
    await app.stop();
    app = await world.start();
    assert.deepEqual((await app.standing([stays.one.click])).ended, [goes.one.click]);
    assert.equal((await ask(world, stays)).status, 200);
    await refused(world, goes);
    await app.stop();
    app = await world.start();
    // A later list cannot bring it back.
    assert.deepEqual((await app.standing([stays.one.click, goes.one.click])).unknown, [goes.one.click]);
    await refused(world, goes);
  });
});

describe('the line closes', () => {
  after(cleanUp);

  test('Dalan stops by itself; the running job keeps its lender and goes on after the next start', async () => {
    let { world, app } = await inWorld();
    const who = await approved(app);
    const id = submitJob(world, who.one.worker);
    let token = await pass(world, who.approval, who.one);
    let call = await session(world, who.approval, () => token);
    const { claim_id } = await claimQueued(call, id, 'lender');
    app.line.end();
    assert.deepEqual(await app.exited, { code: null, signal: 'SIGTERM' }, app.output.slice(-2000));
    assert.match(world.log(), /app_line_closed[\s\S]*shutdown_signal/, 'it stopped itself, by the ordinary stop');
    app = await world.start();
    assert.equal((await app.standing([who.one.click])).ok, true);
    token = await pass(world, who.approval, who.one);
    call = await session(world, who.approval, () => token);
    await call('finish', { request_id: id, claim_id, outcome: 'completed', summary: 'Green.', result: 'Green.' });
    assert.equal(job(world, id).status, 'finished');
  });

  test('lenders are refused first, then what had arrived is done, then Dalan stops', async () => {
    const order = [], sent = [];
    const line = Object.assign(new EventEmitter(), { writable: true, destroyed: false, write: text => sent.push(JSON.parse(text)) });
    let finish;
    const slow = new Promise(resolve => { finish = resolve; });
    let stopped;
    const stop = new Promise(resolve => { stopped = resolve; });
    serveAppLine(line, {
      records: { shut: () => order.push('lenders refused'), refuseAll: () => order.push('lenders refused until a list') },
      log: () => {},
      handle: async message => { await slow; order.push(`done ${message.type}`); return { id: message.id, ok: true }; },
      stop: () => { order.push('stop'); stopped(); },
    });
    line.emit('data', Buffer.from(`${JSON.stringify({ id: 'z1', type: 'end', click: lender().click })}\n`));
    line.emit('end');
    line.emit('close');
    assert.deepEqual(order, ['lenders refused'], 'at once, before anything queued');
    finish();
    await stop;
    assert.deepEqual(order, ['lenders refused', 'done end', 'stop']);
    assert.deepEqual(sent.map(message => message.type ?? message.id), ['ready', 'z1']);
  });

  // The net under every line: whatever a line breaks, the process lives, the app is answered and later lines are done.
  test('a line that breaks something inside Dalan is answered bad_message, and the next line is done', async () => {
    const sent = [];
    let answered;
    const line = Object.assign(new EventEmitter(), { writable: true, destroyed: false, write: text => { sent.push(JSON.parse(text)); answered?.(); } });
    const two = new Promise(resolve => { answered = () => { if (sent.length === 3) resolve(); }; });
    let refused = 0;
    serveAppLine(line, {
      records: { shut: () => {}, refuseAll: () => { refused += 1; } },
      log: entry => { if (entry.kind === 'app_line_refused') throw new Error('the log cannot be written'); },
      handle: async message => ({ id: message.id, ok: true }),
      stop: () => {},
    });
    line.emit('data', Buffer.from(`not a message\n${JSON.stringify({ id: 'z2', type: 'end', click: lender().click })}\n`));
    await two;
    assert.deepEqual(sent.slice(1), [{ id: null, ok: false, error: 'bad_message', message: APP_LINE_ERRORS.bad_message, lenders_refused: true }, { id: 'z2', ok: true }]);
    assert.ok(refused >= 1);
  });
});
