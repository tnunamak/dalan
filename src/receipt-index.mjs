// Which session each owner receipt belongs to, kept in the receipts folder, so a session's inbox opens only its own
// receipts instead of every receipt this computer ever wrote. It holds file names and session names, never a token.
// Inside the folder it is written only where a receipt can be. It has no .json ending, so nothing that reads receipts
// takes it for one.
// It is a cache and never decides what exists: the receipts folder is listed on every read, and a line counts only for
// the very file it was made from. A receipt that is new, or was written again or restored, is opened. So a missing,
// cut-off, old or foreign index costs time and hides nothing, and writers need no lock and no order.
// One line: NAME <tab> FILE <tab> ["producer","thread"] <tab> .   The closing full stop marks a line written completely.
import fs from 'node:fs';
import path from 'node:path';

export const receiptIndexFile = receiptsDir => path.join(receiptsDir, 'receipt-index');
// Each record starts on a new line, so a record cut off by a crash cannot swallow the next one.
const record = (key, r) => `\n${key}\t${JSON.stringify([r.producer ?? null, r.thread ?? null])}\t.\n`;
const BATCH = 200;
// Smaller for the service: with a cold disk the reads between two pauses are what a waiting request waits for.
const BUILD_BATCH = 50;
// A file changed a moment ago could change again without a new time stamp, so it is indexed only when it has settled.
// A stamp of whole seconds can come from a file system that counts in steps of one or two seconds.
const settledMs = ctimeNs => ctimeNs % 1_000_000_000n === 0n ? 2100 : 100;

// The index itself, private, and never a pipe or a link of either kind that lies in its place.
function openIndex(receiptsDir, flags) {
  const fd = fs.openSync(receiptIndexFile(receiptsDir), flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1) throw new Error('not a file of its own');
    if (s.mode & 0o077) fs.fchmodSync(fd, 0o600);
    return fd;
  } catch (error) { fs.closeSync(fd); throw error; }
}

// One write per batch, and a short write is never continued: the rest of the batch could land after another writer's
// bytes and read as a line of its own. What is dropped is only unnamed, so it is opened again.
function append(receiptsDir, records) {
  const bytes = Buffer.from(records);
  try {
    const fd = openIndex(receiptsDir, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT);
    try { return fs.writeSync(fd, bytes) === bytes.length; }
    finally { fs.closeSync(fd); }
  } catch { return false; }
}

function readIndex(receiptsDir, session) {
  let text = '';
  try {
    const fd = openIndex(receiptsDir, fs.constants.O_RDONLY);
    try { text = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  } catch {}
  const known = new Set(), mine = new Set(), wanted = JSON.stringify(session);
  for (const line of text.split('\n')) {
    if (!line.endsWith('\t.')) continue;
    const end = line.indexOf('\t', line.indexOf('\t') + 1), key = line.slice(0, end);
    known.add(key);
    if (line.includes(wanted, end)) mine.add(key);
  }
  return {known, mine};
}

const isReceiptName = name => name.endsWith('.json');
// Only a missing folder means "no receipts". Any other failure must not read as an empty inbox.
function listReceipts(receiptsDir) {
  try { return fs.readdirSync(receiptsDir).filter(isReceiptName); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
// A receipt and the file it is in now: another file under the same name has another key. Null for one that cannot be indexed.
function receiptKey(receiptsDir, name) {
  if (/[\t\n]/.test(name)) return null;
  try {
    const s = fs.lstatSync(path.join(receiptsDir, name), {bigint: true});
    return s.isFile() && Date.now() - Number(s.ctimeMs) >= settledMs(s.ctimeNs) ? `${name}\t${s.ino}.${s.size}.${s.ctimeNs}` : null;
  } catch { return null; }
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
    // Taken before the receipt is read, so a file replaced in between is opened again next time.
    const key = index && receiptKey(receiptsDir, name), known = key && index.known.has(key);
    if (known && !index.mine.has(key)) { cache.set(name, null); continue; }
    const r = readReceipt(receiptsDir, name);
    if (!r) continue;
    // Saved in batches, so a command that is stopped half way still leaves less to do next time.
    if (key && !known && learned.push(record(key, r)) === BATCH) { append(receiptsDir, learned.join('')); learned = []; }
    cache.set(name, producer === null || r.producer === producer || r.thread === producer ? {id: r.request_id, token: r.token} : null);
  }
  if (learned.length) append(receiptsDir, learned.join(''));
  return [...cache.values()].filter(Boolean);
}

// The service fills the index in the background, so that no command has to read every receipt first. It yields between
// batches so that requests are answered meanwhile. Returns the number of receipts it added.
export async function buildReceiptIndex(receiptsDir) {
  const {known} = readIndex(receiptsDir, null);
  const names = listReceipts(receiptsDir);
  let added = 0;
  for (let i = 0; i < names.length; i += BUILD_BATCH) {
    const records = [];
    for (const name of names.slice(i, i + BUILD_BATCH)) {
      const key = receiptKey(receiptsDir, name);
      const r = key && !known.has(key) && readReceipt(receiptsDir, name);
      if (r) records.push(record(key, r));
    }
    if (records.length && !append(receiptsDir, records.join(''))) break; // read-only home: nothing to keep
    added += records.length;
    await new Promise(resolve => setImmediate(resolve));
  }
  return added;
}
