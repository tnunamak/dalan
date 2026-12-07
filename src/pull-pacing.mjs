export const maxBatchPull = 8;
const sampleLifetimeMs = 15 * 60_000;
const recoveryIntervalMs = 30_000;

// A worker's explicit demand needs no estimate. This local, expiring window only advises older clients.
export function createPullPacing({ now, log }) {
  const windows = new Map();
  const key = ({ worker, subject, connection_id }) => JSON.stringify([worker, subject, connection_id ?? null]);
  const current = identity => {
    const sample = windows.get(key(identity));
    return sample && now() - sample.at < sampleLifetimeMs ? sample : null;
  };
  function observe(identity, signal, retryMs = 0) {
    const at = now(), previous = current(identity), before = previous?.width ?? 1;
    if (signal === 'completed' && at < Math.max(previous?.recoverAt ?? 0, previous?.holdUntil ?? 0)) return;
    const width = signal === 'completed' ? Math.min(before + 1, maxBatchPull) : Math.max(1, Math.floor(before / 2));
    const holdUntil = Math.max(previous?.holdUntil ?? 0, signal === 'capacity_rate_limited' ? at + retryMs : 0);
    for (const [id, sample] of windows) if (at - sample.at >= sampleLifetimeMs) windows.delete(id);
    windows.set(key(identity), { width, at, holdUntil, recoverAt: at + recoveryIntervalMs });
    if (width !== before || holdUntil > (previous?.holdUntil ?? 0)) {
      log({ kind: 'hosted_pull_pacing', worker: identity.worker, signal, previous_width: before,
        advised_width: width, ...(holdUntil > at ? { retry_after_ms: holdUntil - at } : {}) });
    }
  }
  return {
    free(identity, held) {
      const sample = current(identity);
      return now() < (sample?.holdUntil ?? 0) ? 0 : Math.max(0, (sample?.width ?? 1) - held);
    },
    observe,
  };
}


// Only a verified built-in principal with a current, owner-established grant
// qualifies. A worker label, external identity or copied id alone cannot opt in.
export function ownerBoundPullWorker(principal, targets) {
  return principal?.builtin===true&&!principal.local&&principal.scopes?.has('dalan.work')===true&&
    !!principal.connection_id&&targets.some(pin=>['worker','subject','issuer','client_id','connection_id']
      .every(key=>typeof pin[key]==='string'&&pin[key].length>0&&pin[key]===principal[key]));
}

export function pullAdvice({declared, available, ownerBound, pacing}) {
  if(declared!==undefined)return null;
  return ownerBound?available:pacing();
}

// Evidence is descriptive only. It uses the same intersection as the live offer; absent demand uses advice, not the service limit.
export function describePullOffer({declared,advised,free,available,ready,handoffSlots=0}) {
  const chosen=declared===undefined?advised:Math.max(0,declared-handoffSlots);
  const next=Math.min(chosen,available,ready,maxBatchPull);
  const limits={worker_slots:chosen,claimable_lanes:available,ready_jobs:ready,batch_cap:maxBatchPull};
  return {next,evidence:{declared_worker_free_slots:declared??null,
    advised_worker_free_slots:declared===undefined?advised:null,effective_worker_slots:chosen,service_free_lanes:free,
    service_claimable_lanes:available,ready_jobs:ready,max_batch_claims:maxBatchPull,
    limiting_inputs:Object.keys(limits).filter(key=>limits[key]===next)}};
}
