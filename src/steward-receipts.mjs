// Every job this bridge home owns, found from its receipt directory. A receipt file is named by the hash of its request ID, so
// the scan can skip jobs the steward has already settled without opening their files, and its mtime (set when the job was
// submitted) bounds how far back to look.
import fs from 'node:fs';
import path from 'node:path';
import { ownerReceiptFile } from './paths.mjs';
import { readReceiptHeader } from './recent-requester-jobs.mjs';

const receiptName = /^[a-f0-9]{64}\.json$/;
export const OWNER_STATES_BATCH = 500;

// Receipts at or after sinceMs whose IDs are not in `settled`, as [{id, capability}], newest first.
export function scanOwnerReceipts(directory, { sinceMs, settled = new Set() }) {
  const uid = process.getuid();
  let folder;
  try { folder = fs.lstatSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (!folder.isDirectory() || folder.uid !== uid || (folder.mode & 0o077) !== 0) throw new Error('the steward needs a private receipt directory owned by this user');
  const skip = new Set([...settled].map(id => path.basename(ownerReceiptFile(directory, id))));
  const found = [];
  for (const name of fs.readdirSync(directory)) {
    if (!receiptName.test(name) || skip.has(name)) continue;
    const file = path.join(directory, name);
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o777) !== 0o600 || stat.mtimeMs < sinceMs) continue;
    const proof = readReceiptHeader(directory, file, uid);
    if (proof) found.push({ time: stat.mtimeMs, id: proof.id, capability: proof.capability });
  }
  return found.sort((a, b) => b.time - a.time).map(({ id, capability }) => ({ id, capability }));
}

// Status of each receipt through the owner-states route, 500 per call. A batch the bridge refuses is halved until the one
// receipt it cannot read is found; that one is reported and skipped, so a single bad receipt never hides the rest.
// `request(route, method, payload)` is the CLI's own bridge call.
// `onItemError(id, message, classification)` receives the bridge's per-receipt error and its optional classification.
// `onOmitted(id)` receives items absent from a completed batch response, not failed requests.
export const OWNER_STATE_INVALID_RESPONSE = 'owner_state_invalid_response';
const invalidOwnerStateResponse = () => Object.assign(
  new Error('The bridge returned invalid owner-state data; no steward action was taken.'), { code: OWNER_STATE_INVALID_RESPONSE });
// Assignment states, plus the owner projection for pending verification and acquired work orders.
const ownerStateStatuses = new Set(['queued', 'claimed', 'checking', 'finished', 'cancelled', 'acquired']);
const nonemptyString = value => typeof value === 'string' && value.length > 0;

export async function ownerStatuses(request, items, { onUnreadable = () => {}, onItemError = () => {}, onOmitted = () => {} } = {}) {
  const out = [], observations = [];
  const read = async batch => {
    try {
      const reply = await request('/owner-states', 'POST', { items: batch.map(({ id, capability }) => ({ id, capability })) });
      if (!Array.isArray(reply?.states)) throw invalidOwnerStateResponse();
      const missing = new Set(batch.map(({ id }) => id));
      for (const state of reply.states) {
        if (!state || !missing.delete(state.request_id)) throw invalidOwnerStateResponse();
        const isError = nonemptyString(state.error), hasStatus = nonemptyString(state.status);
        if (isError === hasStatus || (isError && state.status !== undefined) ||
            (hasStatus && (state.error !== undefined || !ownerStateStatuses.has(state.status)))) throw invalidOwnerStateResponse();
        if (isError) observations.push(() => onItemError(state.request_id, state.error, state.classification));
        else out.push({ id: state.request_id, status: state.status });
      }
      for (const id of missing) observations.push(() => onOmitted(id));
    } catch (error) {
      // A failed whole read says nothing about any individual receipt.
      if (error?.code === OWNER_STATE_INVALID_RESPONSE || error?.kind === 'transport' || error?.http_status === 503) throw error;
      if (batch.length === 1) { observations.push(() => onUnreadable(batch[0].id, error)); return; }
      const middle = batch.length >> 1;
      await read(batch.slice(0, middle));
      await read(batch.slice(middle));
    }
  };
  for (let i = 0; i < items.length; i += OWNER_STATES_BATCH) await read(items.slice(i, i + OWNER_STATES_BATCH));
  for (const observe of observations) observe();
  return out;
}
