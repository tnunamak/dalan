// Wait for a condition by event, not by a fixed sleep. `check` runs once at once and again on every event that
// `subscribe` delivers, and once more at the deadline, because an event can be lost. The wait ends when it returns true, rejects
// when it throws, and fails at the deadline.
import fs from 'node:fs';

export function until(check, subscribe, { timeoutMs, label }) {
  return new Promise((resolve, reject) => {
    let done = false, unsubscribe = null;
    const finish = error => {
      if (done) return;
      done = true; clearTimeout(timer); unsubscribe?.();
      if (error) reject(error); else resolve();
    };
    const test = () => { try { if (check()) finish(); } catch (error) { finish(error); } };
    const timer = setTimeout(() => { test(); finish(new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)); }, timeoutMs);
    unsubscribe = subscribe(test);
    test();
  });
}

// Events: any output from a child process, or its exit.
export const childOutput = child => listener => {
  child.stdout?.on('data', listener); child.stderr?.on('data', listener); child.on('exit', listener);
  return () => { child.stdout?.off('data', listener); child.stderr?.off('data', listener); child.off('exit', listener); };
};

// Events: any change to an entry in a directory (the file itself may not exist yet).
export const directoryChanges = dir => listener => {
  const watcher = fs.watch(dir, listener);
  return () => watcher.close();
};

// Events: a tick every `ms` milliseconds, for state that has no change event (such as another process exiting).
export const every = ms => listener => {
  const timer = setInterval(listener, ms);
  return () => clearInterval(timer);
};
