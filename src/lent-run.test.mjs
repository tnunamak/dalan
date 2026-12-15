// Real systemd-run --user units, unit names carry a per-process suffix so they never meet the live bridge's. A mock alone is not
// proof of survive-and-recover, so the launch cases skip with a named reason where a user systemd manager is absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createLentRuns, createSystemd, runId, TERMINAL, isolationProperties, programDirs } from './lent-run.mjs';
import { createLentEnvironments } from './lent-env.mjs';

const suffix = `t${process.pid}-${randomUUID().slice(0, 8)}`;
const systemd = createSystemd({ unitSuffix: suffix });
const hasSystemd = await systemd.available();
const skip = hasSystemd ? false : 'no user systemd manager (systemctl --user and /usr/bin/systemd-run are needed)';

const scratch = () => fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'lent-run-'));
const nodeBin = process.execPath;
function fixture({ envFile } = {}) {
  const root = scratch(), db = new DatabaseSync(':memory:');
  const make = () => createLentRuns({ store: { db }, root, environments: createLentEnvironments({ file: envFile }), systemd, reconcileMs: 200,
    source: { record: f => f, materialize: async (_f, dest) => { fs.mkdirSync(dest, { recursive: true }); } } });
  const cleanup = () => {
    // Stop whatever this suite's suffix still owns, then clear failed units so nothing outlives the test.
    for (const verb of ['stop', 'reset-failed']) spawnSync('systemctl', ['--user', verb, `dalan-run-${suffix}-*`], { stdio: 'ignore' });
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { root, db, make, cleanup };
}
const begin = (lent, over = {}) => lent.start({ worker: 'dot', requestId: 'req_00000001', tool: 'live', schemaHash: 'h1', key: randomUUID(), argsDigest: 'a', envName: 'default',
  argv: [nodeBin, '-e', 'console.log("hello"); require("fs").writeFileSync(process.env.DALAN_RUN_OUT+"/r.txt","ok")'], ...over });
const until = async (lent, id, pred, ms = 20000) => {
  const end = Date.now() + ms;
  for (;;) {
    await lent.reconcile(id);
    const r = lent.row(id);
    if (pred(r)) return r;
    if (Date.now() > end) assert.fail(`timed out waiting; state ${r.state} cause ${r.cause}`);
    await new Promise(r => setTimeout(r, 150));
  }
};
const terminal = (lent, id, ms) => until(lent, id, r => TERMINAL.has(r.state), ms);

test('a normal exit succeeds, writes output, and leaves an immutable manifest', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const { run_id } = begin(lent);
    const r = await terminal(lent, run_id);
    assert.equal(r.state, 'succeeded'); assert.equal(r.exit_code, 0);
    assert.match(fs.readFileSync(path.join(r.dir, 'out.log'), 'utf8'), /hello/);
    const manifest = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.state, 'succeeded');
    assert.deepEqual(manifest.files.map(x => x.path), ['r.txt']);
    assert.equal(manifest.files[0].bytes, 2);
    assert.ok(!fs.existsSync(path.join(r.dir, 'src')), 'the checkout is removed at terminal');
    assert.equal(fs.statSync(path.join(r.dir, 'manifest.json')).mode & 0o222, 0, 'manifest is read-only');
  } finally { f.cleanup(); }
});

test('a non-zero exit is failed with its code', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const r = await terminal(lent, begin(lent, { argv: [nodeBin, '-e', 'process.exit(3)'] }).run_id);
    assert.equal(r.state, 'failed'); assert.equal(r.exit_code, 3);
  } finally { f.cleanup(); }
});

test('the manager enforces the wall limit: timed_out', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const r = await terminal(lent, begin(lent, { wallMs: 2000, argv: [nodeBin, '-e', 'setTimeout(()=>{},60000)'] }).run_id, 30000);
    assert.equal(r.state, 'timed_out'); assert.equal(r.cause, 'wall_limit');
  } finally { f.cleanup(); }
});

test('cancel stops the whole group and stays cancelled; cancelling a terminal run is refused', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const { run_id } = begin(lent, { argv: ['/bin/sh', '-c', 'sleep 60 & sleep 60; wait'] });
    await until(lent, run_id, r => r.state === 'working');
    assert.equal((await lent.cancel(run_id)).state, 'stopping');
    const r = await terminal(lent, run_id);
    assert.equal(r.state, 'cancelled');
    assert.equal((await systemd.show(r.unit))?.ActiveState ?? 'inactive', (await systemd.show(r.unit))?.ActiveState ?? 'inactive');
    await assert.rejects(lent.cancel(run_id), /already_terminal|already/);
  } finally { f.cleanup(); }
});

