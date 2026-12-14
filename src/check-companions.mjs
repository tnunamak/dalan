import { createHash } from 'node:crypto';
import { failure } from './prepared-node-modules.mjs';


// A check's companion repository is authorized by the owner's approved check plan, never by the repository under test.
// The plan names the companion's declaration file by repository, path and content digest. At check time the bridge reads
// that file as a Git blob at the job's pinned base commit and compares the digest of its raw bytes; any difference refuses
// the check before setup or any command runs. Design: docs/design/check-companion-inputs.md, v3 Amendment 3 item 2.
export const COMPANION_DIGEST_ALGORITHM = 'sha256-blob-bytes';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DIGEST = /^[0-9a-f]{64}$/;
// The digest covers exactly the blob's bytes: not the working tree, not line-ending-normalized text, not `git hash-object` (which adds a header).
export const companionDigest = bytes => createHash('sha256').update(bytes).digest('hex');

export function normalizeCompanion(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('companion must be one object');
  const { repo, path: file, digest, ...rest } = value;
  if (Object.keys(rest).length) throw new Error('companion has an unknown field');
  if (typeof repo !== 'string' || !REPO.test(repo)) throw new Error('companion.repo must be OWNER/REPO');
  if (typeof file !== 'string' || !file || file.startsWith('/') || file.includes('\0') || file.split('/').some(part => !part || part === '.' || part === '..'))
    throw new Error('companion.path must be a relative path inside the repository');
  if (typeof digest !== 'string' || !DIGEST.test(digest)) throw new Error(`companion.digest must be ${COMPANION_DIGEST_ALGORITHM} as 64 lowercase hex characters`);
  return { repo, path: file, digest };
}

// approved: the owner's companion entry (or null). A repository file's own `companion` is only a proposal: it never reaches a launch, because a check without an owner definition is refused before this point. readBlob(path) returns the bytes at the base commit, or null.
export function verifyCompanionBinding({ approved, baseSha, readBlob }) {
  if (!approved) return null;
  const bytes = readBlob(approved.path);
  if (!bytes) throw failure('companion_declaration_missing', `the approved companion declaration ${approved.path} is not in the base commit; no setup or command ran`);
  const actual = companionDigest(bytes);
  if (actual !== approved.digest)
    throw failure('companion_digest_mismatch', `${approved.path} at the base commit does not match the owner-approved digest; approve the new digest before this check can run; no setup or command ran`);
  return { repo: approved.repo, path: approved.path, digest: actual, algorithm: COMPANION_DIGEST_ALGORITHM, base_sha: baseSha };
}
