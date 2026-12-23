#!/usr/bin/env node
// A click in the app (docs/app-approval.md): what the line stores and refuses, against a real Dalan process.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import fs from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { APP_LINE_ERRORS } from '../src/app-line-messages.mjs';
import { appWorld, job, lender, newClick, submitJob } from '../src/test-support/app-line-fixture.mjs';

const examples = JSON.parse(fs.readFileSync(new URL('../docs/examples/app-approval-messages.json', import.meta.url), 'utf8'));
// The expected answer, where "<any>" stands for a value that differs on each installation.
function matches(actual, expected, label) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${label}: ${JSON.stringify(actual)}`);
  for (const [key, value] of Object.entries(expected))
    if (value === '<any>') assert.ok(actual[key], `${label}: ${key}`);
    else assert.deepEqual(actual[key], value, `${label}: ${key} in ${JSON.stringify(actual)}`);
}
const workersOf = world => JSON.parse(fs.readFileSync(world.workersFile(), 'utf8')).workers;

test('every example message gets the answer in the file, and hello comes first', async t => {
  const world = await appWorld(t);
  const app = await world.start();
  matches(app.received[0], examples.from_dalan_first[0].message, 'hello');
  matches(app.received[1], examples.from_dalan_first[2].message, 'ready');
  for (const step of examples.steps) matches(await app.send(step.send), step.answer, step.name);
});

test('a Dalan that cannot take approvals says so on the line and stops', async t => {
  const world = await appWorld(t);
  const app = await world.start({ env: { DALAN_AUTH_MODE: '', DALAN_LOOPBACK: '' }, expectExit: true });
  matches(await app.next(message => message.type === 'hello'), examples.from_dalan_first[1].message, 'hello');
  assert.equal((await app.exited).code, 1);
});

test('the line must be a socket: a pipe is refused', async t => {
  const world = await appWorld(t);
  const fifo = path.join(world.home, 'fifo');
  const { spawnSync } = await import('node:child_process');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const fd = fs.openSync(fifo, 'r+');
  t.after(() => fs.closeSync(fd));
  const app = await world.start({ lineKind: fd, expectExit: true });
  assert.equal((await app.exited).code, 1);
  assert.match(app.output, /descriptor 3 is not a socket/);
});

test('the line must not be a network socket: a TCP connection is refused before anything is said on it', async t => {
  const world = await appWorld(t);
  let heard;
  const spoke = new Promise(resolve => { heard = resolve; });
  const server = net.createServer(peer => peer.on('error', () => {}).once('data', data => heard(`Dalan spoke on it: ${data}`)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const socket = net.connect(server.address().port, '127.0.0.1');
  await once(socket, 'connect');
  t.after(() => { socket.destroy(); server.close(); });
  const app = await world.start({ lineKind: socket, expectExit: true });
  assert.equal(await Promise.race([app.exited.then(exit => exit.code), spoke]), 1);
  assert.match(app.output, /descriptor 3 is a network socket/);
});

test('a click makes the worker while Dalan runs, with the least rights written down', async t => {
  const world = await appWorld(t);
  const app = await world.start();
  await app.standing();
  const one = lender();
  const answer = await app.approve(one);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(workersOf(world)['lender-a1'], { repos: [], unmediated_effects: true, workspaceAllowed: false });
  assert.match(answer.token_path, new RegExp(`^/${world.secret()}/oauth/token$`));
  assert.equal(answer.work_path, `/${world.secret()}/mcp`);
  assert.match(answer.audience, /^urn:dalan:installation:[0-9a-f-]{36}$/);
  const status = JSON.parse(world.must('status', '--json'));
  assert.ok(status.configured_workers.includes('lender-a1'));
  assert.equal(status.default_worker, 'local', 'a job that names no worker never goes to a lender');
  const id = JSON.parse(world.must('submit', '--brief', 'Which colour?', '--consumer', 'owner-digest', '--json')).request_id;
  assert.equal(JSON.parse(world.must('get', id, '--json')).target_worker, 'local');
});

// The click signs the lender in at once, so it is the only worker that is connected: still not the one Dalan picks.
test('with several workers of your own, Dalan picks one of them for a job that names none, never a lender', async t => {
  const world = await appWorld(t);
  world.must('worker', 'add', 'mine');
  const app = await world.start();
  await app.standing();
  assert.equal((await app.approve(lender())).ok, true);
  const id = JSON.parse(world.must('submit', '--brief', 'Which colour?', '--consumer', 'owner-digest', '--json')).request_id;
  assert.ok(['local', 'mine'].includes(JSON.parse(world.must('get', id, '--json')).target_worker));
});

test('the same click twice gives the same approval, in one run and after a restart; other contents are refused', async t => {
  const world = await appWorld(t);
  let app = await world.start();
  await app.standing();
  const one = lender();
  const { id: _, ...first } = await app.approve(one);
  const again = async () => { const { id, ...answer } = await app.approve(one); return answer; };
  assert.deepEqual(await again(), first);
  const refusals = async () => {
    assert.equal((await app.approve(one, { key: lender().key })).error, 'other_key');
    assert.equal((await app.approve(one, { worker: 'lender-b1' })).error, 'click_reused');
    assert.equal((await app.approve(one, { circle: 'circle-2' })).error, 'click_reused');
  };
  await refusals();
  await app.stop();
  app = await world.start();
  assert.equal((await app.approve(one)).error, 'list_not_sent', 'after a restart the list comes first');
  await app.standing([one.click]);
  assert.deepEqual(await again(), first);
  await refusals();
  assert.equal(workersOf(world)['lender-b1'], undefined, 'a refused click makes no worker');
});

test('a new click with another key replaces the old approval; the used-up click stays used up', async t => {
  const world = await appWorld(t);
  const app = await world.start();
  await app.standing();
  const one = lender();
  const first = await app.approve(one);
  const two = lender('lender-a1', 'circle-1');
  const second = await app.approve(two);
  assert.equal(second.ok, true);
  assert.notEqual(second.client_id, first.client_id);
  assert.equal(second.audience, first.audience);
  assert.equal((await app.approve(one)).error, 'ended_click');
  await app.ask('end', { click: two.click });
  assert.equal((await app.approve(two)).error, 'ended_click');
});

// Jobs and notes are addressed to the name, so a lender of another circle would read what was meant for the first one.
test('a worker name used for one circle is never given to another; the same circle may use it again', async t => {
  const world = await appWorld(t);
  let app = await world.start();
  await app.standing();
  const one = lender(), other = () => lender('lender-a1', 'circle-2');
  const refusal = answer => assert.deepEqual([answer.ok, answer.error, answer.message], [false, 'name_of_other_circle', APP_LINE_ERRORS.name_of_other_circle]);
  assert.equal((await app.approve(one)).ok, true);
  refusal(await app.approve(other())); // while it stands
  await app.ask('end', { click: one.click });
  const waiting = submitJob(world, 'lender-a1');
  refusal(await app.approve(other())); // after it was ended
  await app.stop();
  app = await world.start();
  await app.standing();
  refusal(await app.approve(other())); // and after a restart
  assert.equal(job(world, waiting).status, 'queued');
  assert.equal((await app.approve(lender('lender-a1', 'circle-1'))).ok, true);
  refusal(await app.approve(other()));
});

test('the name of a worker that Dalan did not make through a click is refused', async t => {
  const world = await appWorld(t);
  world.must('worker', 'add', 'mine');
  // A worker the owner had and removed keeps its history: its name is not free either.
  world.must('worker', 'add', 'gone');
  let app = await world.start();
  await app.stop();
  world.must('worker', 'remove', 'gone');
  app = await world.start();
  await app.standing();
  for (const name of ['local', 'mine', 'gone']) assert.equal((await app.approve(lender(name))).error, 'name_in_use', name);
  assert.equal(workersOf(world).gone, undefined);
  // A worker this feature made and the owner then gave a repository is the owner's now.
  const one = lender();
  assert.equal((await app.approve(one)).ok, true);
  await app.ask('end', { click: one.click });
  world.must('worker', 'allow', 'lender-a1', 'example-org/example-repo');
  assert.equal((await app.approve(lender())).error, 'name_in_use');
});

test('the approval is kept in the sign-in database, and the data version does not change', async t => {
  const world = await appWorld(t);
  const app = await world.start({ line: false });
  await app.stop();
  const version = () => {
    const db = new DatabaseSync(path.join(world.home, '.local/share/dalan/bridge.db'), { readOnly: true });
    try { return db.prepare('PRAGMA user_version').get().user_version; } finally { db.close(); }
  };
  const before = version();
  const lined = await world.start();
  await lined.standing();
  assert.equal((await lined.approve(lender('lender-a1', 'circle-1'))).ok, true);
  assert.equal((await lined.approve({ ...lender('lender-b1'), click: newClick() })).ok, true);
  await lined.stop();
  assert.equal(version(), before);
  const again = await world.start({ line: false });
  await again.stop();
});

test('a line with a type that is not a word is refused, and Dalan goes on', async t => {
  const world = await appWorld(t);
  const app = await world.start();
  // Both once ended the process: neither can be turned into a property name.
  const types = ['{"toString":1,"valueOf":1}', `${'['.repeat(30_000)}${']'.repeat(30_000)}`, '["approve"]', '7', 'null'];
  for (const [n, type] of types.entries()) {
    const answered = app.next(message => message.id === `p${n}`);
    app.line.write(`{"id":"p${n}","type":${type}}\n`);
    assert.deepEqual(await answered, { id: `p${n}`, ok: false, error: 'bad_message', message: APP_LINE_ERRORS.bad_message, lenders_refused: true });
  }
  assert.equal((await app.standing()).ok, true);
});
