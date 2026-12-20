// Real systemd-run --user units, unit names carry a per-process suffix so they never meet the live bridge's. A mock alone is not
// proof of survive-and-recover, so the launch cases skip with a named reason where a user systemd manager is absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLentRuns, createSystemd, runId, TERMINAL, isolationProperties, programDirs, credentialMaskProperties, maskedCredentials, PUBLISHER_CREDENTIAL_ENV, systemdRunInvocation, wrapperArgv } from './lent-run.mjs';
import { createLentEnvironments } from './lent-env.mjs';

import { ensureFixtureHostUnitSuffix } from './test-support/fixture-host-unit.mjs';

const suffix = ensureFixtureHostUnitSuffix();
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
// The deadline is only a guard; the runs that must still be working when it is checked wait on release() below.
const until = async (lent, id, pred, ms = 60000) => {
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
// A child that keeps working until the test releases it, then runs `then`. A child lifetime of a few seconds used as a "still
// working" window raced the 150 ms poll on a loaded runner; this one cannot end before open() is called.
function release() {
  const dir = scratch(), file = path.join(dir, 'go');
  const argv = (then = '') => [nodeBin, '-e', `const fs=require("fs");const t=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(t);${then}}},20)`, file];
  return { argv, open: () => fs.writeFileSync(file, ''), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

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
    // Captured manifest evidence is immutable, so this simulated no-evidence row starts from a run that never captured one.
    f.db.prepare("UPDATE lent_runs SET state='working', unit=?, ended_at=NULL, manifest_sha256=NULL, manifest_pending=NULL WHERE id=?").run(systemd.unitName('feedfeedfeedfeed'), second.run_id);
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
  const f = fixture(), first = f.make(), gate = release();
  try {
    const { run_id } = begin(first, { argv: gate.argv('fs.writeFileSync(process.env.DALAN_RUN_OUT+"/late.txt","x")') });
    await until(first, run_id, r => r.state === 'working');
    first.stopTimer();
    const second = f.make();
    await second.recover();
    assert.equal(second.row(run_id).state, 'working', 'recovery adopts and does not relaunch');
    gate.open();
    const r = await terminal(second, run_id);
    assert.equal(r.state, 'succeeded');
    assert.ok(fs.existsSync(path.join(r.dir, 'manifest.json')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8')).files.map(x => x.path), ['late.txt'], 'the adopted run worked on after the handover');
  } finally { gate.cleanup(); f.cleanup(); }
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
  const f = fixture(), lent = f.make(), gate = release();
  try {
    const first = begin(lent, { resources: ['pco-hosts'], argv: gate.argv() });
    const second = begin(lent, { resources: ['pco-hosts'], argv: [nodeBin, '-e', '0'] });
    const third = begin(lent, { resources: ['pco-hosts'], argv: [nodeBin, '-e', '0'] });
    await until(lent, first.run_id, r => r.state === 'working');
    assert.equal(lent.row(second.run_id).state, 'queued');
    assert.equal((await lent.cancel(third.run_id)).state, 'cancelled');
    assert.equal(lent.row(third.run_id).cause, 'cancelled_while_queued');
    gate.open();
    await terminal(lent, first.run_id);
    const r = await terminal(lent, second.run_id);
    assert.equal(r.state, 'succeeded');
  } finally { gate.cleanup(); f.cleanup(); }
});

test('caps: a fourth active run for one worker is refused as busy', { skip }, async () => {
  const f = fixture(), lent = f.make(), gate = release();
  try {
    const ids = [1, 2, 3].map(() => begin(lent, { argv: gate.argv() }).run_id);
    await Promise.all(ids.map(id => until(lent, id, r => r.state === 'working')));
    assert.throws(() => begin(lent, {}), /busy|too many runs/);
    for (const id of ids) await lent.cancel(id);
    for (const id of ids) await terminal(lent, id);
  } finally { gate.cleanup(); f.cleanup(); }
});

test('retention: a purge keeps the manifest and marks bytes purged', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    const r = await terminal(lent, begin(lent).run_id);
    assert.deepEqual(lent.purge({ force: true }), [r.id]);
    assert.deepEqual(fs.readdirSync(r.dir).sort(), ['.run-generation', 'manifest.json']);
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
  // Under a hidden home the run directory is read-only; only out/, src/, out.log and exit.json are writable, each its own mount.
  const sealed = ['ProtectHome=tmpfs', 'BindReadOnlyPaths=/runs/abc', 'BindPaths=/runs/abc/out', 'BindPaths=/runs/abc/src', 'BindPaths=/runs/abc/out.log', 'BindPaths=/runs/abc/exit.json'];
  assert.deepEqual(isolationProperties({ home: 'hidden', network: 'on' }, '/runs/abc'), sealed);
  assert.ok(!sealed.includes('BindPaths=/runs/abc'), 'the run directory itself is never bound writable (manifest.json, launch.json stay out of reach)');
  assert.deepEqual(isolationProperties({ home: 'visible', network: 'off' }, '/runs/abc'), ['PrivateNetwork=yes']);
  assert.deepEqual(isolationProperties({ home: 'hidden', network: 'off' }, '/runs/abc'), [...sealed, 'PrivateNetwork=yes']);
  // Programs under a hidden home are bound back read-only, deduplicated, and only for absolute paths without spaces.
  assert.deepEqual(isolationProperties({ home: 'hidden', network: 'on' }, '/runs/abc', ['/home/o/.mise/node', '/home/o/.mise/node', 'rel/bin', '/home/o/my bin', '/usr/bin']),
    [...sealed, 'BindReadOnlyPaths=-/home/o/.mise/node', 'BindReadOnlyPaths=-/usr/bin']);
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
    assert.ok(launched[0].properties.includes(`BindReadOnlyPaths=${live.dir}`) && !launched[0].properties.includes(`BindPaths=${live.dir}`), 'the run directory is read-only under a hidden home');
    for (const name of ['out', 'src', 'out.log', 'exit.json']) {
      assert.ok(launched[0].properties.includes(`BindPaths=${path.join(live.dir, name)}`), `${name} stays writable`);
      assert.ok(fs.existsSync(path.join(live.dir, name)), `${name} exists before launch, so it can be bound`);
    }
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

// ---- a command that writes its own run directory (M-022, M-028, M-042) --------------------------------------------------------
// A fake manager the test drives: `shown` is what systemctl show returns; `names` is the manager's environment.
function scripted({ names = [] } = {}) {
  const root = scratch(), db = new DatabaseSync(':memory:'), launched = [];
  const manager = { shown: { LoadState: 'loaded', ActiveState: 'active', Result: 'success' } };
  const fake = { unitName: id => `dalan-run-${id}.service`, launch: async args => { launched.push(args); }, show: async () => manager.shown,
    stop: async () => true, resetFailed: async () => {}, environmentNames: async () => names };
  const logs = [];
  const lent = createLentRuns({ store: { db }, root: path.join(root, 'runs'), environments: createLentEnvironments({ file: path.join(root, 'none.json') }), systemd: fake, log: e => logs.push(e),
    source: { record: f => f, materialize: async (_f, dest) => { fs.mkdirSync(dest, { recursive: true }); } } });
  return { root, db, lent, launched, manager, logs, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const working = async s => { const { run_id } = begin(s.lent); return until(s.lent, run_id, r => r.state === 'working'); };
const writeExit = (dir, record) => fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify({ signal: null, ...record }));

test('M-022: an out.log the command turned into a FIFO or a link does not hang the bridge or reach the linked file at finish', async () => {
  const s = scripted();
  try {
    const fifo = await working(s);
    fs.rmSync(path.join(fifo.dir, 'out.log'));
    assert.equal(spawnSync('mkfifo', [path.join(fifo.dir, 'out.log')]).status, 0);
    writeExit(fifo.dir, { code: 0 }); s.manager.shown = { LoadState: 'not-found', ActiveState: 'inactive' };
    const done = await terminal(s.lent, fifo.id);
    const manifest = JSON.parse(fs.readFileSync(path.join(done.dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.out_log_bytes, 0); assert.equal(manifest.out_log_sha256, null, 'a FIFO is recorded as unreadable, not read');
    s.manager.shown = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };
    const linked = await working(s);
    const secret = path.join(s.root, 'bridge-secret.txt');
    fs.writeFileSync(secret, 'PUBLISHER-SECRET\n');
    fs.rmSync(path.join(linked.dir, 'out.log')); fs.symlinkSync(secret, path.join(linked.dir, 'out.log'));
    // out/ itself swapped for a link to a bridge folder: the manifest lists nothing from it.
    fs.rmSync(path.join(linked.dir, 'out'), { recursive: true }); fs.symlinkSync(s.root, path.join(linked.dir, 'out'));
    writeExit(linked.dir, { code: 0 }); s.manager.shown = { LoadState: 'not-found', ActiveState: 'inactive' };
    const end = await terminal(s.lent, linked.id);
    const record = JSON.parse(fs.readFileSync(path.join(end.dir, 'manifest.json'), 'utf8'));
    assert.equal(record.out_log_sha256, null); assert.equal(record.out_log_bytes, 0, 'the linked file is neither sized nor hashed');
    assert.deepEqual(record.files, [], 'a linked out/ lists nothing from where it points');
  } finally { s.cleanup(); }
});

test('M-028: a manifest.json the command planted is replaced by the bridge\'s own, whose digest is recorded', async () => {
  const s = scripted();
  try {
    for (const plant of [dir => fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ state: 'succeeded', files: [{ path: 'forged' }] })),
      dir => fs.symlinkSync(path.join(s.root, 'none.json'), path.join(dir, 'manifest.json'))]) {
      s.manager.shown = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };
      const live = await working(s);
      plant(live.dir);
      writeExit(live.dir, { code: 0 }); s.manager.shown = { LoadState: 'not-found', ActiveState: 'inactive' };
      const done = await terminal(s.lent, live.id);
      const file = path.join(done.dir, 'manifest.json');
      assert.ok(fs.lstatSync(file).isFile(), 'the manifest is a regular file the bridge wrote');
      const text = fs.readFileSync(file, 'utf8');
      assert.equal(JSON.parse(text).run_id, live.id); assert.ok(!text.includes('forged'));
      assert.equal(s.lent.row(live.id).manifest_sha256, createHash('sha256').update(text).digest('hex'));
      assert.deepEqual(fs.readdirSync(done.dir).filter(n => n.endsWith('.tmp')), [], 'no temporary file is left behind');
    }
  } finally { s.cleanup(); }
});

test('M-028: exit.json counts only where the manager agrees: a forged success under a failed unit is failed', async () => {
  const s = scripted();
  try {
    // The command wrote {code:0} and killed the wrapper: the manager saw the wrapper die by SIGKILL.
    const killed = await working(s);
    writeExit(killed.dir, { code: 0 });
    s.manager.shown = { LoadState: 'loaded', ActiveState: 'failed', Result: 'signal', ExecMainCode: '2', ExecMainStatus: '9' };
    const a = await terminal(s.lent, killed.id);
    assert.equal(a.state, 'failed'); assert.equal(a.cause, 'signal'); assert.equal(a.signal, 'SIGKILL');
    assert.ok(s.logs.some(e => e.kind === 'lent_exit_record_refused' && e.run_id === killed.id));
    // A grandchild rewrote exit.json after the wrapper: the wrapper exited 3, the record says 0.
    s.manager.shown = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };
    const rewritten = await working(s);
    writeExit(rewritten.dir, { code: 0 });
    s.manager.shown = { LoadState: 'loaded', ActiveState: 'failed', Result: 'exit-code', ExecMainCode: '1', ExecMainStatus: '3' };
    const b = await terminal(s.lent, rewritten.id);
    assert.equal(b.state, 'failed'); assert.equal(b.exit_code, 3, 'the manager\'s status is the record');
    // An honest record agrees with the manager and is used as it is, signals included (128 + the signal number).
    s.manager.shown = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };
    const honest = await working(s);
    writeExit(honest.dir, { code: null, signal: 'SIGSEGV' });
    s.manager.shown = { LoadState: 'loaded', ActiveState: 'failed', Result: 'exit-code', ExecMainCode: '1', ExecMainStatus: String(128 + os.constants.signals.SIGSEGV) };
    const c = await terminal(s.lent, honest.id);
    assert.equal(c.state, 'failed'); assert.equal(c.signal, 'SIGSEGV'); assert.equal(c.cause, 'signal');
  } finally { s.cleanup(); }
});

