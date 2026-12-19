import path from 'node:path';
import { acquirePrivateLock } from './service-update-lock.mjs';

const busy = 'a prepared store attribution or standalone prune is already running';

// Keep the same lock across the ownership decision and each destructive step.
// Older binaries do not know this lock; it is not a mixed-version fence.
export function acquirePreparedRetention(base) {
  try { return acquirePrivateLock(path.join(base,'.prepared-retention.sqlite'),busy); }
  catch (error) { if (error.message === busy) return null; throw error; }
}
