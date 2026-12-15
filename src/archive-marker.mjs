// The marker `dalan restore FILE --archive OUT` leaves inside the copy it writes. A database with this table is a read-only archive:
// the Store refuses to open it and `dalan restore` refuses it as input. Readers that open it read-only (restore-check, sqlite3) are unaffected.
export const ARCHIVE_TABLE = 'dalan_archive';
export const ARCHIVE_NOT_WRITABLE = 'archive_not_writable: this file is a read-only archive made by dalan restore --archive; open it read-only or restore a real backup';

export const archiveRefusal = () => Object.assign(new Error(ARCHIVE_NOT_WRITABLE), { code: 'archive_not_writable' });

export const isArchive = db => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(ARCHIVE_TABLE) !== undefined;

// Write the marker into a plain copy that nothing else has open. Leaves no -wal or -journal file behind.
export function markArchive(db, { now = Date.now(), note = 'made by dalan restore --archive' } = {}) {
  const sourceSchema = db.prepare('PRAGMA user_version').get().user_version;
  db.exec('PRAGMA journal_mode=DELETE');
  db.exec(`CREATE TABLE ${ARCHIVE_TABLE} (created_at_ms INTEGER, source_schema INTEGER, note TEXT)`);
  db.prepare(`INSERT INTO ${ARCHIVE_TABLE} (created_at_ms, source_schema, note) VALUES (?, ?, ?)`).run(now, sourceSchema, note);
}
