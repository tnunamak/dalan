#!/usr/bin/env node
// What one click leaves alone on the owner's side, what `dalan connect list` says of a lender, and what a new key under a
// lender's worker name starts with (docs/app-approval.md). Against real Dalan processes.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { installService } from '../src/service.mjs';
import { lenderNames } from '../src/workers.mjs';
import { defaultPath } from '../src/paths.mjs';
import { installBox, makeRoot } from '../src/test-support/service-install-box.mjs';
import { appWorld, job, lender, newClick, pairHostedWorker, pass, passRequest, session, submitJob } from '../src/test-support/app-line-fixture.mjs';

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
  const lent = await approved(app);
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
  world.must('worker', 'remove', lent.one.worker);
  assert.equal(await signal(), 200, 'also after the lender is removed again');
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

test('a name that the owner removes and adds again is a worker of their own', { timeout: 120_000 }, async t => {
  let { world, app } = await start(t);
  const ended = await approved(app), standing = await approved(app, lender('lender-b1')), kept = await approved(app, lender('lender-c1'));
  await app.ask('end', { click: ended.one.click });
  const takeForOwn = name => { world.must('worker', 'remove', name); world.must('worker', 'add', name); };
  const writeEntry = (name, fields) => {
    const file = configFile(world, 'workers.json'), profile = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(profile.workers[name], fields);
    fs.writeFileSync(file, JSON.stringify(profile));
  };
  takeForOwn(ended.one.worker);
  await app.stop();
  takeForOwn(standing.one.worker); // no service runs, so nothing revokes this approval
  // What the owner or anyone writes into an entry does not decide whose it is: here each looks like the other's.
  writeEntry(ended.one.worker, { workspaceAllowed: false });
  writeEntry(kept.one.worker, { workspaceAllowed: true });
  app = await world.start();
  assert.deepEqual((await app.standing([standing.one.click, kept.one.click])).standing, [kept.one.click]);
  assert.notEqual((await passRequest(world, standing.approval, standing.one)).status, 200, 'the old lender gets no pass under the owner\'s name');
  assert.deepEqual(listed(world, standing.one.worker).map(row => row.signed_in), [false]);
  const unnamed = world.cli('connect', 'signal-token');
  assert.match(unnamed.stderr, /configured: local, lender-a1, lender-b1\s*$/, 'the two taken names count, the lender\'s does not');
  for (const name of [ended.one.worker, standing.one.worker]) {
    world.must('connect', 'signal-token', '--worker', name);
    assert.equal((await app.approve(lender(name))).error, 'name_in_use', 'a later click leaves the owner\'s worker alone');
  }
  world.must('worker', 'remove', 'local'); // the owner has others
});

test('a failure while the owner takes a name never leaves the lender signed in under it', { timeout: 120_000 }, async t => {
  let { world, app } = await start(t);
  const who = await approved(app), busy = await approved(app, lender('lender-b1'));
  const names = () => Object.keys(JSON.parse(fs.readFileSync(configFile(world, 'workers.json'), 'utf8')).workers);
  // A `worker add` that is refused, because the lender still has the name, takes nothing from the lender.
  assert.notEqual(world.cli('worker', 'add', who.one.worker).status, 0);
  assert.equal((await passRequest(world, who.approval, who.one)).status, 200);
  await app.stop();
  world.must('worker', 'remove', who.one.worker);
  world.must('worker', 'remove', busy.one.worker);
  // The click's record cannot be deleted, because another program holds the store: no worker is added, and the owner repeats.
  const holder = new DatabaseSync(configFile(world, 'as.sqlite'));
  holder.exec('BEGIN IMMEDIATE');
  assert.notEqual(world.cli('worker', 'add', busy.one.worker).status, 0);
  assert.deepEqual(names(), ['local']);
  holder.exec('ROLLBACK');
  holder.close();
  world.must('worker', 'add', busy.one.worker);
  // The entry cannot be written: the lender has lost the name by then.
  const backup = configFile(world, 'workers.json.bak');
  fs.rmSync(backup, { force: true });
  fs.mkdirSync(backup);
  assert.notEqual(world.cli('worker', 'add', who.one.worker).status, 0);
  assert.ok(!names().includes(who.one.worker));
  fs.rmdirSync(backup);
  app = await world.start();
  assert.deepEqual((await app.standing([who.one.click, busy.one.click])).standing, []);
  assert.notEqual((await passRequest(world, who.approval, who.one)).status, 200);
  world.must('worker', 'add', who.one.worker);
});

test('`dalan init` that writes a lost worker file again takes a lender\'s name for the owner', { timeout: 120_000 }, async t => {
  let { world, app } = await start(t);
  const who = await approved(app);
  await app.stop();
  fs.rmSync(configFile(world, 'workers.json'));
  world.must('init', '--worker', who.one.worker, '--public-url', world.origin);
  app = await world.start();
  assert.deepEqual((await app.standing([who.one.click])).standing, []);
  assert.notEqual((await passRequest(world, who.approval, who.one)).status, 200);
});

