// The registry admits a bounded number of calls per verified worker per minute, across every tool name, before it looks up
// a tool, refuses, replays or writes an audit row. A worker without any grant cannot grow the audit log.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { createToolRegistry, RegistryError, LIMITS } from '../src/tool-registry.mjs';

const scratchBase = path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratchBase, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchBase, 'tool-registry-admission-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

function openFixtureStore(t, file) {
  const store = new Store(file);
  t.after(() => { if (store.db.isOpen) store.db.close(); });
  return store;
}

const BUDGET = 50;
function fixture(t, file = ':memory:') {
  const store = openFixtureStore(t, file);
  const time = { ms: Date.parse('2026-11-05T00:00:00Z') };
  const runs = [];
  const echo = { run: async ({ args }) => { runs.push(args); return { echoed: args }; } };
  const audited = [];
  const registry = createToolRegistry({ store, now: () => time.ms, handlers: { echo }, admissionPerMinute: BUDGET, audit: row => audited.push(row) });
  return { store, registry, time, runs, audited };
}
const logRows = store => store.db.prepare('SELECT count(*) n FROM tool_registry_log').get().n;
const refusalCount = (store, worker) => store.db.prepare('SELECT value FROM tool_registry_meta WHERE key=?').get(`admission_refused:${worker}`)?.value ?? 0;
const outcome = async promise => { try { await promise; return 'ok'; } catch (e) { assert(e instanceof RegistryError, e.stack); return e.code; } };
const schema = { type: 'object', properties: { text: { type: 'string', maxLength: 50 } }, required: ['text'] };
const spec = (extra = {}) => ({ name: 'echo_tool', description: 'echo', inputSchema: schema, class: 'read', handler: { kind: 'echo' }, ...extra });

test('the default admission budget is a positive per-worker number that covers one tool at its own limit', () => {
  assert(Number.isInteger(LIMITS.admissionPerMinute) && LIMITS.admissionPerMinute >= LIMITS.callsPerMinute);
});

test('1,000 calls to a missing tool by a worker with no grant leave at most the budget in audit rows', async t => {
  const { store, registry, audited } = fixture(t);
  const before = logRows(store);
  const codes = new Set();
  for (let i = 0; i < 1000; i++) {
    // Rotating tool names must not give each name a fresh budget.
    codes.add(await outcome(registry.callTool({ worker: 'dot', tool: i % 2 ? 'missing_tool' : `missing_${i}`, class: 'read', args: {} })));
  }
  assert.deepEqual([...codes].sort(), ['rate_limited', 'tool_unavailable']);
  assert(logRows(store) - before <= BUDGET, `audit rows added: ${logRows(store) - before}`);
  assert(audited.length <= BUDGET, `audit sink calls: ${audited.length}`);
  assert.equal(refusalCount(store, 'dot'), 1000 - BUDGET, 'the over-budget calls are counted in one row, not logged one by one');
  assert.equal(store.db.prepare("SELECT count(*) n FROM tool_registry_meta WHERE key LIKE 'admission_refused:%'").get().n, 1);
});

test('the over-budget refusal has the rate-limit shape and comes before lookup, for read and write calls', async t => {
  // File-backed control for durability. The volume cases still use SQLite but
  // do not need an fsync for every refusal to prove bounded audit growth.
  const file = path.join(scratch, 'refusals.db');
  const { registry, store } = fixture(t, file);
  for (let i = 0; i < BUDGET; i++) assert.equal(await outcome(registry.callTool({ worker: 'dot', tool: 'missing_tool', class: 'read', args: {} })), 'tool_unavailable');
  for (const cls of ['read', 'write']) {
    await assert.rejects(registry.callTool({ worker: 'dot', tool: 'missing_tool', class: cls, args: {} }), e => e instanceof RegistryError && e.code === 'rate_limited' && /^too many calls; retry_after [1-9]\d* s$/.test(e.message));
  }
  store.db.close();
  const reopened = new Store(file);
  try {
    assert.equal(refusalCount(reopened, 'dot'), 2, 'refusals survive reopening the database');
    assert.equal(logRows(reopened), BUDGET, 'only admitted calls occupy audit rows after reopening');
  } finally {
    reopened.db.close();
  }
});

test('replaying a completed idempotency key without limit is refused past the budget', async t => {
  const { store, registry, runs, time } = fixture(t);
  registry.register(spec()); registry.grant('echo_tool', 'dot');
  const hash = registry.listTools('dot').tools[0].schema_hash;
  const call = () => registry.callTool({ worker: 'dot', tool: 'echo_tool', class: 'read', args: { text: 'x' }, schema_hash: hash, idempotency_key: 'same-key' });
  assert.equal((await call()).ok, true);
  const before = logRows(store);
  let replayed = 0, refused = 0;
  for (let i = 0; i < 1000; i++) {
    const r = await outcome(call());
    if (r === 'ok') replayed++; else if (r === 'rate_limited') refused++; else assert.fail(r);
  }
  assert.equal(replayed, BUDGET - 1, 'the first call and the replays share the budget');
  assert.equal(refused, 1000 - (BUDGET - 1));
  assert(logRows(store) - before <= BUDGET, `audit rows added: ${logRows(store) - before}`);
  assert.equal(runs.length, 1, 'the handler ran once');
  time.ms += 61_000;
  assert.equal((await call()).replayed, true, 'a new minute admits calls again');
});

