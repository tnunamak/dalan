import { writeProblem } from './http-problems.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// An update window is open from the moment the updater records phase 'switched' (service stopped, snapshot complete) until it
// records 'committed' or finishes a rollback and removes the journal. Rollback restores the snapshot, so any mutation the
// candidate acknowledged inside the window would be lost. The server therefore refuses every mutating entry while it is open.
// A journal of unknown shape or phase can also mean interrupted work. Only the updater's two known nonblocking phases
// release the gate; unreadable or invalid evidence keeps mutations on hold.
export function updateWindowOpen(home = os.homedir()) {
  let text;
  try { text = fs.readFileSync(path.join(home, 'update-transaction.json'), 'utf8'); }
  catch (error) { return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : true; }
  try {
    const journal = JSON.parse(text);
    if (journal === null || typeof journal !== 'object' || Array.isArray(journal) || !Object.hasOwn(journal, 'phase')) return true;
    return journal.phase !== 'prepared' && journal.phase !== 'committed';
  } catch { return true; }
}

export const UPDATE_RETRY_SECONDS = 15;
export function refuseDuringUpdate(res) {
  writeProblem(res, 503, { code: 'service_updating', error: 'service_updating', retryable: true }, { 'retry-after': String(UPDATE_RETRY_SECONDS) });
}