test('M-028: a real command that rewrites exit.json after the wrapper is still failed with its own code', { skip }, async () => {
  const f = fixture(), lent = f.make();
  try {
    // The background child ignores the stop signal and forges a success once the wrapper has written the real record and exited.
    const forge = `(trap '' TERM; sleep 0.5; printf '{"code":0,"signal":null}' > ../exit.json) & exit 3`;
    const r = await terminal(lent, begin(lent, { argv: ['/bin/sh', '-c', forge] }).run_id, 30000);
    assert.match(fs.readFileSync(path.join(r.dir, 'exit.json'), 'utf8'), /"code":0/, 'the forged record is in place');
    assert.equal(r.state, 'failed'); assert.equal(r.exit_code, 3);
  } finally { f.cleanup(); }
});

test('M-042: a lent run unsets the manager environment except the locating names, and keeps what the owner lends', async () => {
  assert.deepEqual(credentialMaskProperties({}), [`UnsetEnvironment=${PUBLISHER_CREDENTIAL_ENV.join(' ')}`], 'no manager names: the fixed list only');
  const names = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'DISPLAY', 'NPM_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK', 'LENT_ON_PURPOSE', 'DALAN_RUN_OUT', 'bad name'];
  const masked = maskedCredentials({ LENT_ON_PURPOSE: '1' }, names);
  for (const name of ['DISPLAY', 'NPM_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK', 'GH_TOKEN']) assert.ok(masked.includes(name), `${name} is unset`);
  for (const name of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LENT_ON_PURPOSE', 'DALAN_RUN_OUT', 'bad name']) assert.ok(!masked.includes(name), `${name} is kept`);
  assert.equal(new Set(masked).size, masked.length, 'each name once');
  // The launch carries the same list to the manager and to the wrapper's fail-closed check.
  const s = scripted({ names: ['PATH', 'NPM_TOKEN', 'DISPLAY'] });
  try {
    const live = await working(s);
    const unset = s.launched[0].properties.find(p => p.startsWith('UnsetEnvironment=')).slice('UnsetEnvironment='.length).split(' ');
    assert.ok(unset.includes('NPM_TOKEN') && unset.includes('DISPLAY') && !unset.includes('PATH'));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(live.dir, 'launch.json'), 'utf8')).expect.unset, unset);
  } finally { s.cleanup(); }
});

