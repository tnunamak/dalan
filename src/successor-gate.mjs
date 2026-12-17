// The linked successor (a next job handed over inside the reply to finish) is offered only when the worker's route is
// qualified for the job's caller route (target-architecture-v3, "Preserve exact linked successor and expiry semantics
// if qualified"). Each caller pairing qualifies on its own receipts. Without the successor a worker claims the next job
// the ordinary way (list_pending, claim); claim behavior is unchanged.
import {loadRouteRecords, pairingQualified, REQUESTER_ROUTES, WORKER_NAMES} from '../qualification/route-records.mjs';

// The one switch. Set false only to restore the old ungated behavior in a hotfix.
export const SUCCESSOR_NEEDS_QUALIFIED_ROUTE = true;

const routeOfWorker = Object.fromEntries(Object.entries(WORKER_NAMES).map(([route, worker]) => [worker, route]));

/**
 * Reads the route records once. offered(worker, requesterRoute) is true when that worker's route is qualified for that
 * caller route. A job with no caller route (requesterRoute null) is unpaired and gets no successor. A worker that no
 * route record names is not under qualification, so it is not gated. Records that cannot be read qualify nothing.
 */
export function createSuccessorGate({dir, enabled = SUCCESSOR_NEEDS_QUALIFIED_ROUTE, log = () => {}} = {}) {
  const qualified = new Map(); // worker route id -> caller route ids
  let loadError = null;
  if (enabled) {
    try {
      for (const record of loadRouteRecords(dir))
        if (record.route.role === 'worker')
          qualified.set(record.route.route_id, REQUESTER_ROUTES.filter(partner => pairingQualified(record, partner).qualified));
    } catch (error) { loadError = String(error?.message ?? error); }
  }
  const gated = worker => enabled && Object.hasOwn(routeOfWorker, worker);
  const offered = (worker, requesterRoute) => !gated(worker) || (requesterRoute != null && !!qualified.get(routeOfWorker[worker])?.includes(requesterRoute));
  const announce = workers => log({kind: 'successor_gate', enabled,
    workers: Object.fromEntries([...workers].sort().map(w => [w, gated(w) ? (qualified.get(routeOfWorker[w]) ?? []) : 'ungated'])),
    ...(loadError ? {route_records_error: loadError} : {})});
  return {offered, announce};
}
