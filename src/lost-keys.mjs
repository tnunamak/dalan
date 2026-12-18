import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// The one sentence an owner sees when keys are gone. It claims nothing about what earlier jobs did.
export const LOST_KEYS_SENTENCE = 'Without usable owner keys and a verified restore, missing originals cannot be recovered. Dalan cannot prove what earlier jobs did. Start a new home with a new issuer and pair workers and clients again.';
export const RECOVERY_NEW_HOME = 'new_home_required';

const hasTable = (db, name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;

// Read-only. Returns { lost, detail } when a database that needs a key has no key file, otherwise null. `lost` is false when the key file is
// missing and the database cannot be read to tell whether it needs one: that is not proof keys are lost, but it is not safe to go on either.
// It never creates, repairs or opens for writing anything.
export function findLostKeys({ dataRoot, configRoot }) {
  const probes = [
    [path.join(configRoot, 'as.sqlite'), path.join(configRoot, 'as-storage.key'), 'authorization storage key', db => hasTable(db, 'as_storage_meta')],
  ];
  const bridge = path.join(dataRoot, 'bridge.db');
  if (fs.existsSync(bridge)) {
    let real = bridge;
    try { real = fs.realpathSync(bridge); } catch { /* keep the given path */ }
    probes.push([bridge, path.join(`${real}.secrets`, 'storage.key'), 'subscription storage key',
      db => db.prepare('PRAGMA user_version').get().user_version >= 52 || hasTable(db, 'subscription_storage_meta')]);
  }
  for (const [file, keyFile, what, needsKey] of probes) {
    if (!fs.existsSync(file) || fs.existsSync(keyFile)) continue;
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      if (needsKey(db)) return { lost: true, detail: `${what} is missing: ${keyFile}` };
    } catch (error) { return { lost: false, detail: `cannot verify the ${what}: the database is unreadable (${error.message}); the key file is missing: ${keyFile}` }; }
    finally { db?.close(); }
  }
  return null;
}
