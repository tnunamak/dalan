// Which session each owner receipt belongs to, kept beside the receipts folder, so a session's inbox opens only its own
// receipts instead of every receipt this computer ever wrote. It holds file names and session names, never a token.
// It is a cache and never decides what exists: the receipts folder is listed on every read.
//  - A receipt the index does not name is opened, so a missing, cut-off or older index costs time and hides nothing.
//  - Lines only ever add sessions to a name, and a named receipt is opened and checked. Order and duplicates do not matter,
//    so writers need no lock.
// One line: NAME <tab> ["producer","thread"] <tab> .   The closing full stop marks a line that was written completely.
import fs from 'node:fs';
import path from 'node:path';

export const receiptIndexFile = receiptsDir => path.join(path.dirname(receiptsDir), 'receipt-index');
// Each record starts on a new line, so a record cut off by a crash cannot swallow the next one.
const record = (name, producer, thread) => `\n${name}\t${JSON.stringify([producer ?? null, thread ?? null])}\t.\n`;
const BATCH = 200;

// The write of the index is allowed to fail: an unnamed receipt is simply opened again.
function append(receiptsDir, records) {
  try { fs.appendFileSync(receiptIndexFile(receiptsDir), records, {mode: 0o600}); return true; }
  catch { return false; }
}

// Called before a receipt is created. A request ID whose submit was refused can be written again by another session, so a
// name that is already indexed must get the new session. If that cannot be recorded, drop the whole index.
export function noteReceipt(receiptsDir, name, producer, thread) {
  if (append(receiptsDir, record(name, producer, thread))) return;
  try { fs.unlinkSync(receiptIndexFile(receiptsDir)); } catch {}
}

function readIndex(receiptsDir, session) {
  let text = '';
  try { text = fs.readFileSync(receiptIndexFile(receiptsDir), 'utf8'); } catch {}
  const known = new Set(), mine = new Set(), wanted = JSON.stringify(session);
  for (const line of text.split('\n')) {
    if (!line.endsWith('\t.')) continue;
    const end = line.indexOf('\t'), name = line.slice(0, end);
    known.add(name);
    if (line.includes(wanted, end)) mine.add(name);
  }
  return {known, mine};
}

const isReceiptName = name => name.endsWith('.json');
// Only a missing folder means "no receipts". Any other failure must not read as an empty inbox.
function listReceipts(receiptsDir) {
  try { return fs.readdirSync(receiptsDir).filter(isReceiptName); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
// A receipt still being written does not parse; it stays unnamed and is tried again next time.
function readReceipt(receiptsDir, name) {
  try { const value = JSON.parse(fs.readFileSync(path.join(receiptsDir, name), 'utf8')); return value && typeof value === 'object' ? value : null; }
  catch { return null; }
}

// The receipts of one session, or of every session when producer is null. A parsed receipt is read once per cache.
export function producerReceipts(receiptsDir, producer, cache = new Map()) {
  const fresh = listReceipts(receiptsDir).filter(name => !cache.has(name));
  const index = producer === null || !fresh.length ? null : readIndex(receiptsDir, producer);
  let learned = [];
  for (const name of fresh) {
    const known = index?.known.has(name);
    if (known && !index.mine.has(name)) { cache.set(name, null); continue; }
    const r = readReceipt(receiptsDir, name);
    if (!r) continue;
    // Saved in batches, so a command that is stopped half way still leaves less to do next time.
    if (index && !known && learned.push(record(name, r.producer, r.thread)) === BATCH) { append(receiptsDir, learned.join('')); learned = []; }
    cache.set(name, producer === null || r.producer === producer || r.thread === producer ? {id: r.request_id, token: r.token} : null);
  }
  if (learned.length) append(receiptsDir, learned.join(''));
  return [...cache.values()].filter(Boolean);
}

// The service fills the index in the background, so that no command has to read every receipt first. It yields between
// batches so that requests are answered meanwhile. Returns the number of receipts it added.
export async function buildReceiptIndex(receiptsDir) {
  const {known} = readIndex(receiptsDir, null);
  const missing = listReceipts(receiptsDir).filter(name => !known.has(name));
  let added = 0;
  for (let i = 0; i < missing.length; i += BATCH) {
    const records = [];
    for (const name of missing.slice(i, i + BATCH)) {
      const r = readReceipt(receiptsDir, name);
      if (r) records.push(record(name, r.producer, r.thread));
    }
    if (records.length && !append(receiptsDir, records.join(''))) break; // read-only home: nothing to keep
    added += records.length;
    await new Promise(resolve => setImmediate(resolve));
  }
  return added;
}
