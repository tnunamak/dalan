import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// A sender whose first reply was lost sends the same job again, with a new ID made up for it. This finds the ID the first
// send used, so the second send is the same request and the bridge answers it as a duplicate.
// One small file per (session, job content) holds that ID. It is written before anything is sent.
const ID = /^[-\w]{8,128}$/;
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

// `content` is everything the sender chose; `freshId` is the ID made up for this send. `stateOf(id)` answers what became of an
// earlier send: 'ended', or anything else. Only a job that has ended makes room for a new one: an open job, one the bridge
// never got and one nobody can ask about all keep their ID. Returns the ID to send with, and whether it is an earlier one.
export async function submitIntent({ dir, session, content, freshId, stateOf }) {
  if (!session) return { id: freshId, repeated: false };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, createHash('sha256').update(JSON.stringify([1, session, canonical(content)])).digest('hex'));
  const draft = `${file}.${randomUUID()}`;
  fs.writeFileSync(draft, freshId, { mode: 0o600, flag: 'wx' });
  try {
    // A link appears with its content and only once, so of two equal sends at the same moment one takes the other's ID.
    try { fs.linkSync(draft, file); return { id: freshId, repeated: false }; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const earlier = fs.readFileSync(file, 'utf8');
    if (ID.test(earlier) && await stateOf(earlier) !== 'ended') return { id: earlier, repeated: true };
    fs.renameSync(draft, file);
    return { id: freshId, repeated: false };
  } finally { fs.rmSync(draft, { force: true }); }
}

export const alreadyOpenNote = id => `This job is already open as ${id}; nothing new was sent. To send a second one on purpose, give it its own request_id.`;
