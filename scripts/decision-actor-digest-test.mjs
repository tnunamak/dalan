#!/usr/bin/env node
// Decision attribution: actor_kind (person/agent/policy) and result_digest on every decision, expected-digest
// refusal (result_changed), old rows readable with NULLs, get/track-record exposure.
import { fileAsStale } from '../src/test-support/filed-as-stale.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-actor-'));
const file = path.join(base, 'bridge.db'), t0 = Date.parse('2026-10-01T00:00:00.000Z');
let clock = t0;
const store = new Store(file, { now: () => clock });
const db = store.db;
const rid = n => `req_actor_${n}_aaaa`;
function add(n, { summary = 's' + n, result = 'r' + n, finishedAt = new Date(t0).toISOString() } = {}) {
  db.prepare("INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,source,task_kind,target_worker) VALUES(?,'{}','h','','','finished',?,'agent','review','dot')").run(rid(n), finishedAt);
  db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed',?,?,?,?)")
    .run(rid(n), `claim_${n}`, summary, result, `report_10000000-0000-0000-0000-${String(n).padStart(12, '0')}`, finishedAt);
  db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(rid(n), 'dot', `claim_${n}`, finishedAt);
}
const sha = text => createHash('sha256').update(text).digest('hex');
for (let n = 1; n <= 8; n++) add(n);

// person: CLI decide (default via)
const person = store.decide(rid(1), 'accepted', { note: 'good' });
assert.equal(person.actor_kind, 'person');
assert.equal(person.result_digest, sha(JSON.stringify({ outcome: 'completed', result: 'r1', summary: 's1' })), 'canonical report digest');
assert.equal(store.latestDecision(rid(1)).actor_kind, 'person');
assert.equal(store.get(rid(1)).decision.actor_kind, 'person', 'get --json decision output');
assert.equal(store.get(rid(1)).decision.result_digest, person.result_digest);

// agent: MCP dalan_accept path (via mcp / explicit actor_kind)
const agent = store.verdict(rid(2), true, 'ok', { via: 'mcp', actor_kind: 'agent' });
assert.equal(agent.actor_kind, 'agent');
assert.match(agent.result_digest, /^[a-f0-9]{64}$/);
assert.equal(store.decide(rid(3), 'not_useful', { via: 'adapter' }).actor_kind, 'agent');

// policy: the filing as stale by an older version, and automatic landing
add(9, { finishedAt: new Date(t0 - 9 * 86400000).toISOString() });
clock = t0;
assert.ok(fileAsStale(store).includes(rid(9)));
assert.equal(store.latestDecision(rid(9)).actor_kind, 'policy');
assert.match(store.latestDecision(rid(9)).result_digest, /^[a-f0-9]{64}$/);
assert.equal(store.decide(rid(4), 'applied', { actor: 'system', via: 'auto-landing' }).actor_kind, 'policy');

// sealed patch artifact digest wins over the report digest
const patchSha = sha('the sealed patch bytes');
db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES('art_patch_1',?,?,'patch','/tmp/x',10,?,1,?)")
  .run(rid(5), 'claim_5', patchSha, new Date(t0).toISOString());
assert.equal(store.resultDigest(rid(5)), patchSha);
assert.equal(store.decide(rid(5), 'accepted', { expected_result_digest: patchSha }).result_digest, patchSha);

// mismatch refused with typed result_changed, and nothing recorded
assert.throws(() => store.decide(rid(6), 'accepted', { expected_result_digest: '0'.repeat(64) }),
  e => e.reason === 'result_changed' && e.code === 'RESULT_CHANGED' && e.result_changed.result_digest === store.resultDigest(rid(6)));
assert.equal(store.latestDecision(rid(6)), null, 'a refused decision records nothing');
assert.equal(store.decide(rid(6), 'accepted', { expectedResultDigest: store.resultDigest(rid(6)) }).decision, 'accepted');

// invalid actor_kind refused
assert.throws(() => store.decide(rid(7), 'accepted', { actor_kind: 'robot' }), /actor_kind must be one of/);

// old rows (pre-attribution) stay readable with NULLs, across a reopen (idempotent migration)
db.prepare("INSERT INTO decisions(request_id,decision,note,actor,via,at) VALUES(?,'useful_negative','old','owner','cli',?)").run(rid(8), new Date(t0).toISOString());
assert.equal(store.latestDecision(rid(8)).actor_kind, null);
assert.equal(store.latestDecision(rid(8)).result_digest, null);
db.close();
const reopened = new Store(file, { now: () => clock });
assert.equal(reopened.latestDecision(rid(8)).decision, 'useful_negative');
assert.equal(reopened.latestDecision(rid(1)).actor_kind, 'person');
const cols = reopened.db.prepare("SELECT name FROM pragma_table_info('decisions')").all().map(r => r.name);
assert.ok(cols.includes('actor_kind') && cols.includes('result_digest'));

// track record split by actor_kind (latest decision per job; accepted split separately)
const record = reopened.trackRecord('dot', 'review', 14);
assert.equal(record.accepted_by_actor_kind.person, 3, 'rid 1, 5 and 6 accepted by a person');
assert.equal(record.accepted_by_actor_kind.agent, 1, 'rid 2 accepted by an agent');
assert.equal(record.decisions_by_actor_kind.policy.stale, 1);
assert.equal(record.decisions_by_actor_kind.policy.applied, 1);
assert.equal(record.decisions_by_actor_kind.unknown.useful_negative, 1, 'old rows count as unknown');
reopened.db.close();
fs.rmSync(base, { recursive: true, force: true });
console.log('decision-actor-digest-test ok');
