import fs from 'node:fs';
import path from 'node:path';
import { assertManagedSchemaUnfenced } from './managed-schema-fence.mjs';

// While an update is in flight its journal names the one release allowed to serve. A server of any other release
// refuses to start, so a crash or a stray restart cannot bring up the wrong package against the update's database.
// No journal (ENOENT) means no fence. A journal that exists but cannot be read, parsed or is not an object fails closed:
// the start is refused until `service recover` judges it. A valid journal with no fence_release (written by a release
// before the fence existed) is tolerated, so an update from such a release can still start the new one.
const PHASES = new Set(['prepared', 'switched', 'committed', 'forward_retaining']);
export function checkUpdateFence({ home, version }) {
  assertManagedSchemaUnfenced(home);
  let tx;
  try { tx = JSON.parse(fs.readFileSync(path.join(home, 'update-transaction.json'), 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT') return; throw new Error('update_fence_unreadable: run dalan service recover'); }
  if (!tx || typeof tx !== 'object' || Array.isArray(tx)) throw new Error('update_fence_unreadable: run dalan service recover');
  if(tx.phase==='forward_retaining'&&(typeof tx.fence_release!=='string'||!tx.fence_release))
    throw new Error('update_fence_unreadable: run dalan service recover');
  if (!PHASES.has(tx.phase) || typeof tx.fence_release !== 'string' || !tx.fence_release) return;
  if (tx.fence_release !== version) throw new Error(`update_fence_mismatch: an update expects release ${tx.fence_release}; this is ${version}`);
}
