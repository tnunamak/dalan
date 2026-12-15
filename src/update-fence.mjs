import fs from 'node:fs';
import path from 'node:path';

// While an update is in flight its journal names the one release allowed to serve. A server of any other release
// refuses to start, so a crash or a stray restart cannot bring up the wrong package against the update's database.
// No journal, or a journal this check cannot read as a valid fence, means no fence; `service recover` judges bad journals.
const PHASES = new Set(['prepared', 'switched', 'committed']);
export function checkUpdateFence({ home, version }) {
  let tx;
  try { tx = JSON.parse(fs.readFileSync(path.join(home, 'update-transaction.json'), 'utf8')); } catch { return; }
  if (!tx || typeof tx !== 'object' || !PHASES.has(tx.phase) || typeof tx.fence_release !== 'string' || !tx.fence_release) return;
  if (tx.fence_release !== version) throw new Error(`update_fence_mismatch: an update expects release ${tx.fence_release}; this is ${version}`);
}
