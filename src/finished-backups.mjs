// Finished database backups during an update. Nothing ever changes a finished backup, so the copy that an update saves before it switches
// does not hold them: they stay beside the database. Going back replaces the whole data folder, so there they are moved out of the way first
// and moved in again afterwards, by renames on the same disk.
//
// A release without this file expects every backup inside the saved copy and would lose them. So its own copies stay full
// (`leavesBackupsInPlace`), and it refuses the other kind: the saved copy's marker does not say `complete: true` (COMPLETE_BUT_BACKUPS).
import fs from 'node:fs';
import path from 'node:path';
import { defaultPath } from './paths.mjs';
import { witnessRootFor } from './restore-witness.mjs';
import { finishedCopies, isBackupName } from './db-backup-retention.mjs';
import { present, restoreRecoveryRequired } from './restore-start-fence.mjs';

const DATABASE = 'bridge.db';
/** What the marker of a saved copy without the finished backups says in `complete`. Every published release refuses anything but `true` there. */
export const COMPLETE_BUT_BACKUPS = 'except_finished_backups';
/** Does the release in `repo` know such a copy? Asked of the package, not of its version: only a release that ships this file can. Do not rename it. */
export const leavesBackupsInPlace = repo => fs.existsSync(path.join(repo, 'src', 'finished-backups.mjs'));

/**
 * The finished backups that a saved copy of `home` may leave out: {dir, files}, with `dir` relative to the home and `files` from finishedCopies.
 * Null when the copy must be full: no data folder inside the home, another disk, or nothing that can be checked. `known` is an earlier answer.
 */
export function finishedBackups(home, known = null) {
  try {
    const dbFile = path.join(fs.realpathSync(path.dirname(defaultPath(home, '.local/share/dot-bridge/bridge.db'))), DATABASE), folder = path.dirname(dbFile);
    const dir = path.relative(home, folder);
    if (!dir.startsWith(`.local${path.sep}`) || fs.statSync(folder).dev !== fs.statSync(home).dev) return null;
    return { dir, files: finishedCopies(dbFile, witnessRootFor(home, { dbFile }), known?.files) };
  } catch { return null; }
}
export const bytesOf = backups => [...backups?.files.values() ?? []].reduce((sum, file) => sum + file.size, 0);

/** What the marker of the saved copy records about them. Its entries say which files with a backup's name it does hold. */
export const validLeftOut = backups => typeof backups?.dir === 'string' && path.normalize(backups.dir) === backups.dir && backups.dir.startsWith(`.local${path.sep}`) &&
  Array.isArray(backups.left_out) && backups.left_out.every(name => typeof name === 'string' && isBackupName(DATABASE, name));
/** Is the path `rel` in the home a backup that the saved copy with this marker does not hold? Going back keeps every such file, whatever its state. */
export function notInSavedCopy(marker) {
  const held = new Set(marker.entries.map(entry => entry.path));
  return rel => path.dirname(rel) === marker.backups.dir && isBackupName(DATABASE, path.basename(rel)) && !held.has(rel);
}

const syncDir = dir => { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };
const parkedAt = tx => path.join(path.dirname(tx.snapshot), 'backups-kept');
/**
 * Move every backup that the saved copy does not hold out of the data folder, beside the saved copy. On disk before it returns, so no folder that a
 * restore replaces or deletes afterwards holds one. A run that stopped earlier may have moved some already; `skip` names what may go with the data.
 */
export function parkBackups(home, tx, marker, skip = () => false) {
  const from = path.join(home, marker.backups.dir), parked = parkedAt(tx), missing = notInSavedCopy(marker);
  const names = present(from) ? fs.readdirSync(from).filter(name => missing(path.join(marker.backups.dir, name)) && !skip(name) && fs.lstatSync(path.join(from, name)).isFile()) : [];
  if (names.length && !present(parked)) fs.mkdirSync(parked, { mode: 0o700 });
  for (const name of names) fs.renameSync(path.join(from, name), path.join(parked, name));
  if (present(parked)) { syncDir(parked); syncDir(path.dirname(parked)); }
  if (present(from)) syncDir(from);
}
/** Move them back. The empty folder is removed as a plain folder, so one that still holds a backup stops the caller before it can delete the saved copy. */
export function putBackupsBack(home, tx, marker) {
  const to = path.join(home, marker.backups.dir), parked = parkedAt(tx);
  if (!present(parked)) return;
  for (const name of fs.readdirSync(parked)) {
    if (present(path.join(to, name))) throw restoreRecoveryRequired();
    fs.renameSync(path.join(parked, name), path.join(to, name));
  }
  syncDir(to); syncDir(parked);
  fs.rmdirSync(parked);
  syncDir(path.dirname(parked));
}
export const backupsParked = tx => !!present(parkedAt(tx));
