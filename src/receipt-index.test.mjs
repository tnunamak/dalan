// A session's inbox opens only its own receipts, and the index that makes this possible can never hide a result.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ownerReceiptFile } from './paths.mjs';
import { every, until } from './test-support/until.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const MINE = 'session-mine-0001', OTHER = 'session-other-002';
// Loaded on demand, so that on code without the module each test fails by itself.
const indexModule = () => import('./receipt-index.mjs');

// A home with a fixture bridge that reports every requested job as finished and unread.
async function home(t) {
  const parent = fs.mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'ri-'));
  const dir = path.join(parent, '.local/share/dot-bridge'), receipts = path.join(dir, 'receipts');
  fs.mkdirSync(receipts, {recursive: true, mode: 0o700});
  fs.mkdirSync(path.join(parent, '.config/dot-bridge'), {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(parent, '.config/dot-bridge/operator.key'), 'fixture-operator-key\n', {mode: 0o600});
  const bridge = http.createServer((req, res) => {
    let data = ''; req.on('data', c => { data += c; });
    req.on('end', () => {
      const send = body => res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(body));
      if (req.url.startsWith('/owner-states')) return send({states: JSON.parse(data).items.map(i => ({request_id: i.id, status: 'finished',
        inbox: {target_worker: 'dot', brief: 'fixture', finished_at: new Date().toISOString(), consumed: false, delivered_t3: false, decision: null}})), refill: {}});
      res.writeHead(404, {'content-type': 'application/json'}).end('{"error":"not found"}');
    });
  });
  await new Promise((ok, bad) => { bridge.once('error', bad); bridge.listen(path.join(dir, 'admin.sock'), ok); });
  t.after(() => { bridge.close(); try { fs.chmodSync(dir, 0o700); } catch {} fs.rmSync(parent, {recursive: true, force: true}); });
  const file = id => ownerReceiptFile(receipts, id);
  // Written as any Dalan version without the index writes it: the receipt only.
  const receipt = (id, producer, more = {}) => fs.writeFileSync(file(id), JSON.stringify({request_id: id, token: 'cap-' + id, producer, ...more}) + '\n', {mode: 0o600});
  // Runs the session's inbox and records which receipt files the command opened.
  const inbox = async (session = MINE) => {
    const log = path.join(parent, 'opened');
    fs.rmSync(log, {force: true});
    const spy = path.join(parent, 'spy.mjs');
    fs.writeFileSync(spy, `import fs from 'node:fs';
const read=fs.readFileSync, add=fs.appendFileSync;
fs.readFileSync=function(file,...rest){ if(String(file).startsWith(${JSON.stringify(receipts + path.sep)})) add.call(fs,${JSON.stringify(log)},String(file)+'\\n'); return read.call(this,file,...rest); };\n`);
    const env = {...process.env, HOME: parent, DALAN_HOME: parent, NODE_ENV: 'test', CLAUDE_CODE_SESSION_ID: session};
    delete env.CODEX_THREAD_ID; delete env.DALAN_CONSUMER;
    const out = await new Promise(done => {
      const child = spawn(process.execPath, ['--import', spy, 'bin/dalan.mjs', 'inbox', '--json'], {cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe']});
      let stdout = '', stderr = '';
      child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
      child.on('close', code => done({code, stdout, stderr}));
    });
    assert.equal(out.code, 0, out.stderr);
    let opened = [];
    try { opened = fs.readFileSync(log, 'utf8').trim().split('\n').filter(name => name.endsWith('.json')); } catch {}
    return {ids: JSON.parse(out.stdout).items.map(i => i.request_id).sort(), opened};
  };
  return {parent, dir, receipts, file, receipt, inbox, index: path.join(receipts, 'receipt-index')};
}
// A file that was just written is not indexed yet.
const settled = h => until(() => fs.readdirSync(h.receipts).every(name => Date.now() - fs.statSync(path.join(h.receipts, name)).ctimeMs > 100),
  every(20), {timeoutMs: 5000, label: 'the receipts to be old enough for the index'});
async function filled(t) {
  const h = await home(t);
  for (let i = 0; i < 40; i++) h.receipt('req_other_' + i, OTHER);
  h.receipt('req_mine_one', MINE);
  h.receipt('req_mine_two', 'someone-else', {thread: MINE});
  await settled(h);
  return h;
}
const mine = ['req_mine_one', 'req_mine_two'];

test('once indexed, a session inbox opens only the receipt files of that session', async t => {
  const h = await filled(t);
  const first = await h.inbox();
  assert.deepEqual(first.ids, mine);
  assert.equal(first.opened.length, 42, 'with no index every receipt is read, once');
  const second = await h.inbox();
  assert.deepEqual(second.ids, mine);
  assert.deepEqual(second.opened.sort(), mine.map(h.file).sort());
  assert.doesNotMatch(fs.readFileSync(h.index, 'utf8'), /cap-/, 'the index holds no token');
  assert.equal(fs.statSync(h.index).mode & 0o777, 0o600);
  // Another session is answered from the same index.
  const other = await h.inbox(OTHER);
  assert.equal(other.ids.length, 40);
  assert.equal(other.opened.length, 40);
});

test('a receipt the index does not name is still listed: written by an older version, or before a crash', async t => {
  const h = await filled(t);
  await h.inbox();
  h.receipt('req_mine_old_writer', MINE);
  const next = await h.inbox();
  assert.deepEqual(next.ids, [...mine, 'req_mine_old_writer'].sort());
  assert.equal(next.opened.length, 3, 'the three of this session; the new one is read and indexed in the same step');
});

test('a cut-off or damaged index hides nothing', async t => {
  const h = await filled(t);
  await h.inbox();
  const whole = fs.readFileSync(h.index, 'utf8');
  for (const cut of [0, 1, 80, Math.floor(whole.length / 2), whole.length - 3]) {
    fs.writeFileSync(h.index, whole.slice(0, cut));
    assert.deepEqual((await h.inbox()).ids, mine, `cut at ${cut}`);
    assert.deepEqual((await h.inbox()).opened.length, 2, `repaired after a cut at ${cut}`);
  }
});

test('a deleted receipt that the index still names is not listed and is not an error', async t => {
  const h = await filled(t);
  await h.inbox();
  fs.unlinkSync(h.file('req_mine_one'));
  assert.deepEqual((await h.inbox()).ids, ['req_mine_two']);
});

test('a receipts folder that cannot be written still gives the whole answer', async t => {
  const h = await filled(t);
  fs.chmodSync(h.receipts, 0o500);
  try {
    for (let i = 0; i < 2; i++) assert.deepEqual((await h.inbox()).ids, mine);
    assert.equal(fs.existsSync(h.index), false);
  } finally { fs.chmodSync(h.receipts, 0o700); }
});

test('a writer that stops half way does not spoil the lines after it', async t => {
  const h = await filled(t);
  const {producerReceipts} = await indexModule();
  const write = fs.writeSync;
  let calls = 0;
  const short = t.mock.method(fs, 'writeSync', (fd, bytes) => { calls++; return write(fd, bytes, 0, Math.floor(bytes.length / 2)); });
  assert.equal(producerReceipts(h.receipts, MINE).length, 2);
  assert.equal(calls, 1, 'the rest of a short write is dropped, not written later');
  short.mock.restore();
  assert.deepEqual((await h.inbox()).ids, mine);
  assert.deepEqual((await h.inbox()).opened.length, 2, 'what was dropped has been indexed again');
});

test('a line counts only for the file it was made from', async t => {
  const h = await filled(t);
  await h.inbox();
  // A request ID whose submit was refused is sent again by this session, also by a version that knows no index.
  fs.unlinkSync(h.file('req_other_1'));
  h.receipt('req_other_1', MINE);
  // Written over in place.
  h.receipt('req_other_2', OTHER.replace(/./g, 'x'), {thread: MINE});
  assert.deepEqual((await h.inbox()).ids, [...mine, 'req_other_1', 'req_other_2'].sort());
  // An index from another computer, or an older form of it, that gives this session's receipts to somebody else.
  for (const line of [name => `${name}\t["${OTHER}",null]\t.`, name => `${name}\t1.2.3\t["${OTHER}",null]\t.`]) {
    fs.writeFileSync(h.index, fs.readdirSync(h.receipts).filter(name => name.endsWith('.json')).map(line).join('\n') + '\n');
    assert.deepEqual((await h.inbox()).ids, [...mine, 'req_other_1', 'req_other_2'].sort());
  }
});

test('the index is never written or read through a link or a pipe', async t => {
  const h = await filled(t), elsewhere = path.join(h.parent, 'elsewhere');
  fs.writeFileSync(elsewhere, 'keep\n', {mode: 0o644}); fs.chmodSync(elsewhere, 0o644);
  fs.symlinkSync(elsewhere, h.index);
  assert.deepEqual((await h.inbox()).ids, mine);
  assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'keep\n');
  assert.equal(fs.statSync(elsewhere).mode & 0o777, 0o644);
  fs.unlinkSync(h.index);
  fs.linkSync(h.file('req_mine_one'), h.index);
  const before = fs.readFileSync(h.index, 'utf8');
  for (let i = 0; i < 2; i++) assert.deepEqual((await h.inbox()).ids, mine, 'a second name of a receipt is not written to');
  assert.equal(fs.readFileSync(h.index, 'utf8'), before);
  fs.unlinkSync(h.index);
  execFileSync('mkfifo', [h.index]);
  assert.deepEqual((await h.inbox()).ids, mine);
});