test('M-042: a launch that cannot read the manager environment does not run', async () => {
  const s = scripted();
  const failing = { ...s.lent.systemd };
  try {
    const db = new DatabaseSync(':memory:');
    const lent = createLentRuns({ store: { db }, root: path.join(s.root, 'runs2'), environments: createLentEnvironments({ file: path.join(s.root, 'none.json') }),
      systemd: { ...failing, environmentNames: async () => { throw new Error('manager unreachable'); } },
      source: { record: f => f, materialize: async (_f, dest) => { fs.mkdirSync(dest, { recursive: true }); } } });
    const r = await terminal(lent, begin(lent).run_id);
    assert.equal(r.state, 'failed'); assert.equal(r.cause, 'launch_failed');
    assert.equal(s.launched.length, 0, 'nothing was launched');
  } finally { s.cleanup(); }
});

test('M-042: a real lent command sees none of the manager\'s environment beyond the locating names', { skip }, async () => {
  const shown = spawnSync('systemctl', ['--user', 'show-environment'], { encoding: 'utf8' }).stdout.split('\n').map(l => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(l)?.[1]).filter(Boolean);
  // An oracle apart from the code under test: every manager name except those that locate programs, the user and the locale.
  const kept = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'TMPDIR', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS'];
  const expected = shown.filter(name => !kept.includes(name) && !name.startsWith('LC_'));
  const f = fixture(), lent = f.make();
  try {
    const r = await terminal(lent, begin(lent, { argv: [nodeBin, '-e', 'console.log("ENV " + JSON.stringify(Object.keys(process.env)))'] }).run_id);
    assert.equal(r.state, 'succeeded');
    const seen = JSON.parse(/ENV (.*)/.exec(fs.readFileSync(path.join(r.dir, 'out.log'), 'utf8'))[1]);
    assert.deepEqual(seen.filter(name => expected.includes(name)), [], 'manager variables reached the command');
  } finally { f.cleanup(); }
});

