// A ChildProcess can emit `error` while its PID is still alive (for example, a failed signal).
// An observed exit plus drained output also proves collection when a caller attaches after close.
export function waitForChildExit(child, { onError = () => {}, onClose = () => {} } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const output = [child.stdout, child.stderr].filter(Boolean);
    const finish = (...args) => {
      if (settled) return;
      settled = true;
      child.removeListener?.('exit', finishIfDrained);
      child.removeListener?.('close', finish);
      for (const stream of output) stream.removeListener?.('close', finishIfDrained);
      onClose(...args);
      resolve();
    };
    const finishIfDrained = () => {
      const knownExit = Number.isInteger(child.exitCode) || typeof child.signalCode === 'string';
      if (knownExit && output.every(stream => stream.closed === true || stream.readableEnded === true))
        finish(child.exitCode ?? null, child.signalCode ?? null);
    };
    child.once('close', finish);
    child.once('exit', finishIfDrained);
    for (const stream of output) stream.once?.('close', finishIfDrained);
    child.once('error', error => {
      onError(error);
      if (!Number.isInteger(child.pid) || child.pid <= 0) finish();
    });
    finishIfDrained();
  });
}
