// W5-47 P2: an owner check that never reports must not hide a finished job's result for good. While the check is open the
// job reads as checking (scripts/w5-checking-status-http-test.mjs); once it has been open longer than the bridge allows,
// the bridge settles it as not run (verification_timed_out) and the job reads as finished. Real Store and real bridge process.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { freezeRequirements, recordFrozenRequirements } from '../src/delegated-frozen-requirements.mjs';
import * as results from '../src/delegated-results-store.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-w5-stuck-check-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const owner = 'fixture-owner', repoName = 'fixture/repo';

function finishedCheckedJob(store, id) {
  const payload = { schema_version: 1, request_id: id, brief: 'checked fixture', inputs: [{ github_repo: repoName, base_sha: 'a'.repeat(40) }],
    execution_scope: 'implementation', expected_output: 'fixture', scope_paths: ['src'] };
  store.submit(payload, { mode: 'none' }, null, owner, false, null, 'normal', null, payload, null, 'dot', 'worker');
  store.transaction(() => recordFrozenRequirements(store.db, id, freezeRequirements(payload, { [repoName]: {
    verification_plan: { id: 'plan', version: 1, checks: ['unit'] }, checks: { unit: { argv: ['node', '--test', 'x.mjs'] } } } })));
  const claim = store.claim(id, 'fixture', 'fixture-subject', 10, null, 'dot', 'first', 10000);
  const call = () => store.finish(id, claim.claim_id, 'blocked', 'reason: tests_not_runnable, diagnostic fixture', 'exact result', 'fixture-subject', null, 'dot');
  if (call()?.reason === 'sealed_patch_is_completed') call();
}
// Give the job a check still in flight since `openedAt`. The fixture changed no file, so its finish opened none.
const openCheck = (db, id, openedAt) => db.prepare(`INSERT INTO delegated_result_obligations
  (report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at)
  SELECT report_id,request_id,'verification','open',report_id||':verification',NULL,?,? FROM delegated_results WHERE request_id=?`).run(openedAt, openedAt, id);
const leg = (db, id) => db.prepare("SELECT state,receipt FROM delegated_result_obligations WHERE request_id=? AND kind='verification'").get(id);

test('a check open past the limit settles as not run; a check inside the limit stays open', () => {
  const file = path.join(tmp, 'unit.db'), store = new Store(file);
  try {
    finishedCheckedJob(store, 'w5-stuck-old'); finishedCheckedJob(store, 'w5-stuck-new');
    assert.equal(typeof results.settleOverdueVerifications, 'function', 'the bridge has a way to end a check that never reports');
    const now = Date.parse('2026-12-18T12:00:00.000Z'), limit = results.VERIFICATION_OPEN_MAX_MS;
    openCheck(store.db, 'w5-stuck-old', new Date(now - limit - 1000).toISOString());
    openCheck(store.db, 'w5-stuck-new', new Date(now - 1000).toISOString());
    assert.equal(store.verificationSettling('w5-stuck-old'), true);
    const settled = store.transaction(() => results.settleOverdueVerifications(store.db, { nowMs: now }));
    assert.deepEqual(settled, ['w5-stuck-old']);
    const old = leg(store.db, 'w5-stuck-old');
    assert.equal(old.state, 'unresolved', 'a check that never reported is not a failed worker');
    assert.deepEqual(JSON.parse(old.receipt), { state: 'not_run', reason: 'verification_timed_out', stop_verified: null, dispatch_state: 'dispatch_not_recorded' });
    assert.equal(store.verificationSettling('w5-stuck-old'), false, 'the result is readable again');
    assert.equal(leg(store.db, 'w5-stuck-new').state, 'open', 'a check inside the limit keeps running');
    assert.equal(store.verificationSettling('w5-stuck-new'), true);
    // A second sweep settles nothing more, and the late check's own settlement finds no open row.
    assert.deepEqual(store.transaction(() => results.settleOverdueVerifications(store.db, { nowMs: now })), []);
    assert.equal(store.transaction(() => results.settleVerificationWithoutRun(store.db, 'w5-stuck-old',
      store.db.prepare("SELECT report_id FROM delegated_result_obligations WHERE request_id=? AND kind='verification'").get('w5-stuck-old').report_id,
      'verification_not_settled', new Date(now).toISOString(), 'unresolved')), false);
  } finally { store.db.close(); }
});

