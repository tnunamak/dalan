#!/usr/bin/env node
// Read-only check of a restored home: `node restore-check.mjs DATA_ROOT CONFIG_ROOT [REQUEST_ID]`. It opens the databases
// read-only and decrypts what the bridge's own start would decrypt. It starts no server and no delivery loop and opens no network socket,
// so a restored webhook subscription or pending notice cannot be sent from here. It also never creates a key.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SubscriptionCodec } from './subscription-storage.mjs';
import { openAsValue } from './as-store.mjs';
import { SUPPORTED_SCHEMA_VERSION } from './store.mjs';
import { LOST_KEYS_SENTENCE, RECOVERY_NEW_HOME } from './lost-keys.mjs';

const fail = message => { process.stderr.write(`restore-check: ${message}\n`); process.exit(1); };
// `--live-config` says CONFIG_ROOT is the owner's own config folder of a service that has been stopped, not a detached copy. A service stopped with a
// signal leaves `-wal` and `-shm` beside its own stores; those are that store's normal state, so they are read (read-only) and not refused. A `-journal`
// is an unfinished write and still is.
const args = process.argv.slice(2), liveConfig = args.includes('--live-config');
const [dataRoot, configRoot, requestId, extra] = args.filter(arg => arg !== '--live-config');
if (!dataRoot || !configRoot || extra !== undefined || requestId?.startsWith('-')) fail('usage: restore-check.mjs [--live-config] DATA_ROOT CONFIG_ROOT [REQUEST_ID]');

// Lost keys cannot be repaired by the operator: say what that means, and give scripts a field to branch on.
const failLostKeys = detail => {
  process.stdout.write(`${JSON.stringify({ error: detail, recovery: RECOVERY_NEW_HOME })}\n`);
  fail(`${detail}. ${LOST_KEYS_SENTENCE}`);
};

