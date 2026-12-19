import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createLentRuns, RETENTION } from './lent-run.mjs';
import { createLentTools } from './lent-tools.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
function fixture(t, { recordLentRunClaimWork } = {}) {
  const area = fs.mkdtempSync(path.join(import.meta.dirname, '../.lent-manifest-test-'));
  const dbfile = path.join(area, 'fixture.db'), root = path.join(area, 'runs');
  let db, lent, tools, time = 1_800_000_000_000;
  const supervisorCalls = [], logs = [];
  const systemd = new Proxy({}, { get: (_target, method) => () => {
    supervisorCalls.push(method); throw new Error('no supervisor work in this fixture');
  } });
  const environments = { environment: () => ({ version: 'fixture-version', secretValues: [], limits: { wall_ms: 1000 } }) };
  const source = { record: value => value };
  const open = () => {
    db = new DatabaseSync(dbfile);
    const store = { db, recordLentRunClaimWork };
    lent = createLentRuns({ store, root, environments, source, systemd, now: () => time, log: row => logs.push(row) });
    tools = createLentTools({ store, lent, environments, source, now: () => time });
  };
  open();
  t.after(async () => {
    await new Promise(setImmediate);
    await lent.advance();
    db.close();
    fs.rmSync(area, { recursive: true, force: true });
    assert.deepEqual(supervisorCalls, []);
  });
  return {
    get db() { return db; }, get lent() { return lent; }, get tools() { return tools; }, area, logs,
    time: ms => { time += ms; }, now: () => time,
    reopen: async () => {
      await new Promise(setImmediate);
      await lent.advance();
      db.close();
      open();
      await lent.recover();
    },
    start: (key = 'fixture-key') => lent.start({ worker: 'fixture-worker', requestId: 'fixture-request', tool: 'fixture',
      schemaHash: 'fixture-format', key, argsDigest: 'fixture-args', argv: ['never-executed'], envName: 'fixture' }).run_id,
  };
}

for (const cut of ['before file', 'after rename', 'before digest commit']) {
  test(`terminal manifest resumes exact frozen bytes after cut ${cut}`, async t => {
    const f = fixture(t), id = f.start(), dir = f.lent.runDir(id), manifest = path.join(dir, 'manifest.json');
    const output = path.join(dir, 'out', 'report.txt');
    fs.writeFileSync(output, 'original');
    const inject = (method, fn) => {
      const original = fs[method];
      fs[method] = (...args) => fn(original, ...args);
      return () => { fs[method] = original; };
    };
    let hit = false, resume;
    if (cut === 'before file') resume = inject('openSync', (original, file, ...args) => {
      if (typeof file === 'string' && /(?:^|[./])manifest(?:[.-])[^/]+\.tmp$/.test(file)) {
        hit = true; throw new Error('fixture cut before file');
      }
      return original(file, ...args);
    });
    if (cut === 'after rename') resume = inject('renameSync', (original, from, to) => {
      original(from, to);
      if (to.endsWith('/manifest.json')) { hit = true; throw new Error('fixture cut after rename'); }
    });
    if (cut === 'before digest commit') {
      hit = true;
      f.db.exec(`CREATE TRIGGER fixture_cut BEFORE UPDATE OF manifest_sha256 ON lent_runs
        WHEN NEW.manifest_sha256 IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture digest cut'); END;`);
      resume = () => f.db.exec('DROP TRIGGER fixture_cut');
    }
    try { await f.lent.cancel(id); } finally { resume(); }
    assert.equal(hit, true, 'fault must hit');
    const row = f.lent.row(id);
    assert.equal(row.state, 'cancelled');
    assert.equal(row.manifest_sha256, null);
    assert.ok(row.manifest_pending, 'terminal state and pending bytes must share the SQL commit');
    assert.equal(f.tools.owner.get(id).manifest, null);
    assert.equal(f.tools.owner.get(id).manifest_status, 'pending');
    assert.equal(f.tools.runsFor('fixture-request')[0].manifest_status, 'pending');
    assert.equal(fs.existsSync(manifest), cut !== 'before file');
    const frozen = row.manifest_pending;
    assert.equal(JSON.parse(frozen).files[0].sha256, hash('original'));
    fs.writeFileSync(output, 'rewritten after terminal');
    f.time(RETENTION.logMs + 1);
    assert.deepEqual(f.lent.purge({ force: true }), [], 'retention must leave pending evidence alone');
    await f.reopen();
    assert.equal(f.lent.row(id).manifest_pending, null);
    assert.equal(f.lent.row(id).manifest_sha256, hash(frozen));
    assert.equal(fs.readFileSync(manifest, 'utf8'), frozen);
    assert.equal(f.tools.owner.get(id).manifest_status, 'available');
    const ino = fs.statSync(manifest).ino;
    await f.reopen();
    assert.equal(fs.statSync(manifest).ino, ino, 'subsequent recovery is a no-op');
    assert.deepEqual(f.lent.purge({ force: true }), [id]);
    assert.equal(fs.readFileSync(manifest, 'utf8'), frozen);
  });
}

test('pending evidence never follows a replaced run directory; legacy terminal rows are not backfilled', async t => {
  const f = fixture(t), id = f.start(), dir = f.lent.runDir(id);
  f.db.exec(`CREATE TRIGGER fixture_cut BEFORE UPDATE OF manifest_sha256 ON lent_runs
    WHEN NEW.manifest_sha256 IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture digest cut'); END;`);
  await f.lent.cancel(id);
  f.db.exec('DROP TRIGGER fixture_cut');
  const held = path.join(f.area, 'held'), outside = path.join(f.area, 'outside');
  fs.renameSync(dir, held);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, dir, 'dir');
  await f.reopen();
  assert.equal(f.tools.owner.get(id).manifest_status, 'pending');
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  await f.reopen();
  assert.equal(f.lent.row(id).manifest_sha256, null);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmdirSync(dir);
  fs.renameSync(held, dir);
  await f.reopen();
  assert.equal(f.tools.owner.get(id).manifest_status, 'available');
  // A legacy terminal with no digest cannot use whatever happens to be at manifest.json.
  f.db.prepare('UPDATE lent_runs SET manifest_sha256=NULL, manifest_dir_identity=NULL WHERE id=?').run(id);
  await f.reopen();
  assert.equal(f.tools.owner.get(id).manifest_status, 'unavailable');
  assert.equal(f.tools.owner.get(id).manifest, null);
});

test('a planted manifest directory is not traversed during publication', async t => {
  const f = fixture(t), id = f.start(), dir = f.lent.runDir(id), manifest = path.join(dir, 'manifest.json');
  const outside = path.join(f.area, 'outside');
  fs.writeFileSync(outside, 'unchanged');
  fs.mkdirSync(manifest);
  fs.symlinkSync(outside, path.join(manifest, 'link'));
  await f.lent.cancel(id);
  assert.equal(f.tools.owner.get(id).manifest_status, 'available');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unchanged');
  assert.ok(fs.readdirSync(dir).some(name => name.startsWith('.manifest-obstruction-')));
});