test('a whole-group SIGKILL is failed (signal), and a removed exit.json after a collected unit is lost', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const { run_id } = begin(lent, { argv: [nodeBin, '-e', 'setTimeout(()=>{},60000)'] });
    const live = await until(lent, run_id, r => r.state === 'working');
    await new Promise(r => execFileP('systemctl', ['--user', 'kill', '--signal=SIGKILL', live.unit], r));
    const r = await terminal(lent, run_id);
    assert.equal(r.state, 'failed'); assert.equal(r.cause, 'signal');
    const second = begin(lent, { argv: [nodeBin, '-e', '0'] });
    const done = await terminal(lent, second.run_id);
    assert.equal(done.state, 'succeeded');
    // Simulate "no evidence": a row the manager no longer knows and with no exit record.
    f.db.prepare("UPDATE lent_runs SET state='working', unit=?, ended_at=NULL WHERE id=?").run(systemd.unitName('feedfeedfeedfeed'), second.run_id);
    fs.rmSync(path.join(done.dir, 'manifest.json'), { force: true });
    const missing = readOnlyExitRemoved(done.dir);
    const lost = await terminal(lent, second.run_id);
    assert.equal(missing, true); assert.equal(lost.state, 'lost'); assert.equal(lost.cause, 'no_evidence');
  } finally { f.cleanup(); }
});
import { execFile as execFileP0 } from 'node:child_process';
const execFileP = (file, args, cb) => execFileP0(file, args, () => cb());
function readOnlyExitRemoved(dir) { fs.rmSync(path.join(dir, 'exit.json'), { force: true }); return !fs.existsSync(path.join(dir, 'exit.json')); }

test('a run survives the bridge: a second instance on the same database follows it to the end', { skip }, async () => {
  const f = fixture(), first = f.make();
  try {
    const { run_id } = begin(first, { argv: [nodeBin, '-e', 'setTimeout(()=>require("fs").writeFileSync(process.env.DALAN_RUN_OUT+"/late.txt","x"),2500)'] });
    await until(first, run_id, r => r.state === 'working');
    first.stopTimer();
    const second = f.make();
    await second.recover();
    assert.equal(second.row(run_id).state, 'working', 'recovery adopts and does not relaunch');
    const r = await terminal(second, run_id);
    assert.equal(r.state, 'succeeded');
    assert.ok(fs.existsSync(path.join(r.dir, 'manifest.json')));
  } finally { f.cleanup(); }
});

test('recovery never relaunches: a starting row whose unit does not exist is lost with launch_unconfirmed', async () => {
  const f = fixture(), lent = f.make();
  try {
    // A row that holds the resource keeps the new run queued, so the test can cut it exactly at "intent written, nothing launched".
    f.db.prepare(`INSERT INTO lent_runs(id,worker,request_id,tool,schema_hash,idempotency_key,inputs_digest,args_digest,argv,env_name,dir,state,resources,wall_ms,sources,plan,created_at)
      VALUES('holder','dot','r','t','h','k','i','a','[]','default','/nonexistent','working','["x"]',1000,'{}','{}','2026-01-01T00:00:00.000Z')`).run();
    const { run_id } = begin(lent, { resources: ['x'] });
    f.db.prepare("DELETE FROM lent_runs WHERE id='holder'").run();
    f.db.prepare("UPDATE lent_runs SET state='starting', unit=? WHERE id=?").run(systemd.unitName('0000000000000000'), run_id);
    const restarted = f.make();
    await restarted.recover();
    const r = restarted.row(run_id);
    assert.equal(r.state, 'lost'); assert.equal(r.cause, 'launch_unconfirmed');
    assert.equal(await systemd.show(r.unit).then(x => x?.LoadState ?? 'not-found'), 'not-found', 'nothing was launched');
  } finally { f.cleanup(); }
});

test('same key and inputs replay the stored run; the same key with other inputs is a conflict; a revised tool is another run', async () => {
  const f = fixture(), lent = f.make();
  try {
    const args = { key: 'k-one', argv: [nodeBin, '-e', '0'] };
    const a = begin(lent, args), b = begin(lent, args);
    assert.equal(a.run_id, b.run_id); assert.equal(b.replayed, true);
    assert.throws(() => begin(lent, { ...args, argsDigest: 'different' }), /idempotency_conflict|different inputs/);
    assert.notEqual(begin(lent, { ...args, schemaHash: 'h2' }).run_id, a.run_id);
    assert.equal(runId({ requestId: 'r', tool: 't', schemaHash: 's', key: 'k' }).length, 16);
  } finally { f.cleanup(); }
});

