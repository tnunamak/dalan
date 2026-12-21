// Recognize only titles published by the two owned test processes, not the launcher command containing the source.
import { spawnSync } from 'node:child_process';
export function ownedHeartbeatPids(output, marker) {
  const want = [marker + '_ROOT', marker + '_WRITER'];
  const found = new Map();
  for (const line of output.split('\n')) {
    const fields = /^\s*(\d+)\s+(.*?)\s*$/u.exec(line);
    if (fields && want.includes(fields[2])) found.set(fields[2], Number(fields[1]));
  }
  if (!want.every(title => found.has(title))) return null;
  const pair = want.map(title => found.get(title));
  return pair[0] !== pair[1] ? pair : null;
}
const snapshot = () => {
  const result = spawnSync('ps', ['-ww', '-eo', 'pid=,args='], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout : '';
};
export async function waitForOwnedHeartbeat(marker, { sleep, read = snapshot, now = Date.now, timeoutMs = 10000 }) {
  const end = now() + timeoutMs;
  do {
    const pair = ownedHeartbeatPids(read(), marker);
    if (pair) return pair;
    if (now() >= end) return null;
    await sleep(25);
  } while (now() <= end);
  return null;
}