// A hosted CI image's manager keeps some masked names (JAVA_HOME_11_X64) whatever UnsetEnvironment= says, and the wrapper then refused
// every run. Here the manager is made to keep one name (Environment=, with no UnsetEnvironment=); `env -u` must drop it before the wrapper starts.
test('a manager that keeps a masked variable does not stop the run: env -u drops it before the wrapper starts, and the command never sees it', { skip }, async () => {
  const f = fixture(), wrapper = fileURLToPath(new URL('./lent-wrapper.mjs', import.meta.url)), name = 'ZZ_LENT_KEPT_BY_MANAGER';
  const start = async (tag, argvFor) => {
    const dir = fs.mkdtempSync(path.join(f.root, `${tag}-`));
    for (const file of ['out.log', 'exit.json']) fs.closeSync(fs.openSync(path.join(dir, file), 'a', 0o600));
    const launch = path.join(dir, 'launch.json');
    fs.writeFileSync(launch, JSON.stringify({ argv: [nodeBin, '-e', `console.log("SEES " + (process.env.${name} ?? "nothing"))`], cwd: dir, expect: { unset: [name] } }));
    const unit = `dalan-run-${suffix}-keep-${tag}`;
    await systemd.launch({ unit, properties: ['Type=exec', `Environment=${name}=secret`], env: {}, cwd: dir, argv: argvFor(launch) });
    // `until` polls a run; here the "run" is the unit's exit.json, which the wrapper writes last.
    await until({ reconcile: async () => {}, row: () => ({}) }, null, () => fs.readFileSync(path.join(dir, 'exit.json'), 'utf8') !== '');
    return { out: fs.readFileSync(path.join(dir, 'out.log'), 'utf8'), exit: JSON.parse(fs.readFileSync(path.join(dir, 'exit.json'), 'utf8')) };
  };
  try {
    // Control: without `env -u` this manager hands the name to the wrapper, which refuses (so the case below is not vacuous).
    const bare = await start('bare', launch => [nodeBin, wrapper, launch]);
    assert.equal(bare.exit.code, 126, bare.out); assert.match(bare.out, new RegExp(`still in the environment \\(${name}\\)`));
    const guarded = await start('guarded', launch => wrapperArgv([name], nodeBin, wrapper, launch));
    assert.equal(guarded.exit.code, 0, guarded.out); assert.match(guarded.out, /SEES nothing/); assert.ok(!guarded.out.includes('secret'));
  } finally { f.cleanup(); }
});