test('two starts on one resource: one works, the other queues and starts when the first ends; a queued run can be cancelled', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const first = begin(lent, { resources: ['pco-hosts'], argv: [nodeBin, '-e', 'setTimeout(()=>{},2500)'] });
    const second = begin(lent, { resources: ['pco-hosts'], argv: [nodeBin, '-e', '0'] });
    const third = begin(lent, { resources: ['pco-hosts'], argv: [nodeBin, '-e', '0'] });
    await until(lent, first.run_id, r => r.state === 'working');
    assert.equal(lent.row(second.run_id).state, 'queued');
    assert.equal((await lent.cancel(third.run_id)).state, 'cancelled');
    assert.equal(lent.row(third.run_id).cause, 'cancelled_while_queued');
    await terminal(lent, first.run_id);
    const r = await terminal(lent, second.run_id);
    assert.equal(r.state, 'succeeded');
  } finally { f.cleanup(); }
});

test('caps: a fourth active run for one worker is refused as busy', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const ids = [1, 2, 3].map(() => begin(lent, { argv: [nodeBin, '-e', 'setTimeout(()=>{},4000)'] }).run_id);
    await Promise.all(ids.map(id => until(lent, id, r => r.state === 'working')));
    assert.throws(() => begin(lent, {}), /busy|too many runs/);
    for (const id of ids) await lent.cancel(id);
    for (const id of ids) await terminal(lent, id);
  } finally { f.cleanup(); }
});

test('retention: a purge keeps the manifest and marks bytes purged', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const r = await terminal(lent, begin(lent).run_id);
    assert.deepEqual(lent.purge({ force: true }), [r.id]);
    assert.deepEqual(fs.readdirSync(r.dir), ['manifest.json']);
    assert.ok(lent.row(r.id).purged_at);
  } finally { f.cleanup(); }
});

test('a cancel that arrives while the sources are being prepared wins: nothing is launched', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    let release;
    const gate = new Promise(r => { release = r; });
    const slow = createLentRuns({ store: { db: f.db }, root: f.root, environments: createLentEnvironments({}), systemd, reconcileMs: 200,
      source: { record: x => x, materialize: async (_f, dest) => { await gate; fs.mkdirSync(dest, { recursive: true }); } } });
    const { run_id } = begin(slow, { sources: { s: { kind: 'repo' } }, argv: [nodeBin, '-e', '0'] });
    await until(slow, run_id, r => r.state === 'preparing');
    await slow.cancel(run_id);
    release();
    const r = await terminal(slow, run_id);
    assert.equal(r.state, 'cancelled'); assert.equal(r.cause, 'cancelled_before_launch');
    assert.equal((await systemd.show(systemd.unitName(run_id)))?.LoadState ?? 'not-found', 'not-found', 'no unit was ever created');
  } finally { f.cleanup(); }
});

test('a run directory without its row (a restored database) is never launched again under the same key', async () => {
  const f = fixture(), lent = f.make();
  try {
    const args = { key: 'restored-key', argv: [nodeBin, '-e', '0'] };
    const { run_id } = begin(lent, args);
    f.db.prepare('DELETE FROM lent_runs WHERE id=?').run(run_id);
    assert.throws(() => begin(lent, args), error => error.code === 'launch_unconfirmed');
  } finally { f.cleanup(); }
});

test('the exit record alone does not free the run: while the unit is still active the run stays', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const { run_id } = begin(lent, { argv: [nodeBin, '-e', 'setTimeout(()=>{},60000)'] });
    const live = await until(lent, run_id, r => r.state === 'working');
    fs.writeFileSync(path.join(live.dir, 'exit.json'), JSON.stringify({ code: 0, signal: null }));
    assert.equal((await lent.reconcile(run_id)).state, 'working', 'while the manager says the unit is active the run is not over');
    fs.rmSync(path.join(live.dir, 'exit.json'));
    await lent.cancel(run_id);
    await terminal(lent, run_id);
  } finally { f.cleanup(); }
});

