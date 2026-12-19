// bounded_archive_read/v1: the refusal corpus that qualifies the pinned reader, the qualification gate, scope, bounded
// arguments, and the archive input admitted through the job manifest.
// Qualify a changed reader (after reviewing it): node scripts/w4-archive-read.test.mjs --qualify
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { listTar, readTar, normalizedEntryName, readerSha256, archiveReaderQualified, loadArchiveReaderQualification, boundedArchiveRead,
  BOUNDED_ARCHIVE_READ, ARCHIVE_READER_QUALIFICATION_FILE, ARCHIVE_LIMITS } from '../src/w4-archive-read.mjs';
import { Store } from '../src/store.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');
// One ustar header + data; `type` is the typeflag character.
function member(name, data = Buffer.alloc(0), type = '0', { prefix = '', badSum = false, magic = 'ustar', enc = 'latin1' } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, enc);
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136);
  h.write(type, 156); h.write(`${magic}\0`, 257); h.write('00', 263); h.write(prefix, 345, 155, 'latin1');
  h.fill(32, 148, 156);
  let sum = 0; for (const b of h) sum += b;
  h.write((badSum ? sum + 1 : sum).toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - data.length % 512) % 512)]);
}
const tar = (...members) => Buffer.concat([...members, Buffer.alloc(1024)]);

// Each case: the archive and the refusal the qualified reader must give. A reader that admits any of these is not qualified.
const corpus = () => [
  ['symlink', tar(member('a', Buffer.alloc(0), '2'))],
  ['hardlink', tar(member('a', Buffer.alloc(0), '1'))],
  ['device', tar(member('a', Buffer.alloc(0), '3'))],
  ['device', tar(member('a', Buffer.alloc(0), '4'))],
  ['fifo', tar(member('a', Buffer.alloc(0), '6'))],
  ['unsupported_entry', tar(member('pax', Buffer.from('30 path=../../etc/passwd\n'), 'x'))],
  ['unsupported_entry', tar(member('././@LongLink', Buffer.from('../x'), 'L'))],
  ['bad_name', tar(member('../escape', Buffer.from('x')))],
  ['bad_name', tar(member('/etc/passwd', Buffer.from('x')))],
  ['bad_name', tar(member('a/./b', Buffer.from('x')))],
  ['bad_name', tar(member('.git/config', Buffer.from('x')))],
  ['bad_name', tar(member('café', Buffer.from('x')))],
  ['bad_name', tar(member('b', Buffer.from('x'), '0', { prefix: '..' }))],
  ['duplicate_name', tar(member('a', Buffer.from('1')), member('a', Buffer.from('2')))],
  // Real UTF-8: an NFD spelling beside the NFC one would be two names for one file, so the NFD name is refused.
  ['bad_name', tar(member('caf\u00e9', Buffer.from('1'), '0', { enc: 'utf8' }), member('cafe\u0301', Buffer.from('2'), '0', { enc: 'utf8' }))],
  ['bad_name', tar(member('a\u0085b', Buffer.from('x'), '0', { enc: 'utf8' }))],
  ['bad_name', tar(member('./a', Buffer.from('x')))],
  ['duplicate_name', tar(member('Read.md', Buffer.from('1')), member('read.md', Buffer.from('2')))],
  ['path_conflict', tar(member('x', Buffer.from('1')), member('x/y', Buffer.from('2')))],
  ['path_conflict', tar(member('x/y', Buffer.from('1')), member('x', Buffer.from('2')))],
  ['path_conflict', tar(member('x', Buffer.from('1')), member('x', Buffer.alloc(0), '5'))],
  ['path_conflict', tar(member('x', Buffer.from('1')), member('x/y', Buffer.alloc(0), '5'))],
  ['path_conflict', tar(member('x', Buffer.from('1')), member('x/y/z/', Buffer.alloc(0), '5'))],
  ['bad_checksum', tar(member('a', Buffer.from('x'), '0', { badSum: true }))],
  ['not_ustar', tar(member('a', Buffer.from('x'), '0', { magic: 'xxxxx' }))],
  ['truncated', member('a', Buffer.alloc(2048)).subarray(0, 1024)],
  ['no_end_marker', member('a', Buffer.from('x'))],
  ['not_tar', Buffer.from('not an archive')],
];
const good = () => tar(member('docs', Buffer.alloc(0), '5'), member('docs/a.txt', Buffer.from('alpha\n')), member('b.bin', Buffer.alloc(70_000, 7)));

