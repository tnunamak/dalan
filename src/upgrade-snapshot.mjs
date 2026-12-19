// The sealed pre-upgrade copy of the bridge database. The copy is encrypted to a key only the owner holds, and every chunk is authenticated, so
// a changed, cut-short or foreign file is refused instead of read. Nothing here writes a plain copy: with no usable key the caller gets the typed
// `owner_key_required` refusal and must not go on to change the database.
//
// File layout: MAGIC | u32 header length | header JSON | chunks. Each chunk is u32 length | AES-256-GCM ciphertext | 16-byte tag.
// The header is public (schema, who sealed it, the history digest) but is bound into every chunk as additional data. The chunk counter and a
// "last chunk" flag are bound too, so reordering or truncating chunks fails authentication.
import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

const MAGIC = Buffer.from('DALANSNAP1\n');
const CHUNK = 1 << 20;
const TAG = 16;
const INFO = 'dalan pre-upgrade snapshot v1';

export const ownerKeyRequired = detail => Object.assign(new Error(`owner_key_required: ${detail} The pre-upgrade copy is encrypted to the owner's storage key, so Dalan will not make or open one without it, and will not fall back to a plain copy. Restore bridge.db.secrets/storage.key from your key backup (see docs/operations.md#backup-and-operational-rollback), then try again. Nothing was changed.`), { code: 'owner_key_required' });

// The key file the database's subscription storage already keeps: 32 random bytes, mode 0600, beside the database in `<file>.secrets/`.
export function readOwnerKey(dbFile) {
  const dir = path.join(fs.realpathSync(path.dirname(path.resolve(dbFile))), `${path.basename(dbFile)}.secrets`), keyFile = path.join(dir, 'storage.key');
  let stat;
  try { stat = fs.lstatSync(keyFile); } catch { throw ownerKeyRequired(`the storage key ${keyFile} is missing.`); }
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw ownerKeyRequired(`the storage key ${keyFile} must be a regular file with mode 0600 that you own.`);
  const key = fs.readFileSync(keyFile);
  if (key.length !== 32) throw ownerKeyRequired(`the storage key ${keyFile} is not 32 bytes.`);
  return key;
}

// A separate key for this one purpose, so the storage key itself never encrypts a second kind of data.
export const snapshotKey = storageKey => Buffer.from(hkdfSync('sha256', storageKey, Buffer.alloc(0), INFO, 32));
// Two different releases travel with a sealed copy, and they must never be conflated:
// - `created_by_release`: the release that made (sealed) this copy. For a pre-upgrade copy that is the
//   upgrading release, which by definition does not match the old schema inside the copy.
// - `schema_release`: the release that wrote the schema inside the copy, recorded in the database itself
//   (see stampSchemaRelease) when that schema was created or upgraded to. That is the release an owner
//   installs to run the restored copy. It is null when no writer was recorded (a database from before
//   this record existed); nothing may guess it from the copy's maker.
// The sealed header is public and unauthenticated until the copy is opened, so a header value is only
// ever shown after passing the same version rule the write side uses. A present-but-invalid value is
// reported as unreadable, never printed raw; an absent or null value is simply not recorded.
const RELEASE_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
export const validRelease = value => typeof value === 'string' && RELEASE_PATTERN.test(value) ? value : null;
// One release field of a header (or any record): { value } for a valid version, { value: null } when
// absent/null (not recorded), { value: null, unreadable: true } when present but not a valid version.
// A sealed copy whose schema-writer record was present in the database but unreadable is sealed with
// `schema_release: null` plus the marker `schema_release_unreadable: true`, so the header and every
// list or refusal built from it keep unreadable distinct from not recorded; the marker is honoured
// here, and only the exact boolean true counts.
export function releaseField(record, name) {
  const raw = record?.[name];
  if (raw === undefined || raw === null) return record?.[`${name}_unreadable`] === true ? { value: null, unreadable: true } : { value: null };
  const value = validRelease(raw);
  return value ? { value } : { value: null, unreadable: true };
}
// The schema number in a sealed header, validated like the release fields before it is shown to the
// owner: a non-negative integer in the range a database `user_version` can hold, or null when absent,
// with unreadable when a value was present but was not such an integer. A raw header value (a crafted
// string with newlines, say) never reaches any output.
export function schemaField(record) {
  const raw = record?.schema;
  if (raw === undefined || raw === null) return { value: null };
  return Number.isInteger(raw) && raw >= 0 && raw <= 2147483647 ? { value: raw } : { value: null, unreadable: true };
}
// The release that made a sealed copy, from this install's package.json. Null when the version cannot
// be read (a copy is still made; its maker is then not recorded).
let cachedRelease;
export function createdByRelease() {
  if (cachedRelease !== undefined) return cachedRelease;
  try {
    cachedRelease = validRelease(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  } catch { cachedRelease = null; }
  return cachedRelease;
}
// The schema-writer record inside the database. The Store stamps it only when it creates the schema or
// upgrades it to a new schema number, never on a plain reopen, so it keeps naming the release that
// wrote the schema the database currently holds. A database that predates the record has no row until
// its next upgrade, and copies of it say the schema writer is not recorded.
export const SCHEMA_RELEASE_KEY = 'schema_written_by_release';
export function readSchemaRelease(db) {
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bridge_state'").get()) return { value: null };
    const row = db.prepare('SELECT value FROM bridge_state WHERE key=?').get(SCHEMA_RELEASE_KEY);
    return row ? releaseField({ schema_release: row.value }, 'schema_release') : { value: null };
  } catch { return { value: null, unreadable: true }; }
}
export function stampSchemaRelease(db) {
  const release = createdByRelease();
  if (release) db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(SCHEMA_RELEASE_KEY, release);
  else db.prepare('DELETE FROM bridge_state WHERE key=?').run(SCHEMA_RELEASE_KEY);
}
const keyId = key => createHash('sha256').update('key id\n').update(key).digest('hex').slice(0, 16);