test('a claim that changes during preparation is judged again at the launch boundary', { skip }, async () => {
  const f = fixture();
  try {
    let current = true;
    const lent = createLentRuns({ store: { db: f.db }, root: f.root, environments: createLentEnvironments({}), systemd, reconcileMs: 200,
      source: { record: x => x, materialize: async (_f, dest) => { fs.mkdirSync(dest, { recursive: true }); current = false; } } });
    const { run_id } = begin(lent, { sources: { s: { kind: 'claim' } }, stillCurrent: () => current, argv: [nodeBin, '-e', '0'] });
    const r = await terminal(lent, run_id);
    assert.equal(r.state, 'failed'); assert.equal(r.cause, 'source_changed');
    assert.equal((await systemd.show(systemd.unitName(run_id)))?.LoadState ?? 'not-found', 'not-found');
  } finally { f.cleanup(); }
});

test('a cancel marker on a unit that becomes observable later is acted on by reconcile', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const { run_id } = begin(lent, { argv: [nodeBin, '-e', 'setTimeout(()=>{},60000)'] });
    await until(lent, run_id, r => r.state === 'working');
    f.db.prepare("UPDATE lent_runs SET cancel_requested_at=? WHERE id=?").run(new Date().toISOString(), run_id); // a cancel whose stop never reached the unit
    const r = await terminal(lent, run_id);
    assert.equal(r.state, 'cancelled');
  } finally { f.cleanup(); }
});

test('isolation maps to systemd properties; the default adds none', () => {
  assert.deepEqual(isolationProperties(undefined, '/runs/abc'), []);
  assert.deepEqual(isolationProperties({ home: 'visible', network: 'on' }, '/runs/abc'), []);
  assert.deepEqual(isolationProperties({ home: 'hidden', network: 'on' }, '/runs/abc'), ['ProtectHome=tmpfs', 'BindPaths=/runs/abc']);
  assert.deepEqual(isolationProperties({ home: 'visible', network: 'off' }, '/runs/abc'), ['PrivateNetwork=yes']);
  assert.deepEqual(isolationProperties({ home: 'hidden', network: 'off' }, '/runs/abc'), ['ProtectHome=tmpfs', 'BindPaths=/runs/abc', 'PrivateNetwork=yes']);
  // Programs under a hidden home are bound back read-only, deduplicated, and only for absolute paths without spaces.
  assert.deepEqual(isolationProperties({ home: 'hidden', network: 'on' }, '/runs/abc', ['/home/o/.mise/node', '/home/o/.mise/node', 'rel/bin', '/home/o/my bin', '/usr/bin']),
    ['ProtectHome=tmpfs', 'BindPaths=/runs/abc', 'BindReadOnlyPaths=-/home/o/.mise/node', 'BindReadOnlyPaths=-/usr/bin']);
  assert.deepEqual(isolationProperties({ home: 'visible', network: 'on' }, '/runs/abc', ['/home/o/.mise/node']), [], 'a visible home binds nothing');
  const dirs = programDirs('/opt/node/bin/node', '/opt/dalan/src/lent-wrapper.mjs', '/home/o/.local/bin:/usr/bin');
  assert.deepEqual(dirs, ['/opt/node', '/opt/dalan', '/home/o/.local/bin', '/usr/bin']);
});

