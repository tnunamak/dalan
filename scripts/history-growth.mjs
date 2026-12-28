#!/usr/bin/env node
// How long Dalan takes as its history grows. Fills a home of its own with invented finished jobs and times the commands
// that a person waits for. It needs no real data, reads no existing home and opens no port but one on 127.0.0.1.
//
//   node scripts/history-growth.mjs                                  1,000, 10,000, 100,000 and 300,000 jobs, three runs each
//   node scripts/history-growth.mjs --sizes 1000,10000 --runs 3 --json FILE
//   node scripts/history-growth.mjs fill --jobs 10000 --home DIR     only the home, to look into it
//   node scripts/history-growth.mjs fill --jobs 100000 --unread 5000 --home DIR  exactly 100,000 finished, 5,000 unread
//   node scripts/history-growth.mjs measure --home DIR               only the times, in a home that `fill` made
//
// The first and the newest BATCH jobs go through the Store itself: submit, claim, progress, finish, read, decide, cancel, note, message.
// All jobs between them are copies of the first batch, moved back in time, with identifiers of their own. A copy keeps the
// digests of its original, so a check of a digest against the content belongs on one of the newest jobs.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { ownerReceiptFile } from '../src/paths.mjs';
import { withConsumer } from '../src/test-support/fixture-consumer.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const BATCH = 250, YEAR = 365 * 24 * 3600_000, PER_SESSION = 25;
const jobId = n => `growth-job-${String(n).padStart(8, '0')}`;
const sha256 = text => createHash('sha256').update(text).digest('hex');
const token = id => sha256(`growth-owner:${id}`);
const session = n => `growth-session-${String(Math.floor(n / PER_SESSION)).padStart(6, '0')}`;
const consumer = n => `session:codex:${session(n)}`;
const databaseOf = home => path.join(home, '.local/share/dot-bridge/bridge.db');

