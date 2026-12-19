// Observe where a Dalan home lives. v3 W6.4: canonical homes must be on supported local unsynced storage.
// Doctor and install report known markers and unsupported mounts where observable; lack of detection is not isolation evidence.
import fs from 'node:fs';
import path from 'node:path';
import { defaultPath } from './paths.mjs';

// Linux magic values from linux/magic.h. These filesystems cannot provide the local ownership guarantee.
export const UNSUPPORTED_FS_MAGIC = Object.freeze(new Map([
  [0x6969, 'nfs'],
  [0x517b, 'smb'],
  [0xff534d42, 'cifs'],
  [0xfe534d42, 'smb'],
  [0x65735546, 'fuse'],
]));

// Known local, durable filesystems (linux/magic.h and statfs(2)). A magic not listed here, tmpfs and overlayfs included, is not proved local:
// it is observed as unknown, and unknown is never supported.
export const LOCAL_FS_MAGIC = Object.freeze(new Map([
  [0xef53, 'ext'], [0x58465342, 'xfs'], [0x9123683e, 'btrfs'], [0x2fc12fc1, 'zfs'],
  [0xf2f52010, 'f2fs'], [0xca451a4e, 'bcachefs'], [0x3153464a, 'jfs'], [0x52654973, 'reiserfs'],
]));

const SYNC_ENTRIES = [
  ['.dropbox', 'Dropbox'], ['.dropbox.cache', 'Dropbox'], ['.stfolder', 'Syncthing'],
];
const SYNC_SEGMENTS = new Map([
  ['Dropbox', 'Dropbox'], ['OneDrive', 'OneDrive'], ['Google Drive', 'Google Drive'], ['iCloud Drive', 'iCloud Drive'],
]);
const SYNC_SEGMENT_PAIRS = [['Library', 'Mobile Documents', 'iCloud Drive'], ['Library', 'CloudStorage', 'cloud storage provider']];

// lstat never follows a symlink: a link inside the path cannot make an outside folder look like ours.
const lstatExists = file => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;

// Resolve through the nearest existing ancestor, so the walk follows where the data really lives.
function physicalPath(dir) {
  const rest = [];
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    try { return path.join(fs.realpathSync(at), ...rest.reverse()); }
    catch (error) {
      // Do not walk past an unreadable component or a dangling link.
      if (error.code !== 'ENOENT' || lstatExists(at) || path.dirname(at) === at) throw error;
      rest.push(path.basename(at));
    }
  }
}

function syncMarkers(dir, exists) {
  const found = new Set();
  const resolved = physicalPath(dir);
  const segments = [...path.resolve(dir).split(path.sep), ...resolved.split(path.sep)].filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const name = SYNC_SEGMENTS.get(segments[i]);
    if (name) found.add(`path segment ${segments[i]} (${name})`);
    for (const [a, b, label] of SYNC_SEGMENT_PAIRS) {
      if (segments[i] === a && segments[i + 1] === b) found.add(`path segment ${a}/${b} (${label})`);
    }
  }
  for (let at = resolved; ; at = path.dirname(at)) {
    for (const [entry, label] of SYNC_ENTRIES) if (exists(path.join(at, entry))) found.add(`${entry} in ${at} (${label})`);
    if (exists(path.join(at, '.sync', 'ID'))) found.add(`.sync/ID in ${at} (Resilio Sync)`);
    if (path.dirname(at) === at) break;
  }
  return [...found];
}

