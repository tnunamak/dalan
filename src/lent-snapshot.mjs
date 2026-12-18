// Already-exported evidence, not execution. "path" is only a label in this
// immutable attachment, never a host path. This module has no I/O handler.
import { createHash } from 'node:crypto';
import { redactOutput } from './redaction.mjs';
import { RegistryError } from './tool-registry.mjs';

const MAX_BYTES = 128 * 1024;
const CHUNK_BYTES = 4096;
// The expression index keeps ordinary finishes from scanning attached file contents.
const snapshotRequest = `CASE WHEN json_valid(handler) THEN
  CASE WHEN json_extract(handler,'$.kind')='snapshot_read' THEN json_extract(handler,'$.attached_request') END END`;
const bumpRegistry = `INSERT INTO tool_registry_meta(key,value) VALUES('version',1)
  ON CONFLICT(key) DO UPDATE SET value=value+1`;

export function migrateLentSnapshotRetention(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='retire_lent_snapshots'").get()) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS retired_lent_snapshots (
      request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
      name TEXT NOT NULL, schema_hash TEXT NOT NULL, PRIMARY KEY(request_id,name)
    );
    CREATE INDEX IF NOT EXISTS registered_snapshot_request ON registered_tools((${snapshotRequest}));
    CREATE TRIGGER IF NOT EXISTS retire_lent_snapshots AFTER UPDATE OF status ON assignments
    WHEN NEW.status IN ('finished','cancelled') AND OLD.status NOT IN ('finished','cancelled')
      AND EXISTS(SELECT 1 FROM registered_tools WHERE ${snapshotRequest}=NEW.request_id)
    BEGIN
      INSERT OR IGNORE INTO retired_lent_snapshots
        SELECT NEW.request_id,name,schema_hash FROM registered_tools WHERE ${snapshotRequest}=NEW.request_id;
      DELETE FROM registered_tools WHERE ${snapshotRequest}=NEW.request_id;
      ${bumpRegistry};
    END;
  `);
  // Existing terminal rows must not keep bytes after upgrading.
  db.exec(`INSERT OR IGNORE INTO retired_lent_snapshots
    SELECT a.request_id,t.name,t.schema_hash FROM assignments a JOIN registered_tools t
    ON (${snapshotRequest})=a.request_id WHERE a.status IN ('finished','cancelled')`);
  if (db.prepare(`DELETE FROM registered_tools WHERE (${snapshotRequest}) IN
    (SELECT request_id FROM assignments WHERE status IN ('finished','cancelled'))`).run().changes)
    db.exec(bumpRegistry);
}

const validLabel = label => typeof label === 'string' && /^[a-zA-Z0-9._/-]{1,160}$/.test(label) &&
  label.split('/').every(segment => segment && segment !== '.' && segment !== '..');

export const snapshotSchema = {
  type: 'object',
  properties: {
    claim_id: { type: 'string', minLength: 1, maxLength: 128 },
    action: { type: 'string', enum: ['list', 'read'] },
    path: { type: 'string', minLength: 1, maxLength: 160 },
    offset: { type: 'integer', minimum: 0, maximum: MAX_BYTES },
  },
  required: ['claim_id', 'action'],
  additionalProperties: false,
};

export function createLentSnapshotHandler({ store }) {
  const refuse = () => new RegistryError('no_active_claim', 'snapshot access requires the current claim on its assignment');
  return {
    effectClass: 'read',
    requireCurrentRead: true,
    configKeys: ['archive', 'files', 'attached_request', 'saved_generation'],
    validateConfig({ archive, files, attached_request }) {
      const bad = () => { throw new RegistryError('invalid_tool', 'snapshot needs only an archive label and up to 24 redacted UTF-8 files with matching SHA-256, at most 128 KiB total'); };
      if (typeof attached_request !== 'string' || !attached_request ||
          typeof archive !== 'string' || !/^[a-zA-Z0-9._-]{1,96}$/.test(archive) ||
          redactOutput(archive) !== archive || !Array.isArray(files) || files.length < 1 || files.length > 24) bad();
      let total = 0;
      const labels = new Set();
      for (const file of files) {
        if (!file || Object.keys(file).sort().join(',') !== 'path,sha256,text' ||
            !validLabel(file.path) || labels.has(file.path) || redactOutput(file.path) !== file.path ||
            typeof file.text !== 'string' || file.text.length > MAX_BYTES || !file.text.isWellFormed() ||
            typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) bad();
        total += Buffer.byteLength(file.text, 'utf8');
        if (total > MAX_BYTES || redactOutput(file.text) !== file.text ||
            createHash('sha256').update(file.text, 'utf8').digest('hex') !== file.sha256) bad();
        labels.add(file.path);
      }
    },
    prepareGrant({ scope }) {
      if (!scope || Object.keys(scope).sort().join(',') !== 'expires_at,request_id' || typeof scope.request_id !== 'string')
        throw new RegistryError('invalid_tool', 'snapshot grant needs a request_id and expires_at');
      return { request_id: scope.request_id, expires_at: scope.expires_at };
    },
    authorizeGrant(scope, _args, worker) {
      try { return store.mayAct(worker, scope.request_id); } catch { return false; }
    },
    authorizeReplay({ args, config, context, grantScope, worker }) {
      const request = config.attached_request, subject = context?.subject;
      const connection = context?.builtin ? (context.connection_id ?? '') : null;
      if (grantScope?.request_id !== request || typeof subject !== 'string' || !subject) throw refuse();
      try {
        const row = store.get(request);
        if (row.status !== 'claimed' || row.cancelled_at || row.claim?.claim_id !== args.claim_id) throw refuse();
        const claim = store.assertClaim(request, args.claim_id, subject, worker);
        store.assertMutationConnection(request, claim, connection);
        return [request, claim.claim_id, claim.epoch, subject, connection];
      } catch { throw refuse(); }
    },
    run({ args, config, context, worker, recordOnRead }) {
      if (args.action === 'list') {
        if (args.path !== undefined || args.offset !== undefined)
          throw new RegistryError('invalid_arguments', 'omit path and offset when listing a snapshot');
        return { archive: config.archive, files: config.files.map(({ path, text, sha256 }) =>
          ({ path, bytes: Buffer.byteLength(text), sha256 })) };
      }
      if (args.action !== 'read' || !validLabel(args.path))
        throw new RegistryError('invalid_arguments', 'read needs a listed file label');
      const found = config.files.find(file => file.path === args.path);
      if (!found) throw new RegistryError('file_not_found', 'no such snapshot file');
      const content = Buffer.from(found.text, 'utf8'), offset = args.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > content.length || (content[offset] & 0xc0) === 0x80)
        throw new RegistryError('invalid_arguments', 'use the previous next_offset or a UTF-8 boundary');
      let end = Math.min(offset + CHUNK_BYTES, content.length);
      while (end < content.length && (content[end] & 0xc0) === 0x80) end--;
      if (end > offset) {
        const request = config.attached_request, claimId = args.claim_id, subject = context.subject;
        const connection = context.builtin ? (context.connection_id ?? '') : null;
        recordOnRead(() => store.inTransaction(() => {
          store.startHeldHandoff(request, claimId, subject, worker, connection);
          if (store.recordSuccessfulClaimWork(request, claimId, subject, worker, connection))
            store.recordToolActivity(request, subject, worker, 'call_tool_read',
              { workspace: true, startedWork: true, claimId, connectionId: connection });
        }));
      }
      return { archive: config.archive, path: found.path, bytes: content.length, sha256: found.sha256,
        offset, next_offset: end < content.length ? end : null, chunk: content.subarray(offset, end).toString('utf8') };
    },
  };
}
