// Read-only view of the versioned receipt atomically published by service install.
// A receipt is historical evidence, not liveness, approval, or managed readiness.
import fs from 'node:fs';
import path from 'node:path';
import { observeServiceHome, storageObservationRecord } from './home-storage.mjs';
import { defaultPath } from './paths.mjs';
import { matchesStoredServiceHome, serviceHomeDirectoryDigest } from './service-home-binding.mjs';
import { verifyManagedEntries } from './service-manifest.mjs';
import { installPlanBindingMatches } from './service-plan-binding.mjs';

const maxReceiptBytes = 64 * 1024;
const report = (installation, reason) => ({
  schema_version: 1, installation, reason, runtime: 'not-checked', managed_readiness: 'unqualified',
});
const unknown = reason => report('unknown', reason);
const owned = stat => typeof process.getuid !== 'function' || stat.uid === process.getuid();
const stat = entry => fs.lstatSync(entry, { throwIfNoEntry: false });
const privateDirectory = (entry, info) => info.isDirectory() && owned(info) &&
  (info.mode & 0o022) === 0 && fs.realpathSync(entry) === entry;

export function readServiceReadiness(home) {
  if (!home) return unknown('no-bridge-home');
  const missing = () => unknown('installer-record-missing');
  const unusable = () => unknown('installer-record-unusable');
  let fd;
  try {
    const homeStat = stat(home);
    if (!homeStat) return missing();
    if (!privateDirectory(home, homeStat)) return unusable();
    const config = path.join(home, '.config'), configStat = stat(config);
    if (!configStat) return missing();
    if (!privateDirectory(config, configStat)) return unusable();
    // Match the installer's existing choice of current/legacy config root.
    // Do not merge roots or read any other configuration or data file.
    const file = defaultPath(home, '.config/dot-bridge', 'service-install.json');
    const parent = path.dirname(file), parentStat = stat(parent);
    if (!parentStat) return missing();
    if (!privateDirectory(parent, parentStat)) return unusable();
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || !owned(info) || (info.mode & 0o777) !== 0o600 || info.size > maxReceiptBytes) return unusable();
    const buffer = Buffer.alloc(maxReceiptBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > maxReceiptBytes) return unusable();
    const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
    if (receipt?.schema_version !== 1 || receipt.home !== home || typeof receipt.unit !== 'string' ||
        !receipt.unit || (receipt.enrollment_pending !== undefined && typeof receipt.enrollment_pending !== 'boolean') ||
        (receipt.install_phase !== undefined && !['prepared', 'completed'].includes(receipt.install_phase))) return unusable();
    if (Object.hasOwn(receipt, 'install_home_sha256') &&
        !matchesStoredServiceHome(receipt, serviceHomeDirectoryDigest(home, parent))) return unknown('installer-home-binding-mismatch');
    if (!installPlanBindingMatches(receipt)) return unknown('installer-plan-binding-mismatch');
    const manifest = verifyManagedEntries(receipt);
    const recorded = (installation, reason) => ({ ...report(installation, reason), managed_entries: manifest.status,
      ...(manifest.drifted.length ? { managed_entries_drifted: manifest.drifted.map(entry => entry.path) } : {}) });
    if (receipt.enrollment_pending) return recorded('enrollment-pending', 'installer-enrollment-pending');
    if (receipt.install_phase === 'prepared') return recorded('prepared', 'installer-install-prepared');
    if (receipt.install_phase === 'completed') return recorded('completed', 'installer-install-completed');
    return recorded('recorded', 'installer-record-present');
  } catch (error) {
    return error.code === 'ENOENT' ? missing() : unusable();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// `dalan doctor --readiness` adds where the home lives. Read-only (statfs and lstat). When storage is not supported-and-observed,
// the reason names it and the install record's own reason moves to `installer_reason`; readiness stays unqualified in every case.
export function withHomeStorage(result, home, observe = observeServiceHome) {
  if (!home) return { ...result, home_storage: null };
  let observed;
  try { observed = observe(home); } catch { observed = { fstype: 'unknown', sync_markers: [], supported: 'unknown', reason: 'the storage could not be observed' }; }
  const home_storage = storageObservationRecord(observed);
  if (home_storage.supported === true) return { ...result, home_storage };
  return { ...result, home_storage, installer_reason: result.reason,
    reason: home_storage.supported === false ? 'home-storage-unsupported' : 'home-storage-not-observed', ...(observed.reason ? { storage_reason: observed.reason } : {}) };
}

export function formatServiceReadiness(result) {
  const detail = {
    'no-bridge-home': 'No bridge home is selected. Set DALAN_HOME or select the service’s saved home.',
    'installer-record-missing': 'No install record was found in the selected bridge home.',
    'installer-record-unusable': 'The install record is invalid, unreadable, or not a private file for this bridge home.',
    'installer-enrollment-pending': 'The install record says enrollment is pending.',
    'installer-home-binding-mismatch': 'The install record belongs to a different local home or configuration directory.',
    'installer-plan-binding-mismatch': 'The install record no longer matches its recorded setup plan.',
    'installer-install-prepared': 'Service setup was prepared, but the installer has not recorded completion.',
    'installer-install-completed': 'The installer recorded successful setup for this bridge home.',
    'home-storage-unsupported': 'This bridge home is on network or synced storage, which cannot keep it safe. Move it to a local, unsynced disk with dalan service install --home NEW and restore from a backup.',
    'home-storage-not-observed': 'Whether this bridge home is on local, unsynced storage could not be observed. Check by hand that it is.',
    'installer-record-present': 'A legacy service install record is present without a completion milestone.',
  };
  return `${detail[result.reason]} Running state was not checked. Managed readiness is unqualified.`;
}
