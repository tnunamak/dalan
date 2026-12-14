// The short, plain `dalan status` output. Pure: it reads the /status document and returns text. `dalan status --json`
// prints the full document instead, so nothing here is a contract for scripts.

import path from 'node:path';
export function age(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172_800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} days`;
}

const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

const knownCount = value => Number.isSafeInteger(value) && value >= 0;
const positiveCount = value => knownCount(value) && value > 0;
const countOf = (counts, status) => (Array.isArray(counts) ? counts : []).find(c => c.status === status)?.count ?? 0;
const readCounts = (view, keys) => keys.every(key => knownCount(view?.[key]));

// The status document cannot tell which client made a worker's last call (after `dalan try` it is the demo worker), so
// the line reports when the worker last called, not whether "your" worker is connected.
function workerLine(name, w, { now, oldestMs }) {
  const last = w.last_call_at ? Date.parse(w.last_call_at) : NaN;
  const push=w.event_subscription;
  const pickup=push?.state==='signal_poll' ? 'signal poll' : (w.subscriptions_active ?? 0) > 0 ? 'subscribed' : null;
  const connection = [pickup, Number.isFinite(last) ? `last call ${age(now - last)} ago` : 'no calls yet'].filter(Boolean).join(', ');
  const counts = Array.isArray(w.counts) ? w.counts : [];
  const queued = countOf(counts, 'queued'), claimed = countOf(counts, 'claimed'), finished = countOf(counts, 'finished');
  const others = counts.filter(c => !['queued', 'claimed', 'finished'].includes(c.status) && c.count > 0).map(c => `${c.count} ${String(c.status).replaceAll('_', ' ')}`);
  const reason={revoked:'last subscription revoked',expired:'last subscription expired',
    callback_auth_failures:'callback authentication refused',rotation_blocked:'signing-key rotation pending',
    polling_observed_push_unverified:'polling observed',unmanaged:'unmanaged route'}[push?.state];
  const alert=push?.pickup_poll?.state==='stale'?`${push.eligible_queued} eligible, worker pickup poll overdue`:
    push?.queued_without_verified_subscription?
      `${push.eligible_queued} eligible with no verified push${reason?` (${reason})`:''}`:null;
  const parts = [connection, Array.isArray(w.counts)
    ? `${queued} queued${queued && oldestMs != null ? ` (oldest ${age(oldestMs)})` : ''}` : 'queue count unknown',
    ...(claimed ? [`${claimed} claimed`] : []), ...others, ...(Array.isArray(w.counts) ? [`${finished} finished`] : []), ...(alert ? [alert] : [])];
  if (readCounts(w.pickup, ['open', 'lapsed', 'eligible_not_woken'])) {
    parts.push(`pickup: ${w.pickup.open} open, ${w.pickup.lapsed} lapsed, ${w.pickup.eligible_not_woken} eligible not woken`);
  }
  if (readCounts(w.start, ['open', 'lapsed', 'not_observable'])) {
    parts.push(`first work: ${w.start.open} awaiting observation, ${w.start.lapsed} not observed by the deadline, ${w.start.not_observable} not observable`);
  } else if (claimed) {
    parts.push('first-work observation unavailable');
  }
  return { text: `Worker ${name}: ${parts.join(' · ')}`, queued, claimed, total: counts.reduce((n, c) => n + c.count, 0) };
}

// status: the /status document. home: the bridge home. url: the bridge's public origin, or null. trial: a `dalan try` home.
// cli: how to name this CLI in the commands it prints (`dalan`, `npx @tnunamak/dalan` or node and a path).
// Owner alerts in plain words. Without a configured route the line names no transport, so a bridge without one stays neutral.
// Reasons specific to the owner thread's transport are shown as their code; they only occur once a thread is configured.
const attentionReasons={no_owner_thread:'no alert route configured, alerts are only logged',
  not_accepted:'the last alert was refused',send_unconfirmed:'the last alert may not have arrived',
  local_alert_state_unavailable:'the alert record could not be read'};
export function ownerAttentionLine(attention) {
  if(!attention) return null;
  const route=attention.channel==='none'?'none':attention.channel==='unknown'?'unknown':'owner thread';
  const state=attention.state==='unresolved'?`unresolved: ${attentionReasons[attention.reason]??attention.reason??'unknown'}`:attention.state;
  return `Owner alerts: ${route} (${state})`;
}
export function formatStatusSummary(status, { home, url = null, trial = false, now = Date.now(), cli = 'dalan', envHome = null } = {}) {
  const byWorker = Object.entries(status?.by_worker ?? {}).sort(([a], [b]) => a.localeCompare(b));
  // The bridge reports the oldest queued age for all workers together, so it is shown only when one worker has queued work.
  const queuedWorkers = byWorker.filter(([, w]) => countOf(w.counts, 'queued') > 0);
  const oldestMs = queuedWorkers.length === 1 ? status?.oldest_queue_age_ms ?? null : null;
  const workers = byWorker.map(([name, w]) => workerLine(name, w, { now, oldestMs: queuedWorkers[0]?.[0] === name ? oldestMs : null }));
  const paused = status?.paused === true || status?.dispatch?.state === 'paused';
  const lines = [`Bridge: ${paused ? 'running, paused' : 'running'}${url ? ` on ${url}` : ''} (${trial ? 'trial home' : 'home'} ${home})${paused && status.pause_reason ? `. Pause reason: ${status.pause_reason}` : ''}`,
    ...(workers.length ? workers.map(w => w.text) : ['Workers: none yet'])];
  if(status?.owner_attention) lines.push(ownerAttentionLine(status.owner_attention));
  for (const [name, offer] of Object.entries(status?.worker_pull_offers ?? {})) {
    const hint = offer?.last_observed_hint?.recommended_claims;
    lines.push(`${name} pull: ${knownCount(offer?.free_lanes) ? offer.free_lanes : 'unknown'} free lanes, ${knownCount(offer?.ready_queued) ? offer.ready_queued : 'unknown'} ready, last hint ${hint ?? 'unknown'}`);
  }
  // A wake held because its parent stopped is invisible in the queue counts: it left the send queue and waits for the parent.
  const held = Number.isInteger(status?.held_wakes) ? status.held_wakes : 0;
  if (held > 0) lines.push(`${held} held wake${held === 1 ? '' : 's'}: the parent thread stopped, so the wake waits until it runs again (see: ${cli} inbox --all)`);
  const totals = Array.isArray(status?.counts) ? status.counts : [];
  const total = workers.reduce((n, w) => n + w.total, 0) || totals.reduce((n, c) => n + c.count, 0);
  const queued = workers.some(w => positiveCount(w.queued)) || positiveCount(countOf(totals, 'queued')) || positiveCount(status?.dispatch?.queued_live);
  const claimed = workers.some(w => positiveCount(w.claimed)) || positiveCount(countOf(totals, 'claimed'));
  const ready = (status?.paused === false || status?.dispatch?.state === 'dispatch_gap') &&
    (Object.values(status?.worker_pull_offers ?? {}).some(offer => positiveCount(offer?.ready_queued)) ||
      byWorker.some(([, w]) => positiveCount(w.event_subscription?.eligible_queued)));
  const countsObserved = Array.isArray(status?.counts) ||
    (byWorker.length > 0 && byWorker.every(([, w]) => Array.isArray(w.counts)));
  const exactJob = `check the exact job: ${cli} status --request REQUEST_ID --json`;
  const next = paused ? `dispatch is paused; queued jobs stay queued. ${exactJob}`
    : ready ? `ready work is queued and unclaimed; a wake alone does not prove pickup. ${exactJob}`
      : queued ? `work is queued, but this view does not confirm readiness. ${exactJob}`
        : claimed ? `a claim does not show that work started. ${exactJob}`
          : !countsObserved ? `pickup state is unknown. ${exactJob}`
            : total ? `see what needs you: ${cli} inbox --all`
              : `no queued work observed; see how to queue a job: ${cli} submit --help`;
  // A trial home is never picked up without DALAN_HOME, and a status run as `DALAN_HOME=... dalan status` leaves the
  // shell without it. A process cannot see its parent shell, so a trial summary always says how to select the home:
  // a command, true in every shell. Other homes are chosen deliberately and get no line.
  const select = trial && (!envHome || path.resolve(envHome) !== path.resolve(home)) ? [`In this shell, select this bridge home: export DALAN_HOME=${shellQuote(home)}`] : [];
  return [...lines, ...select, `Next: ${next}`, `Full detail: ${cli} status --json`].join('\n');
}
