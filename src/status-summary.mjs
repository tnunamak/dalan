import {formatReadyLook} from './ready-look-watch.mjs';
import {screenWorkerRows, screenUnreadWorkerLines, fullUnreadWorkerLines} from './status-screen-display.mjs';
// The short, plain `dalan status` output. Pure: it reads the /status document and returns text. `dalan status --json`
// prints the full document instead, so nothing here is a contract for scripts.

import { cannotRunWords } from './worker-commands.mjs';
import path from 'node:path'; import { compareVersions } from './config-migrations.mjs';
import { notReadWords } from './unread-return.mjs';
import { docsUrl } from './docs-url.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';
import { addressText } from './service-address.mjs';
import { trustLines } from './service-trust.mjs';
import { callerRouteLines } from './caller-route-status.mjs';
import { emptyLookReason } from './worker-empty-look.mjs';
import { namedWaitLines } from './named-wait.mjs';
import { silentWakesLine } from './worker-prompt.mjs';

const CONNECT_URL = docsUrl('README.md', 'connect-your-own-worker');

export function age(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172_800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} days`;
}

const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

const PLUGIN_CLIENTS = [['claude_code', 'Claude Code'], ['codex', 'Codex']];
const plainVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) ? value : null;
// After going back the old release answers every command. Releases before 0.9.144 have no plugins command and show no such notice.
export const goBackPluginNotice=(attention,version)=>compareVersions(version,'0.9.144')>=0?pluginReview(attention)
  :Object.keys(attention).length?`The local plugin for Claude Code and Codex did not go back, and Dalan ${version} cannot change it. After the next update, run dalan service plugins on.`:null;
function pluginReview(plugins,cli='dalan') {
  if(plainVersion(plugins?.newer_marketplace))
    return `The local plugin stayed at ${plugins.newer_marketplace}, newer than Dalan — to rebuild it with a release that supports plugins, run ${cli} service plugins on.`;
  if(plugins?.selection_unreadable)
    return `Dalan could not read the local plugin selection — to rebuild it, run ${cli} service plugins on.`;
  const review=plugins?.review;
  if(!review||!/^[a-f0-9]{12}$/.test(review.token)) return null;
  return `Dalan kept the previous plugin because of ${terminalSafeLine(review.reason)} — to accept it, run ${cli} service plugins accept ${review.token}.`;
}
function pluginCommands(plugin, key) {
  if (!plugin.marketplace || !plainVersion(plugin.marketplace_version) || plugin.marketplace_differs_from_bridge ||
    plugin.marketplace_version === plugin.installed_version) return null;
  const id = shellQuote(`dalan@${plugin.marketplace}`);
  return key === 'codex' ? `codex plugin add ${id}` : `claude plugin update ${id}`;
}
// Out of date: older, or numbered higher (by hand, or before Dalan went back) with other files than this release has.
const pluginOutdated = plugin => plugin?.matches_bridge === false && plainVersion(plugin.installed_version) !== null && (plugin.installed_older_than_bridge === true || plugin.numbered_above_bridge === true);
function pluginWords(plugin, key, label) {
  const file = terminalSafeLine(plugin.settings_file ?? 'its settings'), available = plainVersion(plugin.marketplace_version);
  if (plugin.state === 'none') return 'not set up.';
  if (plugin.state === 'elsewhere') return `set up from ${terminalSafeLine(plugin.folder)}, which does not belong to this Dalan, so this Dalan does not check it.`;
  if (plugin.state === 'several') return `can't tell which one is used, because ${plugin.marketplaces.length} are set up (${plugin.marketplaces.map(terminalSafeLine).join(', ')}). Remove all but one in ${label}'s plugin settings.`;
  if (plugin.state === 'unreadable') return `can't tell whether it is up to date, because ${file} could not be read.`;
  if (plugin.state === 'unrecognized') return `can't tell whether it is up to date, because the Dalan marketplace in ${file} is not a folder with only the Dalan plugin.`;
  if (plugin.automatic === false) return 'plugin updates are off. To resume, run dalan service plugins on.';
  if (plugin.versioned) return `${plainVersion(plugin.installed_version) ? 'installed '+plugin.installed_version : 'installed version unknown'}, marketplace ${available ?? 'unknown'} in a versioned folder. For automatic updates, run dalan service plugins on and register the folder it prints.`;
  if (plugin.matches_bridge !== true && plugin.matches_bridge !== false)
    return `can't tell whether it is up to date. If you use Dalan in ${label}, open its plugin settings, ${available ? `update Dalan to ${available} if it is older` : 'update Dalan if an update is offered'}, then start a new session.`;
  const own = plugin.numbered_above_bridge === true, outdated = pluginOutdated(plugin);
  const match = plugin.matches_bridge ? own ? 'a higher number than Dalan, but the files of this release' : 'matches bridge' : own ? 'a higher number than Dalan, and other files than this release' : outdated ? 'older than bridge' : 'does not match bridge';
  const commands = outdated && pluginCommands(plugin, key), saved = (Array.isArray(plugin.saved_copy_versions) ? plugin.saved_copy_versions : []).filter(plainVersion);
  // An update helps only when the folder it installs from offers another version; one set up by hand can stay old.
  const advice = !outdated ? '' : commands ? `. Run ${commands}, then start a new session.`
    : !available || available !== plugin.installed_version && plugin.marketplace_differs_from_bridge !== true
      ? `. Update the Dalan plugin in ${label}, then start a new session.${available ? '' : ` If the update finds nothing newer, point ${label}'s Dalan marketplace at this version's plugin folder and update again.`}`
      : `. An update there does not bring this release: point ${label}'s Dalan marketplace at this version's plugin folder, update the plugin, then start a new session.`;
  return `installed ${plainVersion(plugin.installed_version) ?? 'unknown'} (${match}); ${available ? `marketplace ${available}` : 'available version not readable'}${advice}`
    + (saved.length && !outdated && plugin.automatic === undefined ? `. Claude Code also saved ${saved.join(' and ')}, and an older Claude Code loads that copy. To refresh it, run claude plugin update ${shellQuote(`dalan@${plugin.marketplace}`)}; for a copy saved for one project, run it in that project's folder` : '');
}