// The same numbers on every run: a small generator with a fixed start.
function randomFrom(seed) {
  let state = seed;
  return () => { state = state + 0x6D2B79F5 | 0; let t = Math.imul(state ^ state >>> 15, 1 | state); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const WORDS = 'the check reads each file once and writes one line per result so a second run finds the same order while an empty folder gives no error because the list starts with a header that names the column and its unit'.split(' ');
function prose(random, bytes) {
  let text = '';
  while (text.length < bytes) text += WORDS[Math.floor(random() * WORDS.length)] + (random() < 0.08 ? '.\n' : ' ');
  return text.slice(0, bytes);
}
// Many short texts and a few long ones. About 25 KB on disk for one job, as in a well used installation.
const longTail = (random, middle) => Math.round(Math.min(middle * 12, middle * Math.exp(0.9 * Math.sqrt(-2 * Math.log(random() || 0.5)) * Math.cos(6.283 * random()))));

function runBatch(file, first, count, startAt, spacing, exactFinished = false) {
  let clock = startAt;
  const store = new Store(file, { now: () => clock, elapsedNow: () => clock }), random = randomFrom(first + 1), step = part => { clock += Math.round(Math.min(spacing, 1800_000) * part); };
  store.db.exec('PRAGMA synchronous=OFF');
  try {
    for (let n = first; n < first + count; n++) {
      clock = startAt + (n - first) * spacing;
      const id = jobId(n), payload = { schema_version: 1, request_id: id, brief: `Invented job ${n}. ${prose(random, longTail(random, 1500))}`,
        inputs: [], expected_output: 'A short report.', execution_scope: 'read-only' };
      store.submit(...withConsumer(Store, [payload, { mode: 'none' }, '', token(id), random() < 0.1, null, random() < 0.2 ? 'background' : 'normal', null, payload, null, 'dot'], consumer(n)));
      if (random() < 0.04 && !exactFinished) { step(0.1); store.cancel(id, 'no longer needed'); continue; }
      step(0.05);
      const failed = random() < 0.05, noted = random() < 0.08;
      // A failed run can put the job back in the queue: then the next run ends it.
      for (let turn = 0; turn < 4 && store.get(id).status !== 'finished'; turn++) {
        const held = store.get(id), claim = held.status === 'claimed' ? held.claim : store.claim(id, 'dot', 'local-principal', 8);
        if (!turn && noted) { store.note(id, prose(random, 200)); store.markNotesSeen(id, 'local-principal'); }
        for (let left = turn ? 0 : 1 + Math.floor(random() * 6); left > 0; left--) { step(0.08); store.progress(id, claim.claim_id, prose(random, longTail(random, 250)), 'local-principal'); }
        step(0.05);
        store.finish(id, claim.claim_id, failed && !turn ? 'failed' : 'completed', prose(random, 200), prose(random, longTail(random, 5000)), 'local-principal');
      }
      step(0.05);
      if (random() < 0.8 && !exactFinished) store.recordConsumed(id, 'get', [consumer(n)]);
      if (random() < 0.3 && !exactFinished) store.decide(id, random() < 0.85 ? 'accepted' : 'not_useful');
      store.sweepDispatchDeadlines(); // the server does this each minute; without it no start deadline of an ended job closes
      if (n % 10 === 0) { const message = store.tell(prose(random, 150), 'dot'); store.ackMessage(message.message_id, 'dot'); }
    }
  } finally { store.db.close(); }
}

const quote = name => `"${name}"`;
const MOVABLE = /growth-job-(\d{8})|growth-session-(\d{6})|(?<![0-9a-f])([0-9a-f]{8})(-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])|\b20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;

// Copy the batch `times` times, oldest first, with later row numbers for later jobs. The triggers and indexes that Dalan
// made are put back word for word, so the schema that a Store opens is the one it wrote.
function copyBatch(file, batchFile, times, span) {
  const from = new DatabaseSync(batchFile, { readOnly: true }), to = new DatabaseSync(file);
  to.exec('PRAGMA journal_mode=DELETE; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA foreign_keys=OFF; PRAGMA cache_size=-400000; BEGIN');
  const objects = to.prepare("SELECT type,name,sql FROM sqlite_master WHERE type IN ('trigger','index') AND sql IS NOT NULL").all();
  for (const { type, name } of objects) to.exec(`DROP ${type} ${quote(name)}`);
  const tables = [];
  for (const { name } of from.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    const rows = from.prepare(`SELECT * FROM ${quote(name)}`).all();
    // A table that a new database already fills holds settings or counters, not jobs.
    if (!rows.length || name === 'status_assignment_counts' || to.prepare(`SELECT 1 FROM ${quote(name)} LIMIT 1`).get()) continue;
    const columns = from.prepare(`PRAGMA table_info(${quote(name)})`).all();
    const kind = columns.map(({ name: column, type, pk }) => type !== 'INTEGER' ? 'text'
      : pk || ['lifecycle_id', 'service_sequence'].includes(column) ? 'row' : /_ms$|^retain_until$/.test(column) && Number(rows[0][column]) > 1e12 ? 'time' : 'same');
    const names = columns.map(column => column.name);
    tables.push({ rows: rows.map(row => names.map(column => row[column])), kind,
      stride: kind.map((k, i) => k === 'row' ? Math.max(...rows.map(row => row[names[i]] ?? 0)) : 0),
      insert: to.prepare(`INSERT INTO ${quote(name)}(${names.map(quote).join(',')}) VALUES(${names.map(() => '?').join(',')})`) });
  }
  const owners = new Map(Array.from({ length: BATCH }, (_, n) => [sha256(token(jobId(n))), n]));
  for (let copy = 0; copy < times; copy++) {
    const back = (times - copy) * span, salt = Math.imul(copy + 1, 0x9E3779B1) >>> 0;
    const move = (all, job, group, head, tail) => job !== undefined ? jobId(Number(job) + copy * BATCH)
      : group !== undefined ? session((Number(group) * PER_SESSION) + copy * BATCH)
      : head !== undefined ? ((parseInt(head, 16) ^ salt) >>> 0).toString(16).padStart(8, '0') + tail
        : all.length === 64 ? owners.has(all) ? sha256(token(jobId(owners.get(all) + copy * BATCH))) : all
          : new Date(Date.parse(all) - back).toISOString();
    for (const { rows, kind, stride, insert } of tables) for (const row of rows)
      insert.run(...row.map((value, i) => value === null ? null : typeof value === 'string' ? value.replace(MOVABLE, move)
        : kind[i] === 'row' ? value + copy * stride[i] : kind[i] === 'time' ? value - back : value));
  }
  for (const { sql } of objects) to.exec(sql);
  to.exec(`INSERT INTO status_assignment_counts(worker,status,count) SELECT target_worker,status,count(*) FROM assignments GROUP BY 1,2;
    UPDATE w1_service_counter SET last=(SELECT max(service_sequence) FROM assignments); COMMIT`);
  const broken = to.prepare('PRAGMA foreign_key_check').get();
  from.close(); to.close();
  if (broken) throw new Error(`the filled database is not consistent: ${JSON.stringify(broken)}`);
}

export async function fill(home, jobs, { now = Date.now(), settleMs = 15_000, unread } = {}) {
  if (unread !== undefined && (!Number.isSafeInteger(unread) || unread < 0 || unread > jobs))
    throw new Error('--unread must be a whole number from zero to --jobs');
  if (!Number.isSafeInteger(jobs) || jobs < 2 * BATCH || jobs % BATCH) throw new Error(`--jobs must be a multiple of ${BATCH}, at least ${2 * BATCH}`);
  const file = databaseOf(home), spacing = Math.floor(YEAR / jobs), span = spacing * BATCH, copies = jobs / BATCH - 1;
  if (fs.existsSync(file)) throw new Error(`${home} already holds a database; choose a new folder`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  new Store(file).db.close();
  const batch = path.join(home, 'batch', 'bridge.db');
  fs.cpSync(path.dirname(file), path.dirname(batch), { recursive: true });
  const newest = now - span;
  runBatch(batch, 0, BATCH, newest, spacing, unread !== undefined);
  copyBatch(file, batch, copies, span);
  fs.rmSync(path.dirname(batch), { recursive: true });
  runBatch(file, copies * BATCH, BATCH, newest, spacing, unread !== undefined);
  if (unread !== undefined) {
    // All jobs in this synthetic home began unread. Record the reads through the Store, leaving the newest N unread.
    const store = new Store(file, { now: () => now, elapsedNow: () => now });
    store.db.exec('PRAGMA synchronous=OFF');
    try {
      for (let n = 0; n < jobs - unread; n++) store.recordConsumed(jobId(n), 'get', [consumer(n)]);
      const finished = store.db.prepare("SELECT count(*) n FROM assignments WHERE status='finished'").get().n;
      const left = store.db.prepare("SELECT count(*) n FROM assignments a WHERE a.status='finished' AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)").get().n;
      if (finished !== jobs || left !== unread) throw new Error(`fixture expected ${jobs} finished and ${unread} unread; got ${finished} and ${left}`);
    } finally { store.db.close(); }
  }
  const receipts = path.join(path.dirname(file), 'receipts');
  fs.mkdirSync(receipts, { mode: 0o700 });
  for (let n = 0; n < jobs; n++) {
    const id = jobId(n);
    fs.writeFileSync(ownerReceiptFile(receipts, id), JSON.stringify({ request_id: id, token: token(id), body: '{}', delivery: 'none', producer: session(n) }), { mode: 0o600 });
  }
  // One run of the server does the work of a year that it otherwise does bit by bit: it prunes old events and builds the receipt index.
  const server = await startServer(environment(home));
  await new Promise(resolve => setTimeout(resolve, settleMs));
  await stopServer(server);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  return { jobs, bytes: fs.statSync(file).size, ...(unread === undefined ? {} : { finished: jobs, unread }) };
}

function environment(home) {
  const env = { ...process.env, HOME: home, DALAN_HOME: home, DALAN_LEGACY_PROFILE: '1', NODE_ENV: 'test', DALAN_WITNESS_DIR: `${home}-witness`,
    DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_T3_DRY_RUN: '1' };
  for (const name of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'DALAN_CONSUMER']) delete env[name];
  return env;
}
function run(env, args, input = '') {
  return new Promise((resolve, reject) => {
    const started = performance.now(), child = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; }); child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => { const ms = performance.now() - started; if (code) reject(new Error(`dalan ${args[0]} ended with ${code}: ${err || out}`)); else resolve({ ms, out }); });
    child.stdin.end(input);
  });
}
async function startServer(env) {
  const started = performance.now(), child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stderr.on('data', chunk => { err += chunk; });
  const port = await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { out += chunk; const match = out.match(/MCP listening on 127\.0\.0\.1:(\d+)/); if (match) resolve(match[1]); });
    child.once('exit', code => reject(new Error(`the server ended with ${code}: ${err || out}`)));
  });
  return { child, port, ms: performance.now() - started };
}
const stopServer = ({ child }) => new Promise(resolve => { if (child.exitCode !== null) resolve(); else { child.once('exit', resolve); child.kill('SIGTERM'); } });

