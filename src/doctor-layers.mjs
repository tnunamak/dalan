// Plain doctor: turn observed facts into the v3 W6.4 layers. Pure: no file, socket or database access.
// A fact that was not observed leaves its layer 'unknown'; only an observed fault makes a layer 'blocked'.
import { MIN_FREE_BYTES_DEFAULT } from './disk-floor.mjs';

export const DOCTOR_DISK_FLOOR_BYTES = MIN_FREE_BYTES_DEFAULT;
// v3 order: the first blocked layer in this order is the first blocking layer.
export const DOCTOR_LAYER_ORDER = Object.freeze(['home_platform_service', 'origin_identity_role', 'tools_attestor', 'scope_capacity_checks', 'w2_readiness']);

const finding = (id, status, reason) => ({ id, status, reason });

export function buildDoctorLayers(facts) {
  const { homeSelected, running, snapshot, snapshotReason, diskFree, diskFloor = DOCTOR_DISK_FLOOR_BYTES, resourceOrigin, hostReady, hostReason, workers } = facts;
  const tri = value => typeof value === 'boolean' ? value : null;
  const home = [];
  if (!homeSelected) home.push(finding('no_bridge_home', 'blocked', 'no_bridge_home_selected'));
  else if (!running) home.push(finding('service_not_running', 'blocked', 'service_not_running'));
  else if (!snapshot) home.push(finding('snapshot_unavailable', 'unknown', snapshotReason));
  if (snapshot?.port_bound === false) home.push(finding('port_not_bound', 'blocked', 'public_port_not_bound'));
  if (snapshot?.update_restore_marker === true) home.push(finding('unresolved_restore', 'blocked', 'update_restore_marker_present'));
  if (diskFree !== null && diskFree < diskFloor) home.push(finding('disk_low', 'blocked', 'disk_free_below_floor'));
  const scope = [];
  if (hostReady === false) scope.push(finding('host_executor_not_ready', 'blocked', hostReason ?? 'host_executor_not_ready'));
  const status = (findings, observed) => findings.some(f => f.status === 'blocked') ? 'blocked' : observed ? 'observed' : 'unknown';
  const layer = (name, findings, observed, facts) => ({ name, status: status(findings, observed), facts, findings });
  const layers = [
    layer('home_platform_service', home, Boolean(snapshot),
      { home_selected: homeSelected, platform: facts.platform, admin_socket: homeSelected ? running : null, port_bound: tri(snapshot?.port_bound),
        disk_free_bytes: diskFree, disk_floor_bytes: diskFloor, update_restore_marker: tri(snapshot?.update_restore_marker) }),
    layer('origin_identity_role', [], resourceOrigin !== null, { resource_origin: resourceOrigin }),
    layer('tools_attestor', [], false, {}),
    layer('scope_capacity_checks', scope, hostReady === true, { host_executor_ready: tri(hostReady) }),
    layer('w2_readiness', [], Array.isArray(workers), { workers, reason: Array.isArray(workers) ? null : snapshotReason }),
  ];
  return { layers, first_blocking: layers.find(entry => entry.status === 'blocked')?.name ?? null };
}

export function formatDoctorLayers({ layers, first_blocking }) {
  return ['setup layers:', ...layers.map(entry => {
    const why = entry.findings.map(f => `${f.id}: ${f.reason}`).join('; ');
    return `  ${entry.name}: ${entry.status === 'unknown' ? 'not observed' : entry.status}${why ? ` (${why})` : ''}`;
  }), `first blocking layer: ${first_blocking ?? 'none'}`];
}