// What a click leaves behind for a name whose worker the owner has since removed: the record that a click made it.
function recordClick(config, name) {
  const db = new DatabaseSync(path.join(config, 'as.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS app_workers(worker TEXT PRIMARY KEY) WITHOUT ROWID');
  db.prepare('INSERT INTO app_workers VALUES(?)').run(name);
  db.close();
}
async function installed(t) {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const box = installBox(root, 'owner'), config = defaultPath(box.home, '.config/dot-bridge');
  const install = more => installService({ ...box.options(more), gozar: true }, box.seams);
  await install();
  const names = () => Object.keys(JSON.parse(fs.readFileSync(path.join(config, 'workers.json'), 'utf8')).workers);
  return { config, install, names };
}

test('a service reinstall that adds a name which a click once used takes it for the owner', async t => {
  const { config, install, names } = await installed(t);
  recordClick(config, 'lender-a1');
  // The entry cannot be written: the record is gone by then, so the failure leaves the name with nobody.
  const backup = path.join(config, 'workers.json.bak');
  fs.rmSync(backup, { force: true });
  fs.mkdirSync(backup);
  await assert.rejects(install({ workers: ['muse', 'lender-a1'] }));
  assert.ok(!lenderNames(config).has('lender-a1'), 'the lender has lost the name');
  fs.rmdirSync(backup);
  await install({ workers: ['muse', 'lender-a1'] });
  assert.ok(names().includes('lender-a1'));
});

test('a service install that writes a lost worker file again takes a lender\'s name for the owner', async t => {
  const { config, install, names } = await installed(t);
  recordClick(config, 'lender-a1');
  fs.rmSync(path.join(config, 'workers.json'));
  await install({ workers: ['muse', 'lender-a1'] });
  assert.ok(names().includes('lender-a1'));
  assert.ok(!lenderNames(config).has('lender-a1'), 'the name is the owner\'s');
});

// With the relationship of the owner's own worker ended, a job that names no worker has nowhere of the owner's to go.
const endOwn = (world, worker = 'local') => {
  const own = JSON.parse(world.must('relationships', 'list', '--json')).relationships.find(row => row.counterpart_ref === worker && !row.ended_at);
  world.must('relationships', 'end', own.relationship_id);
};
function send(world, { worker, extra = [] } = {}) {
  const id = `app-job-${randomBytes(5).toString('hex')}`, file = path.join(world.home, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, request_id: id, brief: 'Say a colour.', inputs: [], execution_scope: 'read-only', expected_output: 'A plain-text answer.' }));
  return { id, ...world.cli('submit', '--file', file, ...(worker ? ['--worker', worker] : []), '--consumer', 'owner-digest', ...extra) };
}
const refused = (sent, said) => { assert.notEqual(sent.status, 0, sent.stdout); assert.match(sent.stderr, said); };

test('a Dalan without the built-in sign-in sends a job that names no worker to no lender', { timeout: 120_000 }, async t => {
  const { world, app } = await start(t);
  await approved(app);
  await app.stop();
  // Without the built-in sign-in, the owner's worker file names each worker's sign-in itself.
  const file = configFile(world, 'workers.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [name, worker] of Object.entries(config.workers)) worker.connections = [{ issuer: 'https://id.example.test', subject: name, client_id: name }];
  config.workers = Object.fromEntries(Object.entries(config.workers).reverse()); // the lender first: nothing but the record holds it back
  fs.writeFileSync(file, JSON.stringify(config));
  const olderSignIn = { line: false, env: { DALAN_AUTH_MODE: 'legacy', DALAN_LOOPBACK: '', DALAN_DEV_ALLOW_UNAUTHENTICATED: '1', DALAN_BIND_HOST: '127.0.0.1' } };
  const older = await world.start(olderSignIn);
  endOwn(world);
  refused(send(world), /relationship_ended/);
  // The record is there and cannot be read: Dalan does not guess who is a lender.
  await older.stop();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(configFile(world, `as.sqlite${suffix}`), { force: true });
  fs.writeFileSync(configFile(world, 'as.sqlite'), 'not a database');
  await world.start(olderSignIn);
  refused(send(world), /cannot read which workers/);
});

test('a name that the owner takes back is the owner\'s at once, without a restart', { timeout: 120_000 }, async t => {
  const { world, app } = await start(t);
  await approved(app);
  endOwn(world);
  refused(send(world), /relationship_ended/);
  world.must('worker', 'remove', 'lender-a1');
  world.must('worker', 'add', 'lender-a1');
  const sent = send(world);
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal(job(world, sent.id).target_worker, 'lender-a1');
});

test('no refusal names a lender that the sender did not name', { timeout: 120_000 }, async t => {
  const { world, app } = await start(t);
  await approved(app);
  fs.writeFileSync(configFile(world, 'limits.json'), JSON.stringify({ worker_longest_stated_minutes: { local: 1 } }), { mode: 0o600 });
  await app.stop();
  const again = await world.start();
  await again.standing();
  for (const sent of [send(world, { worker: 'nobody' }), send(world, { worker: 'local', extra: ['--minutes', '30'] })]) {
    assert.notEqual(sent.status, 0, sent.stdout);
    assert.doesNotMatch(sent.stderr, /lender-a1/);
  }
});