test('queued cancellation remains terminal if its evidence directory is gone', async t => {
  const f = fixture(t), id = f.start();
  fs.rmSync(f.lent.runDir(id), {recursive:true,force:true});
  const row = await f.lent.cancel(id);
  assert.equal(row.state, 'cancelled');
  assert.ok(row.cancel_requested_at);
  assert.equal(f.tools.owner.get(id).manifest_status, 'unavailable');
  assert.equal(row.manifest_pending, null);
  assert.equal(row.manifest_sha256, null);
});

test('restart preserves pre-capture cancellation and isolates a failed terminal write', async t => {
  const f = fixture(t), cancelled = f.start('cancel-cut'), missing = f.start('missing'), later = f.start('later');
  // This abort is after the cancellation decision and before its terminal commit.
  f.db.exec(`CREATE TRIGGER fixture_before_terminal BEFORE UPDATE OF state ON lent_runs
    WHEN OLD.id='${cancelled}' AND NEW.state IN ('cancelled','failed')
    BEGIN SELECT RAISE(ABORT, 'fixture terminal cut'); END;`);
  fs.rmSync(f.lent.runDir(cancelled), {recursive:true,force:true});
  await assert.rejects(f.lent.cancel(cancelled), /fixture terminal cut/);
  assert.ok(f.lent.row(cancelled).cancel_requested_at);
  // Hold the unstarted fixture rows at the restart boundary; no supervisor may run.
  for (const id of [missing,later]) f.db.prepare("UPDATE lent_runs SET state='preparing' WHERE id=?").run(id);
  fs.rmSync(f.lent.runDir(missing), {recursive:true,force:true});
  let timerStarted = false;
  await f.reopen().then(() => { f.lent.startTimer(); timerStarted = true; });
  f.lent.stopTimer();
  assert.equal(timerStarted, true);
  assert.equal(f.lent.row(cancelled).state, 'queued');
  assert.equal(f.lent.row(missing).state, 'failed');
  assert.equal(f.tools.owner.get(missing).manifest_status, 'unavailable');
  assert.equal(f.lent.row(later).state, 'failed');
  assert.equal(f.tools.owner.get(later).manifest_status, 'available');
  f.db.exec('DROP TRIGGER fixture_before_terminal');
  await f.lent.reconcileAll();
  assert.equal(f.lent.row(cancelled).state, 'cancelled');
  assert.equal(f.tools.owner.get(cancelled).manifest_status, 'unavailable');
  // Restoring a different directory at the old name does not make it ours to clear.
  fs.mkdirSync(f.lent.runDir(cancelled));
  const sentinel=path.join(f.lent.runDir(cancelled),'fixture-sentinel');
  fs.writeFileSync(sentinel,'unchanged');
  f.time(RETENTION.rowMs+1);
  f.lent.purge({ force:true });
  assert.equal(fs.readFileSync(sentinel,'utf8'),'unchanged');
});

test('pending bytes count toward cap, then unavailable evidence and its directory expire', async t => {
  const f = fixture(t), available = f.start('available');
  await f.lent.cancel(available);
  const pending = f.start('pending'), dir = f.lent.runDir(pending);
  const file = path.join(dir, 'out', 'sparse-fixture');
  fs.closeSync(fs.openSync(file, 'w'));
  fs.truncateSync(file, RETENTION.totalBytes);
  f.db.exec(`CREATE TRIGGER fixture_never_publish BEFORE UPDATE OF manifest_sha256 ON lent_runs
    WHEN NEW.manifest_sha256 IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture unavailable storage'); END;`);
  await f.lent.cancel(pending);
  assert.equal(f.tools.owner.get(pending).manifest_status, 'pending');
  assert.deepEqual(f.lent.purge(), [available], 'pending owned bytes count while pending run cannot yet be purged');
  assert.equal(fs.statSync(file).size, RETENTION.totalBytes);

  f.time(8 * 86_400_000);
  assert.deepEqual(f.lent.purge(), [pending]);
  assert.equal(f.tools.owner.get(pending).manifest_status, 'unavailable');
  assert.equal(f.lent.row(pending).manifest_sha256, null);
  assert.equal(fs.existsSync(file), false);
  await f.reopen();
  assert.equal(f.tools.owner.get(pending).manifest_status, 'unavailable');
  f.time(RETENTION.rowMs);
  f.lent.purge();
  assert.equal(f.lent.row(pending), undefined);
  assert.equal(fs.existsSync(dir), false);
});

test('queued replacement never launches and a working run without its directory releases capacity', async t => {
  const f = fixture(t);
  const queued = f.start('replace-queued'), queuedDir = f.lent.runDir(queued);
  fs.renameSync(queuedDir, path.join(f.area, 'original-queued'));
  fs.mkdirSync(queuedDir);
  const cancelled = await f.lent.cancel(queued);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(f.tools.owner.get(queued).manifest_status, 'unavailable');
  const working = f.start('remove-working');
  f.db.prepare("UPDATE lent_runs SET state='working', cancel_requested_at=created_at WHERE id=?").run(working);
  fs.rmSync(f.lent.runDir(working), { recursive: true });
  await f.lent.recover();
  assert.equal(f.lent.row(working).state, 'cancelled');
  assert.equal(f.tools.owner.get(working).manifest_status, 'unavailable');
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM lent_runs WHERE state IN ('queued','preparing','starting','working','stopping')").get().n, 0);
});

test('a transient capture failure is retried, cleans the checkout, and expires if it never clears', async t => {
  const f = fixture(t), id = f.start('transient'), dir = f.lent.runDir(id);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'checkout'), 'not evidence');
  fs.writeFileSync(path.join(dir, 'out', 'report.txt'), 'kept');
  const original = fs.openSync;
  fs.openSync = (file, ...args) => {
    if (typeof file === 'string' && file.endsWith(`/${id}`)) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    return original(file, ...args);
  };
  try { await f.lent.cancel(id); } finally { fs.openSync = original; }
  assert.equal(f.lent.row(id).state, 'cancelled');
  assert.equal(f.lent.row(id).manifest_pending, '', 'transient failure keeps a retry marker');
  assert.equal(f.tools.owner.get(id).manifest_status, 'pending');
  f.time(30_000);
  await f.lent.reconcileAll();
  assert.equal(f.tools.owner.get(id).manifest_status, 'available');
  assert.equal(fs.existsSync(path.join(dir, 'src')), false, 'checkout removed once capture succeeds');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).files[0].path, 'report.txt');

  const stuck = f.start('transient-stuck'), stuckDir = f.lent.runDir(stuck);
  fs.mkdirSync(path.join(stuckDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(stuckDir, 'src', 'checkout'), 'not evidence');
  fs.openSync = (file, ...args) => {
    if (typeof file === 'string' && file.endsWith(`/${stuck}`)) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    return original(file, ...args);
  };
  try { await f.lent.cancel(stuck); } finally { fs.openSync = original; }
  assert.equal(f.lent.row(stuck).manifest_pending, '');
  f.time(RETENTION.manifestRetryMs + 1);
  f.lent.purge({ force: true });
  assert.equal(f.tools.owner.get(stuck).manifest_status, 'unavailable');
  assert.equal(fs.existsSync(path.join(stuckDir, 'src')), false, 'expired retry still cleans a proven directory');
});

