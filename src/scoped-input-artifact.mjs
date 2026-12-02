import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { gitEnv } from './git-env.mjs';
import { isLiteralScopePath } from './submission-policy.mjs';

const artifactLimit = 512 * 1024;
const chunkSize = 18 * 1024; // Base64 plus receipt fields must fit the 32 KiB registry result.
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw new Error(message); };
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function git(mirror, args, maxBuffer, input) {
  const env = { ...gitEnv(), GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  const result = spawnSync('git', ['-C', mirror, ...args], { env, input, maxBuffer, timeout: 5000 });
  if (result.error || result.status !== 0) fail('scoped_input_artifact_unavailable');
  return result.stdout;
}

function entriesAt(mirror, baseSha, permits) {
  // No worktree, filters, submodule traversal, symlink reads or Git archive attributes.
  const tree = decoder.decode(git(mirror, ['ls-tree', '-rlz', baseSha], 12 * 1024 * 1024));
  const selected = [];
  const spellings = new Map();
  let size = 0;
  for (const entry of tree.split('\0')) {
    if (!entry) continue;
    const header = /^(100644|100755) blob ([0-9a-f]{40,64}) +([0-9]+)\t/.exec(entry);
    if (!header) continue;
    const path = entry.slice(header[0].length);
    const parts = path.split('/');
    if (parts.some(part => part.replace(/[. ]+$/, '').toLowerCase() === '.git')) continue;
    if (!permits(path)) continue;
    if (!isLiteralScopePath(path) || parts.some(part => !part || part === '.' || /:|[. ]$/.test(part)))
      fail('scoped_input_artifact_unsupported_path');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      const key = prefix.normalize('NFC').toLowerCase();
      if (spellings.has(key) && spellings.get(key) !== prefix) fail('scoped_input_artifact_path_collision');
      spellings.set(key, prefix);
    }
    const [ , mode, oid, count ] = header;
    const bytes = Number(count);
    size += bytes;
    if (size > artifactLimit || selected.length >= 256) fail('scoped_input_artifact_too_large: narrow scope_paths');
    selected.push({ path, oid, bytes, executable: mode === '100755' });
  }
  if (!selected.length) fail('scoped_input_artifact_empty');
  return selected;
}

export function fetchScopedInput({ mirror, baseSha, permits, guard, requestId, offset = 0, sha256 }) {
  if (!/^[0-9a-f]{40}$/.test(baseSha)) fail('scoped_input_artifact_invalid_anchor');
  if (offset % chunkSize !== 0 || (offset !== 0 && !sha256)) fail('scoped_input_artifact_invalid_offset');
  const entries = entriesAt(mirror, baseSha, permits);
  const blobs = git(mirror, ['cat-file', '--batch'], artifactLimit + entries.length * 100,
    entries.map(entry => entry.oid).join('\n') + '\n');
  let cursor = 0;
  const files = entries.map(({ path, oid, bytes, executable }) => {
    const header = Buffer.from(`${oid} blob ${bytes}\n`);
    if (!blobs.subarray(cursor, cursor + header.length).equals(header)) fail('scoped_input_artifact_unavailable');
    cursor += header.length;
    const data = blobs.subarray(cursor, cursor + bytes);
    cursor += bytes;
    if (blobs[cursor++] !== 10) fail('scoped_input_artifact_unavailable');
    const hash = digest(data);
    // Scan raw blobs before encoding. Scanning the base64 envelope alone would not inspect member content.
    const name = Buffer.from(path);
    guard({ bytes: name, sha256: digest(name), id: 'scoped-input-path', requestId });
    guard({ bytes: data, sha256: hash, id: 'scoped-input-file', requestId });
    return { path, executable, sha256: hash, data_base64: data.toString('base64') };
  });
  if (cursor !== blobs.length) fail('scoped_input_artifact_unavailable');
  const artifact = Buffer.from(JSON.stringify({ version: 1, base_sha: baseSha, files }));
  if (artifact.length > artifactLimit) fail('scoped_input_artifact_too_large: narrow scope_paths');
  const hash = digest(artifact);
  guard({ bytes: artifact, sha256: hash, id: 'scoped-input', requestId });
  if (sha256 !== undefined && sha256 !== hash) fail('scoped_input_artifact_changed');
  if (offset >= artifact.length) fail('scoped_input_artifact_invalid_offset');
  const end = Math.min(offset + chunkSize, artifact.length);
  return {
    sha256: hash, size: artifact.length, offset, next_offset: end === artifact.length ? null : end,
    data_base64: artifact.subarray(offset, end).toString('base64'),
  };
}
