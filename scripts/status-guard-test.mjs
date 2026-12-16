#!/usr/bin/env node
// The guards of the owner status read (scripts/lib/status-plan.mjs, status-spy.mjs, status-server.mjs) each get a planted
// failure here, so a guard that stops guarding fails this test instead of passing every real run. No bridge starts.
//   plan judge: selectivity (a key of one row or one job, or a range with a LIMIT), history by default (a new table is judged
//     strictly), whole-statement allow entries, and the predicate entry for protocol_jobs;
//   statement spy: db.exec text is recorded, a statement on no file is recorded as such, and work scheduled after the
//     response is settled before the log is read;
//   stop: a bridge that ignores SIGTERM is killed after the grace period.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { ALLOWED, BOUNDED_TABLES, historyReads, judgeReads, normalize } from './lib/status-plan.mjs';
import { diskHome, terminate } from './lib/status-server.mjs';

const spy = fileURLToPath(new URL('./lib/status-spy.mjs', import.meta.url));
const home = diskHome('dalan-status-guard-');
const file = join(home, 'bridge.db');
new Store(file).db.close();
const db = new DatabaseSync(file);
db.exec('CREATE TABLE zz_new_history(id INTEGER, v TEXT)');

const reads = (sql, opts) => historyReads(db, new Map([[sql, new Set([null])]]), opts).reads;
const verdict = (name, sql, expected, opts) => {
  const found = reads(sql, opts);
  assert.equal(found.length > 0, expected === 'fails', `${name}: expected ${expected}, plan said ${JSON.stringify(found.map(r => [r.detail, r.why]))}`);
  console.log(`ok ${name}: ${expected}${found.length ? ` (${found[0].why})` : ''}`);
};

// Plan judge: selectivity.
verdict('equality on one job passes', "SELECT * FROM notifications WHERE request_id=? AND state='delivered'", 'passes');
verdict('equality on a unique key passes', 'SELECT * FROM reports WHERE receipt_id=?', 'passes');
verdict('equality on two low-cardinality columns fails',
  "SELECT count(*) n FROM notifications WHERE subscription_id=? AND state='delivered' AND wake_kind IN ('submit','rewake')", 'fails');
verdict('a range with no LIMIT fails', 'SELECT count(*) n FROM claims WHERE claimed_at>?', 'fails');
verdict('a range with a LIMIT passes', 'SELECT claimed_at FROM claims WHERE claimed_at>? ORDER BY claimed_at LIMIT 5', 'passes');
db.exec('CREATE INDEX zz_history_id ON zz_new_history(id)');
const sortedRange = 'SELECT v FROM zz_new_history INDEXED BY zz_history_id WHERE id>? ORDER BY v LIMIT 5';
const sortedPlan = db.prepare(`EXPLAIN QUERY PLAN ${sortedRange}`).all();
assert.ok(sortedPlan.some(p => /SEARCH .*zz_history_id.*\(id>\?\)/.test(p.detail)), 'fixture must exercise the indexed range');
assert.ok(sortedPlan.some(p => /USE TEMP B-TREE FOR ORDER BY/.test(p.detail)), 'fixture must sort the range before LIMIT');
verdict('a range with a full sort before LIMIT fails', sortedRange, 'fails');
verdict('a whole-table scan fails', 'SELECT count(*) n FROM lifecycle_events', 'fails');
// History by default.
verdict('a table nobody listed is history', 'SELECT count(*) n FROM zz_new_history', 'fails');
verdict('a bounded table with a reason passes', 'SELECT count(*) n FROM zz_new_history',
  'passes', { bounded: new Map([['zz_new_history', 'a test table with a handful of rows']]) });
assert.throws(() => reads('SELECT 1', { bounded: new Map([['no_such_table', 'a reason that is long enough']]) }), /not in the schema/);
assert.throws(() => reads('SELECT 1', { bounded: new Map([['zz_new_history', 'short']]) }), /no reason/);
for (const [name, reason] of BOUNDED_TABLES) assert.ok(reason.length > 20, `bounded table ${name} has a reason`);
console.log('ok bounded names must exist in the schema and carry a reason');

