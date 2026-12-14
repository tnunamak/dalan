import fs from 'node:fs';
import path from 'node:path';

const KEEP = 3;
export const stampOf = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
export const PRE_UPGRADE_SUFFIX = /\.pre-v(\d+)-(\d{8}T\d{6}Z)(?:-(\d+))?\.bak$/;

// A consistent copy of the database, taken before an upgrade changes its schema: `bridge.db.pre-v<old>-<UTC stamp>.bak`,
// mode 0600. VACUUM INTO writes a complete copy even while the database is in WAL mode. When the copy fails the caller
// must not migrate, so this throws a message that names the path and the likely cause. Only the 3 newest copies are kept.
export function backupBeforeMigration(db, filename, oldVersion, { now = Date.now() } = {}) {
  const dir = path.dirname(filename), base = path.basename(filename), stamp = stampOf(now);
  let dest = path.join(dir, `${base}.pre-v${oldVersion}-${stamp}.bak`);
  for (let n = 1; fs.existsSync(dest); n++) dest = path.join(dir, `${base}.pre-v${oldVersion}-${stamp}-${n}.bak`);
  try {
    // SQLite accepts an empty target file, so the copy never exists with wider permissions than 0600.
    fs.closeSync(fs.openSync(dest, 'wx', 0o600));
    db.prepare('VACUUM INTO ?').run(dest);
  } catch (error) {
    try { fs.unlinkSync(dest); } catch { /* nothing was created */ }
    throw new Error(`pre_upgrade_backup_failed: could not copy the database (schema ${oldVersion}) to ${dest} before upgrading it, so it was not upgraded: ${error.message}. Free disk space in ${dir} or make it writable, then start again.`);
  }
  fs.chmodSync(dest, 0o600);
  const copies = fs.readdirSync(dir).filter(name => name.startsWith(`${base}.pre-v`)).map(name => ({ name, m: PRE_UPGRADE_SUFFIX.exec(name.slice(base.length)) }))
    .filter(entry => entry.m).sort((a, b) => b.m[2].localeCompare(a.m[2]) || Number(b.m[3] ?? 0) - Number(a.m[3] ?? 0));
  for (const old of copies.slice(KEEP)) fs.unlinkSync(path.join(dir, old.name));
  return dest;
}
