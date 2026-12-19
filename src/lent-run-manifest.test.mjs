import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createLentRuns, RETENTION } from './lent-run.mjs';
import { createLentTools } from './lent-tools.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
function fixture(t) {
  const area = fs.mkdtempSync(path.join(import.meta.dirname, '../.lent-manifest-test-'));
  const dbfile = path.join(area, 'fixture.db'), root = path.join(area, 'runs');
  let db, lent, tools, time = 1_800_000_000_000;
  const supervisorCalls = [];
  const systemd = new Proxy({}, { get: (_target, method) => () => {
    supervisorCalls.push(method); throw new Error('no supervisor work in this fixture');
  } });
  const environments = { environment: () => ({ version: 'fixture-version', secretValues: [], limits: { wall_ms: 1000 } }) };
  const source = { record: value => value };
  const open = () => {
    db = new DatabaseSync(dbfile);
    const store = { db };
    lent = createLentRuns({ store, root, environments, source, systemd, now: () => time });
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
    get db() { return db; }, get lent() { return lent; }, get tools() { return tools; }, area,
    time: ms => { time += ms; },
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