test('advance refuses a cancel-requested queued row that still has pending sources', async t => {
  const f = fixture(t), id = f.start('advance-cancelled');
  f.db.prepare('UPDATE lent_runs SET cancel_requested_at=created_at WHERE id=?').run(id);
  await f.lent.advance();
  assert.equal(f.lent.row(id).state, 'queued', 'advance must not launch a cancel-requested run');
  await f.lent.reconcileAll();
  assert.equal(f.lent.row(id).state, 'cancelled');
  assert.equal(f.lent.row(id).cause, 'cancelled_while_queued');
});

test('a preparing cancellation survives restart', async t => {
  const f = fixture(t), id = f.start('preparing-cancelled');
  f.db.prepare("UPDATE lent_runs SET state='preparing', cancel_requested_at=created_at WHERE id=?").run(id);
  await f.reopen();
  assert.equal(f.lent.row(id).state, 'cancelled');
  assert.equal(f.lent.row(id).cause, 'cancelled_before_launch');
  assert.equal(f.tools.owner.get(id).manifest_status, 'available');
});

test('a legacy row cannot bind to or remove a replacement checkout', async t => {
  const f = fixture(t), id = f.start('legacy-replacement'), dir = f.lent.runDir(id);
  f.db.prepare('UPDATE lent_runs SET manifest_dir_identity=NULL WHERE id=?').run(id);
  fs.renameSync(dir, path.join(f.area, 'held-original'));
  const sentinel = path.join(dir, 'src', 'keep');
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'replacement');
  const row = await f.lent.cancel(id);
  assert.ok(fs.existsSync(sentinel), 'terminal cleanup must never touch an unproved replacement');
  assert.equal(row.manifest_dir_identity, null);
  assert.equal(row.manifest_sha256, null);
  assert.equal(row.manifest_pending, null);
  f.lent.purge({ force: true });
  f.time(RETENTION.rowMs + 1);
  f.lent.purge({ force: true });
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'replacement');
});

function captureOpenFault(t, hit, code = 'EMFILE') {
  const open = fs.openSync;
  let n = 0;
  const restore = () => { fs.openSync = open; };
  fs.openSync = (file, ...args) => {
    if (typeof file === 'string' && hit(file)) {
      n++;
      throw Object.assign(new Error('injected capture open failure'), { code });
    }
    return open(file, ...args);
  };
  t.after(restore);
  return { restore, hits: () => n };
}

for (const leaf of ['out', 'out.log', 'report']) {
  test('transient open of ' + leaf + ' never silently drops manifest output', async t => {
    const f = fixture(t), id = f.start(), dir = f.lent.runDir(id);
    fs.writeFileSync(path.join(dir, 'out', 'report'), 'report');
    fs.writeFileSync(path.join(dir, 'out.log'), 'log');
    fs.mkdirSync(path.join(dir, 'src'));
    const fault = captureOpenFault(t, file => file.startsWith('/proc/self/fd/') && file.endsWith('/' + leaf));
    try { await f.lent.cancel(id); } finally { fault.restore(); }
    assert.equal(fault.hits(), 1);
    assert.equal(f.lent.row(id).manifest_pending, '', 'a transient output error must not publish partial evidence');
    assert.equal(fs.existsSync(path.join(dir, 'src')), false, 'capture-only failure does not keep checkout');
    await f.lent.reconcileAll();
    assert.equal(f.lent.row(id).manifest_pending, '', 'first retry has a delay');
    f.time(60_000);
    await f.lent.reconcileAll();
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.out_log_sha256, hash('log'));
    assert.equal(manifest.files[0].sha256, hash('report'));
  });
}

test('non-transient output error cannot leave a retry marker or publish', async t => {
  const f = fixture(t), id = f.start(), dir = f.lent.runDir(id);
  fs.writeFileSync(path.join(dir, 'out.log'), 'log');
  const fault = captureOpenFault(t, file => file.startsWith('/proc/self/fd/') && file.endsWith('/out.log'), 'EPERM');
  try { await f.lent.cancel(id); } finally { fault.restore(); }
  assert.equal(fault.hits(), 1);
  assert.equal(f.tools.owner.get(id).manifest_status, 'unavailable');
});

for (const replacement of [false, true]) {
  test('retry settles unavailable when run directory is ' + (replacement ? 'replaced' : 'gone'), async t => {
    const f = fixture(t), id = f.start(), dir = f.lent.runDir(id);
    const fault = captureOpenFault(t, file => file.startsWith('/proc/self/fd/') && file.endsWith('/' + id));
    try { await f.lent.cancel(id); } finally { fault.restore(); }
    const initial = f.lent.row(id).manifest_dir_identity;
    assert.equal(f.lent.row(id).manifest_pending, '');
    fs.renameSync(dir, path.join(f.area, 'held-original'));
    const sentinel = path.join(dir, 'src', 'keep');
    if (replacement) {
      fs.mkdirSync(path.dirname(sentinel), { recursive: true });
      fs.writeFileSync(sentinel, 'replacement');
    }
    f.time(60_000);
    await f.lent.reconcileAll();
    assert.equal(f.tools.owner.get(id).manifest_status, 'unavailable');
    assert.equal(f.lent.row(id).manifest_dir_identity, initial);
    if (replacement) assert.equal(fs.readFileSync(sentinel, 'utf8'), 'replacement');
  });
}

