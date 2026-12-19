import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLentRuns, RETENTION } from './lent-run.mjs';
import { createLentEnvironments } from './lent-env.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lent-time-test-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); fs.rmSync(root, {recursive:true, force:true}); });
  const cutoff = Date.parse('2025-01-01T00:00:00.100Z');
  const manager = { shown:{ LoadState:'loaded', ActiveState:'active', Result:'success' } };
  const systemd = { unitName:id => `fake-${id}`, launch:async () => {}, show:async () => manager.shown };
  const runs = path.join(root, 'runs');
  const make = () => createLentRuns({
    store:{ db }, root:runs, environments:createLentEnvironments({file:path.join(root,'envs.json')}),
    systemd, now:() => cutoff + RETENTION.rowMs,
    source:{ record:x => x, materialize:async (_source,dest) => fs.mkdirSync(dest,{recursive:true}) },
  });
  const lent = make();
  function seed(id, ended, { evidence=null, pending=null, digest=null } = {}) {
    db.prepare(`INSERT INTO lent_runs(id, worker, request_id, tool, schema_hash, idempotency_key, inputs_digest,
      args_digest, argv, env_name, dir, state, resources, wall_ms, sources, plan, created_at, ended_at,
      manifest_evidence_ms, manifest_pending, manifest_sha256)
      VALUES(?,'dot','req_test','tool','schema',?,'inputs','args','[]','default',?,'succeeded','{}',1,'[]','{}',?,?,?,?,?)`)
      .run(id,id,path.join(runs,id),'2025-01-01T00:00:00.000Z',ended,evidence,pending,digest);
  }
  return { db, lent, make, cutoff, seed, manager };
}

test('normalizes newly accepted exit time without changing the wrapper record', async t => {
  const { lent, manager } = fixture(t);
  const { run_id:id } = lent.start({worker:'dot',requestId:'req_00000001',tool:'live',schemaHash:'schema',key:'time',argsDigest:'args',envName:'default',argv:[process.execPath]});
  await lent.advance();
  for (let i=0;i<10 && lent.row(id).state==='starting';i++) await new Promise(resolve => setImmediate(resolve));
  const current = lent.row(id);
  assert.equal(current.state, 'working');
  const exitPath = path.join(current.dir, 'exit.json');
  const original = '{"code":0,"signal":null,"ended_at":"2025-01-30T00:00:00.1Z"}';
  fs.writeFileSync(exitPath, original);
  manager.shown = { LoadState:'not-found', ActiveState:'inactive' };
  await lent.reconcile(id);
  assert.equal(lent.row(id).state, 'succeeded');
  assert.equal(lent.row(id).ended_at, '2025-01-30T00:00:00.100Z');
  assert.equal(fs.readFileSync(exitPath,'utf8'), original);
});

test('fractional retention cutoff is strict before, at, and after', t => {
  const { lent, seed } = fixture(t);
  seed('before', '2025-01-01T00:00:00.099Z');
  seed('equal', '2025-01-01T00:00:00.1Z');
  seed('after', '2025-01-01T00:00:00.101Z');
  lent.purge();
  assert.equal(lent.row('before'), undefined);
  assert.ok(lent.row('equal'));
  assert.ok(lent.row('after'));
});

test('normalization rolls back as one statement and does not rewrite canonical rows on reopen', t => {
  const { db, lent, make, seed } = fixture(t);
  seed('eligible', '2025-01-01T00:00:00Z');
  seed('blocked', '2025-01-01T00:00:01Z');
  db.exec(`CREATE TRIGGER block_lent_time BEFORE UPDATE OF ended_at ON lent_runs
    WHEN OLD.id='blocked' BEGIN SELECT RAISE(ABORT,'fixture blocks normalization'); END;`);
  assert.throws(make, /fixture blocks normalization/);
  assert.equal(lent.row('eligible').ended_at, '2025-01-01T00:00:00Z');
  assert.equal(lent.row('blocked').ended_at, '2025-01-01T00:00:01Z');
  db.exec('DROP TRIGGER block_lent_time');
  make();
  db.exec(`CREATE TRIGGER block_lent_time BEFORE UPDATE OF ended_at ON lent_runs
    BEGIN SELECT RAISE(ABORT,'fixture blocks normalization'); END;`);
  assert.doesNotThrow(make);
});

test('legacy row expiry compares full milliseconds, retains invalid fallback, and honors bridge evidence', t => {
  const { lent, make, seed, cutoff } = fixture(t);
  seed('before', '2025-01-01T00:00:00.099Z');
  seed('equal', '2025-01-01T00:00:00.1Z');
  seed('after', '2025-01-01T00:00:00.101Z');
  seed('whole', '2025-01-01T00:00:00Z');
  seed('invalid', '2024-02-30T00:00:00Z');
  seed('unknown', 'not-a-time');
  seed('bridge_new', '2025-01-01T00:00:00Z', {evidence:cutoff});
  seed('bridge_old', '2025-01-01T00:00:00.101Z', {evidence:cutoff-1});
  const pending = '{"ended_at":"2025-01-01T00:00:00.1Z"}';
  seed('frozen', '2025-01-01T00:00:00.1Z', {pending});
  seed('published', '2025-01-01T00:00:00.1Z', {digest:'history-digest'});
  const dir = lent.runDir('published');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'manifest.json'),pending);
  make();
  assert.equal(lent.row('equal').ended_at, '2025-01-01T00:00:00.100Z');
  assert.equal(lent.row('whole').ended_at, '2025-01-01T00:00:00.000Z');
  assert.equal(lent.row('frozen').manifest_pending,pending);
  assert.equal(lent.row('published').manifest_sha256,'history-digest');
  assert.equal(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'),pending);
  assert.equal(lent.row('invalid').ended_at, '2024-02-30T00:00:00Z');
  make();
  assert.equal(lent.row('equal').ended_at, '2025-01-01T00:00:00.100Z');
  lent.purge();
  for (const id of ['before','whole','bridge_old']) assert.equal(lent.row(id), undefined, id);
  for (const id of ['equal','after','invalid','unknown','bridge_new','frozen','published']) assert.ok(lent.row(id), id);
});
