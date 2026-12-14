// Owner grant expiry: a time-boxed grant works, then refuses exactly like an absent grant
// (the registry log alone says grant_expired), list shows age/expiry, and regranting extends it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { createToolRegistry, parseGrantDurationMs, RegistryError } from '../src/tool-registry.mjs';

const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
let keys = 0;
function fixture() {
  const store = new Store(':memory:');
  const time = { ms: Date.parse('2026-12-14T00:00:00Z') };
  const registry = createToolRegistry({ store, now: () => time.ms,
    handlers: { echo: { run: async ({ args }) => ({ echoed: args }) } } });
  registry.register({ name: 'echo_tool', description: 'echo', inputSchema: schema, class: 'read', handler: { kind: 'echo' } });
  const hash = () => registry.listTools('dot').tools.find(t => t.name === 'echo_tool')?.schema_hash;
  const call = () => registry.callTool({ worker: 'dot', tool: 'echo_tool', class: 'read',
    args: { text: 'x' }, schema_hash: hash(), idempotency_key: `k-${keys++}` });
  const log = () => store.db.prepare("SELECT outcome FROM tool_registry_log WHERE kind='call' ORDER BY id").all().map(r => r.outcome);
  return { store, registry, time, call, log };
}

test('duration parsing accepts s/m/h/d/w and refuses the rest', () => {
  assert.equal(parseGrantDurationMs('2h'), 7_200_000);
  assert.equal(parseGrantDurationMs('7d'), 604_800_000);
  for (const bad of ['0h', '-1d', '2', 'h', '2y', '', 2, null])
    assert.throws(() => parseGrantDurationMs(bad), e => e instanceof RegistryError && e.code === 'invalid_tool');
});

test('call before expiry works; after expiry it is refused as absent, logged grant_expired; regrant extends', async () => {
  const { registry, time, call, log } = fixture();
  const granted = registry.grant('echo_tool', 'dot', undefined, { for: '2h' });
  assert.equal(granted.expires_at, '2026-12-14T02:00:00.000Z');
  assert.equal((await call()).ok, true);

  time.ms += 3_600_000; // one hour in: list shows granted_at, expires_at and age
  const listed = registry.list().find(t => t.name === 'echo_tool');
  assert.deepEqual(listed.grants, [{ worker: 'dot', granted_at: '2026-12-14T00:00:00.000Z',
    expires_at: '2026-12-14T02:00:00.000Z', age_seconds: 3600, expired: false }]);
  assert.equal(registry.listGrants()[0].age_seconds, 3600);
  assert.equal((await call()).ok, true);

  time.ms += 3_600_001; // past expiry: same refusal as no grant, no listing
  assert.deepEqual(registry.listTools('dot').tools, []);
  await assert.rejects(call(), e => e instanceof RegistryError && e.code === 'tool_unavailable' && e.message === 'tool unavailable');
  assert.equal(log().at(-1), 'grant_expired');
  assert.equal(registry.list()[0].grants[0].expired, true);

  const extended = registry.grant('echo_tool', 'dot', undefined, { for: '7d' }); // regrant extends
  assert.equal(extended.expires_at, new Date(time.ms + 604_800_000).toISOString());
  assert.equal((await call()).ok, true);
});

test('a grant with no duration never expires, and an existing grant keeps no expiry', async () => {
  const { store, registry, time, call } = fixture();
  registry.grant('echo_tool', 'dot');
  assert.equal(store.db.prepare('SELECT expires_at FROM tool_grants').get().expires_at, null);
  time.ms += 365 * 86_400_000;
  assert.equal((await call()).ok, true);
  assert.equal(registry.list()[0].grants[0].expires_at, null);
});
