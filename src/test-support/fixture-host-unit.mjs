// Host-backed fixtures must not use a service name owned by a live bridge.
import { randomUUID } from 'node:crypto';

export function ensureFixtureHostUnitSuffix(env = process.env) {
  if (env.NODE_ENV === 'production') throw new Error('host fixtures must not run in production mode');
  return env.DALAN_HOST_CHECK_UNIT_SUFFIX ||= `fixture-${process.pid}-${randomUUID()}`;
}