// Portable protocol rule for a future SDK-backed descriptor probe. This has no
// production caller until the exact native helper and each shipped ABI qualify.
export function classifyDarwinHelperResult(output, before, after) {
  const unknown = { fstype:'unknown', supported:'unknown' };
  const id = value => typeof value === 'bigint' && value >= 0n;
  if (!id(before?.dev) || !id(before?.ino) || !id(after?.dev) || !id(after?.ino) ||
      before.dev !== after.dev || before.ino !== after.ino) return unknown;
  if (typeof output !== 'string' || output.length > 96) return unknown;
  // v1 emits exactly one closed ASCII frame. Reject extra fields, duplicate
  // keys and text diagnostics, rather than guessing what a different ABI meant.
  const match = /^\{"version":1,"type":"([a-z0-9_]{1,31})","local":(true|false)\}\n?$/.exec(output);
  if (!match || match[0].length !== output.length) return unknown;
  const [, type, local] = match;
  if (type === 'apfs' && local === 'true') return { fstype:'local', supported:true };
  if (['nfs','smbfs','fuse','fusefs','macfuse','osxfuse'].includes(type) && local === 'false')
    return { fstype:type, supported:false };
  return unknown;
}

function observeType(dir, platform, statfs) {
  // statfs needs an existing path: use the nearest existing ancestor of a home that is not created yet.
  let at = path.resolve(dir), stat = null;
  for (;;) {
    try { stat = statfs(at); break; } catch (error) {
      if (path.dirname(at) === at) break;
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') break;
      at = path.dirname(at);
    }
  }
  if (platform !== 'linux') return { fstype: 'unknown' };
  const type = stat ? Number(stat.type) >>> 0 : NaN;
  if (!Number.isFinite(type)) return { fstype: 'unknown' };
  if (UNSUPPORTED_FS_MAGIC.has(type)) return { fstype: UNSUPPORTED_FS_MAGIC.get(type), magic: type };
  return { fstype: LOCAL_FS_MAGIC.has(type) ? 'local' : 'unknown', magic: type };
}

export function observeHomeStorage(dir, { platform = process.platform, statfs = fs.statfsSync, exists = lstatExists } = {}) {
  const { fstype, magic } = observeType(dir, platform, statfs);
  let sync_markers;
  try { sync_markers = syncMarkers(dir, exists); }
  catch {
    return { path: dir, fstype, sync_markers: [], supported: 'unknown', inspection_failed: true,
      reason: `the physical path or sync markers of ${dir} could not be verified` };
  }
  let supported, reason;
  if (UNSUPPORTED_FS_MAGIC.has(magic)) {
    supported = false;
    reason = `${dir} is on ${fstype.toUpperCase()} storage, which is network or user-space mounted`;
  } else if (sync_markers.length) {
    supported = false;
    reason = `${dir} is inside synced storage (${sync_markers.join('; ')})`;
  } else if (fstype === 'unknown') {
    supported = 'unknown';
    reason = `the storage type of ${dir} could not be observed on ${platform}`;
  } else {
    supported = true;
    reason = `${dir} is on local storage with no sync marker found`;
  }
  return { path: dir, fstype, sync_markers, supported, reason };
}

export function homeStorageRefusal(observation) {
  if (observation.inspection_failed) return `home_storage_unverified: ${observation.reason}. Retry when the storage can be inspected.`;
  return observation.supported === false
    ? `home_storage_unsupported: ${observation.reason}. Use a home on a local, unsynced disk.` : null;
}

export const storageObservationRecord = o => ({ fstype: o.fstype, sync_markers: o.sync_markers, supported: o.supported });

// The worst observation stands: false beats unknown beats true.
export function worstObservation(dirs, options = {}) {
  const observe = options.observe ?? observeHomeStorage;
  const seen = dirs.map(dir => observe(dir, options));
  return seen.find(o => o.supported === false) ?? seen.find(o => o.inspection_failed) ?? seen.find(o => o.supported === 'unknown') ?? seen[0];
}

// A service home is observed at its root and at the data, config (keys, authorization database) and state roots; the worst observation stands.
export function observeServiceHome(home, options = {}) {
  return worstObservation([home, ...['.local/share/dot-bridge', '.config/dot-bridge', '.local/state/dot-bridge'].map(rel => defaultPath(home, rel))], options);
}