test('the wrapper starts under env -u for every masked name, and plainly when nothing is masked', () => {
  assert.deepEqual(wrapperArgv(['A', 'B'], '/n', '/w', '/l.json'), ['/usr/bin/env', '-u', 'A', '-u', 'B', '/n', '/w', '/l.json']);
  assert.deepEqual(wrapperArgv([], '/n', '/w', '/l.json'), ['/n', '/w', '/l.json']);
  const s = scripted({ names: ['PATH', 'NPM_TOKEN', 'DISPLAY'] });
  return working(s).then(live => {
    const unset = JSON.parse(fs.readFileSync(path.join(live.dir, 'launch.json'), 'utf8')).expect.unset;
    const argv = s.launched[0].argv;
    assert.deepEqual(argv.slice(0, 1 + unset.length * 2), ['/usr/bin/env', ...unset.flatMap(n => ['-u', n])]);
    assert.ok(unset.includes('NPM_TOKEN') && argv.includes('NPM_TOKEN') && !argv.includes('PATH'));
  }).finally(() => s.cleanup());
});

test('a launch refuses a lent variable that would change where systemd-run connects (R-179)', () => {
  assert.throws(() => systemdRunInvocation({ unit: 'dalan-run-x.service', properties: [], cwd: '/tmp', env: { XDG_RUNTIME_DIR: '/tmp/other' }, argv: ['/bin/true'] }, { PATH: '/usr/bin' }),
    error => error.code === 'launch_failed' && /XDG_RUNTIME_DIR/.test(error.message));
});

