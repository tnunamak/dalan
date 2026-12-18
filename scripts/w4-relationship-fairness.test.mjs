// W4-11 on the real Store: fairness stops at the declared trust unit (v3 W4.1, "Fairness stops at the declared trust
// unit"). The authenticated relationship is the admission unit. Two principals in one relationship share one relationship
// count: one can fill the relationship ceiling and the other is refused with relationship scope. There is no per-principal
// count, reservation or refusal reason, and a second relationship keeps its own ceiling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';

const K = 3; // jobs per relationship ceiling
const UNITS_PER_JOB = 3; // M-514: a job plus its 2 reserved blocked-transition slots
const home = mkdtempSync(join(tmpdir(), 'dalan-w4-fair-'));
test.after(() => rmSync(home, { recursive: true, force: true }));
const payload = id => ({ schema_version: 1, request_id: id, brief: `fairness test ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' });
const refusal = fn => { try { fn(); } catch (error) { return error; } return null; };
const envelope = (s, id) => s.db.prepare("SELECT * FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id);

// A bridge with a large capacity and relationship ceiling K, two declared relationships (one per worker) and two principals,
// each a separate owner token. A relationship is keyed by its worker (Store.relationshipForSubmission).
let n = 0;
function open() {
  const store = new Store(join(home, `fair${++n}.db`), { capacity: 50, settlement: { intervalMs: 0, capacity: 50, relationshipCapacity: K * UNITS_PER_JOB } });
  for (const [id, worker] of [['rel_a', 'dot'], ['rel_b', 'muse']]) {
    store.db.prepare('INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(id, '["requester"]', worker, 'outbound_only', 'unknown', 'none', '2026-01-01T00:00:00.000Z');
  }
  const submit = (id, principal, worker) => store.submit(payload(id), { mode: 'none' }, '', `owner-${principal}`, false, null, 'normal', null, payload(id), null, worker);
  return { store, submit };
}

test('RelationshipPeersHaveNoImplicitSubshare: one principal fills the relationship ceiling and its peer is refused at relationship scope', () => {
  const { store, submit } = open();
  for (let i = 1; i <= K; i++) submit(`a-${i}`, 'A', 'dot');
  assert.equal(store.db.prepare("SELECT count(*) n FROM settlement_envelopes WHERE relationship='rel_a'").get().n, K, 'A took the whole relationship ceiling');

  const denied = refusal(() => submit('b-1', 'B', 'dot'));
  assert.equal(denied?.code, 'settlement_capacity_full');
  assert.equal(denied?.scope, 'relationship', 'the refusal names the relationship, not a principal');
  assert.match(denied.message, /This worker relationship already holds 9 open obligations/);
  assert.equal(denied?.subreason ?? null, null);
  assert.deepEqual(Object.keys(denied.data ?? {}).sort(), ['code', 'scope'], 'the refusal carries no principal field or reason');
  assert.equal(store.db.prepare("SELECT 1 FROM assignments WHERE request_id='b-1'").get(), undefined, 'a refused submit leaves no job');
  assert.equal(envelope(store, 'b-1'), undefined);
  store.db.close();
});

test('RelationshipPeersHaveNoImplicitSubshare: the ceiling is shared across principals, so no principal holds a reserve', () => {
  const { store, submit } = open();
  submit('b-1', 'B', 'dot'); submit('a-1', 'A', 'dot'); submit('b-2', 'B', 'dot');
  assert.equal(new Set(['b-1', 'a-1', 'b-2'].map(id => envelope(store, id).owner_hash)).size, 2, 'two distinct principals share the count');
  assert.equal(refusal(() => submit('a-2', 'A', 'dot'))?.scope, 'relationship', 'A holds one of three yet is refused: no per-principal reserve');
  store.db.close();
});

test('RelationshipPeersHaveNoImplicitSubshare: no per-principal count exists, and another relationship keeps its own ceiling', () => {
  const { store, submit } = open();
  for (let i = 1; i <= K; i++) submit(`a-${i}`, 'A', 'dot');
  assert.equal(refusal(() => submit('b-1', 'B', 'dot'))?.scope, 'relationship');
  // The second relationship is untouched: principal B takes its full ceiling, and only then is refused.
  for (let i = 1; i <= K; i++) assert.equal(submit(`m-${i}`, 'B', 'muse').status, 'queued');
  assert.equal(refusal(() => submit('m-4', 'A', 'muse'))?.scope, 'relationship');
  const columns = store.db.prepare("SELECT name FROM pragma_table_info('settlement_envelopes')").all().map(c => c.name);
  assert.ok(!columns.some(c => /principal|subshare|reserv/i.test(c)), `no per-principal column in ${columns}`);
  assert.deepEqual(store.db.prepare('SELECT relationship, count(*) n FROM settlement_envelopes GROUP BY relationship ORDER BY relationship').all().map(r => [r.relationship, r.n]),
    [['rel_a', K], ['rel_b', K]]);
  store.db.close();
});
