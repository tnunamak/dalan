#!/usr/bin/env node
// Review cohort freeze (v3 H-07): the review jobs of a window, each with its joined outcome from the patch join, frozen as
// a JSON manifest with a digest, and --verify refuses a manifest the database or an editor has changed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';

const script = new URL('./review-cohort-freeze.mjs', import.meta.url).pathname;
const T = n => new Date(Date.parse('2026-12-15T17:00:00Z') + n * 60000).toISOString();
const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'cohort-'));
const dbFile = join(dir, 'b.db');
const s = new Store(dbFile, { now: () => Date.parse('2026-12-15T18:00:00Z'), capacity: 8 });
const job = (id, { review = 0, kind = null, payloadKind, at = 0 } = {}) => {
  s.db.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,review,task_kind,target_worker,execution)
    VALUES(?,?,'h','t','e','finished',?,?,?,'host-a','host')`).run(id, JSON.stringify({ execution_scope: 'read-only', ...(payloadKind ? { task_kind: payloadKind } : {}) }), T(at), review, kind);
  s.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES(?,'queued',?,'owner','live')").run(id, T(at));
};
job('rev-b', { review: 1, at: 2 }); job('rev-a', { kind: 'review', at: 1 }); job('rev-c', { payloadKind: 'review', at: 3 });
job('impl-1', { kind: 'implementation', at: 2 }); job('plain', { at: 2 }); job('rev-late', { review: 1, at: 90 });
s.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run('rev-a', 'w', 'c-a', T(1));
s.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES('rev-a','integrated',?,'owner','live')").run(T(5));
s.db.prepare("INSERT INTO decisions(request_id,decision,at,actor,via) VALUES('rev-b','accepted',?,'owner','test')").run(T(6));
s.db.close();

const run = (...a) => spawnSync(process.execPath, [script, '--db', dbFile, ...a], { encoding: 'utf8' });
const out = join(dir, 'cohort.json');
const freeze = () => run('--since', T(0), '--until', T(60), '--out', out);

test('only review jobs in the window are frozen, sorted, each with its joined outcome', () => {
  const r = freeze(); assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(m.jobs.map(j => j.request_id), ['rev-a', 'rev-b', 'rev-c']);
  const by = Object.fromEntries(m.jobs.map(j => [j.request_id, j]));
  assert.deepEqual([by['rev-a'].first_missing, by['rev-a'].use_state], [null, 'used']);
  assert.deepEqual([by['rev-b'].first_missing, by['rev-b'].decision, by['rev-b'].use_state], ['run', 'accepted', 'unread']);
  assert.equal(m.counts.jobs, 3); assert.equal(m.counts.by_first_missing.run, 2); assert.equal(m.counts.by_use_state.used, 1);
  assert.match(m.digest, /^[0-9a-f]{64}$/);
});

test('the digest is deterministic and verify accepts the unchanged manifest', () => {
  freeze(); const first = readFileSync(out, 'utf8');
  freeze(); assert.equal(readFileSync(out, 'utf8'), first);
  const v = run('--verify', out); assert.equal(v.status, 0, v.stderr);
});

test('editing the file makes verify fail', () => {
  freeze();
  const m = JSON.parse(readFileSync(out, 'utf8'));
  m.jobs[1].first_missing = null; writeFileSync(out, JSON.stringify(m, null, 2));
  const v = run('--verify', out); assert.notEqual(v.status, 0); assert.match(v.stderr, /edited|digest/);
});

test('a database that changed after the freeze makes verify fail', () => {
  freeze();
  const w = new Store(dbFile, { now: () => Date.parse('2026-12-15T18:00:00Z'), capacity: 8 });
  w.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES('rev-b','integrated',?,'owner','live')").run(T(7));
  w.db.close();
  const v = run('--verify', out); assert.notEqual(v.status, 0); assert.match(v.stderr, /no longer matches/);
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
