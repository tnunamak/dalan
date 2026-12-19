// The short, plain `dalan status` output. Pure: it reads the /status document and returns text. `dalan status --json`
// prints the full document instead, so nothing here is a contract for scripts.

import path from 'node:path';
import { docsUrl } from './docs-url.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';
import { trustLines } from './service-trust.mjs';
import { callerRouteLines } from './caller-route-status.mjs';

const CONNECT_URL = docsUrl('README.md', 'connect-your-own-worker');

export function age(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172_800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} days`;
}

const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

const recoveryHeld = status => status?.recovery_point?.code === 'recovery_point_unverified' ||
  ['held', 'checking'].includes(status?.recovery_point?.state);
const observedAt = (value, now) => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(now) && Number.isFinite(at) && at <= now ? at : NaN;
};

const countOf = (counts, status) => (counts ?? []).find(c => c.status === status)?.count ?? 0;

// The status document cannot tell which client made a worker's last call (after `dalan try` it is the demo worker), so
// the line reports when the worker last called, not whether "your" worker is connected.
function workerLine(name, w, { now, oldestMs }) {
  const last = observedAt(w.last_call_at, now);
  const push=w.event_subscription;
  const pickup=push?.state==='signal_poll' ? 'signal poll configured' : (w.subscriptions_active ?? 0) > 0 ? 'subscription configured' : null;
  const connection = [pickup, Number.isFinite(last) ? `last call ${age(now - last)} ago` : 'no calls yet'].filter(Boolean).join(', ');
  const queued = countOf(w.counts, 'queued'), claimed = countOf(w.counts, 'claimed'), finished = countOf(w.counts, 'finished');
  const others = (w.counts ?? []).filter(c => !['queued', 'claimed', 'finished'].includes(c.status) && c.count > 0).map(c => `${c.count} ${String(c.status).replaceAll('_', ' ')}`);
  const reason={revoked:'last subscription revoked',expired:'last subscription expired',
    callback_auth_failures:'callback authentication refused',rotation_blocked:'signing-key rotation pending',
    polling_observed_push_unverified:'polling observed',unmanaged:'unmanaged route'}[push?.state];
  const alert=push?.pickup_poll?.state==='stale'?`${push.eligible_queued} eligible, worker pickup poll overdue`:
    push?.queued_without_verified_subscription?
      `${push.eligible_queued} eligible with no verified push${reason?` (${reason})`:''}`:null;
  // rel91: the store's stall verdict, with its reason and since-when.
  const stallReason={no_claims:'no claims',polls_with_free_lanes_without_claiming:'polls with free lanes but claims nothing'};
  const stall=w.stall?.state==='stalled'?`stalled ${age(w.stall.stalled_for_ms)}, ${stallReason[w.stall.reason]??w.stall.reason}, since ${w.stall.since}`:w.stall?.state==='unknown'?'stall evidence unknown':null;
  const handbacks=w.unworked_handbacks;
  const parts = [connection, `${queued} queued${queued && oldestMs != null ? ` (oldest ${age(oldestMs)})` : ''}`,
    ...(claimed ? [`${claimed} in progress`] : []), ...others, `${finished} finished`,...(alert?[alert]:[]),...(stall?[stall]:[]),
    ...(handbacks?.last_24h>0?[`hand-backs without work: ${handbacks.last_hour} in 1 h, ${handbacks.last_24h} in 24 h`]:[]),
    ...(w.pickup&&w.start?[`pickup: ${w.pickup.open} open, ${w.pickup.lapsed} lapsed, ${w.pickup.eligible_not_woken} eligible not woken`,
      `start: ${w.start.open} open, ${w.start.lapsed} lapsed, ${w.start.not_observable} not observable`]:[])];
  return { text: `Worker ${name}: ${parts.join(' · ')}`, queued, total: (w.counts ?? []).reduce((n, c) => n + c.count, 0) };
}

// status: the /status document. home: the bridge home. url: the bridge's public origin, or null. trial: a `dalan try` home.
// cli: how to name this CLI in the commands it prints (`dalan`, `npx @tnunamak/dalan` or node and a path).
// Owner alerts in plain words. Without a configured route the line names no transport, so a bridge without one stays neutral.
// Reasons specific to the owner thread's transport are shown as their code; they only occur once a thread is configured.
const attentionReasons={no_owner_thread:'no alert route configured, alerts are only logged',
  not_accepted:'the last alert was refused',send_unconfirmed:'the last alert may not have arrived',
  local_alert_state_unavailable:'the alert record could not be read',
  service_not_running:'the service is not running',snapshot_unavailable:'the service gave no snapshot',snapshot_stale_or_unsupported:'the service snapshot was stale or unsupported',snapshot_timed_out:'the service did not answer in time',
  not_reported:'the service snapshot did not report alert state',update_in_progress:'an update is in progress',sealing:'the service is restarting'};
// v3 W2b-23/27: docs/t3-wake-fence-r4.md says the fence is not atomic and a resumed parent looks eligible.
export const T3_STOP_FENCE_LINE='T3 stop fence: a check, then a send, not atomic; a stopped then resumed T3 parent can look eligible, so automatic T3 continuation stays held.';
export function ownerAttentionLine(attention) {
  if(!attention) return null;
  const route=attention.channel==='none'?'none':attention.channel==='unknown'?'unknown':'owner thread';
  const state=attention.state==='unknown'?`not observed: ${attentionReasons[attention.reason]??attention.reason??'unknown'}`:attention.state==='unresolved'?`unresolved: ${attentionReasons[attention.reason]??attention.reason??'unknown'}`:attention.state;
  return `Owner alerts: ${route} (${state})`;
}
const UNSEEN_LABELS={blocked_notes:['blocked note','blocked notes'],blocked_results:['blocked result','blocked results'],open_questions:['question','questions'],held:['held','held'],refused_notes:['refused note','refused notes']};
const UNSEEN_WHY={no_owner_thread:'no alert channel set',suppressed:'alerts were suppressed',unread:'not yet read'};
// One short line when the owner has alerts they have not seen, whether or not anything was sent. Null when there are none.
export function ownerUnseenLine(unseen,{cli='dalan'}={}) {
  const unknown=Array.isArray(unseen?.unknown)?unseen.unknown.filter(kind=>UNSEEN_LABELS[kind]).map(kind=>UNSEEN_LABELS[kind][1]):[];
  if(!unseen||!(unseen.total>0)&&!unknown.length) return null;
  // A kind the bridge could not count is said so, never shown as none.
  if(!(unseen.total>0)) return `Owner alerts not seen: could not count ${unknown.join(', ')}; run \`${cli} inbox\``;
  const parts=Object.entries(UNSEEN_LABELS).filter(([kind])=>unseen.counts?.[kind]>0).map(([kind,[one,many]])=>`${unseen.counts[kind]} ${unseen.counts[kind]===1?one:many}`);
  if(unknown.length) parts.push(`could not count ${unknown.join(', ')}`);
  const age=unseen.oldest_age_seconds;
  const oldest=Number.isFinite(age)?` (oldest ${age<3600?Math.max(1,Math.round(age/60))+'m':age<172800?Math.round(age/3600)+'h':Math.round(age/86400)+'d'})`:'';
  return `Owner alerts not seen: ${parts.join(', ')}${oldest}${UNSEEN_WHY[unseen.reason]?` - ${UNSEEN_WHY[unseen.reason]}`:''}; run \`${cli} inbox\``;
}
const shortAge=age=>age<3600?Math.max(1,Math.round(age/60))+'m':age<172800?Math.round(age/3600)+'h':Math.round(age/86400)+'d';
// One line naming whose finished results nobody has taken in yet, most first. Null when every result was taken in.
export function unreadByReaderLine(byReader) {
  const readers=byReader?.readers??[];
  if(!readers.length) return null;
  const parts=readers.map(r=>`${terminalSafeLine(r.consumer)} ${r.count} (oldest ${shortAge(r.oldest_age_seconds)})`);
  if(byReader.other?.readers>0) parts.push(`${byReader.other.readers} more reader${byReader.other.readers===1?'':'s'} ${byReader.other.count}`);
  return `Unread results by reader: ${parts.join(', ')}`;
}
// One plain line per delivery route: how far it is proven and what it can read back.
export const routeLine=route=>`Route ${terminalSafeLine(route.name)}: ${route.qualification==='qualified'?'qualified route':'compatibility route'}, ${terminalSafeLine(route.summary)}`;