test('capture expiry reconciles a proven checkout even without purge, and isolates a bad row', async t => {
  const f = fixture(t), first = f.start('expiry-bad'), second = f.start('expiry-good');
  const ids = [first, second], dirs = ids.map(f.lent.runDir);
  for (const dir of dirs) fs.mkdirSync(path.join(dir, 'src'));
  const fault = captureOpenFault(t, file => file.startsWith('/proc/self/fd/') && ids.some(id => file.endsWith('/' + id)));
  for (const id of ids) f.db.prepare("UPDATE lent_runs SET state='preparing' WHERE id=?").run(id);
  try { await f.lent.reconcileAll(); } finally { fault.restore(); }
  assert.equal(f.lent.row(first).cause, 'not_started');
  assert.equal(f.lent.row(second).cause, 'not_started');
  assert.equal(f.lent.row(second).manifest_pending, '');
  f.db.exec("CREATE TRIGGER fixture_failed_manifest_row BEFORE UPDATE OF manifest_pending ON lent_runs WHEN OLD.id='" + first + "' AND NEW.manifest_pending IS NULL BEGIN SELECT RAISE(ABORT,'fixture manifest cut'); END;");
  f.time(RETENTION.manifestRetryMs + 1);
  await f.lent.reconcileAll();
  assert.equal(f.lent.row(first).manifest_pending, '');
  assert.equal(f.lent.row(second).manifest_pending, null);
  assert.equal(fs.existsSync(path.join(dirs[1], 'src')), false);
  assert.equal(f.lent.row(second).purged_at, null);
});

test('capture retries respect backoff and settle at the attempt cap', async t => {
  const f = fixture(t), id = f.start();
  const fault = captureOpenFault(t, file => file.startsWith('/proc/self/fd/') && file.endsWith('/' + id));
  try {
    await f.lent.cancel(id);
    const initial = fault.hits();
    for (let i = 0; i < 8; i++) await f.lent.reconcileAll();
    assert.equal(fault.hits(), initial, 'reconcile does not recapture before the next retry time');
    for (let i = 0; i < 12 && f.lent.row(id).manifest_pending === ''; i++) {
      f.time(15 * 60_000);
      await f.lent.reconcileAll();
    }
    assert.equal(f.tools.owner.get(id).manifest_status, 'unavailable');
  } finally { fault.restore(); }
});

test('an old wrapper end does not consume the capture retry window', async t => {
  const f = fixture(t), id = f.start(), dir = f.lent.runDir(id);
  f.db.prepare("UPDATE lent_runs SET state='working' WHERE id=?").run(id);
  const ended = new Date(f.now() - RETENTION.manifestRetryMs - 1000).toISOString();
  fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify({ code: 0, ended_at: ended }));
  const fault = captureOpenFault(t, file => file.startsWith('/proc/self/fd/') && file.endsWith('/out'));
  try { await f.lent.reconcileAll(); } finally { fault.restore(); }
  assert.equal(f.lent.row(id).ended_at, ended);
  assert.equal(f.lent.row(id).manifest_pending, '');
  f.time(60_000);
  await f.lent.reconcileAll();
  assert.equal(f.tools.owner.get(id).manifest_status, 'available');
});

test('uncaptured bytes count toward retention but are not purged until settled', async t => {
  const f = fixture(t), available = f.start('available');
  await f.lent.cancel(available);
  const id = f.start('held-capture'), dir = f.lent.runDir(id), sparse = path.join(dir, 'out', 'sparse');
  fs.closeSync(fs.openSync(sparse, 'w'));
  fs.truncateSync(sparse, RETENTION.totalBytes);
  const fault = captureOpenFault(t, file => file.startsWith('/proc/self/fd/') && file.endsWith('/out'));
  try { await f.lent.cancel(id); } finally { fault.restore(); }
  assert.equal(f.lent.row(id).manifest_pending, '');
  assert.deepEqual(f.lent.purge(), [available]);
  assert.ok(fs.existsSync(sparse));
});

for (const column of ['claim_output_bytes', 'claim_live_seen_ms']) {
  test('terminal result survives a refused ' + column + ' update', async t => {
    const calls = [];
    const f = fixture(t, { recordLentRunClaimWork: (...args) => { calls.push(args); return true; } });
    const id = f.start(), dir = f.lent.runDir(id);
    f.db.prepare("UPDATE lent_runs SET state='working',claim_id=?,claim_epoch=1,claim_wall_until_ms=? WHERE id=?")
      .run('fixture-claim', f.now() + 5000, id);
    fs.writeFileSync(path.join(dir, 'out.log'), 'fixture bytes');
    fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify({ code: 0 }));
    f.db.exec('CREATE TRIGGER fixture_no_activity BEFORE UPDATE OF ' + column +
      " ON lent_runs BEGIN SELECT RAISE(ABORT,'fixture refusal'); END;");
    await f.lent.reconcileAll();
    assert.equal(f.lent.row(id).state, 'succeeded');
    assert.equal(f.tools.owner.get(id).manifest_status, 'available');
    assert.ok(f.logs.some(row => row.kind === 'lent_claim_activity_refused'));
    assert.equal(calls.length, column === 'claim_output_bytes' ? 0 : 1);
    assert.equal(f.lent.row(id).claim_live_seen_ms, null);
  });
}

test('all lent output views require a recorded matching directory identity', async t => {
  const f=fixture(t), id=f.start(), dir=f.lent.runDir(id);
  const worker='fixture-worker', content='harmless fixture line\n';
  fs.writeFileSync(path.join(dir,'out.log'),content);
  fs.writeFileSync(path.join(dir,'out','report.txt'),content);
  await f.lent.cancel(id);
  const tail=args=>f.tools.owner.tail(id,args);
  const files=args=>f.tools.owner.files(id,args);
  const workerTail=args=>f.tools.handlers.lent_follow.run({worker,args:{run_id:id,...args}});
  const workerFiles=args=>f.tools.handlers.lent_files.run({worker,args:{run_id:id,...args}});
  assert.equal((await tail({})).chunk,content);
  assert.equal((await workerTail({tail_lines:1})).chunk,content);
  assert.equal(files({path:'report.txt'}).chunk,content);
  assert.equal((await workerFiles({path:'report.txt',grep:'fixture'})).matches.length,1);
  assert.equal(files({}).files.length,1);
  assert.equal(f.tools.owner.get(id).output_bytes,Buffer.byteLength(content));
  assert.equal(f.tools.owner.get(id).manifest_status,'available');
  const refused=error=>error.code==='output_unavailable'&&!error.message.includes(dir);
  for (const invalid of [null,'0:0']) {
    // Inert negative control: an unbound receipt, no directory replacement or alternate data.
    f.db.prepare('UPDATE lent_runs SET manifest_dir_identity=? WHERE id=?').run(invalid,id);
    const owner=f.tools.owner.get(id);
    assert.equal(owner.output_bytes,0);
    assert.equal(owner.last_output_age_ms,null);
    assert.equal(owner.manifest,null);
    assert.equal((await f.tools.handlers.lent_follow.run({worker,args:{}})).runs[0].output_bytes,0);
    await assert.rejects(tail({}),refused);
    await assert.rejects(workerTail({tail_lines:1}),refused);
    assert.throws(()=>files({}),refused);
    assert.throws(()=>files({path:'report.txt'}),refused);
    await assert.rejects(workerFiles({}),refused);
    await assert.rejects(workerFiles({path:'report.txt',grep:'fixture'}),refused);
  }
});

