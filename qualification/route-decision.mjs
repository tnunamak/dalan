// One read-only question for the bridge and the wake service: is this route, for this one caller pairing, qualified on
// this exact serving release? Amendment 10: one route, one caller pairing, the exact release. Never throws; any problem
// reads as not qualified with the reason. receipt_refs name the live passing receipts that earned a yes and are empty
// otherwise. The decision comes from the receipts themselves (per pairing for a worker route), not from the state the record
// stores for the whole route: a worker can be qualified for one caller while the route as a whole is not.
import {loadRouteRecords, qualificationDecision, pairingQualified, WORKER_ROUTES, DIGEST} from './route-records.mjs';

const no = reason => ({qualified: false, reasons: [reason], receipt_refs: []});
const ref = r => ({receipt_id: r.receipt_id, scenario: r.scenario, work_id: r.work_id, attempt_id: r.attempt_id ?? null, evidence_ref: r.evidence_ref});

export function routeDecision(input) {
  try {
    const {route_id, paired_route, serving_release_id, records, db = null} = input ?? {};
    if (typeof route_id !== 'string' || typeof paired_route !== 'string') return no('route_id and paired_route are required');
    if (!DIGEST.test(serving_release_id ?? '')) return no('serving_release_id must be a 64-hex digest');
    const all = records ?? loadRouteRecords();
    const record = all.find(r => r.route?.route_id === route_id);
    if (!record) return no(`no route record for ${route_id}`);
    const route = record.route, opts = {db, records: all};
    if (!WORKER_ROUTES.includes(route_id) && !(route.pairing ?? []).includes(paired_route)) return no(`${paired_route} is not a pairing of ${route_id}`);
    if (route.serving_release_id !== serving_release_id)
      return no(`record ${route_id} is for serving release ${route.serving_release_id ?? 'none'}, not ${serving_release_id}`);
    let decision, workerRefs = [];
    if (WORKER_ROUTES.includes(route_id)) decision = pairingQualified(record, paired_route, opts);
    else {
      decision = qualificationDecision(record, opts);
      // A requester pairing is two-sided: the worker route must also be qualified for this requester (its own receipts, and its activation receipt when it claims one).
      const worker = all.find(r => r.route?.route_id === paired_route);
      if (decision.qualified && !worker) decision = {qualified: false, reasons: [`no route record for ${paired_route}`]};
      else if (decision.qualified && worker.route.serving_release_id !== serving_release_id)
        decision = {qualified: false, reasons: [`${paired_route} side is for serving release ${worker.route.serving_release_id ?? 'none'}, not ${serving_release_id}`]};
      else if (decision.qualified) {
        const other = pairingQualified(worker, route_id, opts);
        if (!other.qualified) decision = {qualified: false, reasons: other.reasons.map(x => `${paired_route} side: ${x}`)};
        else workerRefs = (worker.receipts ?? []).filter(r => r.paired_route === route_id && r.outcome_kind === 'live' && r.outcome === 'passed' && !/^fixture/i.test(r.issuer)).map(ref);
      }
    }
    if (!decision.qualified) return {qualified: false, reasons: decision.reasons, receipt_refs: []};
    const refs = (record.receipts ?? []).filter(r => r.paired_route === paired_route && r.outcome_kind === 'live' && r.outcome === 'passed' && !/^fixture/i.test(r.issuer)).map(ref);
    if (!refs.length) return no('qualified without a live receipt for this pairing');
    return {qualified: true, reasons: decision.reasons ?? [], receipt_refs: [...refs, ...workerRefs]};
  } catch (error) {
    return no(`route decision unavailable: ${String(error?.message ?? error)}`);
  }
}

// The T3 thread route is two pairings (Amendment 10): a job for worker `dot` rides t3-child-worker-a paired with
// chatgpt-dots, a job for `muse` rides t3-child-worker-b paired with muse-hosted. Any other worker has no T3 route record.
export const T3_PAIRINGS = Object.freeze({
  'dot': Object.freeze({route_id: 't3-child-worker-a', paired_route: 'chatgpt-dots'}),
  'muse': Object.freeze({route_id: 't3-child-worker-b', paired_route: 'muse-hosted'}),
});

/** Route ids that exist only for a hosted worker the owner has not configured: its worker route and its T3 child route. */
export const unconfiguredHostedRoutes = workers => {
  const configured = new Set(Array.isArray(workers) ? workers : []);
  return new Set(Object.entries(T3_PAIRINGS).filter(([worker]) => !configured.has(worker)).flatMap(([, p]) => [p.route_id, p.paired_route]));
};

/**
 * {route_id, decision} for one worker's T3 pairing: 'qualified', 'unqualified' or 'none' (no route record names the worker).
 * Qualified only when the caller says which serving release and bridge database to trust (evidence); without that context
 * the answer is 'unqualified', which is the safe default and the one /status shows.
 */
export function t3RouteState(worker, records, evidence = {}) {
  const pairing = Object.hasOwn(T3_PAIRINGS, worker) ? T3_PAIRINGS[worker] : null;
  if (!pairing) return {route_id: null, decision: 'none'};
  if (!evidence?.serving_release_id) return {route_id: pairing.route_id, decision: 'unqualified'};
  const answer = routeDecision({...pairing, serving_release_id: evidence.serving_release_id, records, db: evidence.db ?? null});
  return {route_id: pairing.route_id, decision: answer.qualified ? 'qualified' : 'unqualified'};
}

/**
 * The t3 route's pairings with their decisions, for the destination list: [{worker, route_id, decision}]. Only workers the owner has
 * configured (`evidence.workers`, the names from the owner's worker config) are listed, so a bridge whose workers have other names
 * shows none and the t3 route stays on compatibility.
 */
export const t3Pairings = (records, evidence) => (Array.isArray(evidence?.workers) ? evidence.workers : [])
  .filter(worker => Object.hasOwn(T3_PAIRINGS, worker))
  .map(worker => {
    const {route_id, decision} = t3RouteState(worker, records, evidence);
    return {worker, route_id, decision};
  });

/** Whether a t3:THREAD consumer is reachable for a job whose target worker is `worker` (Amendment 5). */
export const t3ConsumerReachable = (worker, records, evidence) => t3RouteState(worker, records, evidence).decision === 'qualified';
