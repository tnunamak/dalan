// bounded_archive_read/v1 (v3 W4.3): the one reader that may look inside an archive input. It is a fixed, pinned,
// in-process ustar parser over bytes the job's input manifest already verified. It takes no path, runs no command,
// opens no network connection and reads no secret or shared state. Its arguments are bounded. It runs only while its
// qualification record names the exact reader code (READER_SHA256 below, checked by scripts/w4-archive-read.test.mjs
// against a refusal corpus); with no qualification, or with an unknown scope, it refuses. There is no fallback to a
// generic command.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { refusalText } from './requester-advice.mjs';

export const BOUNDED_ARCHIVE_READ = 'bounded_archive_read/v1';
export const ARCHIVE_MEDIA_TYPE = 'application/x-tar';
// v3 gives no numbers. Small fixed bounds: an input archive is at most INPUT_LIMITS.maxFileBytes (16 MiB) anyway.
export const ARCHIVE_LIMITS = Object.freeze({ maxEntries: 1024, maxEntryBytes: 8 * 1024 * 1024, maxReadBytes: 64 * 1024, maxNameBytes: 255 });

// A normalized repository-relative name: NFC, '/'-separated, no empty, '.', '..' or '.git' segment, no leading '/',
// no backslash, C0/C1 control character or leading BOM in any segment. Names are compared exactly; a name that normalization would change is refused.
export function normalizedEntryName(name, maxBytes = 1024) {
  if (typeof name !== 'string' || !name || Buffer.byteLength(name) > maxBytes || name !== name.normalize('NFC') ||
      name.startsWith('/') || name.includes('\\') || /[\x00-\x1f\x7f-\x9f]/.test(name) ||
      name.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git' || p.startsWith('\uFEFF'))) return null;
  return name;
}

const fail = (code, detail) => { throw Object.assign(new Error(refusalText(code, detail)), { code }); };
const BLOCK = 512;
const field = (h, at, len) => { const raw = h.subarray(at, at + len); const end = raw.indexOf(0); return raw.subarray(0, end < 0 ? len : end).toString('latin1'); };
// Entry names are UTF-8; bytes that are not valid UTF-8 give null (a bad name), so NFC and control checks see real text.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nameField = (h, at, len) => { const raw = h.subarray(at, at + len); const end = raw.indexOf(0); try { return utf8.decode(raw.subarray(0, end < 0 ? len : end)); } catch { return null; } };
const octal = (h, at, len) => { const s = field(h, at, len).trim(); return /^[0-7]+$/.test(s) ? parseInt(s, 8) : s === '' ? 0 : NaN; };

// List the archive's regular files. Refuses (null + reason) anything else: link, symlink, device, FIFO, pax or GNU
// extension headers (so a GNU-default or pax tar is refused; write archives with --format=ustar), a bad checksum, a name
// that is not normalized UTF-8 (so './'-prefixed names are refused), a duplicate name, two names that differ only in
// case, a file whose name is also a directory of another entry, or out-of-bound sizes.
export function listTar(bytes, limits = ARCHIVE_LIMITS) {
  if (!Buffer.isBuffer(bytes) || bytes.length % BLOCK) return { refused: 'not_tar' };
  const entries = [], seen = new Set(), files = new Set(), dirs = new Set();
  // Case-folded keys: an archive unpacked on a case-insensitive file system must not merge two entries.
  const fold = n => n.toLowerCase();
  const addParents = n => { const parts = n.split('/'); for (let i = 1; i < parts.length; i++) dirs.add(fold(parts.slice(0, i).join('/'))); };
  for (let at = 0; at + BLOCK <= bytes.length;) {
    const h = bytes.subarray(at, at + BLOCK);
    if (h.every(b => b === 0)) return { entries };
    if (field(h, 257, 6) !== 'ustar') return { refused: 'not_ustar' };
    const sum = octal(h, 148, 8);
    let check = 0; for (let i = 0; i < BLOCK; i++) check += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== check) return { refused: 'bad_checksum' };
    const type = String.fromCharCode(h[156] || 48);
    const size = octal(h, 124, 12);
    if (!Number.isSafeInteger(size) || size < 0) return { refused: 'bad_size' };
    const prefix = nameField(h, 345, 155), base = nameField(h, 0, 100);
    if (prefix === null || base === null) return { refused: 'bad_name' };
    const raw = prefix ? `${prefix}/${base}` : base;
    const data = at + BLOCK, next = data + Math.ceil(size / BLOCK) * BLOCK;
    if (next > bytes.length) return { refused: 'truncated' };
    if (type === '5') {
      const dir = normalizedEntryName(raw.replace(/\/$/, ''), limits.maxNameBytes);
      if (size !== 0 || !dir) return { refused: 'bad_directory' };
      if (files.has(fold(dir)) || dir.split('/').slice(0,-1).some((_,i,parts)=>files.has(fold(parts.slice(0,i+1).join('/'))))) return { refused: 'path_conflict' };
      dirs.add(fold(dir)); addParents(dir); at = next; continue;
    }
    if (type === '1') return { refused: 'hardlink' };
    if (type === '2') return { refused: 'symlink' };
    if (type === '3' || type === '4') return { refused: 'device' };
    if (type === '6') return { refused: 'fifo' };
    if (type !== '0' && type !== '7') return { refused: 'unsupported_entry' };
    const name = normalizedEntryName(raw, limits.maxNameBytes);
    if (!name) return { refused: 'bad_name' };
    if (seen.has(fold(name))) return { refused: 'duplicate_name' };
    if (dirs.has(fold(name)) || name.split('/').slice(0, -1).some((_, i, parts) => files.has(fold(parts.slice(0, i + 1).join('/'))))) return { refused: 'path_conflict' };
    if (size > limits.maxEntryBytes) return { refused: 'entry_too_large' };
    if (entries.length >= limits.maxEntries) return { refused: 'too_many_entries' };
    seen.add(fold(name)); files.add(fold(name)); addParents(name); entries.push({ name, size, offset: data });
    at = next;
  }
  return { refused: 'no_end_marker' };
}

