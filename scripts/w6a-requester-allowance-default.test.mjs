#!/usr/bin/env node
// v3 W6.2: "Default requester allowance remains at most one live text job, three independently initiated jobs per ten minutes, and zero
// automatic continuation/paid tool authority unless approved separately." The zero-authority half is in
// w6a-requester-default-authority.test.mjs; the live-job refusal on the real HTTP submit is in builtin-claim-admission-e2e.mjs.
// This file pins the DEFAULT numbers themselves (the e2e writes its own limits.json for the rate clause, so a wrong default would
// pass it) and what the owner reads: with no limits.json entry the allowance is 1 live text job and 3 new per 10 minutes, the
// refusals name the right reason and the wait, a job that is not a text job is outside the cap, and an owner approval is the only
// way to more.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { LEGACY_PROFILE } from '../src/workers.mjs';
import { DEFAULT_REQUESTER_ALLOWANCE, assertRequesterAllowance, describeRequesterAllowance, isTextJob, loadRequesterAllowance, recordRequesterJob } from '../src/requester-allowance.mjs';
import { Bridge } from './w6a-bridge-fixture.mjs';

const MIN = 60000;
const scratch = () => fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-allow-'));
const limitsFile = (dir, value) => { const file = path.join(dir, 'limits.json'); fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); return file; };

test('the default allowance is one live text job and three new per ten minutes; an owner entry changes only what it names', t => {
  const dir = scratch(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const expected = { maxLive: 1, maxPerWindow: 3, windowMs: 10 * MIN };
  assert.deepEqual({ ...DEFAULT_REQUESTER_ALLOWANCE }, expected);
  assert.deepEqual({ ...loadRequesterAllowance(path.join(dir, 'absent.json')) }, expected, 'no limits file: the default');
  assert.deepEqual({ ...loadRequesterAllowance(limitsFile(dir, { max_claimed_outer_assignments: 6 })) }, expected, 'a limits file without an allowance entry: the default');
  assert.deepEqual({ ...loadRequesterAllowance(limitsFile(dir, { requester_allowance: { max_live: 5 } })) }, { ...expected, maxLive: 5 }, 'an entry changes only the key it names');
  assert.equal(loadRequesterAllowance(limitsFile(dir, { requester_allowance: 'off' })), null, 'only the owner entry lifts the cap');
  assert.match(describeRequesterAllowance(path.join(dir, 'absent.json')), /^1 live text job, 3 new per 10 minutes/);
});

test('with the default allowance the second live text job and the fourth in ten minutes are refused, each with its own reason and wait', t => {
  const store = new Store(':memory:', { destinationProfile: () => LEGACY_PROFILE });
  t.after(() => store.db.close());
  const textJob = id => ({ schema_version: 1, request_id: id, brief: 'Name a colour.', inputs: [], expected_output: 'One word', execution_scope: 'read-only' });
  const offer = (id, at) => {
    assertRequesterAllowance(store.db, DEFAULT_REQUESTER_ALLOWANCE, at);
    const a = textJob(id); store.submit(a, { mode: 'none' }, null, 'fixture owner'); recordRequesterJob(store.db, id, at);
  };
  const refused = (id, at, code) => assert.throws(() => offer(id, at), e => { assert.equal(e.code, code); assert.ok(e.retry_after_seconds >= 1); return true; });
  const T = Date.parse('2026-12-15T12:00:00Z');

  offer('req_a1', T);
  refused('req_a2', T + MIN, 'requester_live_text_job');           // one job still live
  store.cancel('req_a1');                                             // it ends
  offer('req_a2', T + MIN); store.cancel('req_a2');
  offer('req_a3', T + 2 * MIN); store.cancel('req_a3');               // three started inside ten minutes
  let rate;
  assert.throws(() => offer('req_a4', T + 3 * MIN), e => { rate = e; return e.code === 'requester_rate_limit'; });
  assert.equal(rate.retry_after_seconds, 7 * 60, 'the wait is until the oldest of the three leaves the window');
  assert.match(rate.message, /3 independently initiated text jobs per 10 minutes/);
  assert.throws(() => offer('req_a4', T + 10 * MIN - 1000), e => e.code === 'requester_rate_limit', 'just inside the window');
  offer('req_a4', T + 10 * MIN + 1000);                                // the first has left the window
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM assignments').get().n, 4, 'a refused offer stores nothing');
  // Work that is not a text job (a repository input) is outside this cap.
  assert.equal(isTextJob({ ...textJob('x'), inputs: [{ github_repo: 'acme/project', base_sha: 'a'.repeat(40) }] }), false);
  assert.equal(isTextJob({ ...textJob('y'), execution_scope: 'implementation' }), false);
});

test('a real bridge with no limits entry tells its owner the default allowance', async t => {
  const root = scratch();
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  assert.match(bridge.status().requester_allowance, /^1 live text job, 3 new per 10 minutes/);
  assert.match(bridge.cli(['status','--all']).stdout, /Requester allowance: 1 live text job, 3 new per 10 minutes/);
});