function runCorpus() {
  for (const [why, bytes] of corpus()) assert.equal(listTar(bytes).refused, why, why);
  assert.deepEqual(readTar(good()).entries, [{ name: 'docs/a.txt', size: 6 }, { name: 'b.bin', size: 70_000 }]);
  assert.deepEqual(readTar(tar(member('caf\u00e9', Buffer.from('1'), '0', { enc: 'utf8' }))).entries, [{ name: 'caf\u00e9', size: 1 }], 'an NFC UTF-8 name is read as UTF-8');
  const tooMany = tar(...Array.from({ length: 3 }, (_, i) => member(`f${i}`, Buffer.from('x'))));
  assert.equal(listTar(tooMany, { ...ARCHIVE_LIMITS, maxEntries: 2 }).refused, 'too_many_entries');
  assert.equal(listTar(good(), { ...ARCHIVE_LIMITS, maxEntryBytes: 10 }).refused, 'entry_too_large');
  return true;
}

if (process.argv.includes('--qualify')) {
  runCorpus();
  const record = { reader: BOUNDED_ARCHIVE_READ, reader_sha256: readerSha256(), corpus: 'passed', cases: corpus().length, limits: ARCHIVE_LIMITS };
  const file = fileURLToPath(ARCHIVE_READER_QUALIFICATION_FILE);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`qualified ${BOUNDED_ARCHIVE_READ} ${record.reader_sha256}`);
  process.exit(0);
}

test('TheRefusalCorpusPassesAndTheShippedRecordPinsThisReader', () => {
  runCorpus();
  const record = loadArchiveReaderQualification();
  assert.equal(record?.reader_sha256, readerSha256(), 'the shipped qualification record names this exact reader code; rerun --qualify after review');
  assert.equal(record.corpus, 'passed');
  assert.equal(record.cases, corpus().length);
  assert.equal(archiveReaderQualified(), true);
});

test('ArgumentsAreBounded', () => {
  assert.equal(readTar(good(), { entry: 'b.bin', max_bytes: ARCHIVE_LIMITS.maxReadBytes + 1 }).refused, 'arguments_out_of_bounds');
  assert.equal(readTar(good(), { entry: 'b.bin', offset: -1 }).refused, 'arguments_out_of_bounds');
  const w = readTar(good(), { entry: 'b.bin', offset: 65_536, max_bytes: 65_536 });
  assert.deepEqual([w.offset, w.bytes.length, w.eof], [65_536, 70_000 - 65_536, true]);
  assert.equal(readTar(good(), { entry: '../b.bin' }).refused, 'arguments_out_of_bounds');
  assert.equal(readTar(good(), { entry: 'absent.txt' }).refused, 'entry_not_found');
});

test('UTF-8 names and member selections keep exact Unicode spelling', () => {
  const name = 'caf\u00e9-\u6c34.txt';
  const bytes = tar(member(name, Buffer.from('fixture'), '0', { enc: 'utf8' }));
  assert.deepEqual(listTar(bytes).entries.map(item => item.name), [name]);
  assert.equal(readTar(bytes, { entry: name }).bytes.toString('utf8'), 'fixture');
  for (const entry of ['\uFEFFcafe.txt', 'docs/\uFEFFcafe.txt', 'cafe\u0301-\u6c34.txt']) {
    assert.equal(normalizedEntryName(entry), null);
    // No archive bytes are parsed for an invalid member selector.
    assert.equal(readTar(Buffer.alloc(0), { entry }).refused, 'arguments_out_of_bounds');
  }
});