test('a full disk gives the whole answer, and an index with wider rights becomes private', async t => {
  const h = await filled(t);
  const {producerReceipts} = await indexModule();
  const full = () => { throw Object.assign(new Error('no space'), {code: 'ENOSPC'}); };
  for (const call of ['writeSync', 'closeSync']) {
    const mock = t.mock.method(fs, call, full);
    try { assert.equal(producerReceipts(h.receipts, MINE).length, 2, call); } finally { mock.mock.restore(); }
    fs.rmSync(h.index, {force: true});
  }
  fs.writeFileSync(h.index, '', {mode: 0o644}); fs.chmodSync(h.index, 0o644);
  await h.inbox();
  assert.equal(fs.statSync(h.index).mode & 0o777, 0o600);
  // Also when the index names every receipt already, so nothing is added to it.
  fs.chmodSync(h.index, 0o644);
  await h.inbox();
  assert.equal(fs.statSync(h.index).mode & 0o777, 0o600);
});

test('where the file system counts whole seconds, a receipt is indexed only after its second is over', async t => {
  const h = await filled(t);
  const {producerReceipts} = await indexModule();
  const lstat = fs.lstatSync;
  let age = 1500;
  const coarse = t.mock.method(fs, 'lstatSync', (file, options) => {
    const s = lstat(file, options), second = BigInt(Math.floor((Date.now() - age) / 1000)) * 1_000_000_000n;
    return Object.assign(Object.create(Object.getPrototypeOf(s)), s, {ctimeNs: second, ctimeMs: BigInt(Date.now() - age)});
  });
  try {
    assert.equal(producerReceipts(h.receipts, MINE).length, 2);
    assert.equal(fs.existsSync(h.index), false, 'too young');
    age = 3500;
    assert.equal(producerReceipts(h.receipts, MINE).length, 2);
    assert.equal(fs.existsSync(h.index), true);
  } finally { coarse.mock.restore(); }
});