const corrupt = file => Object.assign(new Error(`restore_unreadable: ${file} is a sealed copy that failed its authentication check (it was changed, cut short or is damaged); nothing was changed. Try an older copy: dalan restore --list`), { code: 'restore_unreadable' });

export function readSealedHeader(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(MAGIC.length + 4);
    if (fs.readSync(fd, head, 0, head.length, 0) !== head.length || !head.subarray(0, MAGIC.length).equals(MAGIC)) return null;
    const length = head.readUInt32BE(MAGIC.length);
    if (length > 65536) return null;
    const raw = Buffer.alloc(length);
    if (fs.readSync(fd, raw, 0, length, head.length) !== length) return null;
    return { header: JSON.parse(raw.toString('utf8')), raw, offset: head.length + length };
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
export const isSealed = file => readSealedHeader(file) !== null;

const aad = (headerHash, counter, final) => { const out = Buffer.alloc(37); headerHash.copy(out); out.writeUInt32BE(counter, 32); out[36] = final ? 1 : 0; return out; };
const ivOf = (prefix, counter) => { const out = Buffer.alloc(12); prefix.copy(out); out.writeUInt32BE(counter, 8); return out; };

// Encrypt `plainFile` to `destFile` (created with mode 0600, never overwritten). `meta` goes into the public header.
export function sealFile(plainFile, destFile, key, meta) {
  const prefix = randomBytes(8);
  const raw = Buffer.from(JSON.stringify({ ...meta, v: 1, key_id: keyId(key), chunk: CHUNK, nonce_prefix: prefix.toString('base64') }));
  const headerHash = createHash('sha256').update(raw).digest();
  const input = fs.openSync(plainFile, 'r');
  let output;
  try { output = fs.openSync(destFile, 'wx', 0o600); }
  catch (error) {
    try { fs.closeSync(input); } catch { /* preserve the open failure */ }
    throw error;
  }
  let failure, failed = false;
  const recordFailure = error => { if (!failed) { failed = true; failure = error; } };
  try {
    const before = fs.fstatSync(input), size = before.size, front = Buffer.alloc(4); front.writeUInt32BE(raw.length);
    fs.writeSync(output, Buffer.concat([MAGIC, front, raw]));
    const buffer = Buffer.alloc(CHUNK);
    let position = 0, counter = 0;
    do {
      const length = fs.readSync(input, buffer, 0, Math.min(CHUNK, size - position), position);
      if (length === 0 && position < size) throw new Error(`sealFile: ${plainFile} shrank during the read (ended before ${size} bytes, at ${position}); the sealed copy was not finished.`);
      position += length;
      const final = position >= size;
      const cipher = createCipheriv('aes-256-gcm', key, ivOf(prefix, counter));
      cipher.setAAD(aad(headerHash, counter, final));
      const body = Buffer.concat([cipher.update(buffer.subarray(0, length)), cipher.final()]);
      const lead = Buffer.alloc(4); lead.writeUInt32BE(body.length);
      fs.writeSync(output, Buffer.concat([lead, body, cipher.getAuthTag()]));
      counter += 1;
      if (final) break;
    } while (true);
    // The source is a private scratch copy nothing else writes. Any change to it while it was read (it grew, or was rewritten in place) means the
    // sealed bytes may be a torn mix, so the copy is refused rather than marked final.
    const after = fs.fstatSync(input);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || after.ino !== before.ino) throw new Error(`sealFile: ${plainFile} changed during the read (size ${before.size} to ${after.size}); the sealed copy was not finished.`);
    fs.fchmodSync(output, 0o600);
    fs.fsyncSync(output);
  } catch (error) {
    recordFailure(error);
  } finally {
    for (const fd of [input, output]) {
      try { fs.closeSync(fd); } catch (error) { recordFailure(error); }
    }
    // Once any part of sealing fails, discard the destination so retry is possible.
    if (failed) {
      try { fs.unlinkSync(destFile); }
      catch (error) {
        if (error.code !== 'ENOENT') throw new AggregateError([failure, error], `sealFile: failed and could not remove ${destFile}`, { cause: failure });
      }
    }
  }
  if (failed) throw failure;
}

