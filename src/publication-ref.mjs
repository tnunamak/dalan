import { createHash } from 'node:crypto';

const domain = Buffer.from('dalan-w3-ref-v1\0', 'ascii');

// The output identifies an intent. It is not a permission or a remote ref receipt.
export function encodePublicationRef(fields) {
  if (!Array.isArray(fields) || fields.length !== 11) throw new TypeError('exactly eleven ref identity fields required');
  const hash = createHash('sha256').update(domain);
  for (let index = 0; index < 11; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(fields, String(index));
    const field = descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : null;
    let value = field;
    if (index === 9) {
      if (!Number.isSafeInteger(field) || field < 1) throw new TypeError('generation must be a positive safe integer');
      value = String(field);
    }
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096
        || !value.isWellFormed() || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new TypeError('ref identity fields must be bounded, well-formed UTF-8 text');
    }
    if ((index === 7 || index === 10) && (value.length !== 40 || !/^[a-f0-9]{40}$/.test(value))) {
      throw new TypeError('Git OID must be 40 lowercase hexadecimal characters');
    }
    if (index === 6 && (value.slice('refs/heads/'.length).toUpperCase()==='HEAD' || value.length > 240 || !/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)
        || value.includes('..') || value.endsWith('.') || value.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock')))) {
      throw new TypeError('full named base ref required');
    }
    const bytes = Buffer.from(value, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length).update(bytes);
  }
  const sha256 = hash.digest('hex');
  return Object.freeze({ sha256, ref: 'refs/heads/dalan/v1/' + sha256.slice(0, 40) });
}

// The branch names Dalan publishes under. A name made by an earlier version is dalan/<request id>; it names the job and nothing
// else. A current name is dalan/v1/<hash> and names no job at all: the publication record maps it back.
export const LEGACY_BRANCH = /^dalan\/([-\w]{8,128})$/;
export const V1_BRANCH = /^dalan\/v1\/[a-f0-9]{40}$/;
export const isDalanBranch = name => typeof name === 'string' && (LEGACY_BRANCH.test(name) || V1_BRANCH.test(name));
// The request id a legacy branch carries, or null (a v1 branch carries none).
export const legacyRequestId = name => LEGACY_BRANCH.exec(name ?? '')?.[1] ?? null;
