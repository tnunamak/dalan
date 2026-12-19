// Child process for lock.test.mjs: argv = lockFile logFile startAtMs holdMs. Exit 0 = held the lock, 3 = busy.
// startAtMs may be 'rendezvous': IPC releases readiness and the held lock in two separate steps.
import fs from 'node:fs';
import { acquireLock, LockBusyError } from '../src/lock.mjs';
const [file, log, startAt, holdMs] = process.argv.slice(2);
const rendezvous = startAt === 'rendezvous';
function onCommand(command, announcement) {
  return new Promise((resolve, reject) => {
    process.once('message', received => received === command ? resolve() : reject(new Error('unexpected rendezvous command')));
    process.send(announcement);
  });
}

try {
  if (rendezvous) await onCommand('start', 'ready');
  else while (Date.now() < Number(startAt)) { /* legacy fixture: spin to a common start */ }
  const lock = await acquireLock(file);
  fs.appendFileSync(log, `enter ${process.pid}\n`);
  if (rendezvous) await onCommand('release', 'held');
  else await new Promise(r => setTimeout(r, Number(holdMs)));
  fs.appendFileSync(log, `leave ${process.pid}\n`);
  lock.release();
  process.exit(0);
} catch (e) { process.exit(e instanceof LockBusyError ? 3 : 4); }
