// Optional local operator adapter. Nothing registers a timer, a network
// receiver or a tool route here. A caller with an independently authorized
// operator sink can run it without the main Store or its writer lease.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { latestBackupWitness } from './restore-witness.mjs';
import { NotifyLedger } from './notify-ledger.mjs';

const opaque = /^[a-z0-9][a-z0-9-]{0,79}$/u;
const backupFailures = new Set(['backup_failed', 'backup_exists', 'no_database', 'owner_key_required', 'witness_unavailable']);
const unavailable = () => ({ status: 'unavailable' });
const unverified = () => ({ status: 'backup_monitor_unverified' });
const safeTick = v => Number.isSafeInteger(v) && v >= 0;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function callBounded(publish, alert, timeoutMs) {
  const ctl = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(new Error('backup alert acceptance unconfirmed'));
    }, timeoutMs);
  });
  return Promise.race([deadline, Promise.resolve().then(() => publish(alert, { signal: ctl.signal }))])
    .finally(() => clearTimeout(timer));
}

export function createBackupAlertMonitor({ enabled = false, operatorCapability, witnessRoot, homeId, maxAgeMs,
  receiptDir, publish, now = Date.now, timeoutMs = 5_000 } = {}) {
  if (!enabled) return { check: () => ({ status: 'disabled' }), failed: () => ({ status: 'disabled' }) };
  if (typeof operatorCapability !== 'symbol' || !/^[a-f0-9]{16}$/.test(homeId ?? '') || !safeTick(maxAgeMs) || !maxAgeMs
      || typeof witnessRoot !== 'string' || !path.isAbsolute(witnessRoot)
      || typeof receiptDir !== 'string' || !path.isAbsolute(receiptDir)
      || typeof now !== 'function' || !safeTick(timeoutMs) || timeoutMs < 1 || timeoutMs > 5_000
      || (publish !== undefined && typeof publish !== 'function')) throw new TypeError('invalid backup monitor binding');
  let observed = 0;

  async function send(code, identity, fields) {
    // A local typed observation and a receiver's acceptance are distinct.
    if (!publish) return { ...unverified(), code };
    const incidentId = `backup_${digest([homeId, code, identity])}`;
    const alert = Object.freeze({ code, audience: 'operator', incident_id: incidentId, ...fields });
    let ledger;
    try {
      const parent = fs.lstatSync(receiptDir);
      if (!parent.isDirectory() || (parent.mode & 0o777) !== 0o700
          || (typeof process.getuid === 'function' && parent.uid !== process.getuid())) return { ...unverified(), code };
      const file = path.join(receiptDir, 'backup-alert-receipts.db');
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (current && (!current.isFile() || current.nlink !== 1 ||
          (typeof process.getuid === 'function' && current.uid !== process.getuid()))) return { ...unverified(), code };
      ledger = new NotifyLedger(file);
    } catch {
      return { ...unverified(), code };
    }
    try {
      await ledger.send('backup-operator', code, incidentId, () => callBounded(publish, alert, timeoutMs));
      return { status: 'accepted_by_sink', receipt: alert };
    } catch (error) {
      // The independent ledger keeps ambiguous acceptance pending; a later
      // poll cannot redo it simply because the main Store held no receipt.
      return { status: error?.notifyOutcome === 'not_accepted' ? 'backup_alert_not_accepted' : 'backup_alert_unconfirmed',
        code, incident_id: incidentId };
    } finally { ledger.close(); }
  }

  return {
    async check(capability) {
      if (capability !== operatorCapability) return unavailable();
      let record, time;
      try { record = latestBackupWitness(witnessRoot, homeId); time = now(); }
      catch { return unverified(); }
      const at = Date.parse(record?.at), generation = record?.witness_generation;
      if (!safeTick(time) || time < observed || !safeTick(at) || time < at || !safeTick(generation) || !generation
          || !safeTick(at + maxAgeMs)) return unverified();
      observed = time;
      const due = at + maxAgeMs;
      if (time < due) return { status: 'backup_fresh', checkpoint_generation: generation };
      return send('backup_overdue', [generation, due], { checkpoint_generation: generation, due_ms: due });
    },
    // Authenticated local scheduler call after a typed failure from the
    // actual backup command. No exception text, job, copy path or key enters the route.
    async failed(capability, failure) {
      if (capability !== operatorCapability) return unavailable();
      if (!failure || typeof failure.attemptId !== 'string' || !opaque.test(failure.attemptId)
          || !backupFailures.has(failure.errorCode)) return unverified();
      return send('backup_failed', [failure.attemptId], {});
    },
  };
}
