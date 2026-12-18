import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Store } from './store.mjs';

test('readiness refuses a late success from a probe that ignored its timeout', async () => {
  // Exercise the production helper on both revisions without starting a service.
  const source = readFileSync(new URL('./service-update.mjs', import.meta.url), 'utf8');
  const helper = source.match(/async function probeReady\([\s\S]*?\n}/)?.[0];
  assert.ok(helper);
  let now = 0;
  // Supply the helper's per-attempt cap as well as its clock; the fixture's caller budget is smaller.
  const probeReady = new Function(
    'performance', 'setTimeout', 'clearTimeout', 'HEALTH_PROBE_ATTEMPT_TIMEOUT_MS', helper + '\nreturn probeReady;',
  )(
    { now: () => now }, () => 1, () => {}, 1000,
  );
  await assert.rejects(probeReady(async () => { now = 80; return {}; }, '/fixture', {}, 20),
    /service health check timed out/);
});

test('failed connection retirement cannot be reported as successful single-row cleanup', () => {
  const primary = new Error('retirement transaction failed');
  let single = 0;
  const fake = {
    subscriptionConnection: () => ({ builtin: true, connection_id: 'fixture' }),
    connectionIsLive: () => false,
    retireConnectionSubscriptions() { throw primary; },
    retireSubscription() { single++; return ['this one row']; },
  };
  assert.throws(() => Store.prototype.retireUnusableSubscription.call(fake, { id: 'fixture' }), error => error === primary);
  assert.equal(single, 0);
});