test('restart leaves legacy frozen pending bytes unavailable without rebinding', async t => {
  const f=fixture(t), id=f.start(), dir=f.lent.runDir(id);
  await f.lent.cancel(id);
  const manifest=path.join(dir,'manifest.json'), original=fs.readFileSync(manifest,'utf8');
  f.db.prepare('UPDATE lent_runs SET manifest_dir_identity=NULL, manifest_pending=?, manifest_sha256=NULL WHERE id=?')
    .run(original,id);
  await f.reopen();
  const row=f.lent.row(id);
  assert.equal(row.manifest_dir_identity,null);
  assert.equal(row.manifest_sha256,null);
  assert.equal(row.manifest_pending,null);
  assert.equal(f.tools.owner.get(id).manifest_status,'unavailable');
  assert.equal(fs.readFileSync(manifest,'utf8'),original);
});

test('retention isolates an expiry-row refusal without removing unbound fixture files', async t => {
  const f=fixture(t), blocked=f.start('expiry-blocked');
  await f.lent.cancel(blocked);
  const healthy=f.start('expiry-healthy');
  await f.lent.cancel(healthy);
  const pending=f.db.prepare('UPDATE lent_runs SET manifest_dir_identity=NULL, manifest_pending=?, manifest_sha256=NULL WHERE id=?');
  const paths=[blocked,healthy].map(id=>path.join(f.lent.runDir(id),'manifest.json'));
  const contents=paths.map(file=>fs.readFileSync(file,'utf8'));
  pending.run(contents[0],blocked);
  pending.run(contents[1],healthy);
  f.db.exec(`CREATE TRIGGER fixture_expiry_refusal BEFORE UPDATE OF manifest_pending ON lent_runs
    WHEN OLD.id='${blocked}' AND NEW.manifest_pending IS NULL BEGIN SELECT RAISE(ABORT, 'fixture expiry refused'); END;`);
  assert.deepEqual(f.lent.purge(),[]);
  assert.equal(f.lent.row(blocked).manifest_pending,contents[0]);
  assert.equal(f.lent.row(healthy).manifest_pending,null);
  assert.deepEqual(paths.map(file=>fs.readFileSync(file,'utf8')),contents);
  assert.ok(f.logs.some(log=>log.kind==='lent_manifest_expiry_failed' && log.run_id===blocked));
});

test('durable directory generation, not matching device and inode alone, binds observations', async t => {
  const f=fixture(t), id=f.start(), dir=f.lent.runDir(id);
  const log=path.join(dir,'out.log');
  fs.writeFileSync(log,'harmless fixture\n');
  await f.lent.cancel(id);
  const original=f.lent.row(id);
  assert.match(original.manifest_dir_generation,/^[a-f0-9]{64}$/);
  assert.equal((await f.tools.owner.tail(id,{})).chunk,'harmless fixture\n');
  await f.reopen();
  assert.equal(f.lent.row(id).manifest_dir_generation,original.manifest_dir_generation);
  assert.equal(f.tools.owner.get(id).manifest_status,'available');
  const update=f.db.prepare('UPDATE lent_runs SET manifest_dir_generation=? WHERE id=?');
  for (const value of [null,original.manifest_dir_generation==='0'.repeat(64)?'1'.repeat(64):'0'.repeat(64)]) {
    update.run(value,id); // same actual descriptor; fixture oracle varies only the recorded generation
    assert.equal(f.lent.row(id).manifest_dir_identity,original.manifest_dir_identity);
    assert.equal(f.tools.owner.get(id).manifest,null);
    assert.equal(f.tools.owner.get(id).output_bytes,0);
    await assert.rejects(f.tools.handlers.lent_follow.run({worker:'fixture-worker',args:{run_id:id}}),{code:'output_unavailable'});
    assert.throws(()=>f.tools.owner.files(id,{}),{code:'output_unavailable'});
    assert.deepEqual(f.lent.purge({force:true}),[]);
    assert.equal(fs.readFileSync(log,'utf8'),'harmless fixture\n');
  }
  update.run(original.manifest_dir_generation,id);
  const marker=path.join(dir,'.run-generation');
  fs.renameSync(marker,marker+'.fixture');
  try { assert.equal(f.tools.owner.get(id).manifest,null); }
  finally { fs.renameSync(marker+'.fixture',marker); }
  fs.chmodSync(marker,0o600);
  fs.writeFileSync(marker,'z'.repeat(64));
  fs.chmodSync(marker,0o400);
  assert.equal(f.tools.owner.get(id).manifest,null);
  fs.chmodSync(marker,0o600);
  fs.writeFileSync(marker,original.manifest_dir_generation);
  fs.chmodSync(marker,0o400);
  assert.equal(f.tools.owner.get(id).manifest_status,'available');
});

for (const branch of ['succeeded','failed','cancelled','timed_out','lost']) {
  test('terminal evidence clock belongs to bridge for '+branch, async t => {
    const f=fixture(t), id=f.start(), dir=f.lent.runDir(id);
    const stale=new Date(f.now()-RETENTION.manifestRetryMs-1234).toISOString();
    // Pin publication after terminal SQL, so restart must use the stored bridge clock rather than a wrapper time.
    f.db.exec(`CREATE TRIGGER fixture_evidence_before_publish BEFORE UPDATE OF manifest_sha256 ON lent_runs
      WHEN NEW.manifest_sha256 IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture cut'); END;`);
    if (branch==='cancelled') await f.lent.cancel(id);
    else {
      f.db.prepare("UPDATE lent_runs SET state='working', manager_result=? WHERE id=?").run(branch==='timed_out'?'timeout':null,id);
      if (branch==='succeeded'||branch==='failed')
        fs.writeFileSync(path.join(dir,'exit.json'),JSON.stringify({code:branch==='succeeded'?0:1,ended_at:stale}));
      await f.lent.reconcile(id);
    }
    const ended=f.lent.row(id);
    assert.equal(ended.state,branch);
    assert.equal(ended.manifest_evidence_ms,f.now());
    if (branch==='succeeded'||branch==='failed') assert.equal(ended.ended_at,stale);
    assert.ok(ended.manifest_pending);
    assert.equal(ended.manifest_sha256,null);
    f.db.exec('DROP TRIGGER fixture_evidence_before_publish');
    f.time(1);
    await f.reopen();
    const restarted=f.lent.row(id);
    assert.equal(restarted.manifest_evidence_ms,ended.manifest_evidence_ms);
    assert.ok(restarted.manifest_sha256);
    assert.equal(f.tools.owner.get(id).manifest_status,'available');
  });
}

