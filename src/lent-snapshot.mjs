// Already-exported evidence, not execution. "path" is only a label in this
// immutable attachment, never a host path. This module has no I/O handler.
import { createHash } from 'node:crypto';
import { redactOutput } from './redaction.mjs';
import { RegistryError } from './tool-registry.mjs';

const MAX_BYTES = 128 * 1024;
const CHUNK_BYTES = 4096;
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
    configKeys: ['archive', 'files', 'attached_request'],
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
    run({ args, config }) {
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
      return { archive: config.archive, path: found.path, bytes: content.length, sha256: found.sha256,
        offset, next_offset: end < content.length ? end : null, chunk: content.subarray(offset, end).toString('utf8') };
    },
  };
}
