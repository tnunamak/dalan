import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { createToolRegistry, LIMITS, RegistryError } from '../src/tool-registry.mjs';

function fixture(t, { toolClass = 'write', registryOptions = {}, run } = {}) {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'registry-boundaries-'));
  const dbPath = path.join(root, 'bridge.db');
  const stores = [];
  const make = () => {
    const store = new Store(dbPath);
    stores.push(store);
    return createToolRegistry({ store, handlers: { echo: { run } }, ...registryOptions });
  };
  t.after(() => {
    for (const store of stores) store.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const registry = make();
  registry.register({ name: 'example', description: 'fixture tool', class: toolClass, inputSchema: { type: 'object', properties: {} }, handler: { kind: 'echo' } });
  registry.grant('example', 'dot');
  const request = { worker: 'dot', tool: 'example', class: toolClass, args: {}, schema_hash: registry.listTools('dot').tools[0].schema_hash, idempotency_key: 'fixture-key' };
  return { registry, request, make, store: stores[0] };
}

test('an expired unresolved write preserves its reservation and refuses a second effect', async t => {
  let time = Date.parse('2026-11-05T00:00:00Z'), runs = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { registryOptions: { now: () => time }, run: async () => {
    if (++runs === 1) await gate;
    return { runs };
  } });
  const first = f.registry.callTool(f.request);
  try {
    time += LIMITS.idempotencyTtlMs + 1000;
    const retry = f.make();
    await assert.rejects(retry.callTool(f.request), { code: 'outcome_uncertain' });
    assert.equal(runs, 1);
    assert.equal(f.store.db.prepare('SELECT state FROM tool_idempotency').get().state, 'pending');
  } finally { release(); await first; }
  assert.equal((await f.registry.callTool(f.request)).replayed, true);
});

test('a paused call rechecks grant, enablement and tool definition before dispatch', async t => {
  const cases = [
    ['tool_unavailable', f => f.registry.revoke('example', 'dot')],
    ['tool_unavailable', f => f.registry.setEnabled('example', false)],
    ['stale_registry', f => f.store.db.prepare("UPDATE registered_tools SET input_schema=? WHERE name='example'")
      .run(JSON.stringify({ type: 'object', properties: { count: { type: 'number' } }, required: ['count'] }))],
  ];
  for (const [code, change] of cases) {
    let release, runs = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const f = fixture(t, {
      registryOptions: { hooks: { afterIdempotencyLookup: () => gate } },
      run: () => ({ runs: ++runs }),
    });
    const result = f.registry.callTool(f.request);
    change(f);
    release();
    await assert.rejects(result, { code });
    assert.equal(runs, 0);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM tool_idempotency').get().n, 0);
  }
});

test('a paused replay cannot return a receipt after its claim is withdrawn', async t => {
  let claimActive = true, runs = 0, pause, release;
  const f = fixture(t, { registryOptions: {
    hooks: { afterIdempotencyLookup: () => pause },
    handlers: { echo: {
      authorizeReplay() {
        if (!claimActive) throw new RegistryError('assignment_refused', 'claim withdrawn');
        return ['fixture-claim-owner'];
      },
      run: () => ({ runs: ++runs }),
    } },
  } });
  assert.deepEqual(await f.registry.callTool(f.request), { ok: true, result: { runs: 1 } });
  pause = new Promise(resolve => { release = resolve; });
  const replay = f.registry.callTool(f.request);
  claimActive = false;
  release();
  await assert.rejects(replay, { code: 'assignment_refused', message: 'claim withdrawn' });
  assert.equal(runs, 1);
  assert.equal(f.store.db.prepare('SELECT state FROM tool_idempotency').get().state, 'done');
});

test('the bare registry ignores a wall-clock step while a read holds its lease', async t => {
  let time = Date.now(), release, runs = 0;
  t.mock.method(Date, 'now', () => time);
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { toolClass: 'read', run: async () => {
    if (++runs === 1) await gate;
    return { runs };
  } });
  const first = f.registry.callTool(f.request);
  try {
    time += LIMITS.idempotencyLeaseMs + 1000;
    await assert.rejects(f.registry.callTool(f.request), { code: 'in_progress' });
    assert.equal(runs, 1);
  } finally { release(); await first; }
});

test('owner grant projection labels time status without granting authority', async()=>{
  const { DatabaseSync }=await import('node:sqlite');
  const { projectToolGrants }=await import('../src/tool-registry.mjs');
  assert.equal(typeof projectToolGrants,'function','route needs an expiry-aware projection');
  const now=Date.parse('2026-11-05T00:00:00Z');
  const stamp=delta=>new Date(now+delta).toISOString();
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE registered_tools(name TEXT, enabled INT); CREATE TABLE tool_grants(tool TEXT,worker TEXT,granted_at TEXT,scope TEXT,expires_at TEXT); INSERT INTO registered_tools VALUES (\'fixture\',1),(\'disabled\',0)');
    const insert=db.prepare('INSERT INTO tool_grants VALUES(?,?,?,?,?)');
    insert.run('fixture','past',stamp(-1000),null,stamp(-1));
    insert.run('fixture','equal',stamp(-1000),null,stamp(0));
    insert.run('fixture','future',stamp(-1000),null,stamp(1));
    insert.run('fixture','unlimited',stamp(-1000),null,null);
    insert.run('fixture','@scoped',stamp(-1000),JSON.stringify({expires_at:stamp(0)}),stamp(1));
    insert.run('fixture','@outer',stamp(-1000),JSON.stringify({expires_at:stamp(1)}),stamp(0));
    insert.run('fixture','@missing',stamp(-1000),null,null);
    insert.run('fixture','malformed',stamp(-1000),null,'bad fixture');
    insert.run('disabled','hidden',stamp(-1000),null,null);
    const rows=projectToolGrants(db,now);
    assert.deepEqual(Object.fromEntries(rows.map(({worker,expiry_status})=>[worker,expiry_status])),
      {past:'expired',equal:'expired',future:'not_expired',unlimited:'unbounded',scoped:'expired',outer:'expired',missing:'unverified',malformed:'unverified'});
    assert.ok(rows.every(row=>row.enforcer==='tool_registry'&&!Object.hasOwn(row,'authorized')));
  } finally {db.close();}
});