const countOf = (counts, status) => (counts ?? []).find(c => c.status === status)?.count ?? 0;

// The status document cannot tell which client made a worker's last call (after `dalan try` it is the demo worker), so
// the line reports when the worker last called, not whether "your" worker is connected.
function workerLine(name, w, { now, oldestMs }) {
  const last = w.last_call_at ? Date.parse(w.last_call_at) : NaN;
  const push=w.event_subscription;
  const pickup=push?.state==='signal_poll' ? 'signal poll' : (w.subscriptions_active ?? 0) > 0 ? 'subscribed' : null;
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
  const parts = [connection, ...(w.capacity?.unknown_reason==='connection_lost'?['connection lost: Dalan cannot wake it']:[]), `${queued} queued${waitingDetail(queued && oldestMs != null ? oldestMs : null, w.pickup?.waiting_turn)}`,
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
// Only while messages wait: what holds them, who set that number and why, and where to read them now.
export function heldAgentMessagesLine(attention,{cli='dalan'}={}) {
  const m=attention?.agent_messages;
  if(!m?.held) return null;
  const who=m.set_by?`set by ${m.set_by}: ${m.why}`:"Dalan's default; agent_messages_per_day in limits.json changes it";
  return terminalSafeLine(`${m.held===1?'1 message from an agent waits':`${m.held} messages from agents wait`} for the next hourly delivery. More than ${m.at_once_24h} a day from one agent arrive together (${who}). Read now: ${cli} inbox`);
}
const UNSEEN_LABELS={blocked_notes:['blocked note','blocked notes'],blocked_results:['blocked result','blocked results'],open_questions:['question','questions'],held:['job on hold','jobs on hold'],unresolved_alerts:['alert that could not be sent','alerts that could not be sent'],parked_effects:['automatic step that could not start','automatic steps that could not start'],refused_notes:['refused note','refused notes'],failed_commands:['job whose command failed at once','jobs whose command failed at once'],agent_messages:['message from an agent that did not reach your chat thread','messages from agents that did not reach your chat thread']};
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
// One plain line per delivery route: how far it is proven and what it can read back.
export const routeLine=route=>`Route ${terminalSafeLine(route.name)}: ${route.qualification==='qualified'?'qualified route':'compatibility route'}, ${terminalSafeLine(route.summary)}`;

// When a pause ends by itself, in words; a service older than 0.9.120 reports no end.
export const pauseEnds = status => Number.isNaN(Date.parse(status?.paused_until)) ? ''
  : ` until ${new Date(status.paused_until).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// What Dalan's own folders take on disk (home-size.mjs); null from a service that does not measure it.
const gb = bytes => bytes < 1e8 ? `${Math.ceil(bytes / 1e6)} MB` : `${(bytes / 1e9).toFixed(1)} GB`;
/** What no agent took in its time, and the questions that only a person may decide (src/work-owner.mjs), or null. A few are named. Many are
 *  one number, and only what waits for this person alone keeps its name. */
export function noAgentTookLine(list,cli='dalan',{steps=true,now=Date.now()}={}) {
  if(!(list?.count>0)) return null;
  const what=item=>item.question_id?item.only_a_person?'a question that only you may decide':'a question':item.outcome;
  const advice=(many,items=list.items)=>{
    // Hidden items may be questions or results. Give result commands only
    // when a result is shown or counted.
    const hasResult=items.some(item=>!item.question_id&&item.outcome!=='ended')||list.unread_results?.count>0;
    return [
      hasResult?`Read a result: ${cli} get ID.`:'',
      items.some(item=>item.question_id)?`A question: ${cli} questions ID.`:'',
      hasResult?`Done with ${many?'one':'it'}: ${cli} inbox --mark-read ID`:'',
    ].filter(Boolean).join(' ');
  };
  if(list.count<=5&&list.items.length===list.count) return terminalSafeLine(`No agent took: ${list.items.map(item=>`${item.request_id} (${what(item)})`).join(', ')}. ${advice(false)}`.trim());
  const mine=list.items.filter(item=>item.only_a_person), rest=list.count-mine.length, oldest=list.items.find(item=>!item.only_a_person)?.since;
  const notNamed=list.count-Math.min(5,mine.length);
  const allOfIt=`${notNamed} not named here. All of them: ${cli} status --all --json.${steps?' '+advice(true,list.items.filter(item=>!item.only_a_person)):''}`.trim();
  // The number of unread results is the one of the inbox and the agents' tools; questions are counted apart.
  const unread=notReadWords(list.unread_results,now), questions=list.unread_results?rest-list.unread_results.count:0;
  // The short screen has the number one line above.
  const onlyQuestions=list.unread_results?.count===0||(list.items.length===list.count&&list.items.every(item=>item.question_id));
  const kind=onlyQuestions?'question':'item';
  const words=unread?steps?`No agent took these: ${unread}${questions>0?`; ${questions} question${questions===1?'':'s'}`:''}.`:'':`No agent took ${rest} ${kind+(rest===1?'':'s')}${oldest?`, the oldest from ${oldest.slice(0,10)}`:''}.`;
  return terminalSafeLine([mine.length?`Only you may decide: ${mine.slice(0,5).map(item=>`${cli} questions ${item.request_id}`).join(', ')}${mine.length>5?` and ${mine.length-5} more`:''}.`:'',
    rest?words:'',allOfIt].filter(Boolean).join(' '));
}

function unreadReminderLine(status,cli) {
  return status?.owner_attention?.unread_reminder_stale
    ?`An unread-result reminder was refused two days or more ago and none has been confirmed since. Check the worker-notes route; read the list: ${cli} status --all --json.`:null;
}

export function folderSizeLine(size, { now = Date.now() } = {}) {
  if (!size) return null;
  const at = Date.parse(size.measured_at);
  if (!Number.isFinite(at) || !Number.isFinite(size.total_bytes)) return 'Folder size: not measured yet';
  const minutes = Math.max(0, Math.round((now - at) / 60000));
  const parts = (size.parts ?? []).slice(0, 3).map(part => `${part.name} ${gb(part.bytes)}`);
  return `Folder size: ${size.complete === false ? 'at least ' : ''}${gb(size.total_bytes)}${parts.length ? `, most of it: ${parts.join(', ')}` : ''} (measured ${minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} h`} ago)`;
}

// Only when the disk is so full that Dalan already removes what it no longer needs: from there on the owner has to free space.
export function diskLowLine(disk) {
  if (!Number.isFinite(disk?.free_bytes) || !(disk.free_bytes < disk.low_below_bytes)) return null;
  return `Disk almost full: ${gb(disk.free_bytes)} free on the disk with the job folders. Below ${gb(disk.low_below_bytes)} Dalan removes its unused copies early. If this stays, free some space on that disk: jobs, backups and updates can fail without it`;
}

// A finished job's folder that lost its link to the repository. Dalan removes it with its next clean-ups; it stops no other clean-up.
export function damagedFolderLines(status) {
  const ids=status?.damaged_job_folders??[],copies=status?.stuck_repository_copies??[];
  return [...(!copies.length?[]:[terminalSafeLine(`Dalan cannot read or remove ${copies.length===1?'1 repository copy':`${copies.length} repository copies`}: ${copies.slice(0,3).join(', ')}${copies.length>3?` and ${copies.length-3} more`:''}. Its log says why; everything else is cleaned as usual.`)]),
    ...(!ids.length?[]:[terminalSafeLine(`${ids.length===1?'The folder of 1 finished job is':`The folders of ${ids.length} finished jobs are`} damaged and still on disk: ${ids.slice(0,3).join(', ')}${ids.length>3?` and ${ids.length-3} more`:''}. The results are stored; everything else is cleaned as usual.`)])];
}
// A worker that asked for jobs or took one after the message was sent, and still has not confirmed it. Oldest first.
function unreadWorkerMessageLines(status, now) {
  return fullUnreadWorkerLines(status?.unread_worker_messages??[],now,{age,terminalSafeLine});
}

const LIMIT_WORDS = {
  stated_minutes_too_long: n => `refused ${plural(n, 'job')} stated as longer`,
  requester_live_text_job: n => `refused ${plural(n, 'job')} because too many were open`,
  requester_rate_limit: n => `refused ${plural(n, 'job')} because too many came in a short time`,
  settlement_capacity_full: n => `refused ${plural(n, 'job')} because no place was free`,
  capacity_full: n => `held back ${plural(n, 'job')} because all places were taken`,
  unstarted_claim_limit: n => `held back ${plural(n, 'job')} because earlier ones were not begun`,
  claim_throttled: n => `held back ${plural(n, 'job')} because the agent asked again too soon`,
  question_limit_reached: n => `refused more questions in ${plural(n, 'job')}`,
  result_refused: n => `refused the result of ${plural(n, 'job')} because the time had run out`,
  takeback: n => `took back ${plural(n, 'job')}`,
  job_ended: n => `ended ${plural(n, 'job')} after too many tries`,
};
// A busy worker meets these all day long. They are no fault, so only `status --all` names them.
const ORDINARY_LIMITS = new Set(['capacity_full', 'unstarted_claim_limit', 'claim_throttled']);
// What the owner's own limits refused or took back. One line per worker; the same limit is one entry, whoever sent the jobs.
function ownerLimitLines(status, now, { ordinary = true } = {}) {
  const byWorker = new Map();
  for (const row of status?.owner_limit_observations ?? []) {
    if (!ordinary && ORDINARY_LIMITS.has(row.kind)) continue;
    const limits = byWorker.get(row.worker) ?? new Map(), key = `${row.setting} ${row.kind}`, seen = limits.get(key);
    limits.set(key, { ...row, count: row.count + (seen?.count ?? 0), last: Math.max(Date.parse(row.last_at), seen?.last ?? 0),
      count_is_lower_bound: row.count_is_lower_bound === true || seen?.count_is_lower_bound === true });
    byWorker.set(row.worker, limits);
  }
  return [...byWorker].map(([worker, limits]) => terminalSafeLine(`Your limits for ${worker}, last 24 hours or since the service started: ${[...limits.values()].map(row => {
    const value = row.setting.endsWith('_ms') && Number.isFinite(row.current_value) ? `${row.current_value / 60_000} min` : row.current_value ?? 'not set';
    const done = LIMIT_WORDS[row.kind]?.(row.count) ?? `${row.kind}: ${row.count}`;
    return `${row.setting} (now ${value}) ${done}${row.count_is_lower_bound ? ' or more' : ''}, last ${age(now - row.last)} ago`;
  }).join('; ')}`));
}

export function formatStatusSummary(status, { home, url = null, trial = false, now = Date.now(), cli = 'dalan', envHome = null } = {}) {
  const byWorker = Object.entries(status?.by_worker ?? {}).sort(([a], [b]) => a.localeCompare(b));
  // The bridge reports the oldest queued age for all workers together, so it is shown only when one worker has queued work.
  const queuedWorkers = byWorker.filter(([, w]) => countOf(w.counts, 'queued') > 0);
  const oldestMs = queuedWorkers.length === 1 ? status?.oldest_queue_age_ms ?? null : null;
  const workers = byWorker.map(([name, w]) => workerLine(name, w, { now, oldestMs: queuedWorkers[0]?.[0] === name ? oldestMs : null }));
  const paused = status?.paused === true;
  const lines = [`Bridge: ${paused ? `running, paused${pauseEnds(status)}` : 'running'}${url ? ` on ${url}` : ''} (${trial ? 'trial home' : 'home'} ${home})${paused && status.pause_reason ? `. Pause reason: ${status.pause_reason}` : ''}`,
    ...(workers.length ? workers.map(w => w.text) : ['Workers: none yet'])];
  if(status?.public_address&&status.public_address.state!=='open') lines.push(terminalSafeLine(addressText(status.public_address,home)));
  const point=status?.recovery_point;
  if(point?.enforced===false&&['checking','held'].includes(point.state))
    lines.push(terminalSafeLine(`Backup check: not yet verified (report only; new work is not held): ${point.reason??'No backup has been verified yet.'}`));
  else if(point?.code==='recovery_point_unverified') lines.push(terminalSafeLine(point.message));
  else if(point?.state==='verified') {
    const verified=Date.parse(point.verified_at);
    if(Number.isFinite(verified)){
      const days=Math.floor((now-verified)/86400000);
      lines.push(terminalSafeLine(`Backup check: verified at ${new Date(verified).toISOString()}${now-verified>7*86400000?` (checked ${days} days ago)`:''}`));
    } else lines.push('Backup check: verified (check time unknown)');
  }
  const size = folderSizeLine(status?.folder_size, { now });
  if (size) lines.push(terminalSafeLine(size));
  const diskLow = diskLowLine(status?.disk);
  if (diskLow) lines.push(diskLow);
  if(status?.w1 && !status.w1.enforced) lines.push(terminalSafeLine(status.w1.notice ?? 'W1 order and caps are not enforced'));
  if(status?.worker_destinations_state==='unavailable') lines.push('Worker destination declarations: unavailable');
  for (const [name, fields] of Object.entries(status?.worker_destinations ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const details=Object.entries(fields).map(([label,value])=>`${terminalSafeLine(label)}: ${terminalSafeLine(value==='undeclared'?value:JSON.stringify(value))}`);
    lines.push(`Worker ${terminalSafeLine(name)} destination declarations (not verified): ${details.join(' · ')}`);
  }
  for(const [name,warnings] of Object.entries(status?.worker_data_flow_warnings??{})) {
    if(Array.isArray(warnings)) for(const warning of warnings)
      if(typeof warning==='string') lines.push(`Worker ${terminalSafeLine(name)} data flow: ${terminalSafeLine(warning)}`);
  }
  // How each worker is woken, as the owner declared it and as the bridge saw it. Manual and unknown are never called unattended.
  for (const [name, w] of byWorker) {
    const mode = w.wake_mode;
    if (mode) lines.push(`Worker ${terminalSafeLine(name)} wake mode: ${terminalSafeLine(mode.evidenced_mode)}${mode.declared_mode ? ` (owner declared ${terminalSafeLine(mode.declared_mode)})` : ''}${mode.unattended ? '' : ', not unattended'}. ${terminalSafeLine(mode.evidence)}`);
  }
  for(const [name,w] of byWorker) if(w.cannot_run_commands) lines.push(w.cannot_run_commands.free_gb!==undefined?terminalSafeLine(cannotRunWords(name,w.cannot_run_commands)):`Worker ${terminalSafeLine(cannotRunWords(name,w.cannot_run_commands))}. Jobs that need them go to another worker if one is allowed.`);
  lines.push(...namedWaitLines(status, { cli }));
  for(const route of status?.routes??[]) lines.push(routeLine(route));
  if(status?.caller_routes!==undefined) lines.push(...callerRouteLines(status.caller_routes));
  if(status?.owner_attention) lines.push(ownerAttentionLine(status.owner_attention));
  const heldLine=heldAgentMessagesLine(status?.owner_attention,{cli});
  if(heldLine) lines.push(heldLine);
  // The unseen counts and the two counts further down are kept a minute, or longer when counting is slow (Store.cachedStatusRead), so each line says when it
  // was counted.
  const countedAt=at=>typeof at==='string'&&!Number.isNaN(Date.parse(at))?` (counted ${new Date(at).toISOString().slice(11,19)} UTC)`:'';
  const unseenLine=ownerUnseenLine(status?.owner_attention?.unseen,{cli});
  if(unseenLine) lines.push(unseenLine+countedAt(status?.owner_attention?.unseen?.computed_at));
  lines.push(...unreadWorkerMessageLines(status, now));
  lines.push(...damagedFolderLines(status));
  lines.push(...(status?.worker_unclaimed_ready_looks??[]).map(row=>terminalSafeLine(formatReadyLook(row))));
  lines.push(...ownerLimitLines(status, now));
  if(typeof status?.requester_allowance==='string') lines.push(`Requester allowance: ${terminalSafeLine(status.requester_allowance)}`);
  const review=pluginReview(status?.requester_plugins,cli);
  if (review) lines.push(review);
  else for(const [key,label] of PLUGIN_CLIENTS) if(status?.requester_plugins?.[key]) lines.push(`Requester plugin ${label}: ${pluginWords(status.requester_plugins[key],key,label)}`);
  for (const [name, offer] of Object.entries(status?.worker_pull_offers ?? {})) {
    const hint = offer.last_observed_hint?.recommended_claims;
    lines.push(`${name} pull: ${offer.free_lanes} free lanes, ${offer.ready_queued_gross ?? offer.ready_queued} ready (gross, all generations), last hint ${hint ?? 'unknown'}`);
    const look=emptyLookReason(offer,now);
    if(look) lines.push(terminalSafeLine(`${name} looked ${age(look.elapsed)} ago and got no job: ${look.reason} (${look.ready} eligible then, ${look.consecutive} such looks)`));
  }
  const untaken=noAgentTookLine(status?.waiting_for_person,cli,{now});
  if(untaken) lines.push(untaken);
  const reminder=unreadReminderLine(status,cli); if(reminder) lines.push(reminder);
  const undecided=status?.waiting_for_person?.undecided;
  if(undecided>0) lines.push(`${plural(undecided,'patch','patches')} read, but nobody said what became of ${undecided===1?'it':'them'}: ${cli} decide ID WORD`);
  if(status?.unread_without_reader>0) lines.push(`Apart from these: ${status.unread_without_reader} old results from before jobs named a reader, never read${countedAt(status?.unconsumed_results_computed_at)}`);
  const use = status?.use_states;
  if (use?.finished > 0) lines.push(`Finished jobs, last ${use.window_days} days (${use.finished}): ${use.stale} stale, ${use.unread} unread, ${use.fetched} fetched, ${use.verified} verified, ${use.landed} landed, ${use.used} used${use.used_revision_unknown ? ` (${use.used_revision_unknown} without a revision)` : ''}${countedAt(use.computed_at)}`);
  // A held wake is invisible in the queue counts: it left the send queue. Its agent stopped, or this bridge has no way to start it.
  const held = Number.isInteger(status?.held_wakes) ? status.held_wakes : 0;
  if (held > 0) lines.push(`${plural(held, 'message')} not sent yet: the agent that asked is stopped or could not be started (read the results, and why: ${cli} inbox --all)`);
  if (status?.trust) lines.push(...trustLines(status.trust));
  const cancelled = cancelledPlacesLine(status, cli);
  if (cancelled) lines.push(cancelled);
  const total = workers.reduce((n, w) => n + w.total, 0) || (status?.counts ?? []).reduce((n, c) => n + c.count, 0);
  const next = paused ? `resume handing out jobs: ${cli} resume`
    : workers.some(w => w.queued) ? `send your worker the queued job (to connect a worker first, see ${CONNECT_URL}); list your jobs: ${cli} inbox --all`
      : total ? `see what needs you: ${cli} inbox --all`
        : `queue a job: ${cli} submit --help`;
  // A trial home is never picked up without DALAN_HOME, and a status run as `DALAN_HOME=... dalan status` leaves the
  // shell without it. A process cannot see its parent shell, so a trial summary always says how to select the home:
  // a command, true in every shell. Other homes are chosen deliberately and get no line.
  const select = trial && (!envHome || path.resolve(envHome) !== path.resolve(home)) ? [`In this shell, select this bridge home: export DALAN_HOME=${shellQuote(home)}`] : [];
  return [...lines, ...select, `Next: ${next}`, `Full detail: ${cli} status --json`].join('\n');
}

// Queued work that no worker has come for in this long is worth the owner's attention.
const WAITING_TOO_LONG_MS = 15 * 60_000;

// Background jobs waiting their turn are part of the waiting count, so they are named inside it, not as a further number.
function waitingDetail(oldestMs, background) {
  const parts = [...(oldestMs !== null ? [`oldest ${age(oldestMs)}`] : []), ...(background > 0 ? [`${background} background, waiting ${background === 1 ? 'its' : 'their'} turn`] : [])];
  return parts.length ? ` (${parts.join('; ')})` : '';
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// Places that cancelled jobs still take: how many, for which workers, and what frees the ones that do not come free by themselves.
function cancelledPlacesLine(status, cli, { steps = true } = {}) {
  const by = Object.entries(status?.lease_recovery?.by_worker ?? {}).map(([name, w]) => [terminalSafeLine(name), Array.isArray(w?.cancelled_places) ? w.cancelled_places : []])
    .filter(([, places]) => places.length);
  const places = by.flatMap(([, list]) => list), n = places.length, stay = places.filter(place => place.freed_by).length;
  if (!n) return null;
  const taken = `${n === 1 ? '1 place is taken by a cancelled job' : `${n} places are taken by cancelled jobs`} (${by.map(([name, list]) => `${name} ${list.length}`).join(', ')}).`;
  // A check that ran on this computer keeps the place until its stop is proved; no time limit frees it.
  const host = places.filter(place => !place.freed_by && place.taken === 'until its host check is stopped').length, free = n - stay - host;
  const held = !host ? '' : ` ${host < n ? host : host === 1 ? 'It' : 'They'} ${host === 1 ? 'stays' : 'stay'} taken until the host ${host === 1 ? 'check is' : 'checks are'} proved stopped.`;
  if (!stay) return `${taken}${held}${free ? ` ${free < n ? free : n === 1 ? 'It' : 'They'} ${free === 1 ? 'comes free by itself' : 'come free by themselves'}.` : ''}`;
  const one = stay === 1;
  if (!steps) return `${taken}${held} ${stay < n ? stay : one ? 'It' : 'They'} ${one ? 'stays' : 'stay'} taken until you free ${one ? 'it' : 'them'}; how: ${cli} status --all`;
  return `${taken}${held} ${stay < n ? stay : one ? 'It' : 'They'} ${one ? 'stays' : 'stay'} taken because nothing proves that ${one ? 'its run' : 'their runs'} stopped; to free ${one ? 'it' : 'them'}: ${cli} retire list, then ${cli} retire decide REVIEW_ID --generation N. If retirement is off for the worker, turn it on first: ${cli} retire policy set --pool WORKER --generation N --enabled true.`;
}
const DAY_MS = 24 * 60 * 60_000;
// `dalan status` on a terminal: one screen that answers three questions. Is it working? What is waiting? What must I do?
// Everything else is in `dalan status --all`. Pure, and no contract for scripts.
// `elsewhere` is the command for another terminal, where a worker runs: it carries the home that this shell may only have in its environment.
export function formatStatusScreen(status, { home, url = null, trial = false, now = Date.now(), cli = 'dalan', elsewhere = cli, envHome = null } = {}) {
  const workers = Object.entries(status?.by_worker ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([name, w]) => {
    const last = w.last_call_at ? Date.parse(w.last_call_at) : NaN;
    return { name: terminalSafeLine(name), queued: countOf(w.counts, 'queued'), claimed: countOf(w.counts, 'claimed'), finished: countOf(w.counts, 'finished'),
      sinceCall: Number.isFinite(last) ? Math.max(0, now - last) : null, stalled: w.stall?.state === 'stalled',
      waitingTurn:w.pickup?.waiting_turn??0,
      capacityFull:w.pickup?.capacity_full===true,
      push: w.wake_mode?.evidenced_mode === 'push', stopped: w.wake_mode?.runner === 'stopped', silent: w.stopped_asking === true, unanswered: w.unanswered_wakes ?? null, noCommands: w.cannot_run_commands ?? null,
      sinceAsk: now - Date.parse(w.last_list_pending_at ?? ''), sinceJob: now - Date.parse(w.stall?.last_claim_at ?? '') };
  });
  const paused = status?.paused === true, holding = status?.recovery_point?.code === 'recovery_point_unverified' && status.recovery_point.enforced !== false;
  const oldestMs = status?.oldest_queue_age_ms ?? null;
  const never = workers.filter(w => w.sinceCall === null);
  // The bridge reports one oldest queued age for all workers, so a single late worker is named only when it alone has queued work.
  const waiting = workers.filter(w => w.queued > 0);
  // Full places explain a wait only while the worker still calls: one that went silent holding every place is late too.
  const late = oldestMs !== null && oldestMs > WAITING_TOO_LONG_MS ? waiting.filter(w => w.sinceCall === null || w.sinceCall > WAITING_TOO_LONG_MS || (w.stalled && !w.capacityFull)) : [];

  let state = 'Dalan is working.', todo = 'nothing. To send a job: ' + `${cli} submit --help`;
  if (paused) { state = `Dalan is running but paused${pauseEnds(status)}, so no job is handed out${status.pause_reason ? ` (${terminalSafeLine(status.pause_reason)})` : ''}.`; todo = `${cli} resume`; }
  else if (holding) { state = 'Dalan is running, but new jobs wait until a backup is verified.'; todo = `${cli} backup`; }
  else if (!workers.length) { state = 'Dalan is running, but it has no worker yet.'; todo = `${cli} worker add NAME, then ${cli} connect --worker NAME`; }
  else if (never.length === workers.length) { state = `Dalan is running, but no worker has connected yet.`; todo = `connect one: ${cli} connect --worker ${never[0].name} (steps: ${CONNECT_URL})`; }
  // Known at once, without any waiting: nobody takes these jobs until a person starts the runner again.
  else if (waiting.some(w => w.stopped)) {
    const down = waiting.filter(w => w.stopped), n = down.reduce((sum, w) => sum + w.queued, 0);
    state = `Dalan is running, but ${plural(n, 'job')} wait${n === 1 ? 's' : ''} for ${down.map(w => w.name).join(', ')}, whose runner (dalan worker run) is not running.`;
    todo = `start it again: ${elsewhere} worker run ${down[0].name} -- COMMAND`;
    // The runner would take the job whose command failed again, so the person sees first why it failed.
    if (status?.owner_attention?.unseen?.counts?.failed_commands > 0) todo = `see why the command failed: ${cli} inbox --all. Then ${todo}`;
  }
  // More is known than that the jobs wait: the wakes arrive, and no agent answers them.
  else if (waiting.some(w => w.unanswered)) {
    const quiet = waiting.filter(w => w.unanswered), n = quiet.reduce((sum, w) => sum + w.queued, 0);
    state = `Dalan is running, but ${plural(n, 'job')} wait${n === 1 ? 's' : ''} for ${quiet.map(w => w.name).join(', ')}, which ${quiet.length === 1 ? 'does' : 'do'} not answer.`;
    todo = silentWakesLine(quiet[0].name, quiet[0].unanswered, now);
  }
  else if (late.length) {
    const names = late.map(w => w.name).join(', ');
    state = `Dalan is running, but ${plural(late.reduce((n, w) => n + w.queued, 0), 'job')} wait${late.reduce((n, w) => n + w.queued, 0) === 1 ? 's' : ''} for ${names}, which ${late.length === 1 ? 'has' : 'have'} not come for work.`;
    todo = `see if an agent is connected: ${cli} connect list. If so, wake it: paste the output of ${cli} worker prompt ${late[0].name} into that agent. If not, ${late[0].push ? '' : `start one: ${elsewhere} worker run ${late[0].name} -- COMMAND, or `}connect one: ${cli} connect --worker ${late[0].name}`;
  }
  else if (workers.some(w => w.silent)) {
    const silent = workers.filter(w => w.silent), names = silent.map(w => w.name).join(', '), it = silent.length === 1 ? 'it' : 'them';
    state = `Dalan is running, but ${names} asked for jobs regularly and stopped. A new job for ${it} waits.`;
    todo = `start ${names} again where ${silent.length === 1 ? 'it runs' : 'they run'}, or send new jobs to another worker`;
  }

  // A call by `dalan doctor`, or by an agent whose access has ended, looks like a worker that was here. Only a job in its hands
  // proves that somebody works, so a job that waits for an idle worker is never "nothing to do".
  else if (waiting.some(w => w.claimed === 0)) {
    // A worker that Dalan wakes with a push has an agent already: a second one under its name would only compete for its jobs.
    const { name, push } = waiting.find(w => w.claimed === 0);
    todo = `wait for ${name} to take its job. ${push ? `If it does not, see if its agent is connected: ${cli} connect list`
      : `If it does not, start it: ${elsewhere} worker run ${name} -- COMMAND. For an agent that you connected yourself, see: ${cli} connect list`}`;
  }

  const unseen = status?.owner_attention?.unseen, counts = { ...unseen?.counts, ...(Array.isArray(status?.waiting_messages) ? { agent_messages: status.waiting_messages.length } : {}) };
  const list = status?.waiting_for_person, notRead = notReadWords(list?.unread_results, now);
  const forYou = [
    ...[['open_questions', 'question from a worker', 'questions from workers'], ['blocked_notes', 'note that a worker is blocked', 'notes that a worker is blocked'],
      ['failed_commands', 'job whose command failed at once', 'jobs whose command failed at once'], ['agent_messages', 'message from a remote agent that none of your agents has read (dalan messages)', 'messages from remote agents that none of your agents has read (dalan messages)'], ['refused_notes', 'refused note', 'refused notes'], ['held', 'job on hold', 'jobs on hold'], ['unresolved_alerts', 'alert that could not be sent', 'alerts that could not be sent'], ['parked_effects', 'automatic step that could not start', 'automatic steps that could not start']].filter(([kind]) => counts[kind] > 0).map(([kind, one, many]) => plural(counts[kind], one, many)),
    ...(notRead ? [notRead] : []),
    ...(unseen?.unknown?.length ? ['some things could not be counted'] : []),
    ...(status?.held_wakes > 0 ? [plural(status.held_wakes, 'message') + ' not sent yet, because the agent that asked is stopped or could not be started'] : []),
  ];
  // Preserve the ordinary inbox hint, but do not imply that old results mean a queued job is underway. A job younger
  // than two minutes, or of unknown age, is not worth a word: a worker that listens takes it within that time.
  if (state === 'Dalan is working.' && waiting.length && workers.every(w => w.claimed === 0) && oldestMs >= 120_000) {
    state = 'Dalan is running. No worker has the waiting work now.';
    if (forYou.length) todo = `look at what waits for you: ${cli} inbox --all. Meanwhile, ${todo}`;
  } else if (state === 'Dalan is working.' && forYou.length) todo = `look at what waits for you: ${cli} inbox --all`;

  // With a long history the results are counted only every few minutes; say so instead of a plain "nothing".
  const countedMs = Date.parse(status?.unconsumed_results_computed_at ?? ''), old = now - countedMs >= 90_000;
  const attention = [`Waiting for you: ${forYou.length ? forYou.join(', ') : 'nothing'}${old ? ` (finished results counted ${age(now - countedMs)} ago)` : ''}`];
  const untaken = noAgentTookLine(status?.waiting_for_person, cli, { steps: false, now });
  if (untaken) attention.push(untaken);
  const reminder=unreadReminderLine(status,cli); if(reminder) attention.push(reminder);
  const lines = [state, ...attention, `Do now: ${todo}`, '', `Address: ${url ?? 'unknown'}${/^http:\/\/127\.0\.0\.1[:/]/.test(`${url ?? ''}/`) ? ' (this computer only)' : ''}`, `Home:    ${home}${trial ? ' (trial)' : ''}`];
  lines.push(...screenWorkerRows(workers,{age,waitingDetail,oldestMs,waitingCount:waiting.length,cli}));
  // Nothing is broken here, so this is a line and never a message.
  for (const w of workers) if (!w.queued && !w.claimed && !w.silent && w.sinceAsk < DAY_MS && w.sinceJob >= DAY_MS) lines.push(`${w.name} asks for jobs and gets none: its last one was ${age(w.sinceJob)} ago.`);
  for (const w of workers) if (w.noCommands) lines.push(terminalSafeLine(w.noCommands.free_gb!==undefined?cannotRunWords(w.name,w.noCommands):`${cannotRunWords(w.name, w.noCommands)}. It still gets jobs that only read or write code.`));
  lines.push(...namedWaitLines(status, { cli }));
  lines.push(...screenUnreadWorkerLines(status?.unread_worker_messages??[],now,{age,terminalSafeLine}));
  const diskLow = diskLowLine(status?.disk);
  if (diskLow) lines.push(diskLow);
  lines.push(...damagedFolderLines(status));
  lines.push(...(status?.worker_unclaimed_ready_looks??[]).map(row=>terminalSafeLine(formatReadyLook(row))));
  const cancelled = cancelledPlacesLine(status, cli, { steps: false });
  if (cancelled) lines.push(cancelled);
  lines.push(...ownerLimitLines(status, now, { ordinary: false }));
  // An agent with an old plugin works with old instructions and may lack a tool. Nothing else would tell its owner.
  const review=pluginReview(status?.requester_plugins,cli);
  if (review) lines.push(review);
  else for (const [key, label] of PLUGIN_CLIENTS) {
    const plugin = status?.requester_plugins?.[key];
    if (plugin?.automatic === false) continue;
    if (plugin?.versioned) {
      lines.push(`${label} uses a versioned plugin folder. For automatic updates, run ${cli} service plugins on and register the folder it prints.`);
      continue;
    }
    if (pluginOutdated(plugin)) lines.push(`The Dalan plugin in ${label} is out of date (${plugin.installed_version}). ${pluginCommands(plugin, key) ? `Refresh it: ${pluginCommands(plugin, key)}` : `What to do: ${cli} status --all`}`);
  }
  if (trial && (!envHome || path.resolve(envHome) !== path.resolve(home))) lines.push(`In this shell, select this bridge home: export DALAN_HOME=${shellQuote(home)}`);
  return [...lines, '', `More: ${cli} status --all`].join('\n');
}

// A worker counts as connected when it holds a live subscription or a signal poll, or made any call in the last 10 minutes.
const CONNECTED_WITHIN_MS = 10 * 60_000;
// One plain verdict for a requester agent that reads the full /status document: is the bridge healthy, which workers are
// connected, and what to do next. Pure; it adds a reading, never a field the bridge does not already report.
export function statusVerdict(status, { now = Date.now(), cli = 'dalan' } = {}) {
  const byWorker = Object.entries(status?.by_worker ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const agent = status?.trial_agent;
  const connected = byWorker.filter(([name, w]) => {
    const last = w.last_call_at ? Date.parse(w.last_call_at) : NaN;
    // A runner that has ended made its last call a moment ago, and nobody is there.
    if (w.wake_mode?.runner === 'stopped') return false;
    // The agent of a trial works when its user tells it to, so between jobs its sign-in is what shows that it is there.
    return name === agent?.worker || (w.subscriptions_active ?? 0) > 0 || w.event_subscription?.state === 'signal_poll' || (Number.isFinite(last) && now - last <= CONNECTED_WITHIN_MS);
  }).map(([name]) => name);
  const paused = status?.paused === true;
  const healthy = !paused && connected.length > 0;
  const summary = paused ? `Not healthy: the bridge is paused${pauseEnds(status)}, so no job is handed to a worker${status.pause_reason ? ` (${status.pause_reason})` : ''}.`
    : !byWorker.length ? 'Not healthy: the bridge is running, but no worker is set up, so a job you queue will wait.'
      : !connected.length ? `Not healthy: the bridge is running, but no worker is connected (${byWorker.map(([name, w]) => w.wake_mode?.runner === 'stopped' ? `the runner of ${name} is not running` : `${name} has not called in the last 10 minutes`).join(', ')}), so a job you queue will wait.`
        : agent ? `Healthy: the bridge is running and ${agent.agent} is connected, signed in from ${agent.signed_in_from}. In this trial its worker name is "${agent.worker}"${agent.name_not_accepted ? `. ${agent.name_not_accepted}` : ", and dalan_submit also takes the agent's own name."}`
        : `Healthy: the bridge is running and ${connected.join(', ')} ${connected.length === 1 ? 'is' : 'are'} connected.`;
  const next = paused ? `resume handing out jobs: ${cli} resume`
    : healthy ? 'submit a job with dalan_submit, then dalan_wait'
      : `connect a worker, then submit again (${CONNECT_URL})`;
  const notRead = notReadWords(status?.waiting_for_person?.unread_results, now);
  return { summary: notRead ? `${summary} Waiting: ${notRead}.` : summary, healthy, workers_connected: connected, next };
}