test('the background build leaves nothing for the first command to read', async t => {
  const h = await filled(t);
  const {buildReceiptIndex} = await indexModule();
  for (let i = 0; i < 500; i++) h.receipt('req_many_' + i, OTHER);
  await settled(h);
  assert.equal(await buildReceiptIndex(h.receipts), 542);
  assert.equal(await buildReceiptIndex(h.receipts), 0, 'built once');
  const first = await h.inbox();
  assert.deepEqual(first.ids, mine);
  assert.equal(first.opened.length, 2);
  assert.equal(await buildReceiptIndex(path.join(h.parent, 'no-receipts')), 0);
});

test('a receipts folder that cannot be listed is an error, not an empty inbox', async t => {
  const h = await home(t);
  const {producerReceipts} = await indexModule();
  assert.deepEqual(producerReceipts(path.join(h.parent, 'absent'), MINE), []);
  h.receipt('req_mine_one', MINE);
  fs.chmodSync(h.receipts, 0o000);
  try { assert.throws(() => producerReceipts(h.receipts, MINE), {code: 'EACCES'}); }
  finally { fs.chmodSync(h.receipts, 0o700); }
});

test('the service indexes the receipts it finds when it starts', async t => {
  const parent = fs.mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'ris-'));
  const receipts = path.join(parent, '.local/share/dalan/receipts'), index = path.join(receipts, 'receipt-index');
  fs.mkdirSync(path.join(parent, '.config/dalan'), {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(parent, '.config/dalan/operator.key'), 'fixture-operator-key\n', {mode: 0o600});
  const env = {PATH: process.env.PATH, HOME: parent, DALAN_HOME: parent, DALAN_PORT: '0', DALAN_BIND_HOST: '127.0.0.1',
    DALAN_LEGACY_PROFILE: '1', DALAN_DEV_ALLOW_UNAUTHENTICATED: '1', DALAN_LOOPBACK_PROBE_MS: '0'};
  let failure = '', server, closed;
  const stop = async () => { server?.kill(); await closed; };
  const start = () => {
    server = spawn(process.execPath, ['src/server.mjs'], {cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe']});
    server.stderr.on('data', b => { failure += b; });
    closed = new Promise(done => server.on('close', done));
    return new Promise(done => { server.stdout.on('data', b => { if (String(b).includes('MCP listening')) done(); }); closed.then(done); });
  };
  t.after(async () => { await stop(); fs.rmSync(parent, {recursive: true, force: true}); });
  // An installation that has run before: the database exists, then receipts and no index.
  await start(); await stop();
  fs.mkdirSync(receipts, {recursive: true, mode: 0o700});
  fs.rmSync(index, {force: true});
  const file = ownerReceiptFile(receipts, 'req_mine_one');
  fs.writeFileSync(file, JSON.stringify({request_id: 'req_mine_one', token: 'cap', producer: MINE}) + '\n', {mode: 0o600});
  // Watch before the start, so the write cannot be missed; the signal ends the watch if it never comes.
  const watch = fs.watch(path.dirname(index), {signal: AbortSignal.timeout(20000)});
  const written = new Promise(done => {
    watch.on('change', () => { if (fs.statSync(index, {throwIfNoEntry: false})?.size) { watch.close(); done(); } });
    watch.on('close', done); watch.on('error', done);
  });
  await start();
  await written;
  assert.ok(fs.existsSync(index), failure.slice(-2000));
  assert.match(fs.readFileSync(index, 'utf8'), new RegExp(`${path.basename(file)}\\t[\\d.]+\\t\\["${MINE}"`));
});