// Whole-statement allow entries.
const worker = ALLOWED.find(a => a.sql === 'SELECT DISTINCT target_worker worker FROM assignments');
const asRead = sql => ({ table: 'assignments', sql, detail: 'SCAN assignments', why: 'whole-table scan', keys: [null] });
{
  const silent = console.log; console.log = () => {};
  const same = judgeReads([asRead(worker.sql)], [worker]);
  const extended = judgeReads([asRead(`${worker.sql} WHERE target_worker<>'x'`)], [worker]);
  console.log = silent;
  assert.equal(same.unexpected.length, 0);
  assert.equal(extended.unexpected.length, 1, 'a statement that only starts like an allowed one must not pass');
  console.log('ok an allowed statement with an extra clause is not allowed');
}
assert.throws(() => judgeReads([], [{ ...worker, sql: /^SELECT DISTINCT target_worker worker FROM assignments$/ }]), /whole statement string/);
console.log('ok an allow entry written as a pattern is refused');
{
  const via = ALLOWED.find(a => a.via);
  const live = "SELECT count(*) n FROM assignments WHERE status='queued' AND (request_id NOT IN (SELECT request_id FROM protocol_jobs) OR request_id IN ( SELECT p.request_id FROM protocol_jobs p JOIN job_retention_policy r ON r.job=p.request_id WHERE CAST(json_extract(p.settings,'$.retain_until_ms') AS INTEGER)>'1797356099620' AND NOT EXISTS (SELECT 1 FROM job_retention_tombstones t WHERE t.job=p.request_id) ))";
  const asProtocol = sql => ({ table: 'protocol_jobs', sql: normalize(sql), detail: 'SCAN p', why: 'whole-table scan', keys: [null] });
  const silent = console.log; console.log = () => {};
  const inside = judgeReads([asProtocol(live)], [via]), outside = judgeReads([asProtocol(`${live} AND request_id IN (SELECT request_id FROM protocol_jobs WHERE 1)`)], [via]);
  console.log = silent;
  assert.equal(inside.unexpected.length, 0);
  assert.equal(outside.unexpected.length, 1, 'a protocol_jobs read outside the retention predicate must not pass');
  console.log('ok protocol_jobs is allowed only inside the retention predicate');
}
db.close();

// Statement spy, in a child process that plays the bridge: one request runs db.exec, one a statement on an in-memory
// database, one a statement two turns of the event loop after the response; then the spy log is asked for at once.
const probe = `
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(${JSON.stringify(file)});
const server = http.createServer((req, res) => {
  if (req.url === '/exec') db.exec('SELECT count(*) FROM zz_new_history');
  if (req.url === '/memory') new DatabaseSync(':memory:').prepare('SELECT 7 AS memory_probe').get();
  if (req.url === '/late') { res.end(); setImmediate(() => setImmediate(() => db.prepare('SELECT 9 AS late_probe').get())); return; }
  res.end();
});
const reply = () => ({ writeHead() {}, end(body) { this.body = body; }, on() {}, setHeader() {} });
const fake = url => ({ url, headers: {}, on() {}, socket: {} });
for (const url of ['/exec', '/memory', '/late']) server.emit('request', fake(url), Object.assign(reply(), { end() {} }));
const out = reply();
server.emit('request', fake('/__status_spy'), out);
while (out.body === undefined) await new Promise(resolve => setImmediate(resolve));
console.log(out.body);
process.exit(0);
`;
const spied = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--import', spy, '--input-type=module', '-e', probe], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', b => { out += b; });
  child.stderr.on('data', b => { err += b; });
  child.on('exit', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`probe exited ${code}: ${err.slice(-1500)}`)));
});
const by = text => spied.filter(l => l.sql.includes(text));
assert.equal(by('FROM zz_new_history').length, 1, 'db.exec text is recorded');
assert.equal(by('FROM zz_new_history')[0].db, realpathSync(file), 'db.exec is recorded with its database file');
console.log('ok db.exec is recorded with its database file');
assert.equal(by('memory_probe').length, 1);
assert.equal(by('memory_probe')[0].db, null, 'a statement on no file is recorded with no file, not dropped');
console.log('ok a statement on no file is recorded with no file');
assert.equal(by('late_probe').length, 1, 'a statement two turns after the response is in the log');
console.log('ok work after the response is settled before the log is read');

// Stop: a child that ignores SIGTERM is ended by SIGKILL after the grace period.
const stubborn = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise(resolve => stubborn.stdout.once('data', resolve));
const stoppedAt = Date.now();
await terminate(stubborn, 300);
assert.equal(stubborn.signalCode, 'SIGKILL');
assert.ok(Date.now() - stoppedAt < 3000);
console.log(`ok a child that ignores SIGTERM is killed after the grace period (${Date.now() - stoppedAt} ms)`);
console.log('PASS status guards');
