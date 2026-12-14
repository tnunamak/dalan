import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acquireAsOwner, asFiles, untrusted } from './as-files.mjs';
import { AsStore, openAsValue } from './as-store.mjs';

export const REVOKE_KINDS = ['workers', 'requesters'];
const unknown = reason => ({ unknown: true, reason });

// Read-only: lists the worker connections and requester clients that stay authorized. It takes no lock and writes nothing.
// A store it cannot read gives `unknown` with a reason for both kinds, never an empty list.
export function readRolesLeftActive(configDir) {
  const { db: file } = asFiles(configDir);
  const both = reason => ({ workers: unknown(reason), requesters: unknown(reason) });
  if (!fs.existsSync(file)) return both(`${file} is missing`);
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const workers = db.prepare('SELECT worker FROM connections WHERE revoked_at IS NULL ORDER BY worker').all().map(row => row.worker);
    const ids = db.prepare('SELECT client_id FROM static_clients ORDER BY client_id').all().map(row => row.client_id);
    let key = null;
    const sealed = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='as_storage_meta'").get();
    if (sealed) {
      try { key = fs.readFileSync(path.join(configDir, 'as-storage.key')); } catch { /* names stay as IDs */ }
    }
    const requesters = ids.map(id => {
      if (!sealed || !key) return id;
      try {
        const row = db.prepare("SELECT payload FROM oidc WHERE model='Client' AND id=?").get(id);
        const name = untrusted(JSON.parse(openAsValue(key, row.payload, `oidc:Client:${id}`)).client_name);
        return name || id;
      } catch { return id; }
    });
    return { workers, requesters };
  } catch (error) {
    return both(`the authorization store could not be read: ${error.message}`);
  } finally { db?.close(); }
}

// Revoke exactly the chosen kinds through the store's own paths, under the AS owner lock. The service must already be stopped.
export function revokeRoles(configDir, kinds) {
  const owner = acquireAsOwner(configDir);
  let store;
  try {
    store = new AsStore(asFiles(configDir).db);
    const revoked = {};
    if (kinds.includes('workers')) {
      revoked.workers = [];
      for (const connection of store.connections().filter(c => c.revoked_at === null)) {
        store.revokeGrant(connection.grant_id, 'owner_revoked');
        revoked.workers.push(connection.worker);
      }
    }
    if (kinds.includes('requesters')) {
      revoked.requesters = [];
      for (const row of store.clientRows().filter(r => r.is_static)) {
        store.removeStaticClient(row.client_id);
        revoked.requesters.push(untrusted(row.metadata.client_name) || row.client_id);
      }
    }
    return revoked;
  } finally { try { store?.db.close(); } finally { owner.release(); } }
}
