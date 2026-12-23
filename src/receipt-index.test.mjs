// A session's inbox opens only its own receipts, and the index that makes this possible can never hide a result.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ownerReceiptFile } from './paths.mjs';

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
async function filled(t) {
  const h = await home(t);
  for (let i = 0; i < 40; i++) h.receipt('req_other_' + i, OTHER);
  h.receipt('req_mine_one', MINE);
  h.receipt('req_mine_two', 'someone-else', {thread: MINE});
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

test('the index can be written exactly where a receipt can, whatever the rights of the folder above', async t => {
  const h = await filled(t);
  const {noteReceipt} = await indexModule();
  await h.inbox();
  fs.chmodSync(h.dir, 0o500);
  try {
    assert.equal(noteReceipt(h.receipts, path.basename(h.file('req_other_1')), MINE, null), null);
    fs.unlinkSync(h.file('req_other_1'));
    h.receipt('req_other_1', MINE);
    assert.deepEqual((await h.inbox()).ids, [...mine, 'req_other_1'].sort());
  } finally { fs.chmodSync(h.dir, 0o700); }
});

test('a writer that stops half way does not spoil the lines after it', async t => {
  const h = await filled(t);
  const {noteReceipt, producerReceipts} = await indexModule();
  const write = fs.writeSync;
  let calls = 0;
  const short = t.mock.method(fs, 'writeSync', (fd, bytes) => { calls++; return write(fd, bytes, 0, Math.floor(bytes.length / 2)); });
  assert.equal(producerReceipts(h.receipts, MINE).length, 2);
  assert.equal(calls, 1, 'the rest of a short write is dropped, not written later');
  short.mock.restore();
  noteReceipt(h.receipts, path.basename(h.file('req_other_1')), OTHER, null);
  assert.deepEqual((await h.inbox()).ids, mine);
  assert.deepEqual((await h.inbox()).opened.length, 2, 'what was dropped has been indexed again');
});

test('a short write of a session\'s own line removes the index', async t => {
  const h = await filled(t);
  const {noteReceipt} = await indexModule();
  await h.inbox();
  const write = fs.writeSync;
  t.mock.method(fs, 'writeSync', (fd, bytes) => write(fd, bytes, 0, 10));
  assert.equal(noteReceipt(h.receipts, path.basename(h.file('req_other_1')), MINE, null), null);
  assert.equal(fs.existsSync(h.index), false);
});

test('an index that can be neither written nor removed is reported to the sender', async t => {
  const h = await filled(t);
  const {noteReceipt} = await indexModule();
  await h.inbox();
  const full = () => { throw Object.assign(new Error('no space'), {code: 'ENOSPC'}); };
  t.mock.method(fs, 'writeSync', full);
  t.mock.method(fs, 'unlinkSync', full);
  const name = path.basename(h.file('req_other_1'));
  assert.equal(noteReceipt(h.receipts, name, MINE, null), h.index);
});

test('the index is private, also when it was restored with wider rights', async t => {
  const h = await filled(t);
  const {noteReceipt} = await indexModule();
  await h.inbox();
  fs.chmodSync(h.index, 0o644);
  noteReceipt(h.receipts, path.basename(h.file('req_other_1')), OTHER, null);
  assert.equal(fs.statSync(h.index).mode & 0o777, 0o600);
});

test('a request ID written again by another session reaches that session', async t => {
  const h = await filled(t);
  const {noteReceipt} = await indexModule();
  await h.inbox();
  // The order of a current writer: the index first, then the receipt that replaces the refused one.
  noteReceipt(h.receipts, path.basename(h.file('req_other_1')), MINE, null);
  fs.unlinkSync(h.file('req_other_1'));
  h.receipt('req_other_1', MINE);
  assert.deepEqual((await h.inbox()).ids, [...mine, 'req_other_1'].sort());
});

test('writers need no lock, and a line without its receipt does no harm', async t => {
  const h = await filled(t);
  const {noteReceipt} = await indexModule();
  await h.inbox();
  // A crash between the two writes, and two sessions that send the same request ID at once: the receipt decides.
  noteReceipt(h.receipts, path.basename(h.file('req_never_written')), MINE, null);
  noteReceipt(h.receipts, path.basename(h.file('req_other_2')), MINE, null);
  noteReceipt(h.receipts, path.basename(h.file('req_mine_one')), OTHER, null);
  assert.deepEqual((await h.inbox()).ids, mine);
});

test('an index that cannot take a new line is removed, so it cannot keep an old session', async t => {
  const h = await filled(t);
  const {noteReceipt} = await indexModule();
  await h.inbox();
  t.mock.method(fs, 'writeSync', () => { throw Object.assign(new Error('no space'), {code: 'ENOSPC'}); });
  noteReceipt(h.receipts, path.basename(h.file('req_other_3')), MINE, null);
  assert.equal(fs.existsSync(h.index), false);
});

test('the background build leaves nothing for the first command to read', async t => {
  const h = await filled(t);
  const {buildReceiptIndex} = await indexModule();
  for (let i = 0; i < 500; i++) h.receipt('req_many_' + i, OTHER);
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
  assert.match(fs.readFileSync(index, 'utf8'), new RegExp(`${path.basename(file)}\\t\\["${MINE}"`));
});