test('purge continues after an individual row refuses the purged receipt', async t => {
  const f = fixture(t), blocked = f.start('mark-blocked');
  await f.lent.cancel(blocked);
  f.time(1);
  const healthy = f.start('mark-healthy');
  await f.lent.cancel(healthy);
  f.db.exec(`CREATE TRIGGER fixture_mark_refusal BEFORE UPDATE OF purged_at ON lent_runs
    WHEN OLD.id='${blocked}' BEGIN SELECT RAISE(ABORT, 'fixture mark refused'); END;`);
  assert.deepEqual(f.lent.purge({ force: true }), [healthy]);
  assert.equal(f.lent.row(blocked).purged_at, null);
  assert.ok(f.lent.row(healthy).purged_at);
  assert.ok(f.logs.some(log => log.kind === 'lent_purge_mark_failed' && log.run_id === blocked));
  f.db.exec('DROP TRIGGER fixture_mark_refusal');
  assert.deepEqual(f.lent.purge({ force: true }), [blocked], 'an unrecorded purge remains retryable');
});

test('purge continues after an individual expired row refuses deletion', async t => {
  const f = fixture(t), blocked = f.start('delete-blocked');
  await f.lent.cancel(blocked);
  f.time(1);
  const healthy = f.start('delete-healthy');
  await f.lent.cancel(healthy);
  f.db.exec(`CREATE TRIGGER fixture_delete_refusal BEFORE DELETE ON lent_runs
    WHEN OLD.id='${blocked}' BEGIN SELECT RAISE(ABORT, 'fixture delete refused'); END;`);
  f.time(RETENTION.rowMs + 1);
  f.lent.purge();
  assert.ok(f.lent.row(blocked));
  assert.equal(f.lent.row(healthy), undefined);
  assert.ok(f.logs.some(log => log.kind === 'lent_purge_delete_failed' && log.run_id === blocked));
  f.db.exec('DROP TRIGGER fixture_delete_refusal');
  f.lent.purge();
  assert.equal(f.lent.row(blocked), undefined);
});

test('size pressure ranks by bridge evidence, not wrapper time or a legacy clock', async t => {
  const f = fixture(t);
  const start = async key => {
    const id = f.start(key);
    fs.writeFileSync(path.join(f.lent.runDir(id), 'out.log'), 'x'.repeat(4096));
    await f.lent.cancel(id);
    f.time(1);
    return id;
  };
  const older = await start('evidence-older');
  const newer = await start('evidence-newer');
  const legacy = await start('evidence-legacy');
  const pending = await start('evidence-pending');
  const backdate = f.db.prepare('UPDATE lent_runs SET ended_at=? WHERE id=?');
  backdate.run(new Date(f.now() - 60_000).toISOString(), newer);
  backdate.run(new Date(f.now() - 120_000).toISOString(), legacy);
  f.db.prepare('UPDATE lent_runs SET manifest_evidence_ms=NULL WHERE id=?').run(legacy);
  f.db.prepare("UPDATE lent_runs SET manifest_pending='fixture pending', manifest_sha256=NULL WHERE id=?").run(pending);
  const measure = dir => fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
    const p = path.join(dir, entry.name);
    return sum + (entry.isDirectory() ? measure(p) : fs.statSync(p).size);
  }, 0);
  const before = [older, newer, legacy, pending].reduce((sum, id) => sum + measure(f.lent.runDir(id)), 0);
  const sparse = path.join(f.lent.runDir(pending), 'out', 'sparse');
  fs.closeSync(fs.openSync(sparse, 'w'));
  fs.truncateSync(sparse, RETENTION.totalBytes - before + 1);
  assert.deepEqual(f.lent.purge(), [older]);
  assert.ok(f.lent.row(older).purged_at);
  assert.equal(f.lent.row(newer).purged_at, null);
  assert.equal(f.lent.row(legacy).purged_at, null);
});

test('uncertain aged cleanup retains an exact directory locator through EBUSY and reopen',async t=>{
  const f=fixture(t),id=f.start('retry-child'),dir=f.lent.runDir(id);
  await f.lent.cancel(id);
  f.time(RETENTION.rowMs+1);
  const rm=fs.rmSync;
  let hit=0;
  fs.rmSync=(file,opts)=>{
    if(typeof file==='string'&&file.startsWith('/proc/self/fd/')&&file.endsWith('/out')){
      hit++; throw Object.assign(Error('fixture child busy'),{code:'EBUSY'});
    }
    return rm(file,opts);
  };
  try { f.lent.purge(); } finally { fs.rmSync=rm; }
  assert.ok(hit>0);
  assert.equal(f.lent.row(id)?.dir,dir);
  assert.ok(fs.existsSync(path.join(dir,'.run-generation')));
  await f.reopen();
  assert.equal(f.lent.row(id)?.dir,dir);
  f.lent.purge();
  assert.equal(f.lent.row(id),undefined);
  assert.equal(fs.existsSync(dir),false);
});

test('a failed final rmdir retains the existing marker and row for exact retry',async t=>{
  const f=fixture(t),id=f.start('retry-rmdir'),dir=f.lent.runDir(id),marker=path.join(dir,'.run-generation');
  await f.lent.cancel(id);
  const evidence=fs.statSync(marker,{bigint:true});
  f.time(RETENTION.rowMs+1);
  const rmdir=fs.rmdirSync;
  let hit=0;
  fs.rmdirSync=(file,opts)=>{
    if(typeof file==='string'&&file.startsWith('/proc/self/fd/')&&file.endsWith('/'+id)){
      hit++;throw Object.assign(Error('fixture final busy'),{code:'EBUSY'});
    }
    return rmdir(file,opts);
  };
  try { f.lent.purge(); } finally { fs.rmdirSync=rmdir; }
  assert.equal(hit,1);
  assert.equal(f.lent.row(id)?.dir,dir);
  assert.equal(fs.statSync(marker,{bigint:true}).ino,evidence.ino,'the original generation evidence survives');
  await f.reopen();
  f.lent.purge();
  assert.equal(f.lent.row(id),undefined);
  assert.equal(fs.existsSync(dir),false);
});

test('proven absence and replacement are distinct from incomplete cleanup',async t=>{
  const f=fixture(t),absent=f.start('expired-absent');
  await f.lent.cancel(absent);
  f.time(1);
  const replaced=f.start('expired-replaced');
  await f.lent.cancel(replaced);
  const gone=f.lent.runDir(absent),other=f.lent.runDir(replaced);
  fs.renameSync(gone,path.join(f.area,'absent-original'));
  fs.renameSync(other,path.join(f.area,'replaced-original'));
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other,'untouched'),'disposable fixture');
  f.time(RETENTION.rowMs+1);
  f.lent.purge();
  assert.equal(f.lent.row(absent),undefined);
  assert.equal(f.lent.row(replaced),undefined);
  assert.equal(fs.existsSync(gone),false);
  assert.equal(fs.readFileSync(path.join(other,'untouched'),'utf8'),'disposable fixture');
});