function digestTree(folder) {
  const buffer = Buffer.alloc(128 * 1024);
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) { digestTree(file); continue; }
    const fd = fs.openSync(file), hash = createHash('sha256');
    try { for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, n)); } finally { fs.closeSync(fd); }
    hash.digest('hex');
  }
}

export async function measure(home, { runs = 3 } = {}) {
  const env = environment(home), times = {}, note = (name, ms) => (times[name] ??= []).push(ms);
  const newest = jobId(new DatabaseSync(databaseOf(home), { readOnly: true }).prepare("SELECT max(request_id) id FROM assignments WHERE request_id GLOB 'growth-job-*'").get().id.slice(11) - 1);
  for (let turn = 0; turn < runs; turn++) {
    const server = await startServer(env);
    note('server start', server.ms);
    try {
      const secret = fs.readFileSync(path.join(home, '.config/dot-bridge/env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
      const tool = async (name, args) => {
        const started = performance.now(), reply = await fetch(`http://127.0.0.1:${server.port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
        const { result, error } = JSON.parse(await reply.text()), ms = performance.now() - started;
        if (error || result.isError) throw new Error(`${name}: ${JSON.stringify(error ?? result)}`);
        return { ms, value: JSON.parse(result.content[0].text) };
      };
      note('dalan status, first', (await run(env, ['status'])).ms);
      note('dalan status, again', (await run(env, ['status'])).ms);
      note('dalan inbox, one session', (await run(env, ['inbox', '--producer', session(PER_SESSION * 3)])).ms);
      note('dalan inbox --all', (await run(env, ['inbox', '--all'])).ms);
      note('dalan get, new job', (await run(env, ['get', newest, '--json'])).ms);
      note('dalan get, oldest job', (await run(env, ['get', jobId(1), '--json'])).ms);
      const id = `growth-live-${randomUUID()}`;
      note('dalan submit', (await run(env, ['submit', '--stdin', '--deliver', 'none', '--consumer', 'owner-digest', '--json'],
        JSON.stringify({ schema_version: 1, request_id: id, brief: 'An invented job for the clock.', inputs: [], expected_output: 'one line', execution_scope: 'read-only' }))).ms);
      const claim = await tool('claim', { request_id: id, claimant: 'dot' });
      note('worker: claim', claim.ms);
      note('worker: finish', (await tool('finish', { request_id: id, claim_id: claim.value.claim_id, outcome: 'completed', result: 'One line.' })).ms);
      const copy = path.join(home, `copy-${turn}.bak`);
      note('dalan backup', (await run(env, ['backup', '--out', copy])).ms);
      fs.rmSync(copy);
    } finally { await stopServer(server); }
    // `dalan service update` needs a service manager and the package registry. In their place: what it does with the history
    // while the service is stopped (a copy of the home and a digest of every copied file), then a start on that copy.
    const copied = `${home}-update-${turn}`, started = performance.now();
    try {
      for (const part of ['.config', '.local']) fs.cpSync(path.join(home, part), path.join(copied, part), { recursive: true, filter: file => !file.endsWith('.sock') });
      digestTree(copied);
      note('update: copy and check', performance.now() - started);
      const next = await startServer(environment(copied));
      note('update: start on the copy', next.ms);
      await stopServer(next);
    } finally { fs.rmSync(copied, { recursive: true, force: true }); fs.rmSync(`${copied}-witness`, { recursive: true, force: true }); }
  }
  return times;
}

const middle = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const show = ms => ms < 10_000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
export function table(results) {
  const names = Object.keys(results[0].times), line = cells => `| ${cells.join(' | ')} |`;
  return [line(['middle (least to most)', ...results.map(r => `${r.jobs.toLocaleString('en-US')} jobs, ${(r.bytes / 1e9).toFixed(2)} GB`)]), line(['---', ...results.map(() => '---:')]),
    ...names.map(name => line([name, ...results.map(({ times }) => `${show(middle(times[name]))} (${show(Math.min(...times[name]))} to ${show(Math.max(...times[name]))})`)]))].join('\n');
}

async function main(args) {
  const command = ['fill', 'measure'].includes(args[0]) ? args.shift() : 'all', given = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--jobs', '--home', '--sizes', '--runs', '--json', '--unread'].includes(args[i]) || args[i + 1] === undefined) throw new Error(`unknown or incomplete option ${args[i]}; see the top of scripts/history-growth.mjs`);
    given[args[i].slice(2)] = args[i + 1];
  }
  const runs = Number(given.runs ?? 3);
  if (command === 'fill') { console.log(JSON.stringify(await fill(path.resolve(given.home), Number(given.jobs), { unread: given.unread === undefined ? undefined : Number(given.unread) }))); return; }
  if (given.unread !== undefined) throw new Error('--unread is only for fill');
  const results = [];
  const one = async (home, made) => { results.push({ ...made, times: await measure(home, { runs }) }); };
  if (command === 'measure') {
    const home = path.resolve(given.home), db = new DatabaseSync(databaseOf(home), { readOnly: true }), jobs = db.prepare("SELECT count(*) n FROM assignments WHERE request_id GLOB 'growth-job-*'").get().n;
    db.close();
    await one(home, { jobs, bytes: fs.statSync(databaseOf(home)).size });
  } else for (const jobs of (given.sizes ?? '1000,10000,100000,300000').split(',').map(Number)) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-growth-')), home = path.join(root, 'home');
    try { console.error(`filling ${jobs} jobs`); const made = await fill(home, jobs); console.error(`measuring ${jobs} jobs`); await one(home, made); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  console.log(table(results));
  if (given.json) fs.writeFileSync(given.json, `${JSON.stringify(results, null, 2)}\n`);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