test('MissingOrStaleQualificationRefuses', () => {
  assert.equal(archiveReaderQualified(null), false, 'no record');
  assert.equal(archiveReaderQualified(loadArchiveReaderQualification(new URL('file:///nonexistent/q.json'))), false, 'unreadable record');
  assert.equal(archiveReaderQualified({ reader: BOUNDED_ARCHIVE_READ, reader_sha256: 'f'.repeat(64), corpus: 'passed' }), false, 'other reader code');
  assert.equal(archiveReaderQualified({ reader: BOUNDED_ARCHIVE_READ, reader_sha256: readerSha256(), corpus: 'failed' }), false, 'corpus not passed');
  const e = (() => { try { boundedArchiveRead({ qualification: null, scopeHolds: () => true }); } catch (error) { return error; } })();
  assert.equal(e?.code, 'bounded_archive_read_unqualified');
});

test('ArchiveInputIsAdmittedAndReadOnlyThroughItsAliasUnderScope', () => {
  const home = mkdtempSync(join(tmpdir(), 'dalan-w4-archive-'));
  try {
    const s = new Store(join(home, 'a.db'), { capacity: 6 });
    const payload = (id, extra = {}) => ({ schema_version: 1, request_id: id, brief: `archive ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only', ...extra });
    const submit = p => s.submit(p, { mode: 'none' }, '', 'owner');
    submit(payload('producer'));
    const art = (id, bytes) => { const f = join(home, id); writeFileSync(f, bytes);
      s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,'producer','c','upload',?,?,?,1,?)").run(id, f, bytes.length, sha(bytes), new Date().toISOString()); return bytes; };
    const entry = (id, bytes) => ({ alias: 'bundle', kind: 'artifact_file', artifact_id: id, producer_kind: 'upload', generation: 1, projection: 'bytes/v1', sha256: sha(bytes), size: bytes.length, media_type: 'application/x-tar' });
    const ok = art('art_ok', good());
    submit(payload('job', { brief: 'Read [[input:bundle]].', input_files: [entry('art_ok', ok)] }));
    assert.equal(s.inputs.manifest('job').entries[0].confinement.entries, 2);
    // An archive with a symlink entry is refused at admission like any other unconfined input.
    const evil = art('art_evil', tar(member('a', Buffer.alloc(0), '2')));
    const refused = (() => { try { submit(payload('evil', { brief: '[[input:bundle]]', input_files: [entry('art_evil', evil)] })); } catch (e) { return e; } })();
    assert.equal(refused?.code, 'input_unverified');
    assert.equal(s.db.prepare("SELECT 1 FROM assignments WHERE request_id='evil'").get(), undefined);
    const read = args => boundedArchiveRead({ store: s, request_id: 'job', alias: 'bundle', scopeHolds: () => true, ...args });
    assert.deepEqual(read({}).entries.map(e => e.name), ['docs/a.txt', 'b.bin']);
    assert.equal(Buffer.from(read({ entry: 'docs/a.txt' }).data_base64, 'base64').toString(), 'alpha\n');
    const code = fn => { try { fn(); } catch (e) { return e.code; } return null; };
    assert.equal(code(() => boundedArchiveRead({ store: s, request_id: 'job', alias: 'bundle', scopeHolds: () => false })), 'bounded_archive_read_scope_unknown');
    assert.equal(code(() => read({ alias: 'other' })), 'bounded_archive_read_scope_unknown');
    assert.equal(code(() => read({ request_id: 'producer' })), 'bounded_archive_read_scope_unknown', 'another job cannot name this alias');
    assert.equal(code(() => read({ entry: 'docs/a.txt', offset: -1 })), 'invalid_arguments');
    assert.equal(code(() => read({ entry: 'docs/a.txt', max_bytes: ARCHIVE_LIMITS.maxReadBytes + 1 })), 'invalid_arguments');
    assert.equal(code(() => read({ entry: 42 })), 'invalid_arguments');
    // Bytes changed after admission: the read re-verifies and refuses.
    writeFileSync(join(home, 'art_ok'), tar(member('docs/a.txt', Buffer.from('omega\n'))));
    assert.equal(code(() => read({ entry: 'docs/a.txt' })), 'input_unverified');
    s.db.close();
  } finally { rmSync(home, { recursive: true, force: true }); }
});