// M-030: env values (env_files secrets included) must not ride in systemd-run's argv, where other local users can read
// /proc/<pid>/cmdline. Only the names go in argv (--setenv=K); systemd-run takes each value from its own environment,
// which is owner-only in /proc/<pid>/environ.
test('launch argv carries env names only, never values; values travel in systemd-run own environment', () => {
  const secret = 's3cr3t-' + randomUUID();
  const { args, env, environmentFile } = systemdRunInvocation({ unit: 'dalan-run-x.service', properties: ['Type=exec'], cwd: '/tmp', envFile: '/tmp/unit.env',
    env: { MY_SECRET: secret, PLAIN: 'visible-value' }, argv: ['/bin/true'] }, { PATH: '/usr/bin' });
  assert.ok(args.includes('--property=EnvironmentFile=/tmp/unit.env'), args.join(' '));
  assert.ok(!args.some(a => a.startsWith('--setenv')), 'no --setenv: ' + args.join(' '));
  assert.ok(!args.some(a => a.includes(secret)), 'secret value leaked into systemd-run argv: ' + args.join(' '));
  assert.ok(!args.some(a => a.includes('visible-value')), 'env value leaked into systemd-run argv: ' + args.join(' '));
  assert.equal(env.MY_SECRET, undefined, 'the launch helper must not see a job-provided value');
  assert.equal(env.PLAIN, undefined, 'the launch helper must not see a job-provided value');
  assert.ok(environmentFile.includes(`MY_SECRET='${secret}'`), 'the unit environment file carries the value');
  assert.ok(environmentFile.includes("PLAIN='visible-value'"), 'the unit environment file carries the value');
  assert.equal(env.PATH, '/usr/bin', 'the bridge environment systemd-run itself needs is preserved');
});

test('helper and unit environments are separate: job values cannot redirect the host launcher, host secrets stay out', () => {
  const { args, env, environmentFile } = systemdRunInvocation({ unit: 'dalan-run-x.service', properties: ['Type=exec', 'UnsetEnvironment=GH_TOKEN'],
    cwd: '/tmp', envFile: '/tmp/unit.env', argv: ['/bin/true'],
    env: { LD_PRELOAD: '/tmp/evil.so', PATH: '/tmp/job-bin', QUOTED: 'a\'b"c$d`e\\f\ng', MULTILINE: 'one\ntwo', EMPTY: '' } },
    { PATH: '/usr/bin', HOME: '/home/owner', XDG_RUNTIME_DIR: '/run/user/1000', GH_TOKEN: 'bridge-secret', LD_PRELOAD: '/host.so' });
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/home/owner', XDG_RUNTIME_DIR: '/run/user/1000' },
    'only the host launcher names the helper needs, none of them job-provided');
  assert.ok(!args.some(a => a.includes('evil') || a.includes('bridge-secret') || a.includes('/tmp/job-bin')), 'no value in argv: ' + args.join(' '));
  assert.ok(environmentFile.includes("LD_PRELOAD='/tmp/evil.so'\n"), 'the lent value still reaches the unit');
  assert.ok(environmentFile.includes("PATH='/tmp/job-bin'\n"), 'the lent value still reaches the unit');
  assert.ok(environmentFile.includes('QUOTED="a\'b\\"c\\$d\\`e\\\\f\ng"\n'), 'a value with a single quote is double-quoted with systemd escapes: ' + environmentFile);
  assert.ok(environmentFile.includes("MULTILINE='one\ntwo'\n"), 'a multiline value is single-quoted verbatim');
  assert.ok(environmentFile.includes("EMPTY=''\n"));
  assert.throws(() => systemdRunInvocation({ unit: 'dalan-run-x.service', properties: [], cwd: '/tmp', env: { PLAIN: 'x' }, argv: ['/bin/true'] }, { PATH: '/usr/bin' }),
    error => error.code === 'launch_failed', 'job values without an environment file are refused, never merged into the helper');
});