test('an interrupted marker transition remains held across reopen without rebinding',async t=>{
  const f=fixture(t),id=f.start('marker-cut'),dir=f.lent.runDir(id);
  await f.lent.cancel(id);
  const marker=path.join(dir,'.run-generation'), exact=fs.statSync(marker,{bigint:true});
  f.time(RETENTION.rowMs+1);
  const rename=fs.renameSync;
  let hit=0;
  fs.renameSync=(from,to)=>{
    rename(from,to);
    if(typeof from==='string'&&from.endsWith('/.run-generation')) {
      hit++;throw Error('fixture cut after marker move');
    }
  };
  try { f.lent.purge(); } finally { fs.renameSync=rename; }
  assert.equal(hit,1);
  assert.equal(fs.existsSync(marker),false);
  const preserved=path.join(path.dirname(dir),'.lent-cleanup-'+id,'.run-generation');
  assert.equal(fs.statSync(preserved,{bigint:true}).ino,exact.ino);
  await f.reopen();
  fs.writeFileSync(path.join(dir,'untouched'),'must remain held');
  f.lent.purge();
  assert.equal(f.lent.row(id)?.dir,dir);
  assert.equal(fs.readFileSync(path.join(dir,'untouched'),'utf8'),'must remain held');
  assert.equal(fs.statSync(preserved,{bigint:true}).ino,exact.ino);
});


test('pre-move hold-open EBUSY recovers after reopen with the exact original marker and private empty hold',async t=>{
  const f=fixture(t),id=f.start('hold-open-error'),dir=f.lent.runDir(id);
  const hold=path.join(path.dirname(dir),'.lent-cleanup-'+id),marker=path.join(dir,'.run-generation');
  await f.lent.cancel(id);
  const expected=fs.statSync(marker,{bigint:true}).ino;
  f.time(RETENTION.rowMs+1);
  const open=fs.openSync;
  let hit=0;
  fs.openSync=(file,...args)=>{
    if(typeof file==='string'&&file.startsWith('/proc/self/fd/')&&file.endsWith('/.lent-cleanup-'+id)){
      hit++;throw Object.assign(Error('fixture hold open busy'),{code:'EBUSY'});
    }
    return open(file,...args);
  };
  try { f.lent.purge(); } finally { fs.openSync=open; }
  assert.equal(hit,1);
  assert.equal(fs.statSync(marker,{bigint:true}).ino,expected);
  assert.equal(f.lent.row(id)?.dir,dir);
  assert.deepEqual(fs.readdirSync(hold),[]);
  await f.reopen();
  f.lent.purge();
  assert.equal(f.lent.row(id),undefined);
  assert.equal(fs.existsSync(dir),false);
  assert.equal(fs.existsSync(hold),false);
});

for(const issue of ['nonempty hold','nonprivate hold','nonprivate parent','symlink hold','missing marker','wrong marker']){
  test('empty expiry hold recovery fails closed for '+issue,async t=>{
    const f=fixture(t),id=f.start('unverified-hold'),dir=f.lent.runDir(id);
    const root=path.dirname(dir),hold=path.join(root,'.lent-cleanup-'+id),marker=path.join(dir,'.run-generation');
    await f.lent.cancel(id);
    // Keep the short retention pass separate so this probes age cleanup only.
    f.lent.purge({force:true});
    fs.writeFileSync(path.join(dir,'untouched'),'fixture');
    const elsewhere=path.join(f.area,'untouched-sidecar-target');
    if(issue==='symlink hold'){
      fs.mkdirSync(elsewhere,{mode:0o700});
      fs.symlinkSync(elsewhere,hold,'dir');
    } else {
      fs.mkdirSync(hold,{mode:issue==='nonprivate hold'?0o755:0o700});
      if(issue==='nonempty hold')fs.writeFileSync(path.join(hold,'fixture-sentinel'),'untouched');
    }
    if(issue==='nonprivate parent')fs.chmodSync(root,0o755);
    if(issue==='missing marker')fs.unlinkSync(marker);
    if(issue==='wrong marker'){
      fs.unlinkSync(marker);
      fs.writeFileSync(marker,'f'.repeat(64),{mode:0o400});
    }
    f.time(RETENTION.rowMs+1);
    await f.reopen();
    f.lent.purge();
    assert.equal(f.lent.row(id)?.dir,dir);
    assert.equal(fs.readFileSync(path.join(dir,'untouched'),'utf8'),'fixture');
    assert.equal(fs.lstatSync(hold).isSymbolicLink(),issue==='symlink hold');
    if(issue==='symlink hold')assert.deepEqual(fs.readdirSync(elsewhere),[]);
    if(issue==='nonempty hold')assert.equal(fs.readFileSync(path.join(hold,'fixture-sentinel'),'utf8'),'untouched');
  });
}

