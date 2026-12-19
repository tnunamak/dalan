// Optional local operator adapter. Nothing registers a timer, a network
// receiver or a tool route here. A caller with an independently authorized
// operator sink can run it without the main Store or its writer lease.
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, createSecretKey } from 'node:crypto';
import { latestBackupWitness } from './restore-witness.mjs';
import { NotifyLedger } from './notify-ledger.mjs';

const opaque = /^[a-z0-9][a-z0-9-]{0,79}$/u;
const backupFailures = new Set(['backup_failed', 'backup_exists', 'no_database', 'owner_key_required', 'witness_unavailable']);
const unavailable = () => ({ status: 'unavailable' });
const unverified = () => ({ status: 'backup_monitor_unverified' });
const safeTick = v => Number.isSafeInteger(v) && v >= 0;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const own = stat => typeof process.getuid !== 'function' || stat.uid === BigInt(process.getuid());
const privateReceipt = stat => stat.isFile() && (stat.mode & 0o7777n) === 0o600n && stat.nlink === 1n && own(stat);
const privateDirectory = stat => stat.isDirectory() && (stat.mode & 0o7777n) === 0o700n && own(stat);

function openLocalLedger(dir) {
  const parent = fs.lstatSync(dir, { bigint: true });
  if (!privateDirectory(parent) || !fs.constants.O_NOFOLLOW) throw new Error('unsafe receipt directory');
  const file = path.join(dir, 'backup-alert-receipts.db');
  const flags = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  let fd;
  try { fd = fs.openSync(file, flags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    fd = fs.openSync(file, flags);
  }
  let ledger;
  try {
    const held = fs.fstatSync(fd, { bigint: true });
    const verify = () => {
      const named = fs.lstatSync(file, { bigint: true });
      const currentParent = fs.lstatSync(dir, { bigint: true });
      if (!privateReceipt(held) || !privateReceipt(named) || !sameFile(held, named) ||
          !privateDirectory(currentParent) || !sameFile(parent, currentParent)) throw new Error('unsafe receipt custody');
    };
    // SQLite still opens a pathname. Use a dedicated directory trusted against
    // same-UID writers; the checks reject observed swaps, not hostile same-UID races.
    verify();
    ledger = new NotifyLedger(file);
    verify();
    return ledger;
  } catch (error) {
    ledger?.close();
    throw error;
  } finally { fs.closeSync(fd); }
}

function callBounded(publish, alert, timeoutMs) {
  const ctl = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('backup alert acceptance unconfirmed'));
      ctl.abort();
    }, timeoutMs);
  });
  // Only literal true proves acceptance; only literal false proves rejection.
  // A void return, exception or timeout never authorizes retry.
  const attempt = Promise.resolve().then(() => publish(alert, { signal: ctl.signal }))
    .catch(() => { throw new Error('backup alert acceptance unconfirmed'); });
  return Promise.race([deadline, attempt]).finally(() => clearTimeout(timer));
}

export function createBackupAlertMonitor({ enabled = false, operatorCapability, witnessRoot, homeId, maxAgeMs,
  receiptDir, incidentKey, publish, now = Date.now, timeoutMs = 5_000 } = {}) {
  if (!enabled) return { routing: 'adapter_only', check: () => ({ status: 'disabled' }), failed: () => ({ status: 'disabled' }) };
  if (typeof operatorCapability !== 'symbol' || !/^[a-f0-9]{16}$/.test(homeId ?? '') || !safeTick(maxAgeMs) || !maxAgeMs
      || typeof witnessRoot !== 'string' || !path.isAbsolute(witnessRoot)
      || typeof receiptDir !== 'string' || !path.isAbsolute(receiptDir)
      || typeof now !== 'function' || !safeTick(timeoutMs) || timeoutMs < 1 || timeoutMs > 5_000
      || (publish !== undefined && (typeof publish !== 'function' || !(incidentKey instanceof Uint8Array) || incidentKey.byteLength !== 32))) throw new TypeError('invalid backup monitor binding');
  // The independently authorized caller supplies one stable, dedicated secret
  // for the receipt directory. Changing it requires explicit receipt migration.
  const key = publish ? createSecretKey(incidentKey) : null;
  let observed = 0;

  async function send(code, identity, fields) {
    // A local typed observation and a receiver's acceptance are distinct.
    if (!publish) return { ...unverified(), code, ...(fields.reason ? { reason: fields.reason } : {}) };
    const incidentId = `backup_${createHmac('sha256', key).update(JSON.stringify([homeId, code, identity])).digest('hex')}`;
    const alert = Object.freeze({ code, audience: 'operator', incident_id: incidentId, ...fields });
    let ledger, invoked = false;
    try { ledger = openLocalLedger(receiptDir); }
    catch { return { ...unverified(), code }; }
    try {
      await ledger.send('backup-operator', code, incidentId, () => {
        invoked = true;
        return callBounded(publish, alert, timeoutMs);
      });
      // A cached acceptance proves the incident, not a newly reconstructed payload
      // (for example due_ms after the operator changes the age threshold).
      return invoked ? { status: 'accepted_by_sink', receipt: alert } :
        { status: 'previously_accepted_by_sink', code, incident_id: incidentId };
    } catch (error) {
      if (error?.notifyOutcome === 'not_accepted') return { status: 'backup_alert_not_accepted', code, incident_id: incidentId };
      return { status: 'backup_alert_unconfirmed', code, incident_id: incidentId,
        operator_action: 'reconcile_sink_acceptance_before_retry' };
    } finally { ledger.close(); }
  }

  const unknown = (reason, generation = null) =>
    send('backup_monitor_unverified', [reason, generation], { reason });

  return {
    routing: 'adapter_only',
    async check(capability) {
      if (capability !== operatorCapability) return unavailable();
      let record, time;
      try { time = now(); } catch { return unknown('clock_unverified'); }
      if (!safeTick(time) || time < observed) return unknown('clock_unverified');
      try { record = latestBackupWitness(witnessRoot, homeId); }
      catch (error) {
        return unknown(error?.code === 'restore_unverified' && error.reason === 'restore_witness_missing' ? 'witness_missing' : 'witness_unverified');
      }
      if (!record) return unknown('backup_not_in_retained_witness');
      const at = Date.parse(record.at), generation = record.witness_generation;
      if (!safeTick(at) || !safeTick(generation) || !generation || !safeTick(at + maxAgeMs))
        return unknown('witness_unverified');
      if (time < at) return unknown('clock_unverified', generation);
      observed = time;
      const due = at + maxAgeMs;
      if (time < due) return { status: 'backup_fresh', checkpoint_generation: generation };
      return send('backup_overdue', [generation], { checkpoint_generation: generation, due_ms: due });
    },
    // Authenticated local scheduler call after a typed failure from the
    // actual backup command. No exception text, job, copy path or key enters the route.
    async failed(capability, failure) {
      if (capability !== operatorCapability) return unavailable();
      if (!failure || typeof failure.attemptId !== 'string' || !opaque.test(failure.attemptId)
          || !backupFailures.has(failure.errorCode)) return unverified();
      return send('backup_failed', [failure.attemptId, failure.errorCode], { error_code: failure.errorCode });
    },
  };
}
