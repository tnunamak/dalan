// Plain doctor: turn observed facts into the v3 W6.4 layers. Pure: no file, socket or database access.
// A fact that was not observed leaves its layer 'unknown'; only an observed fault makes a layer 'blocked'.
import { serviceInstallCommand } from './cli-name.mjs';
import { MIN_FREE_BYTES_DEFAULT } from './disk-floor.mjs';
import { DEFAULT_WORKER_SILENCE_MS } from './worker-silence.mjs';
import { clockStopRemedy } from './w4-clock.mjs';

export const DOCTOR_DISK_FLOOR_BYTES = MIN_FREE_BYTES_DEFAULT;

// A worker whose last call is older than this is reported unavailable. Same 20-minute silence the service uses to suspect a paused worker.
export const DOCTOR_WORKER_IDLE_MS = DEFAULT_WORKER_SILENCE_MS;
// Every finding that is not ok names who can fix it and the exact step. Today the only actor is the bridge owner.
const finding = (id, status, reason, remedy) => status === 'ok' ? { id, status, reason } : { id, status, reason, actor: 'owner', remedy };
// Snapshot strings shown to the owner: a short snake_case reason and a worker name; anything else is dropped, not echoed.
const SAFE_REASON = /^[a-z0-9_]{1,50}$/, WORKER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

