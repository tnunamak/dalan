// Every job this bridge home owns, found from its receipt directory. A receipt file is named by the hash of its request ID, so
// the scan can skip jobs the steward has already settled without opening their files. Submission time must not bound the scan:
// a job submitted long before publishing was enabled can still finish inside the publish window, and the finish time (read
// from the bridge, below) is what bounds it -- a pre-window finish is settled once and never scanned again.
import fs from 'node:fs';
import path from 'node:path';
import { ownerReceiptFile } from './paths.mjs';
import { readReceiptHeader } from './recent-requester-jobs.mjs';

const receiptName = /^[a-f0-9]{64}\.json$/;
export const OWNER_STATES_BATCH = 500;
const FILE_IO_ERRORS = new Set(['EIO', 'ESTALE']);
const receiptFileIO = () => ({ code: 'receipt_unreadable', reason: 'receipt_file_io' });

// Receipts whose IDs are not in `settled`, as [{id, capability}], newest submission first.
export function scanOwnerReceipts(directory, { settled = new Set(), limit = Infinity, skipNames = new Set(), onUnreadable = () => {}, cursor, onCursor = () => {} } = {}) {
  const uid = process.getuid();
  let folder;
  try { folder = fs.lstatSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (!folder.isDirectory() || folder.uid !== uid || (folder.mode & 0o077) !== 0) throw new Error('the steward needs a private receipt directory owned by this user');
  const skip = new Set([...settled].map(id => path.basename(ownerReceiptFile(directory, id))));
  const headers = [];
  for (const name of fs.readdirSync(directory)) {
    if (!receiptName.test(name) || skip.has(name) || skipNames.has(name)) continue;
    const file = path.join(directory, name);
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (error) {
      if (error?.code === 'ENOENT') continue;
      const localIO = FILE_IO_ERRORS.has(error?.code);
      // As with header reads, unexpected or process-wide faults must stop
      // discovery rather than put an otherwise valid receipt on cooldown.
      if (!localIO && !['EACCES', 'ELOOP'].includes(error?.code)) throw error;
      headers.push({ file, name, time: -Infinity, readable: false, diagnostic: localIO ? receiptFileIO() : undefined });
      continue;
    }
    const readable = stat.isFile() && stat.uid === uid && (stat.mode & 0o777) === 0o600;
    headers.push({ file, time: stat.mtimeMs, name, readable });
  }
  headers.sort((a, b) => b.time - a.time || a.name.localeCompare(b.name));
  // Prefer newer receipts but reserve a quarter for old jobs that might just have finished.
  const newest = Math.ceil(limit * 0.75);
  let chosen = headers;
  if (headers.length > limit) {
    const latest = headers.slice(0, newest);
    const spill = limit - latest.length;
    if (cursor === undefined) chosen = [...latest, ...(spill > 0 ? headers.slice(-spill).reverse() : [])];
    else {
      // Stable receipt filenames, not mtime or cooldown, determine the rotating part of the scan.
      const rest = headers.slice(newest).sort((a, b) => a.name.localeCompare(b.name));
      const index = rest.findIndex(entry => cursor == null || entry.name > cursor);
      const start = index < 0 ? 0 : index;
      const turn = [...rest.slice(start), ...rest.slice(0, start)].slice(0, spill);
      chosen = [...latest, ...turn];
      if (turn.length) onCursor(turn.at(-1).name);
    }
  }
  const found = [];
  for (const { file, name, readable, diagnostic } of chosen) {
    if (!readable) { onUnreadable(name,diagnostic); continue; }
    let proof;
    try { proof = readReceiptHeader(directory, file, uid); }
    catch (error) {
      // A fault reading this exact receipt cannot authorize it, and must
      // not discard every other receipt. Directory and process-wide errors
      // still stop the scan; do not turn them into per-file cooldowns.
      if (!FILE_IO_ERRORS.has(error?.code)) throw error;
      onUnreadable(name,receiptFileIO());
      continue;
    }
    if (proof) found.push({ id: proof.id, capability: proof.capability });
    else onUnreadable(name);
  }
  return found;
}

// Status of each receipt through the owner-states route, 500 per call. A batch the bridge refuses is halved until the one
// receipt it cannot read is found; that one is reported and skipped, so a single bad receipt never hides the rest.
// `request(route, method, payload)` is the CLI's own bridge call.
// `onItemError(id, message)` hears of a receipt the bridge answered for with an error of its own (it does not own it, say).
export async function ownerStatuses(request, items, { onUnreadable = () => {}, onItemError = () => {} } = {}) {
  const out = [];
  const read = async batch => {
    try {
      const reply = await request('/owner-states', 'POST', { items: batch.map(({ id, capability }) => ({ id, capability })) });
      for (const state of reply.states ?? []) {
        if (state.error) onItemError(state.request_id, String(state.error));
        else if (state.request_id) out.push({ id: state.request_id, status: state.status, finished_at: state.inbox?.finished_at ?? state.finished_at ?? null });
      }
    } catch (error) {
      // The bridge being away or restarting says nothing about one receipt.
      if (error?.kind === 'transport' || error?.http_status === 503) throw error;
      if (batch.length === 1) { onUnreadable(batch[0].id, error); return; }
      const middle = batch.length >> 1;
      await read(batch.slice(0, middle));
      await read(batch.slice(middle));
    }
  };
  for (let i = 0; i < items.length; i += OWNER_STATES_BATCH) await read(items.slice(i, i + OWNER_STATES_BATCH));
  return out;
}
