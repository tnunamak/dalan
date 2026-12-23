import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// A sender whose first reply was lost sends the same job again, with a new ID made up for it. This finds the ID the first
// send used, so the second send is the same request and the bridge answers it as a duplicate.
// One small file per (session, job content) holds that ID. It is written before anything is sent.
const ID = /^[-\w]{8,128}$/;
const KEEP_MS = 30 * 86_400_000;
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

// Whether the sender is done with a job, so that the same words again mean a new job. A finished result that nobody has read
// is not done: its sender may never have learned the ID. A deleted job is done; any other failure to read says nothing.
export const senderIsDone = (job, error) => error?.code === 'deleted' || job?.status === 'cancelled' || (job?.status === 'finished' && job.use_states?.unread?.value !== true);

// `content` is everything the sender chose; `freshId` is the ID made up for this send. `isDone(id)` answers senderIsDone for an
// earlier send; false also when nobody can say. Returns the ID to send with, and whether it is an earlier one.
export async function submitIntent({ dir, session, content, freshId, isDone }) {
  const fresh = { id: freshId, repeated: false };
  if (!session) return fresh;
  let draft;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    forgetOld(dir);
    draft = path.join(dir, `draft-${randomUUID()}`);
    fs.writeFileSync(draft, freshId, { mode: 0o600, flag: 'wx' });
    // Each file is written once and never changed. When its job is done, the next equal send uses the file named after that
    // job. So equal sends at the same moment always look for the same file, and only one of them can make it.
    for (let after = '';;) {
      const file = path.join(dir, createHash('sha256').update(JSON.stringify([2, session, canonical(content), after])).digest('hex'));
      try { fs.linkSync(draft, file); return fresh; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const earlier = fs.readFileSync(file, { encoding: 'utf8', flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
      if (!ID.test(earlier)) throw new Error('not a saved ID');
      // A note in use stays: without the first one, the next send would start over and make a second job.
      const done = `${file}-done`, now = new Date();
      touch(file, now);
      if (fs.existsSync(done)) touch(done, now);
      else if (await isDone(earlier)) fs.writeFileSync(done, '', { mode: 0o600 }); // done stays done, so it is asked once
      else return { id: earlier, repeated: true };
      after = earlier;
    }
  } catch { return fresh; } // The note could not be kept or read. Sending the job matters more than recognising a repeat.
  finally { if (draft) fs.rmSync(draft, { force: true }); }
}

// The ID is already read, so a note that cannot be touched never hides it.
const touch = (file, now) => { try { fs.utimesSync(file, now, now); } catch { /* another send removed it, or it is not ours to change */ } };

function forgetOld(dir) {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try { if (Date.now() - fs.lstatSync(file).mtimeMs > KEEP_MS) fs.rmSync(file, { force: true }); } catch { /* another send removed it */ }
  }
}

export const alreadySentNote = (id, { typed = false } = {}) => `You sent this job before: it is ${id}, and no second one was made. To send it once more on purpose, change its text${typed ? '' : ' or give it a request_id of its own'}.`;
