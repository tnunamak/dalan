#!/usr/bin/env node
// What one click leaves alone on the owner's side, what `dalan connect list` says of a lender, and what a new key under a
// lender's worker name starts with (docs/app-approval.md). Against real Dalan processes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { installService } from '../src/service.mjs';
import { appWorld, job, lender, newClick, pairHostedWorker, pass, session, submitJob } from '../src/test-support/app-line-fixture.mjs';

const configFile = (world, name) => path.join(world.home, '.config/dalan', name);
async function start(t) {
  const world = await appWorld(t);
  const app = await world.start();
  await app.standing();
  return { world, app };
}
async function approved(app, one = lender()) {
  const approval = await app.approve(one);
  assert.equal(approval.ok, true, JSON.stringify(approval));
  return { one, approval };
}
const work = async (world, who) => session(world, who.approval, await pass(world, who.approval, who.one));
const listed = (world, worker) => JSON.parse(world.must('connect', 'list', '--json')).connections.filter(row => row.worker === worker);

test('one click changes none of the owner\'s commands that choose or count workers', { timeout: 120_000 }, async t => {
  const { world, app } = await start(t);
  // A home from before there was one signal token per worker has this file, and a hook polls its address.
  const legacy = 'a'.repeat(64);
  fs.writeFileSync(configFile(world, 'signal-token'), `${legacy}\n`, { mode: 0o600 });
  const signal = async () => (await fetch(`${world.origin}/signal/${legacy}`)).status;
  assert.equal(await signal(), 200);
  await approved(app);
  assert.equal(await signal(), 200, 'the hook that already polls still gets an answer');
  const token = world.cli('connect', 'signal-token');
  assert.equal(token.status, 0, token.stderr);

  await pairHostedWorker(world, 'local');
  fs.writeFileSync(path.join(world.home, 'resource-url'), `${world.origin}/${world.secret()}/mcp\n`, { mode: 0o600 });
  const checked = world.cli('doctor', '--auth');
  assert.doesNotMatch(checked.stdout + checked.stderr, /workers are configured/);
  assert.match(checked.stdout + checked.stderr, /\blocal\b/);

  const removed = world.cli('worker', 'remove', 'local');
  assert.notEqual(removed.status, 0, removed.stdout);
  assert.match(removed.stderr, /cannot remove the only worker/);
});

test('one click does not make a service install ask for the lender\'s name', async t => {
  const { world, app } = await start(t);
  await approved(app);
  await app.stop();
  const env = { ...world.env, XDG_CONFIG_HOME: path.join(world.home, 'units') };
  const said = await installService({ home: world.home, origin: 'https://bridge.example.test', port: world.port, target: `127.0.0.1:${world.port}`, workers: ['local'], writeUnitsOnly: true },
    { env, platform: 'linux', node: process.execPath, repo: '/opt/dalan', proxy: '/usr/lib/systemd/systemd-socket-proxyd', spawn: () => assert.fail('writing units runs nothing') })
    .then(() => '', error => String(error.message));
  assert.doesNotMatch(said, /already exists with worker/);
});

test('`dalan connect list` says that a lender is signed in while its approval stands', async t => {
  let { world, app } = await start(t);
  const who = await approved(app);
  const signedIn = () => listed(world, who.one.worker).map(row => row.signed_in);
  assert.deepEqual(signedIn(), [true], 'the app let it in, before its first pass');
  await pass(world, who.approval, who.one);
  assert.deepEqual(signedIn(), [true]);
  await app.stop();
  const without = await world.start({ line: false });
  assert.deepEqual(signedIn(), [true], 'also in a run without the line: the approval is kept');
  await without.stop();
  app = await world.start();
  await app.standing([who.one.click]);
  await app.ask('end', { click: who.one.click });
  assert.deepEqual(signedIn(), [false]);
});

test('a job that an ended lender had taken keeps the name\'s place until it is cancelled', async t => {
  const { world, app } = await start(t);
  const who = await approved(app);
  const first = submitJob(world, who.one.worker);
  const { claim_id, lease_ms } = await (await work(world, who))('claim', { request_id: first, claimant: 'lender' });
  assert.ok(claim_id);
  assert.equal(lease_ms, 3_600_000);
  await app.ask('end', { click: who.one.click });
  const again = await approved(app, { ...who.one, click: newClick() });
  const call = await work(world, again);
  const second = submitJob(world, who.one.worker);
  await assert.rejects(call('claim', { request_id: second, claimant: 'lender' }), /capacity_full|already holds/);
  world.must('cancel', first);
  assert.ok((await call('claim', { request_id: second, claimant: 'lender' })).claim_id);
});

test('another key under a lender\'s name starts with what every worker has; the same key keeps what the owner gave', async t => {
  const { world, app } = await start(t);
  const who = await approved(app);
  const name = who.one.worker;
  const spec = path.join(world.home, 'posts-a-message.json');
  fs.writeFileSync(spec, JSON.stringify({ name: 'post_message', description: 'Post a message to a thread.', class: 'write',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['question'] }, text: { type: 'string', maxLength: 200 } }, required: ['kind', 'text'] }, handler: { kind: 't3_post', thread_id: 'thread-fixed' } }));
  world.must('tool', 'add', '--file', spec);
  const give = () => { world.must('tool', 'grant', 'post_message', name); world.must('tool', 'grant', 'post_message', 'local'); };
  const toolsOf = async one => (await (await work(world, one))('list_tools', {})).tools.map(tool => tool.name).sort();
  const usual = await toolsOf(who);
  give();
  world.must('tool', 'revoke', 'ask_question', name);
  const given = [...usual.filter(tool => tool !== 'ask_question'), 'post_message'].sort();
  assert.deepEqual(await toolsOf(who), given);

  const replaced = await approved(app, { ...who.one, click: newClick() });
  assert.deepEqual(await toolsOf(replaced), given, 'a new click with the same key');
  await app.ask('end', { click: replaced.one.click });
  const back = await approved(app, { ...who.one, click: newClick() });
  assert.deepEqual(await toolsOf(back), given, 'the same key after an end');

  // Another computer: what the owner gave is gone, what the owner took away stays away.
  const least = usual.filter(tool => tool !== 'ask_question');
  const other = await approved(app, lender(name));
  assert.deepEqual(await toolsOf(other), least, 'another key that replaces a standing one');
  give();
  await app.ask('end', { click: other.one.click });
  const third = await approved(app, lender(name));
  assert.deepEqual(await toolsOf(third), least, 'another key after an end');

  const holders = JSON.parse(world.must('tool', 'list', '--json')).tools.find(tool => tool.name === 'post_message').workers;
  assert.deepEqual(holders, ['local'], 'the grants of other workers are not touched');
});