function readKey(file, what) {
  if (!fs.existsSync(file)) failLostKeys(`${what} is missing: ${file}`);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) fail(`${what} must be a regular file with mode 0600: ${file}`);
  const key = fs.readFileSync(file);
  if (key.length !== 32) fail(`${what} is not 32 bytes: ${file}`);
  return key;
}
const hasTable = (db, name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;

const file = path.join(dataRoot, 'bridge.db');
if (!fs.existsSync(file)) fail(`no bridge.db in ${dataRoot}`);
// This diagnostic accepts the detached copies emitted by the backup recipe.
// A journal, WAL or shared-memory file may belong to state not represented
// by those exact copies. Never let SQLite interpret or clean it up here.
for (const [root, basename] of [[dataRoot, 'bridge.db'], [configRoot, 'as.sqlite'], [configRoot, 'workers-audit-checkpoint.sqlite']]) {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const name = basename + suffix;
    if (liveConfig && root === configRoot && suffix !== '-journal') continue;
    if (fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })) {
      fail(`archive-sqlite-sidecar: ${name}; use a fresh detached SQLite backup, not a live directory copy`);
    }
  }
}
const db = new DatabaseSync(file, { readOnly: true });
try {
  const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
  if (integrity !== 'ok') fail(`bridge.db integrity_check: ${integrity}`);
  const version = db.prepare('PRAGMA user_version').get().user_version;
  const report = {
    bridge_db: 'ok',
    schema: version,
    // This command checks only what is present in the copy. Its own report
    // cannot attest the latest external history or fence a previous writer.
    restore_qualification: {
      status: 'archive-only',
      independent_latest_history: 'not-verified',
      previous_writer_stop: 'not-verified',
      target_requalification: 'not-verified',
    },
  };
  // An archive from a newer Dalan cannot be opened by this one; an older one is upgraded (with a kept copy) on first start.
  if (version > SUPPORTED_SCHEMA_VERSION) {
    report.warning = `this archive is from a newer Dalan (schema ${version}, this install supports ${SUPPORTED_SCHEMA_VERSION}); install that version to restore it`;
  } else if (version > 0 && version < SUPPORTED_SCHEMA_VERSION) {
    report.warning = `this archive is from an older Dalan (schema ${version}); it will be upgraded to ${SUPPORTED_SCHEMA_VERSION} on first start, and a pre-upgrade copy (bridge.db.pre-v${version}-<UTC time>.bak) is kept`;
  }
  if (report.warning) process.stderr.write(`restore-check: warning: ${report.warning}\n`);
  // The same test the bridge applies when it opens the store: schema 52 or newer, or the storage marker table, means encrypted.
  if (version >= 52 || hasTable(db, 'subscription_storage_meta')) {
    const codec = new SubscriptionCodec(readKey(path.join(`${fs.realpathSync(file)}.secrets`, 'storage.key'), 'subscription storage key'));
    try {
      const marker = db.prepare('SELECT verifier FROM subscription_storage_meta WHERE id=1').get();
      if (!marker || codec.open(marker.verifier, 'verifier') !== 'dot-bridge subscriptions v1') throw new Error();
      const subscriptions = db.prepare('SELECT id,secret,connection FROM subscriptions').all();
      for (const sub of subscriptions) {
        codec.open(sub.secret, `subscriptions:${sub.id}:secret`);
        if (sub.connection !== null) codec.open(sub.connection, `subscriptions:${sub.id}:connection`);
      }
      report.subscription_secrets_decrypted = subscriptions.length;
    } catch { failLostKeys('subscription storage cannot be decrypted with the restored key'); }
  } else {
    report.subscription_encryption = 'none (database from before the key existed; no key needed)';
  }
  if (requestId) {
    const row = db.prepare('SELECT status FROM assignments WHERE request_id=?').get(requestId);
    if (!row) fail(`request ${requestId} is not in the restored bridge.db`);
    report.request = { request_id: requestId, status: row.status };
  } else {
    report.assignments = db.prepare('SELECT count(*) n FROM assignments').get().n;
  }
  // The authorization store keeps its own key beside as.sqlite; its marker table says whether the key is required.
  const authFile = path.join(configRoot, 'as.sqlite');
  if (fs.existsSync(authFile)) {
    const auth = new DatabaseSync(authFile, { readOnly: true });
    try {
      const integrityAuth = auth.prepare('PRAGMA integrity_check').get().integrity_check;
      if (integrityAuth !== 'ok') fail(`as.sqlite integrity_check: ${integrityAuth}`);
      if (hasTable(auth, 'as_storage_meta')) {
        const key = readKey(path.join(configRoot, 'as-storage.key'), 'authorization storage key');
        // The store's own start authenticates the verifier and every sealed row; do the same, read-only.
        try {
          const marker = auth.prepare('SELECT verifier FROM as_storage_meta WHERE id=1').get();
          if (!marker || openAsValue(key, marker.verifier, 'verifier') !== 'dot-bridge storage v1') throw new Error();
          for (const row of auth.prepare('SELECT model,id,payload FROM oidc').all()) openAsValue(key, row.payload, `oidc:${row.model}:${row.id}`);
          for (const [table, column] of [['connections', 'connection_id'], ['pairings', 'code']]) {
            for (const row of auth.prepare(`SELECT ${column} AS id,resource FROM ${table}`).all()) openAsValue(key, row.resource, `${table}:${row.id}`);
          }
        } catch { failLostKeys('authorization storage cannot be decrypted with the restored key'); }
        report.as_sqlite = 'ok, key verified';
      }
      else report.as_sqlite = 'ok';
    } finally { auth.close(); }
  }
  // Persistent audit state: the checkpoint must open, or the worker audit fails closed at the next start.
  const checkpointFile = path.join(configRoot, 'workers-audit-checkpoint.sqlite');
  if (fs.existsSync(checkpointFile)) {
    const checkpoint = new DatabaseSync(checkpointFile, { readOnly: true });
    try {
      const integrityAudit = checkpoint.prepare('PRAGMA integrity_check').get().integrity_check;
      if (integrityAudit !== 'ok') fail(`workers-audit-checkpoint.sqlite integrity_check: ${integrityAudit}`);
      report.audit_checkpoint = hasTable(checkpoint, 'checkpoint') && checkpoint.prepare('SELECT 1 FROM checkpoint WHERE id=1').get() ? 'ok, recorded' : 'ok, empty';
    } finally { checkpoint.close(); }
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
} finally { db.close(); }