// The qualified reader: list, or read one bounded window of one named regular-file entry.
export function readTar(bytes, { entry, offset = 0, max_bytes = ARCHIVE_LIMITS.maxReadBytes } = {}, limits = ARCHIVE_LIMITS) {
  if ((entry !== undefined && normalizedEntryName(entry, limits.maxNameBytes) === null) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(max_bytes) || max_bytes < 1 || max_bytes > limits.maxReadBytes)
    return { refused: 'arguments_out_of_bounds' };
  const listed = listTar(bytes, limits);
  if (listed.refused) return listed;
  if (entry === undefined) return { entries: listed.entries.map(({ name, size }) => ({ name, size })) };
  const found = typeof entry === 'string' ? listed.entries.find(e => e.name === entry) : null;
  if (!found) return { refused: 'entry_not_found' };
  const start = Math.min(offset, found.size), end = Math.min(found.size, start + max_bytes);
  return { entry: found.name, size: found.size, offset: start, bytes: Buffer.from(bytes.subarray(found.offset + start, found.offset + end)), eof: end === found.size };
}

// The reader's identity: the exact code of every function the reader runs, and its limits. The qualification record
// pins it, so loosening any of them (name rules, field decoding, octal parsing) unqualifies the reader.
export const readerSha256 = () => createHash('sha256').update([BOUNDED_ARCHIVE_READ, normalizedEntryName, field, nameField, utf8.encoding, utf8.fatal, utf8.ignoreBOM, octal,
  listTar, readTar, JSON.stringify(ARCHIVE_LIMITS)].join('\n')).digest('hex');
// The qualification record is a separate shipped file, written only by `node scripts/w4-archive-read.test.mjs --qualify`
// after the refusal corpus passes. A missing or unreadable record, or one naming other reader code, refuses every read.
export const ARCHIVE_READER_QUALIFICATION_FILE = new URL('../qualification/readers/bounded-archive-read-v1.json', import.meta.url);
export function loadArchiveReaderQualification(file = ARCHIVE_READER_QUALIFICATION_FILE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
let cached;
export function archiveReaderQualified(record) {
  if (record === undefined) record = cached ??= loadArchiveReaderQualification() ?? false;
  return !!record && record.reader === BOUNDED_ARCHIVE_READ && record.reader_sha256 === readerSha256() && record.corpus === 'passed';
}

// The archive media sniffer for the input manifest: the bytes must list cleanly under the qualified reader.
export function sniffTar(bytes) {
  if (!archiveReaderQualified()) return null;
  const listed = listTar(bytes);
  return listed.refused ? null : { entries: listed.entries.length };
}

// Read inside an archive input of a job. Scope is the live claim (`scopeHolds` from the Store); the bytes come only
// from the job's own manifest entry by alias, re-verified against its recorded digest. Never a path from the caller.
export function boundedArchiveRead({ store, request_id, alias, scopeHolds, entry, offset, max_bytes, qualification }) {
  if (!archiveReaderQualified(qualification)) fail('bounded_archive_read_unqualified', `${BOUNDED_ARCHIVE_READ} is not qualified for this reader build.`);
  if (typeof scopeHolds !== 'function' || scopeHolds() !== true) fail('bounded_archive_read_scope_unknown', 'This read is not under a live claim on the job.');
  const row = typeof alias === 'string' ? store.db.prepare('SELECT * FROM job_inputs WHERE request_id=? AND alias=?').get(request_id, alias) : null;
  if (!row || row.kind !== 'artifact_file' || row.media_type !== ARCHIVE_MEDIA_TYPE) fail('bounded_archive_read_scope_unknown', 'No archive input with that alias on this job.');
  const bytes = store.inputs.verifiedBytes(row, row.size);
  const out = readTar(bytes, { entry, offset, max_bytes });
  if (out.refused === 'arguments_out_of_bounds') fail('invalid_arguments', 'Archive read arguments are out of bounds: entry must be a normalized name, offset a non-negative integer, max_bytes within the read limit.');
  if (out.refused) fail('input_unverified', `The archive read was refused (${out.refused}).`);
  return out.bytes ? { reader: BOUNDED_ARCHIVE_READ, ...out, bytes: undefined, data_base64: out.bytes.toString('base64') } : { reader: BOUNDED_ARCHIVE_READ, ...out };
}
