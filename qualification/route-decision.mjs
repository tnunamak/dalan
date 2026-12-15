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
    let decision;
    if (WORKER_ROUTES.includes(route_id)) decision = pairingQualified(record, paired_route, opts);
    else decision = qualificationDecision(record, opts);
    if (!decision.qualified) return {qualified: false, reasons: decision.reasons, receipt_refs: []};
    const refs = (record.receipts ?? []).filter(r => r.paired_route === paired_route && r.outcome_kind === 'live' && r.outcome === 'passed' && !/^fixture/i.test(r.issuer)).map(ref);
    if (!refs.length) return no('qualified without a live receipt for this pairing');
    return {qualified: true, reasons: decision.reasons ?? [], receipt_refs: refs};
  } catch (error) {
    return no(`route decision unavailable: ${String(error?.message ?? error)}`);
  }
}