export function buildDoctorLayers(facts) {
  const { homeSelected, running, snapshot, snapshotReason, diskFree, diskFloor = DOCTOR_DISK_FLOOR_BYTES, resourceOrigin, hostReady, hostReason, workers,
    serviceInstall = null, artifactPin = null, homeStorage = null, homeStorageReason = null, cli = 'dalan', homeArg = 'DIR', hostRemedy = 'see docs/operations.md', workerIdleMs = DOCTOR_WORKER_IDLE_MS, serviceSchema = null, supportedSchema = null } = facts;
  const tri = value => typeof value === 'boolean' ? value : null;
  const home = [];
  if (!homeSelected) home.push(finding('no_bridge_home', 'blocked', 'no_bridge_home_selected', `export DALAN_HOME=DIR for a bridge home, or run: ${cli} try`));
  else if (!running) home.push(finding('service_not_running', 'blocked', 'service_not_running', `start the service for this home (${cli} service status --home ${homeArg} shows how it was installed)`));
  else if (!snapshot) home.push(finding('snapshot_unavailable', 'unknown', snapshotReason,
    ['update_in_progress', 'sealing'].includes(snapshotReason) ? `wait for the update or restart to finish, then run ${cli} doctor again`
      : snapshotReason === 'snapshot_timed_out' ? `the service is running but did not answer in time, so it is overloaded or stuck; an update does not fix this. Run ${cli} doctor again in a minute; if it still times out, check the service's CPU use and log (${cli} service status --home ${homeArg} shows how it runs)`
      : `restart the service on the current release so it serves the doctor snapshot: ${cli} service update --home ${homeArg}`));
  const setup=snapshot?.setup_readiness;
  const supplying=setup!==null&&typeof setup==='object';
  const releaseMatches=artifactPin!==null&&typeof snapshot?.serving_release==='string'&&artifactPin.version===snapshot.serving_release;
  if(artifactPin!==null&&typeof snapshot?.serving_release==='string'&&!releaseMatches)
    home.push(finding('serving_release_drift','blocked','serving_release_not_pinned',`review the exact release pin and serving version before changing the service: ${cli} service status --home ${homeArg}`));
  else if(setup?.artifact!=='verified')
    home.push(finding('pinned_artifact','unknown',artifactPin?'artifact_pin_not_verified':'artifact_pin_not_observed',
      'verify the exact installed package against the owner-approved release; a saved install record is not serving proof'));
  if (snapshot?.port_bound === false) home.push(finding('port_not_bound', 'blocked', 'public_port_not_bound', `restart the service and check that its port is free: ${cli} service status --home ${homeArg}`));
  // A marker the updater did not leave as a 0600 file still holds the update window (service-update-gate.mjs), so it is reported, never ignored.
  if (snapshot?.update_restore_marker === true && snapshot.update_restore_marker_mode_ok === false) home.push(finding('unresolved_restore', 'blocked', 'update_restore_marker_wrong_mode',
    `${homeArg}/update-transaction.json is present but is not a 0600 file, so the updater did not leave it as it is; check who changed it, then finish or roll back the update: ${cli} service recover --home ${homeArg}`));
  else if (snapshot?.update_restore_marker === true) home.push(finding('unresolved_restore', 'blocked', 'update_restore_marker_present', `finish or roll back the interrupted update: ${cli} service update --home ${homeArg}`));
  if (diskFree !== null && diskFree < diskFloor) home.push(finding('disk_low', 'blocked', 'disk_free_below_floor', `free disk space on the volume that holds ${homeArg} until at least ${diskFloor} bytes are free`));
  if (serviceInstall === 'installer-plan-binding-mismatch') home.push(finding('stale_plan', 'blocked', serviceInstall, `the install record no longer matches its setup plan; run again: ${cli} service install --home ${homeArg}`));
  if (serviceInstall === 'installer-home-binding-mismatch') home.push(finding('home_drift', 'blocked', serviceInstall, `the install record belongs to a different home or config directory; select that home, or run: ${cli} service install --home ${homeArg}`));
  // v3 W6.4 unsupported store/replica: one finding covers the home's storage (sync marker or unsupported mount) and the schema.
  // A marker or unsupported mount is reported where observable; finding none is not evidence that the home is isolated.
  // A restore archive copy is never written inside a home (restore refuses that path), so no replica check is made here.
  // Nothing observed is `unknown`; `ok` needs both the storage and the schema observed.
  const storageObserved = typeof homeStorage?.supported === 'boolean', schemaObserved = Number.isSafeInteger(serviceSchema) && Number.isSafeInteger(supportedSchema);
  if (homeStorage?.supported === false) home.push({ ...finding('store_unsupported', 'blocked', 'storage_unsupported',
    `move the home to a local, unsynced disk with ${serviceInstallCommand(cli)} --home <new> and restore from a backup`), detail: homeStorageReason ?? 'home_storage_unsupported' });
  if (schemaObserved && serviceSchema > supportedSchema) home.push({ ...finding('store_unsupported', 'blocked', 'schema_newer_than_release',
    `update this CLI to the newer release with ${cli} service update --home ${homeArg}; never downgrade`), detail: `service schema ${serviceSchema} is newer than the ${supportedSchema} this CLI supports` });
  if (!home.some(f => f.id === 'store_unsupported')) {
    if (storageObserved && schemaObserved) home.push(finding('store_unsupported', 'ok', 'store_supported'));
    else home.push({ ...finding('store_unsupported', 'unknown', storageObserved ? 'schema_not_observed' : schemaObserved ? 'storage_not_observed' : 'store_not_observed',
      storageObserved ? `${cli} doctor reads the store schema from the running service; start the service for this home, then run ${cli} doctor again`
        : `${cli} doctor observes storage on Linux only: run it there, or check by hand that the home is on a local, unsynced disk${schemaObserved ? '' : `; start the service for this home, then run ${cli} doctor again`}`),
      ...(homeStorage?.supported === 'unknown' && homeStorageReason ? { detail: homeStorageReason } : {}) });
  }
  // v3 W6.4 clock: the service's one W4 clock. Until it is verified the bridge opens no pairing and grants no new right (as.mjs assertClock).
  const clockState = snapshot?.clock, clockReason = typeof clockState?.reason === 'string' && SAFE_REASON.test(clockState.reason) ? clockState.reason : null;
  if (clockState?.status === 'verified') home.push(finding('clock', 'ok', 'clock_verified'));
  else if (clockState?.status === 'unverified') home.push({ ...finding('clock', 'blocked', 'clock_unverified',
    `the bridge cannot bound the current time, so it opens no pairing and grants no new right; ${{
      wait: `this normally ends by itself after about a minute of steady time. Wait, then run ${cli} doctor again. If it stays, check the host clock, then run ${cli} settlement attest-clock`,
      attest: `correct the host clock (check its time sync), then run ${cli} doctor again. If the host clock is right and this stays, run ${cli} settlement attest-clock`,
      repair: `check that this host's clock can be read, then run ${cli} doctor again`,
    }[clockStopRemedy(clockReason)]}. ${cli} status --json shows settlement.clock`), ...(clockReason ? { detail: clockReason } : {}) });
  else if (clockState?.status === 'draining') home.push({ ...finding('clock', 'blocked', 'clock_draining',
    `the host clock is back, but the bridge first drains work that went overdue; new pairing stays refused until then. Wait, then run ${cli} doctor again`), ...(clockReason ? { detail: clockReason } : {}) });
  else home.push(finding('clock', 'unknown', 'clock_not_observed', `${cli} doctor reads the clock from the running service; start the service on the current release (${cli} service update --home ${homeArg}), then run ${cli} doctor again`));
  // v3 W6.4 expired token: a worker whose connection grant expired cannot refresh; it must pair again.
  const expired = Array.isArray(snapshot?.expired_grants) ? snapshot.expired_grants.filter(name => typeof name === 'string' && WORKER_NAME.test(name)) : null;
  const identity = expired === null
    ? [finding('token_expiry', 'unknown', 'token_expiry_not_observed', `${cli} doctor reads expired connections from the running service's built-in sign-in; start the service on the current release (${cli} service update --home ${homeArg}), then run ${cli} doctor again`)]
    : expired.length === 0 ? [finding('token_expiry', 'ok', 'no_expired_grants')]
      : expired.map(name => finding('token_expiry', 'blocked', `worker_${name}_grant_expired`, `the connection of worker "${name}" has expired; pair it again: ${cli} connect --worker ${name} (or ${cli} connect start --worker ${name}, when the agent uses the private link)`));
  if(supplying&&setup.origin!=='verified')identity.push(finding('origin_assurance','unknown','origin_not_verified',
    'the owner must verify the selected origin; a claimed origin, link, or callback alone is not proof'));
  for(const [role,key] of [['worker','worker_mcp'],['requester','requester_mcp']])
    if(setup?.[key]!=='confirmed')identity.push(finding(key,'unknown',setup?.[key]==='server_observed'?'mcp_reply_observed_not_confirmed':'first_mcp_not_observed',
      role==='worker'?'verify the paired worker’s first MCP exchange using the approved worker connection'
        :'verify a separate authorized requester’s first MCP exchange; a worker reply or owner self-check does not count'));
  if(supplying&&setup.restore_witness!=='verified')
    home.push(finding('restore_witness','unknown','restore_witness_not_verified',
      `have the owner verify an exact backup and independent witness before any in-place restore; use ${cli} restore FILE without --yes for a separate plan`));
  if(supplying&&setup.independent_receipt!=='verified')
    home.push(finding('independent_receipt','unknown','independent_receipt_not_verified',
      'have an independent checker verify the installed setup and record its receipt; diagnostics alone do not establish it'));
  const scope = [];
  if (hostReady === false) scope.push(finding('host_executor_not_ready', 'blocked', hostReason ?? 'host_executor_not_ready', hostRemedy));
  const w2 = Array.isArray(workers) ? workers.filter(row => row.last_activity_age_ms !== null && row.last_activity_age_ms > workerIdleMs)
    .map(row => finding('worker_unavailable', 'blocked', `worker_${row.name}_silent_${Math.floor(row.last_activity_age_ms / 60000)}_min`,
      `start or reconnect the worker "${row.name}" so it calls the bridge again`)) : [];
  // The worker record's unmediated_effects (v3 Amendment 6). True: its quiet jobs are freed, but the old run may still act
  // outside Dalan; shown, never called stop proof.
  if (Array.isArray(workers)) for (const row of workers) if (row.unmediated_effects === true)
    w2.push({ ...finding('worker_unmediated_effects', 'ok', `worker_${row.name}_unmediated_effects_possible`),
      note: `worker "${row.name}": this worker can act outside Dalan with its own credentials; a fenced run may still push to GitHub` });
  if(supplying&&!['qualified_push','qualified_pull_only'].includes(setup.wake))w2.push(finding('wake_chain','unknown','wake_chain_not_verified',
    'verify the installed trigger through authenticated pull, grant, and substantive start; spaced pulls do not prove a timer, and a manual pull is not unattended'));
  const status = (findings, observed) => findings.some(f => f.status === 'blocked') ? 'blocked' : observed ? 'observed' : 'unknown';
  const layer = (name, findings, observed, facts) => ({ name, status: status(findings, observed), facts, findings });
  const layers = [
    layer('home_platform_service', home, Boolean(snapshot) && homeStorage?.supported !== 'unknown',
      { home_selected: homeSelected, platform: facts.platform, admin_socket: homeSelected ? running : null, port_bound: tri(snapshot?.port_bound),
        disk_free_bytes: diskFree, disk_floor_bytes: diskFloor, home_storage: homeStorage, update_restore_marker: tri(snapshot?.update_restore_marker),
        update_restore_marker_mode_ok: tri(snapshot?.update_restore_marker_mode_ok) }),
    layer('origin_identity_role', identity, resourceOrigin !== null, { resource_origin: resourceOrigin }),
    layer('tools_attestor', [], false, {}),
    layer('scope_capacity_checks', scope, hostReady === true, { host_executor_ready: tri(hostReady) }),
    layer('w2_readiness', w2, Array.isArray(workers), { workers, reason: Array.isArray(workers) ? null : snapshotReason }),
  ];
  const identityOf=value=>['confirmed','server_observed'].includes(value)?value:'not_observed';
  const observedPulls=Array.isArray(setup?.first_worker_observations)?setup.first_worker_observations.slice(0,16).filter(row=>WORKER_NAME.test(row?.worker??''))
    .map(row=>({worker:row.worker,mcp:identityOf(row.mcp),authenticated_pull:row.authenticated_pull==='spaced_pulls_observed'?'spaced_pulls_observed':'not_observed',
      timer:'not_observed',unattended:false})):[];
  const first_blocking=layers.find(entry=>entry.status==='blocked')?.name??null;
  const setup_readiness={
    managed_readiness:setup?.managed_readiness==='verified'&&releaseMatches&&!first_blocking&&setup.artifact==='verified'&&
      setup.worker_mcp==='confirmed'&&setup.requester_mcp==='confirmed'&&setup.origin==='verified'&&setup.restore_witness==='verified'&&setup.independent_receipt==='verified'&&['qualified_push','qualified_pull_only'].includes(setup.wake)?'verified':'unqualified',
    artifact_pin:artifactPin,
    serving_release:typeof snapshot?.serving_release==='string'&&snapshot.serving_release.length<=64&&/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(snapshot.serving_release)?snapshot.serving_release:null,
    worker_mcp:identityOf(setup?.worker_mcp),requester_mcp:identityOf(setup?.requester_mcp),wake:['qualified_push','qualified_pull_only'].includes(setup?.wake)?setup.wake:'not_qualified',restore_witness:setup?.restore_witness==='verified'?'verified':'not_verified',independent_receipt:setup?.independent_receipt==='verified'?'verified':'not_verified',worker_observations:observedPulls,
  };
  return { layers, first_blocking, setup_readiness };
}

// Findings that no start of Dalan clears by itself: proofs that an owner collects for a managed installation. They say nothing
// about whether jobs run, so the short text leaves them to `--all`.
const PROOFS = new Set(['pinned_artifact', 'origin_assurance', 'worker_mcp', 'requester_mcp', 'restore_witness', 'independent_receipt', 'wake_chain']);
// The short text: what stands in the way of jobs, and the step for each. Host checks are optional and have a line of their own.
const silence = reason => reason.replace(/_(\d+)_min$/, (_, n) => n >= 2880 ? ` for ${Math.floor(n / 1440)} days` : n >= 120 ? ` for ${Math.floor(n / 60)} hours` : ` for ${n} minutes`);
export function formatDoctorSummary({ layers, cli = 'dalan' }) {
  const findings = layers.flatMap(entry => entry.findings).filter(f => f.status !== 'ok' && !PROOFS.has(f.id) && f.id !== 'host_executor_not_ready');
  // Without an answer from the service nothing else could be read either.
  const root = findings.find(f => ['no_bridge_home', 'service_not_running', 'snapshot_unavailable'].includes(f.id));
  const shown = findings.filter(f => f.status === 'blocked' || f === root || !root);
  // Jobs wait for as long as no worker has come for them, which is the usual state between the install and the first worker.
  const seen = layers.find(entry => entry.name === 'w2_readiness')?.facts.workers, absent = Array.isArray(seen) ? seen.filter(row => row.last_activity_age_ms === null).map(row => row.name) : [];
  const waiting = [...absent.map(name => `  worker ${name} has not come for a job yet: start it on this computer with ${cli} worker run ${name} -- COMMAND, or connect it with ${cli} connect --worker ${name}`),
    ...(seen?.length === 0 ? [`  no worker yet: add one with ${cli} connect --worker NAME`] : [])];
  if (!shown.length && !waiting.length) return [`No problem found on this computer. What waits for you, and your jobs: ${cli} status`];
  return ['To do:', ...shown.map(f => `  ${silence(f.reason).replaceAll('_', ' ')}${f.status === 'unknown' ? ' (could not be read)' : ''}: ${f.remedy}`), ...waiting, ...(root ? [`  Then run ${cli} doctor again.`] : [])];
}

// Plain text: each layer, then one indented fix line (actor and remedy) under it for every finding that is not ok.
export function formatDoctorLayers({ layers, first_blocking, setup_readiness }) {
  const ready=setup_readiness?[`Managed readiness: ${setup_readiness.managed_readiness}. Worker MCP: ${setup_readiness.worker_mcp}; requester MCP: ${setup_readiness.requester_mcp}.`,
    ...(setup_readiness.artifact_pin?[`Recorded artifact: ${setup_readiness.artifact_pin.version} (${setup_readiness.artifact_pin.integrity}); serving release: ${setup_readiness.serving_release??'not observed'}.`]:[])]:[];
  return [...ready,'setup layers:', ...layers.flatMap(entry => {
    const why = entry.findings.filter(f => f.status === 'blocked').map(f => `${f.id}: ${f.reason}`).join('; ');
    return [`  ${entry.name}: ${entry.status === 'unknown' ? 'not observed' : entry.status}${why ? ` (${why})` : ''}`,
      ...entry.findings.filter(f => f.status !== 'ok' && f.remedy).map(f => `    fix (${f.actor}): ${f.remedy}`)];
  }), ...layers.flatMap(entry => entry.findings.filter(f => f.note).map(f => `  ${f.note}`)), `first blocking layer: ${first_blocking ?? 'none'}`];
}