export function formatStatusSummary(status, { home, url = null, trial = false, now = Date.now(), cli = 'dalan', envHome = null } = {}) {
  const byWorker = Object.entries(status?.by_worker ?? {}).sort(([a], [b]) => a.localeCompare(b));
  // The bridge reports the oldest queued age for all workers together, so it is shown only when one worker has queued work.
  const queuedWorkers = byWorker.filter(([, w]) => countOf(w.counts, 'queued') > 0);
  const oldestMs = queuedWorkers.length === 1 ? status?.oldest_queue_age_ms ?? null : null;
  const workers = byWorker.map(([name, w]) => workerLine(name, w, { now, oldestMs: queuedWorkers[0]?.[0] === name ? oldestMs : null }));
  const paused = status?.paused === true;
  const lines = [`Bridge: ${paused ? 'running, paused' : 'running'}${url ? ` on ${url}` : ''} (${trial ? 'trial home' : 'home'} ${home})${paused && status.pause_reason ? `. Pause reason: ${status.pause_reason}` : ''}`,
    ...(workers.length ? workers.map(w => w.text) : ['Workers: none yet'])];
  if(recoveryHeld(status)) {
    lines.push('New work: held while recovery is verified.');
    if (typeof status.recovery_point.message === 'string') lines.push(terminalSafeLine(status.recovery_point.message));
  }
  if(status?.w1 && !status.w1.enforced) lines.push(terminalSafeLine(status.w1.notice ?? 'W1 order and caps are not enforced'));
  if(status?.worker_destinations_state==='unavailable') lines.push('Worker destination declarations: unavailable');
  for (const [name, fields] of Object.entries(status?.worker_destinations ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const details=Object.entries(fields).map(([label,value])=>`${terminalSafeLine(label)}: ${terminalSafeLine(value==='undeclared'?value:JSON.stringify(value))}`);
    lines.push(`Worker ${terminalSafeLine(name)} destination declarations (not verified): ${details.join(' · ')}`);
  }
  // How each worker is woken, as the owner declared it and as the bridge saw it. Manual and unknown are never called unattended.
  for (const [name, w] of byWorker) {
    const mode = w.wake_mode;
    if (mode) lines.push(`Worker ${terminalSafeLine(name)} wake mode: ${terminalSafeLine(mode.evidenced_mode)}${mode.declared_mode ? ` (owner declared ${terminalSafeLine(mode.declared_mode)})` : ''}${mode.unattended ? '' : ', not unattended'}. ${terminalSafeLine(mode.evidence)}`);
  }
  for(const route of status?.routes??[]) lines.push(routeLine(route));
  if(status?.caller_routes!==undefined) lines.push(...callerRouteLines(status.caller_routes));
  if(status?.owner_attention) lines.push(ownerAttentionLine(status.owner_attention));
  // The unseen counts and the two counts further down are kept up to a minute (Store.cachedStatusRead), so each line says when it
  // was counted.
  const countedAt=at=>typeof at==='string'&&!Number.isNaN(Date.parse(at))?` (counted ${new Date(at).toISOString().slice(11,19)} UTC)`:'';
  const unseenLine=ownerUnseenLine(status?.owner_attention?.unseen,{cli});
  if(unseenLine) lines.push(unseenLine+countedAt(status?.owner_attention?.unseen?.computed_at));
  if(typeof status?.requester_allowance==='string') lines.push(`Requester allowance: ${terminalSafeLine(status.requester_allowance)}`);
  for(const [key,label] of [['claude_code','Claude Code'],['codex','Codex']]) {
    const plugin=status?.requester_plugins?.[key];
    if(!plugin) continue;
    const version=value=>typeof value==='string'&&/^\d+\.\d+\.\d+$/.test(value)?value:'unknown';
    const match=plugin.matches_bridge===true?'matches bridge':plugin.matches_bridge===false?'does not match bridge':'match unverified';
    lines.push(`Requester plugin ${label}: installed ${version(plugin.installed_version)} (${match}); marketplace ${version(plugin.marketplace_version)}`);
  }
  for (const [name, offer] of Object.entries(status?.worker_pull_offers ?? {})) {
    const hint = offer.last_observed_hint?.recommended_claims;
    lines.push(`${name} pull: ${offer.free_lanes} free lanes, ${offer.ready_queued_gross ?? offer.ready_queued} ready (gross, all generations), last hint ${hint ?? 'unknown'}`);
  }
  const unreadLine=unreadByReaderLine(status?.unconsumed_by_reader);
  if(unreadLine) lines.push(unreadLine+countedAt(status?.unconsumed_results_computed_at));
  const use = status?.use_states;
  if (use?.finished > 0) lines.push(`Finished jobs, last ${use.window_days} days (${use.finished}): ${use.stale} stale, ${use.unread} unread, ${use.fetched} fetched, ${use.verified} verified, ${use.landed} landed, ${use.used} used${use.used_revision_unknown ? ` (${use.used_revision_unknown} without a revision)` : ''}${countedAt(use.computed_at)}`);
  // A wake held because its parent stopped is invisible in the queue counts: it left the send queue and waits for the parent.
  const held = Number.isInteger(status?.held_wakes) ? status.held_wakes : 0;
  if (held > 0) lines.push(`${held} held wake${held === 1 ? '' : 's'}: the parent thread stopped, so the wake waits until it runs again (see: ${cli} inbox --all)`);
  if (status?.trust) lines.push(...trustLines(status.trust));
  const total = workers.reduce((n, w) => n + w.total, 0) || (status?.counts ?? []).reduce((n, c) => n + c.count, 0);
  const next = recoveryHeld(status) ? `wait for recovery verification; inspect: ${cli} status --json`
    : paused ? `resume handing out jobs: ${cli} resume`
    : workers.some(w => w.queued) ? `send your worker the queued job (to connect a worker first, see ${CONNECT_URL}); list your jobs: ${cli} inbox --all`
      : total ? `see what needs you: ${cli} inbox --all`
        : `queue a job: ${cli} submit --help`;
  // A trial home is never picked up without DALAN_HOME, and a status run as `DALAN_HOME=... dalan status` leaves the
  // shell without it. A process cannot see its parent shell, so a trial summary always says how to select the home:
  // a command, true in every shell. Other homes are chosen deliberately and get no line.
  const select = trial && (!envHome || path.resolve(envHome) !== path.resolve(home)) ? [`In this shell, select this bridge home: export DALAN_HOME=${shellQuote(home)}`] : [];
  return [...lines, ...select, `Next: ${next}`, `Full detail: ${cli} status --json`].join('\n');
}

// A worker counts as connected when it holds a live subscription or a signal poll, or made any call in the last 10 minutes.
const CONNECTED_WITHIN_MS = 10 * 60_000;
// One plain verdict for a requester agent that reads the full /status document: is the bridge healthy, which workers are
// connected, and what to do next. Pure; it adds a reading, never a field the bridge does not already report.
export function statusVerdict(status, { now = Date.now(), cli = 'dalan' } = {}) {
  const byWorker = Object.entries(status?.by_worker ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const connected = byWorker.filter(([, w]) => {
    const last = observedAt(w.last_call_at, now);
    return (w.subscriptions_active ?? 0) > 0 || w.event_subscription?.state === 'signal_poll' || (Number.isFinite(last) && now - last <= CONNECTED_WITHIN_MS);
  }).map(([name]) => name);
  const paused = status?.paused === true;
  const held = recoveryHeld(status);
  const pickup = byWorker.filter(([, w]) => w.event_subscription?.pickup_qualification === 'verified').map(([name]) => name);
  const configured = byWorker.filter(([, w]) => (w.subscriptions_active ?? 0) > 0 || w.event_subscription?.state === 'signal_poll').map(([name]) => name);
  const healthy = !held && !paused && pickup.length > 0;
  const summary = held ? 'The bridge is responding, but new work is held while recovery is verified.'
    : paused ? 'The bridge is responding, but handing out work is paused.'
    : !byWorker.length ? 'The bridge is responding, but no worker is configured.'
    : pickup.length ? 'The bridge is responding and worker pickup has been verified.'
    : 'The bridge is responding, but worker pickup is not verified.';
  const next = held ? `wait for recovery verification; inspect: ${cli} status --json`
    : paused ? `resume handing out jobs: ${cli} resume`
    : healthy ? 'submit a job with dalan_submit, then dalan_wait'
    : !connected.length ? `connect a worker and verify pickup (${CONNECT_URL})`
    : 'check worker pickup before relying on unattended work';
  return { summary, healthy, bridge_responding: true, admission: held ? 'held_recovery' : paused ? 'paused' : 'not_held',
    workers_connected: connected, pickup_configured: configured, pickup_verified: pickup, next };
}
