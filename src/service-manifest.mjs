// The install manifest: which unit files Dalan wrote, and their fingerprints, so a later install or update can tell a hand edit
// from its own output. Drop-in directories (*.service.d/*.conf) belong to the owner and are never recorded or checked.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const MANIFEST_SCHEMA = 1;
// null: the file is gone (the owner removed it). A sentinel: something is there that is not a plain readable file, which is never "removed".
export const NOT_REGULAR = 'not-a-regular-file', UNREADABLE = 'unreadable';
const fingerprint = file => {
  try {
    const info = fs.lstatSync(file);
    return info.isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : NOT_REGULAR;
  } catch (error) { return error.code === 'ENOENT' ? null : UNREADABLE; }
};
const isDropIn = name => /\.d$/.test(path.dirname(name)) || name.endsWith('.conf') || name.includes('.service.d');

// names: the file names Dalan generated in unitDir. The fingerprint is of what is on disk now.
export function managedEntries(unitDir, names) {
  return [...new Set(names)].filter(name => !isDropIn(name)).sort()
    .map(name => ({ id: name, path: path.join(unitDir, name), sha256: fingerprint(path.join(unitDir, name)) }))
    .filter(entry => entry.sha256 !== null && entry.sha256 !== NOT_REGULAR && entry.sha256 !== UNREADABLE);
}

// Replace or add entries by id.
export function mergeManagedEntries(existing, fresh) {
  const byId = new Map((existing ?? []).map(entry => [entry.id, entry]));
  for (const entry of fresh) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// `dalan service workspace on|off` turns this one setting in the service file, and releases up to 0.9.120 did not record the new
// fingerprint. So a file that differs from its fingerprint in this setting only is still Dalan's own.
const workspaceSetting = /((?:^|\n)Environment=DALAN_ENABLE_WORKSPACE=|<key>DALAN_ENABLE_WORKSPACE<\/key>\s*<string>)([01])(?=\r?\n|<\/string>|$)/;
function onlyWorkspaceTurned(entry) {
  const text = fs.readFileSync(entry.path, 'latin1');
  const turned = text.replace(workspaceSetting, (_, before, flag) => `${before}${flag === '1' ? '0' : '1'}`);
  return turned !== text && createHash('sha256').update(turned, 'latin1').digest('hex') === entry.sha256;
}

// 'unrecorded': the receipt predates the manifest, so nothing can be compared. Never a mismatch.
export function verifyManagedEntries(receipt) {
  if (!Array.isArray(receipt?.managed_entries)) return { status: 'unrecorded', drifted: [] };
  const drifted = [];
  for (const entry of receipt.managed_entries) {
    if (isDropIn(entry.path ?? '')) continue;
    const actual = fingerprint(entry.path);
    const readable = actual !== null && actual !== NOT_REGULAR && actual !== UNREADABLE;
    if (actual !== entry.sha256 && !(readable && onlyWorkspaceTurned(entry))) drifted.push({ id: entry.id, path: entry.path, expected: entry.sha256, actual });
  }
  return { status: drifted.length ? 'drift' : 'ok', drifted };
}

// A hand edit is an entry that is present and differs, including a link, folder or unreadable file in its place. Only a file that is gone has nothing left to overwrite.
export const handEdited = verification => verification.drifted.filter(entry => entry.actual !== null);

export const driftRefusal = entry => `managed_entry_drift: ${entry.path} was changed by hand; restore it or remove it, then run install again`;