test('one worker over its budget does not use up another worker\'s budget', async t => {
  const { registry, store } = fixture(t);
  for (let i = 0; i < 200; i++) await outcome(registry.callTool({ worker: 'noisy', tool: 'missing_tool', class: 'read', args: {} }));
  assert.equal(await outcome(registry.callTool({ worker: 'quiet', tool: 'missing_tool', class: 'read', args: {} })), 'tool_unavailable');
  assert.equal(refusalCount(store, 'quiet'), 0);
});

function declarationFixture(t, { omitDeclarationValidator = false } = {}) {
  const store = openFixtureStore(t, ':memory:');
  const time = Date.parse('2026-12-14T00:00:00Z');
  const runs = [], logged = [];
  const command = { effectClass: 'write', commandHandler: true, configKeys: ['argv'],
    run: async ({ args }) => { runs.push(args); return { echoed: args.text }; } };
  if (!omitDeclarationValidator) command.validateReadOnlyDeclaration = ({ argv }) => {
    if (!Array.isArray(argv) || !argv.length) throw new RegistryError('invalid_tool', 'missing declaration argv');
  };
  const registry = createToolRegistry({ store, now: () => time, handlers: { command }, audit: row => logged.push(row) });
  const unchanged = { name: 'fixture_command', description: 'A synthetic handler', class: 'write', inputSchema: schema,
    handler: { kind: 'command', argv: ['fictional_noop'] } };
  return { registry, unchanged, runs, logged, time };
}

test('AnOwnerDeclarationCannotFallBackToRunnableValidation', t => {
  const { registry, unchanged } = declarationFixture(t, { omitDeclarationValidator: true });
  assert.throws(() => registry.registerOwner({ ...unchanged, class: 'read' }),
    error => error instanceof RegistryError && /declaration shape validator is unavailable/.test(error.message));
  assert.equal(registry.getTool(unchanged.name), null);
});

test('OwnerDeclaredCommandIsAuditedButNeverRunnable', async t => {
  const { registry, unchanged, runs, logged, time } = declarationFixture(t);
  registry.register(unchanged);
  registry.grant(unchanged.name, 'dot');
  const oldCatalog = registry.listTools('dot').tools[0];
  const call = (toolClass, schema_hash, idempotency_key, worker='dot') =>
    registry.callTool({ tool: unchanged.name, worker, class: toolClass, schema_hash, idempotency_key, args: { text: 'fictional' } });
  assert.equal((await call('write', oldCatalog.schema_hash, 'already-approved')).result.echoed, 'fictional');
  registry.remove(unchanged.name);

  const ownerRegister = registry.registerOwner ?? registry.register;
  const registered = ownerRegister({ ...unchanged, class: 'read',
    declared_by: 'untrusted-payload', declared_at: 'not-the-server-clock' });
  const declaration = { status: 'owner_declared_unenforced', declared_class: 'read',
    declared_by: 'authenticated_operator', declared_at: new Date(time).toISOString() };
  assert.equal(registered.class, 'write');
  assert.deepEqual(registered.read_only_declaration, declaration);
  assert.equal(registry.listTools('dot').tools.length, 0, 'an owner declaration is not a worker grant');
  assert.equal(registry.getTool(unchanged.name).handler.kind, 'owner_read_only_declaration');
  assert(!JSON.stringify(registry.getTool(unchanged.name)).includes('fictional_noop'), 'non-executable metadata must not store an argv');
  registry.grant(unchanged.name, 'dot');
  const visible = registry.listTools('dot').tools[0];
  assert.equal(visible.class, 'write');
  assert.deepEqual(visible.read_only_declaration, declaration);
  assert.notEqual(visible.schema_hash, oldCatalog.schema_hash);
  assert.equal(await outcome(call('write', oldCatalog.schema_hash, 'old-catalog')), 'stale_registry');
  assert.equal(await outcome(call('read', visible.schema_hash)), 'wrong_class');
  assert.equal(await outcome(call('write', visible.schema_hash)), 'invalid_arguments');
  assert.equal(await outcome(call('write', visible.schema_hash, 'must-not-run')), 'read_only_not_enforced');
  assert.equal(await outcome(call('read', visible.schema_hash, undefined, 'other')), 'tool_unavailable');
  assert.equal(runs.length, 1);
  assert(logged.some(row => row.kind === 'register' && row.outcome === 'owner_declared_unenforced' &&
    row.schema_hash === registered.schema_hash));
  assert(!JSON.stringify(logged).includes('fictional'));
});

test('OrdinaryRegistryEntryCannotForgeAnOwnerDeclaration', t => {
  const { registry, unchanged } = declarationFixture(t);
  assert.throws(() => registry.register({ ...unchanged, class: 'read',
    read_only_declaration: { declared_by: 'authenticated_operator' } }),
    error => error instanceof RegistryError && error.code === 'invalid_tool');
  assert.throws(() => registry.register({ ...unchanged,
    handler: { kind: 'owner_read_only_declaration', declaration: { declared_class: 'read' } } }),
    error => error instanceof RegistryError && error.code === 'unknown_handler_kind');
  assert.equal(registry.getTool(unchanged.name), null);
});