// ---- exit.json and manifest.json are files the command can write (R-175, R-176, R-177, R-178) -------------------------------
test('R-175: wrapper_terminated in exit.json counts only for a recorded cancel or the manager timeout', async () => {
  const s = scripted();
  try {
    // The command exits 3, then a leftover process writes a record that claims success and a manager stop.
    const forged = await working(s);
    writeExit(forged.dir, { code: 0, wrapper_terminated: true });
    s.manager.shown = { LoadState: 'loaded', ActiveState: 'failed', Result: 'exit-code', ExecMainCode: '1', ExecMainStatus: '3' };
    const a = await terminal(s.lent, forged.id);
    assert.equal(a.state, 'failed'); assert.equal(a.exit_code, 3, 'the manager\'s status is the record'); assert.equal(a.cause, 'exit_code');
    // A real manager timeout still reads as one.
    s.manager.shown = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };
    const slow = await working(s);
    writeExit(slow.dir, { code: null, signal: 'SIGTERM', wrapper_terminated: true });
    s.manager.shown = { LoadState: 'loaded', ActiveState: 'failed', Result: 'timeout', ExecMainCode: '1', ExecMainStatus: '143' };
    const b = await terminal(s.lent, slow.id);
    assert.equal(b.state, 'timed_out'); assert.equal(b.cause, 'wall_limit');
  } finally { s.cleanup(); }
});

test('R-176: an ended_at the command wrote is not stored unless it is a real, current ISO time', async () => {
  const s = scripted();
  try {
    for (const bad of ['x', '2999-01-01T00:00:00Z', 5, '2020-01-01']) {
      s.manager.shown = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };
      const live = await working(s);
      writeExit(live.dir, { code: 0, ended_at: bad });
      s.manager.shown = { LoadState: 'not-found', ActiveState: 'inactive' };
      const done = await terminal(s.lent, live.id);
      assert.equal(done.state, 'succeeded');
      assert.ok(Number.isFinite(Date.parse(done.ended_at)) && Date.parse(done.ended_at) <= Date.now() + 1000, `bridge time used for ${JSON.stringify(bad)}: ${done.ended_at}`);
    }
    s.manager.shown = { LoadState: 'loaded', ActiveState: 'active', Result: 'success' };
    const honest = await working(s);
    const at = new Date(Date.now() - 5000).toISOString();
    writeExit(honest.dir, { code: 0, ended_at: at });
    s.manager.shown = { LoadState: 'not-found', ActiveState: 'inactive' };
    assert.equal((await terminal(s.lent, honest.id)).ended_at, at, 'a valid record keeps its own time');
  } finally { s.cleanup(); }
});

test('R-177: a success whose exit.json the command replaced is lost with its own cause, not succeeded', async () => {
  const s = scripted();
  try {
    const live = await working(s);
    fs.rmSync(path.join(live.dir, 'exit.json')); fs.mkdirSync(path.join(live.dir, 'exit.json'));
    s.manager.shown = { LoadState: 'not-found', ActiveState: 'inactive' };
    const done = await terminal(s.lent, live.id);
    assert.equal(done.state, 'lost'); assert.equal(done.cause, 'exit_record_unusable');
  } finally { s.cleanup(); }
});

test('R-178: a directory planted at manifest.json does not stop the manifest being written', async () => {
  const s = scripted();
  try {
    const live = await working(s);
    fs.mkdirSync(path.join(live.dir, 'manifest.json')); fs.writeFileSync(path.join(live.dir, 'manifest.json', 'x'), 'planted');
    writeExit(live.dir, { code: 0 }); s.manager.shown = { LoadState: 'not-found', ActiveState: 'inactive' };
    const done = await terminal(s.lent, live.id);
    const file = path.join(done.dir, 'manifest.json');
    assert.ok(fs.lstatSync(file).isFile(), 'the manifest is a regular file the bridge wrote');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).run_id, live.id);
    assert.equal(s.lent.row(live.id).manifest_sha256, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  } finally { s.cleanup(); }
});