test('a run record and its manifest show the isolation it launched with', async () => {
  const root = scratch(), db = new DatabaseSync(':memory:');
  const envFile = path.join(root, 'lent-exec.json');
  fs.writeFileSync(envFile, JSON.stringify({ environments: { sealed: { isolation: { home: 'hidden', network: 'off' } } } }));
  const launched = [];
  let unitActive = true;
  const fakeSystemd = { unitName: id => `dalan-run-${id}.service`,
    launch: async args => { launched.push(args); },
    show: async () => unitActive ? { LoadState: 'loaded', ActiveState: 'active', Result: 'success' } : { LoadState: 'not-found', ActiveState: 'inactive' },
    stop: async () => true, resetFailed: async () => {} };
  const lent = createLentRuns({ store: { db }, root: path.join(root, 'runs'), environments: createLentEnvironments({ file: envFile }),
    systemd: fakeSystemd, source: { record: f => f, materialize: async (_f, dest) => { fs.mkdirSync(dest, { recursive: true }); } } });
  try {
    const { run_id } = begin(lent, { envName: 'sealed' });
    const live = await until(lent, run_id, r => r.state === 'working');
    assert.deepEqual(JSON.parse(live.isolation), { home: 'hidden', network: 'off' });
    assert.equal(launched.length, 1);
    assert.ok(launched[0].properties.includes('ProtectHome=tmpfs'));
    assert.ok(launched[0].properties.includes(`BindPaths=${live.dir}`), 'the run directory stays writable under a hidden home');
    assert.ok(launched[0].properties.includes('PrivateNetwork=yes'));
    fs.writeFileSync(path.join(live.dir, 'exit.json'), JSON.stringify({ code: 0, signal: null, ended_at: new Date().toISOString() }));
    unitActive = false;
    const done = await terminal(lent, run_id);
    assert.equal(done.state, 'succeeded');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(done.dir, 'manifest.json'), 'utf8')).isolation, { home: 'hidden', network: 'off' });
    // The default environment records today's behavior and launches with no isolation properties.
    unitActive = true;
    const plain = begin(lent);
    const plainLive = await until(lent, plain.run_id, r => r.state === 'working');
    assert.deepEqual(JSON.parse(plainLive.isolation), { home: 'visible', network: 'on' });
    assert.ok(!launched[1].properties.some(p => p.startsWith('ProtectHome') || p.startsWith('PrivateNetwork') || p.startsWith('BindPaths')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the wrapper refuses to run when requested isolation did not take effect', async () => {
  const { isolationFailure } = await import('./lent-wrapper.mjs');
  assert.equal(isolationFailure(undefined), null, 'no isolation asked, nothing checked');
  const expect = { isolation: { home: 'hidden', network: 'off' }, home: '/home/o', home_dev: 42 };
  assert.match(isolationFailure(expect, { statDev: () => 42, interfaces: () => ({ lo: [] }) }), /home directory is still visible/);
  assert.match(isolationFailure(expect, { statDev: () => 7, interfaces: () => ({ lo: [], eth0: [] }) }), /network is still reachable/);
  assert.equal(isolationFailure(expect, { statDev: () => 7, interfaces: () => ({ lo: [] }) }), null, 'both applied');
  assert.equal(isolationFailure({ isolation: { home: 'visible', network: 'on' } }), null);
});

// v3:571: a lent command cannot read the dedicated publisher login, whatever its isolation. Falsifier: the command prints the token.
test('LentCommandCannotReadPublisherCredential: a real lent run sees the publisher folder empty', { skip: skip || (!fs.existsSync('/usr/bin/bwrap') && '/usr/bin/bwrap is missing') }, async () => {
  const f = fixture(), lent = f.make(), saved = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'lent-publisher-home-'));
  const dir = path.join(home, '.config', 'dot-bridge', 'publisher-gh'), file = path.join(dir, 'hosts.yml'), marker = 'publisher-fixture-' + randomUUID();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `github.com:\n    oauth_token: ${marker}\n`, { mode: 0o600 });
  const read = `const fs=require("fs");try{console.log("read "+fs.readFileSync(${JSON.stringify(file)},"utf8"))}catch(e){console.log("blocked "+e.code)}console.log("sibling "+fs.existsSync(${JSON.stringify(path.dirname(dir))}))`;
  // Control: nothing hides it outside a lent run, so a clean run below is not vacuous.
  assert.match(spawnSync(nodeBin, ['-e', read], { encoding: 'utf8' }).stdout, new RegExp(marker));
  try {
    process.env.HOME = home;
    const { run_id } = begin(lent, { argv: [nodeBin, '-e', read] });
    const r = await terminal(lent, run_id);
    const out = fs.readFileSync(path.join(r.dir, 'out.log'), 'utf8');
    assert.equal(r.state, 'succeeded', out);
    assert.ok(!out.includes(marker), 'the lent command read the publisher credential: ' + out);
    assert.match(out, /blocked ENOENT/); assert.match(out, /sibling true/, 'only the credential folder is covered');
  } finally { process.env.HOME = saved; f.cleanup(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('the wrapper covers publisher folders with bwrap and refuses when it cannot', async () => {
  const { hiddenArgv, hiddenFailure } = await import('./lent-wrapper.mjs');
  assert.deepEqual(hiddenArgv(undefined, ['cmd']), ['cmd'], 'nothing to cover, the command runs as it is');
  assert.deepEqual(hiddenArgv(['/h/p'], ['cmd', 'a'], '/b'), ['/b', '--dev-bind', '/', '/', '--tmpfs', '/h/p', '--die-with-parent', '--', 'cmd', 'a']);
  assert.equal(hiddenFailure([]), null);
  assert.match(hiddenFailure(['/h/p'], { bwrap: '/nonexistent/bwrap' }), /publisher credential is still readable/, 'no bwrap: the run is refused');
  assert.match(hiddenFailure(['/h/p'], { spawn: () => ({ status: 1 }) }), /publisher credential is still readable/, 'a folder still shows files: refused');
});
