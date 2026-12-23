// The messages on the line between an app that ships Dalan and the Dalan it started (docs/app-approval.md). This file only reads
// bytes into lines and checks their shape. It holds no state and does nothing: what a message does is in app-approval.mjs.

// What the connection of an approval records as its redirect address: the record needs one, and an approval has no browser.
export const APP_APPROVAL_REDIRECT = 'urn:dalan:app-approval';
export const APP_LINE_VERSION = 1;
export const APP_LINE_FD = 3;
export const APP_LINE_ENV = 'DALAN_APP_LINE_FD';
export const MAX_LINE_BYTES = 65536; // the newline counts
export const MAX_APPROVALS = 500; // standing at one time, and so also the longest list

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CLICK = /^[A-Za-z0-9_-]{16,64}$/;
const CIRCLE = /^[A-Za-z0-9_.:-]{1,128}$/;
const WORKER = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED_WORKERS = new Set(['pool', 'unknown', 'dot']);

const FIELDS = Object.freeze({
  approve: ['id', 'type', 'click', 'key', 'worker', 'circle'],
  end: ['id', 'type', 'click'],
  end_circle: ['id', 'type', 'circle'],
  standing: ['id', 'type', 'clicks'],
});

// Every error word of the line, with one plain sentence. Messages never repeat what was sent: a key or an ID must not reach a log
// through an error text.
export const APP_LINE_ERRORS = Object.freeze({
  too_long: `The line is longer than ${MAX_LINE_BYTES} bytes.`,
  bad_message: 'The line is not a message that Dalan knows: one JSON object with exactly the fields of its type.',
  bad_key: 'The key is not an Ed25519 public key: 32 bytes as base64url without padding.',
  bad_worker_name: 'A worker name is 1 to 32 characters: a lower-case letter, then lower-case letters, digits, "_" or "-". "pool", "unknown" and "dot" are taken.',
  list_not_sent: 'Dalan has no good list of the standing approvals yet. Send "standing" first.',
  ended_click: 'This click ID was ended. It stays ended. A new click needs a new ID.',
  other_key: 'This click ID was already used with another key.',
  click_reused: 'This click ID was already used with another worker or circle.',
  name_in_use: 'A worker with this name exists already, and this click may not take it over.',
  name_of_other_circle: 'This worker name was used for another circle. Each circle needs a worker name of its own.',
  too_many_approvals: `${MAX_APPROVALS} approvals stand already. End one first.`,
  clock_unverified: 'Dalan cannot bound the current time, so it approves nothing now.',
  failed: 'Dalan could not do this. Its log says why. Send the same message again.',
});

export function isLenderKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  // Canonical spelling only: two spellings of one key must not read as two keys.
  return Buffer.from(value, 'base64url').toString('base64url') === value;
}

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

const CHECKS = Object.freeze({
  click: value => matches(CLICK, value) ? null : 'bad_message',
  circle: value => matches(CIRCLE, value) ? null : 'bad_message',
  key: value => isLenderKey(value) ? null : 'bad_key',
  worker: value => matches(WORKER, value) && !RESERVED_WORKERS.has(value) ? null : 'bad_worker_name',
  clicks: value => Array.isArray(value) && value.length <= MAX_APPROVALS && value.every(item => matches(CLICK, item)) ? null : 'bad_message',
});

// Returns { message } or { error, id, closes }. `closes`: Dalan cannot know what the app meant to end, so it refuses every lender
// until the next good list. That is every unreadable line, and a wrong "end", "end_circle" or "standing". A wrong "approve" adds
// nothing and closes nothing.
export function parseAppMessage(line) {
  const refuse = (error, id = null, closes = true) => ({ error, id, closes });
  if (line.length + 1 > MAX_LINE_BYTES) return refuse('too_long');
  let value;
  try { value = JSON.parse(typeof line === 'string' ? line : new TextDecoder('utf-8', { fatal: true }).decode(line)); }
  catch { return refuse('bad_message'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return refuse('bad_message');
  const id = matches(ID, value.id) ? value.id : null;
  // A string first: any other value may throw when it is read as a property name.
  if (typeof value.type !== 'string' || !Object.hasOwn(FIELDS, value.type)) return refuse('bad_message', id);
  const fields = FIELDS[value.type], closes = value.type !== 'approve';
  if (id === null || Object.keys(value).length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) return refuse('bad_message', id, closes);
  for (const field of fields.slice(2)) {
    const error = CHECKS[field](value[field]);
    if (error) return refuse(error, id, closes);
  }
  return { message: value };
}

// Cuts a byte stream into lines. An over-long line is reported once, as soon as it is too long, and dropped up to its newline,
// so that no more than one line is ever held.
export function lineReader(onLine, onTooLong) {
  let held = [], size = 0, dropping = false;
  return chunk => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        size += end - start;
        if (size + 1 > MAX_LINE_BYTES) { dropping = true; held = []; onTooLong(); }
        else if (end > start) held.push(chunk.subarray(start, end));
      }
      if (newline < 0) return;
      if (!dropping) onLine(Buffer.concat(held));
      held = []; size = 0; dropping = false;
      start = newline + 1;
    }
  };
}