for (const point of ['before marker move','after marker move','after run rmdir','after marker unlink','after hold rmdir','marker escrow fsync','removal parent fsync','sidecar parent fsync','before prepared commit','after prepared commit','before removed commit','after removed commit','before row delete','after row delete']) {
  test('exact journal recovers at '+point,async t=>{
    const f=fixture(t),id=f.start(),dir=f.lent.runDir(id),hold=path.join(path.dirname(dir),'.lent-cleanup-'+id);
    const marker=path.join(dir,'.run-generation'), other=path.join(path.dirname(dir),'unrelated');
    await f.lent.cancel(id); f.lent.purge({force:true}); f.time(RETENTION.rowMs+1);
    fs.mkdirSync(other);fs.writeFileSync(path.join(other,'sentinel'),'untouched');
    const ino=fs.statSync(marker,{bigint:true}).ino;
    const originals=[], inject=(obj,name,fn)=>{
      const old=obj[name]; originals.push(()=>{obj[name]=old;});
      obj[name]=function(...args){return fn(old.bind(this),...args);};
    };
    let hits=0;
    const trip=(when,op,...args)=>{
      if(point===when){hits++;throw new Error('fixture cut');}
      return op(...args);
    };
    if(point.includes('marker move')) inject(fs,'renameSync',(op,a,b)=>{
      if(!a.endsWith('/'+'.run-generation'))return op(a,b);
      if(point.startsWith('before'))return trip(point,op,a,b);
      op(a,b);return trip(point,()=>{});
    });
    if(point.endsWith('rmdir')) inject(fs,'rmdirSync',(op,a,...args)=>{
      op(a,...args);
      if((point==='after run rmdir'&&a.endsWith('/'+id))||(point==='after hold rmdir'&&a.endsWith('/.lent-cleanup-'+id))) trip(point,()=>{});
    });
    if(point.endsWith('fsync')) inject(fs,'fsyncSync',(op,fd)=>{
      const name=fs.readlinkSync('/proc/self/fd/'+fd);
      const saved=fs.existsSync(path.join(hold,'.run-generation'));
      if((point==='marker escrow fsync'&&name===hold&&saved&&fs.existsSync(dir))||
        (point==='removal parent fsync'&&name===path.dirname(dir)&&saved&&!fs.existsSync(dir))||
        (point==='sidecar parent fsync'&&name===path.dirname(dir)&&!fs.existsSync(hold)&&!fs.existsSync(dir)))return trip(point,op,fd);
      return op(fd);
    });
    if(point==='after marker unlink')inject(fs,'unlinkSync',(op,a)=>{
      op(a); if(a.endsWith('/.run-generation'))trip(point,()=>{});
    });
    if(point.endsWith('commit')||point.endsWith('row delete')) inject(f.db,'prepare',(op,sql)=>{
      const stmt=op(sql);
      const phase=/SET expiry_cleanup=/.test(sql)? 'phase' : /^DELETE FROM lent_runs/.test(sql)?'delete':null;
      if(!phase)return stmt;
      return {run:(...args)=>{
        const label=phase==='phase'?JSON.parse(args[0]).phase+' commit':'row delete';
        if(point==='before '+label)return trip(point,stmt.run.bind(stmt),...args);
        const result=stmt.run(...args);
        if(point==='after '+label)trip(point,()=>{});
        return result;
      }};
    });
    try {f.lent.purge();}finally{for(const restore of originals.reverse())restore();}
    assert.equal(hits,1);
    const copies=[marker,path.join(hold,'.run-generation')].filter(p=>fs.existsSync(p));
    for(const p of copies)assert.equal(fs.statSync(p,{bigint:true}).ino,ino);
    assert.ok(copies.length<=1);
    await f.reopen();
    f.lent.purge();f.lent.purge();
    assert.equal(f.lent.row(id),undefined);
    assert.equal(fs.existsSync(dir),false);
    assert.equal(fs.existsSync(hold),false);
    assert.equal(fs.readFileSync(path.join(other,'sentinel'),'utf8'),'untouched');
  });
}


test('prepared custody mismatch holds; removed phase does not touch a reused pathname',async t=>{
  const f=fixture(t), prepared=f.start('prepared');
  await f.lent.cancel(prepared);
  const removed=f.start('removed');
  await f.lent.cancel(removed);
  f.lent.purge({force:true}); f.time(RETENTION.rowMs+1);
  const a=f.lent.runDir(prepared),b=f.lent.runDir(removed);
  const hold=id=>path.join(path.dirname(a),'.lent-cleanup-'+id);
  const rename=fs.renameSync,unlink=fs.unlinkSync;
  fs.renameSync=(from,to)=>{
    rename(from,to);
    if(to.endsWith('/.run-generation')&&fs.realpathSync(path.dirname(to))===hold(prepared))throw new Error('fixture prepared cut');
  };
  fs.unlinkSync=(file)=>{
    if(file.endsWith('/.run-generation')&&fs.realpathSync(path.dirname(file))===hold(removed))throw new Error('fixture removed cut');
    return unlink(file);
  };
  try {f.lent.purge();}finally{fs.renameSync=rename;fs.unlinkSync=unlink;}
  assert.equal(JSON.parse(f.lent.row(prepared).expiry_cleanup).phase,'prepared');
  assert.equal(JSON.parse(f.lent.row(removed).expiry_cleanup).phase,'removed');
  const escrow=path.join(hold(prepared),'.run-generation');
  fs.renameSync(escrow,path.join(f.area,'preserved-marker'));
  fs.copyFileSync(path.join(f.area,'preserved-marker'),escrow);fs.chmodSync(escrow,0o400);
  fs.writeFileSync(path.join(a,'original-sentinel'),'untouched');
  fs.mkdirSync(b);fs.writeFileSync(path.join(b,'new-sentinel'),'untouched');
  await f.reopen(); f.lent.purge();
  assert.equal(JSON.parse(f.lent.row(prepared).expiry_cleanup).phase,'prepared');
  assert.ok(fs.existsSync(escrow));
  assert.equal(fs.readFileSync(path.join(a,'original-sentinel'),'utf8'),'untouched');
  assert.equal(fs.readFileSync(path.join(b,'new-sentinel'),'utf8'),'untouched');
  assert.equal(f.lent.row(removed),undefined);
  assert.equal(fs.existsSync(hold(removed)),false);
});

for (const probe of ['short log read','apparently absent log','vanished listed output','incomplete out enumeration']) {
  test('an incomplete capture is retried after reopen: '+probe, async t => {
    const f=fixture(t),id=f.start(),dir=f.lent.runDir(id);
    fs.writeFileSync(path.join(dir,'out.log'),'complete log');
    fs.writeFileSync(path.join(dir,'out','report.txt'),'complete report');
    const marker=fs.statSync(path.join(dir,'.run-generation'),{bigint:true}).ino;
    const method=probe==='short log read'?'readSync':probe==='incomplete out enumeration'?'readdirSync':'openSync';
    const original=fs[method]; let hits=0;
    fs[method]=(arg,...args)=>{
      const file=typeof arg==='number'?fs.readlinkSync('/proc/self/fd/'+arg):arg;
      const selected=probe==='short log read'||probe==='apparently absent log'?file.endsWith('/out.log'):
        probe==='vanished listed output'?file.startsWith('/proc/self/fd/')&&file.endsWith('/report.txt'):
        typeof file==='string'&&file.startsWith('/proc/self/fd/')&&fs.readlinkSync(file).endsWith('/out');
      if(selected) {
        hits++;
        if(probe==='short log read')return 0;
        throw Object.assign(new Error('fixture incomplete filesystem probe'),{code:'ENOENT'});
      }
      return original(arg,...args);
    };
    try { await f.lent.cancel(id); } finally { fs[method]=original; }
    assert.equal(hits,1);
    const terminal=f.lent.row(id);
    assert.equal(terminal.state,'cancelled');
    assert.equal(terminal.manifest_pending,'');
    assert.equal(terminal.manifest_sha256,null);
    assert.equal(fs.existsSync(path.join(dir,'manifest.json')),false);
    f.time(30_000);
    await f.reopen();
    assert.equal(f.lent.row(id).ended_at,terminal.ended_at);
    assert.equal(fs.statSync(path.join(dir,'.run-generation'),{bigint:true}).ino,marker);
    const manifest=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'));
    assert.equal(manifest.out_log_sha256,hash('complete log'));
    assert.deepEqual(manifest.files,[{path:'report.txt',bytes:15,sha256:hash('complete report')}]);
  });
}