// Decrypt a sealed copy to `outFile` (mode 0600, never overwritten). Returns the public header. A wrong key is `owner_key_required`;
// any other authentication failure is `restore_unreadable`, and `outFile` is removed.
export function openSealed(file, key, outFile) {
  const found = readSealedHeader(file);
  if (!found) throw corrupt(file);
  const { header, raw } = found;
  if (header.v !== 1 || header.key_id !== keyId(key)) throw ownerKeyRequired(`this copy was sealed with a different key than the one in this home (${header.key_id ?? 'unknown'}).`);
  const headerHash = createHash('sha256').update(raw).digest(), prefix = Buffer.from(String(header.nonce_prefix), 'base64');
  const input = fs.openSync(file, 'r'), output = fs.openSync(outFile, 'wx', 0o600);
  let done = false;
  try {
    const size = fs.fstatSync(input).size;
    let position = found.offset, counter = 0;
    while (position < size) {
      const lead = Buffer.alloc(4);
      if (fs.readSync(input, lead, 0, 4, position) !== 4) throw corrupt(file);
      const length = lead.readUInt32BE(0);
      if (length > header.chunk || position + 4 + length + TAG > size) throw corrupt(file);
      const body = Buffer.alloc(length + TAG);
      if (fs.readSync(input, body, 0, body.length, position + 4) !== body.length) throw corrupt(file);
      position += 4 + body.length;
      const decipher = createDecipheriv('aes-256-gcm', key, ivOf(prefix, counter));
      decipher.setAAD(aad(headerHash, counter, position >= size));
      decipher.setAuthTag(body.subarray(length));
      try { fs.writeSync(output, Buffer.concat([decipher.update(body.subarray(0, length)), decipher.final()])); } catch { throw corrupt(file); }
      counter += 1;
      if (position >= size) done = true;
    }
    if (!done) throw corrupt(file);
    fs.fsyncSync(output);
    return header;
  } catch (error) {
    fs.closeSync(output); fs.closeSync(input);
    try { fs.unlinkSync(outFile); } catch { /* none */ }
    throw error;
  } finally { try { fs.closeSync(output); } catch { /* closed */ } try { fs.closeSync(input); } catch { /* closed */ } }
}
