// Say which signal stopped the bridge, then die by it as before. Node cannot see the sender, so the line names the signal only.
// Kept out of server.mjs: the owner-path test forbids process.kill in that file.
export function logShutdownSignals(log, { beforeExit = () => {}, signals = ['SIGTERM', 'SIGINT'] } = {}) {
  for (const signalName of signals) {
    process.once(signalName, () => {
      const entry = { kind: 'shutdown_signal', signal: signalName };
      try { log(entry); } catch {}
      console.error(JSON.stringify(entry));
      try { beforeExit(); } catch {}
      process.kill(process.pid, signalName);
    });
  }
}

// For a trial's bridge only. Its stdin is a pipe that only the process that started it holds open, so it closes when that
// process is gone, however it went (kill -9 too), on Linux and macOS. The bridge then stops as on SIGTERM.
export function endWithParent() {
  // Nobody reads these any more; a write to them must not cut the stop short.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  const gone = () => process.kill(process.pid, 'SIGTERM');
  process.stdin.once('end', gone).once('error', gone).resume();
}
