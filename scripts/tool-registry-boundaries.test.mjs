import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import * as registryModule from '../src/tool-registry.mjs';

const { createToolRegistry, LIMITS, RegistryError } = registryModule;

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

const mcpError = error => registryModule.registryMcpErrorResult?.(error) ?? {
  content: [{ type: 'text', text: `${error.code}: ${error.message}` }], isError: true,
};
const registryFailure = async action => {
  try { await action(); } catch (error) { return mcpError(error); }
  assert.fail('expected registry refusal');
};

test('registry MCP result types safe actionable refusals and only genuine bounded limiter hints', async t => {
  const f = fixture(t, { registryOptions: { admissionPerMinute: 3, callsPerMinute: 1, now: () => 123456789 }, run: () => ({ ok: true }) });
  await f.registry.callTool(f.request);
  const conflict = await registryFailure(() => f.registry.callTool({ ...f.request, args: { private: 'fixture caller value' } }));
  const toolLimit = await registryFailure(() => f.registry.callTool({ ...f.request, idempotency_key: 'another-key' }));
  const admissionLimit = await registryFailure(() => f.registry.callTool({ ...f.request, tool: 'unregistered' }));
  assert.deepEqual(conflict.structuredContent, { code: 'idempotency_conflict' });
  for (const limited of [toolLimit, admissionLimit]) {
    assert.equal(limited.isError, true);
    assert.deepEqual(limited.structuredContent, { code: 'rate_limited', retry_after_seconds: 60 });
  }

  const lookalike = Object.assign(new RegistryError('rate_limited', 'fixture private message retry_after 15 s'), { retry_after_seconds: 15 });
  const safe = mcpError(lookalike);
  assert.deepEqual(safe.structuredContent, { code: 'rate_limited' });
  assert.doesNotMatch(JSON.stringify(safe), /private message|15/);
  const stale = mcpError(new RegistryError('stale_registry', 'fixture private message'));
  assert.deepEqual(stale.structuredContent, { code: 'stale_registry' });
  assert.match(stale.content[0].text, /call list_tools again/);
});

test('registry MCP projections never distinguish private missing and unavailable results', async t => {
  const f = fixture(t, { run: () => { throw new RegistryError('file_not_found', 'fixture private path'); } });
  const unknown = await registryFailure(() => f.registry.callTool({ ...f.request, tool: 'unregistered' }));
  const missing = await registryFailure(() => f.registry.callTool(f.request));
  f.registry.revoke('example', 'dot');
  const ungranted = await registryFailure(() => f.registry.callTool(f.request));
  assert.deepEqual(unknown, missing);
  assert.deepEqual(unknown, ungranted);
  assert.equal(unknown.structuredContent, undefined);
  assert.doesNotMatch(JSON.stringify(unknown), /private path|unregistered|file_not_found/);
  assert.deepEqual(mcpError(new RegistryError('unrecognized_private_fixture', 'fixture private message')), unknown);
});
