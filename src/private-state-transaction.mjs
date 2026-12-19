// Serialize only the local read/compare/write. Callers finish any remote work
// before entering this section. The existing local lock has crash recovery.
import { acquireLock, LockBusyError } from '../integrations/t3/acp-kit/src/lock.mjs';

export async function withPrivateStateLock(file, change) {
  const deadline = performance.now() + 1000;
  for (;;) {
    let lock;
    try { lock = await acquireLock(file,{guardWaitMs:250}); }
    catch (error) {
      if (!(error instanceof LockBusyError) || performance.now() >= deadline) throw error;
      await new Promise(resolve=>setTimeout(resolve,10));
      continue;
    }
    try { return change(); }
    finally { lock.release(); }
  }
}
