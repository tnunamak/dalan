// Test-only: test fixtures name a consumer for the jobs they submit (v3 lines 35 and 178 require one).
// A product submit always names its consumer: the server computes it at admission (consumerAtAdmission) and a pull
// child carries its order's. Only a test fixture reaches Store.submitInTransaction with a null consumer, and the Store
// then records the job as unnamed-legacy, which from W1_LEGACY_ADMISSION_CUTOVER_RELEASE gets no claim. The shared test environment
// (scripts/test-runner-env.mjs, read by the CI runner and the bridge verify check) preloads fixture-consumer-preload.mjs, which applies nameFixtureConsumer to the Store, so a
// fixture's new job is named FIXTURE_CONSUMER instead. A test of the legacy path passes UNNAMED_LEGACY explicitly.
export const FIXTURE_CONSUMER = 'owner-digest';
export const FIXTURE_ACTION = 'Read the fixture result.';

// Where Store.submit takes its consumer and action arguments, read from the method's own parameter list.
export function consumerArgs(Store) {
  const source = (Store.prototype.submitInTransaction.unwrapped ?? Store.prototype.submitInTransaction).toString();
  const params = source.slice(source.indexOf('(') + 1, source.indexOf(') {')).split(',').map(p => p.split('=')[0].trim());
  const consumerAt = params.indexOf('consumer'), actionAt = params.indexOf('action'), inheritedAt = params.indexOf('inheritedOwnerHash');
  if (consumerAt < 0 || actionAt < 0) throw new Error('fixture consumer: Store.submitInTransaction no longer takes consumer and action');
  return { consumerAt, actionAt, inheritedAt };
}

// Store.submit arguments that name this consumer explicitly, for a test that means the legacy path (UNNAMED_LEGACY).
export function withConsumer(Store, args, consumer) {
  const { consumerAt } = consumerArgs(Store);
  const full = [...args];
  while (full.length < consumerAt) full.push(undefined);
  full[consumerAt] = consumer;
  return full;
}

export function nameFixtureConsumer(Store) {
  const original = Store?.prototype?.submitInTransaction;
  // An older release's store.mjs (upgrade and migration tests load one) predates named consumers: it has no
  // submitInTransaction, or one without consumer and action. It cannot record a consumer, so leave it unchanged.
  if (typeof original !== 'function' || original.unwrapped) return;
  const head = original.toString().split(') {')[0];
  if (!/\bconsumer\b/.test(head) || !/\baction\b/.test(head)) return;
  const { consumerAt, actionAt, inheritedAt } = consumerArgs(Store);
  const named = function submitInTransaction(...args) {
    // Policy work (a pull child, inheritedOwnerHash set) carries its order's consumer; naming it here would hide an order
    // admitted with none, which the product must refuse (R-13).
    if (inheritedAt >= 0 && args[inheritedAt]) return original.apply(this, args);
    // A retry of an admitted request keeps what it was admitted with (consumer_changed otherwise).
    if (args[consumerAt] == null && !this.db.prepare('SELECT 1 FROM assignments WHERE request_id=?').get(args[0]?.request_id)) {
      args[consumerAt] = FIXTURE_CONSUMER;
      if (args[actionAt] == null) args[actionAt] = FIXTURE_ACTION;
    }
    return original.apply(this, args);
  };
  named.unwrapped = original;
  Store.prototype.submitInTransaction = named;
}