test('one tick settles at most 100 overdue checks: 101 due give 100 now and 1 next tick, and a check inside the limit is untouched', () => {
  const store = new Store(path.join(tmp, 'limit.db'));
  try {
    const now = Date.parse('2026-12-18T12:00:00.000Z'), limit = results.VERIFICATION_OPEN_MAX_MS;
    const due = Array.from({ length: 101 }, (_, i) => `w5-due-${String(i).padStart(3, '0')}`);
    for (const id of [...due, 'w5-future']) finishedCheckedJob(store, id);
    // Distinct opening times so the oldest are settled first: due-000 is the oldest, due-100 the newest of the due ones.
    due.forEach((id, i) => openCheck(store.db, id, new Date(now - limit - 200_000 + i * 1000).toISOString()));
    openCheck(store.db, 'w5-future', new Date(now - 1000).toISOString());
    const first = store.transaction(() => results.settleOverdueVerifications(store.db, { nowMs: now }));
    assert.equal(first.length, 100, 'the first tick settles 100');
    assert.deepEqual(first, due.slice(0, 100), 'oldest first');
    assert.equal(leg(store.db, due[100]).state, 'open', 'the 101st waits');
    const second = store.transaction(() => results.settleOverdueVerifications(store.db, { nowMs: now }));
    assert.deepEqual(second, [due[100]], 'the next tick settles the one left');
    assert.equal(leg(store.db, 'w5-future').state, 'open', 'a check inside the limit is untouched');
    assert.deepEqual(store.transaction(() => results.settleOverdueVerifications(store.db, { nowMs: now })), []);
  } finally { store.db.close(); }
});

test('the running bridge ends a check that never reports, and the job then reads as finished', async () => {
  const id = 'w5-stuck-http';
  const home = path.join(tmp, 'home'), dir = path.join(home, '.local/share/dalan'), file = path.join(dir, 'bridge.db');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const prepared = new Store(file); finishedCheckedJob(prepared, id); prepared.db.close();
  const env = { ...process.env, HOME: home, NO_COLOR: '1', DALAN_LEGACY_PROFILE: '1', DALAN_PORT: '0', DALAN_ALLOW_INSECURE_PUBLIC: '1',
    DALAN_BIND_HOST: '127.0.0.1', DALAN_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '0' };
  for (const k of ['DALAN_HOME', 'DALAN_WORKERS_FILE']) delete env[k];
  const service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  await new Promise((resolve, reject) => {
    service.stdout.on('data', b => { output += b; if (output.includes('admin socket')) resolve(); });
    service.stderr.on('data', b => { errors += b; });
    service.on('exit', () => reject(new Error(`server exited early: ${errors}`)));
  });
  const status = () => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, 'admin.sock'), path: `/get?id=${id}&peek=1`, method: 'GET',
      headers: { 'content-type': 'application/json', 'x-owner-capability': owner } }, res => {
      let text = ''; res.on('data', b => { text += b; }); res.on('end', () => resolve(JSON.parse(text).status));
    });
    req.on('error', reject); req.end();
  });
  try {
    // Startup recovery settles a check it finds open; reopen it after startup as a check in flight since long ago.
    const s = new Store(file); try { openCheck(s.db, id, '2000-01-01T00:00:00.000Z'); } finally { s.db.close(); }
    let seen = await status();
    for (let i = 0; i < 40 && seen === 'checking'; i++) { await new Promise(r => setTimeout(r, 500)); seen = await status(); }
    assert.equal(seen, 'finished', 'a check that never reports does not hide the result for good');
    const r = new Store(file); try {
      assert.deepEqual(JSON.parse(leg(r.db, id).receipt), { state: 'not_run', reason: 'verification_timed_out', stop_verified: null, dispatch_state: 'dispatch_not_recorded' });
    } finally { r.db.close(); }
  } finally {
    await new Promise(resolve => { service.once('exit', resolve); service.kill('SIGTERM'); setTimeout(() => service.kill('SIGKILL'), 3000).unref(); });
  }
});
