// Owner status: which caller routes (requester and worker pairings) are qualified, read from the route records that
// ship in the package. Never reads the live home. An unreadable record set reports 'unavailable', not an error.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { terminalSafeLine } from './terminal-safe.mjs';
import { unconfiguredHostedRoutes } from '../qualification/route-decision.mjs';

export const ROUTE_RECORDS_DIR = new URL('../qualification/routes/', import.meta.url);
// The one state route-records.mjs treats as qualified (see stateProblems there).
export const QUALIFIED_STATE = 'passed_for_declared_scope';
// A T3 route record pins, as catalog_fingerprint, the sha256 of the ACP facade it was qualified against. A record that
// pins another facade (any edit to bin/dot-acp-agent.mjs) reads unqualified until a new live route wave records the
// shipped facade: the qualification fails closed on a facade change. An unreadable facade also reads unqualified.
export const ACP_FACADE_ADAPTER = 't3-acp-facade';
const FACADE_URL = new URL('../bin/dot-acp-agent.mjs', import.meta.url);
export function shippedFacadeFingerprint(url = FACADE_URL) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(url)).digest('hex'); } catch { return null; }
}
const STALE_FACADE_REASON = 'qualified against another ACP facade build; the shipped facade needs a new live route wave (scripts/live-trial/route-wave.mjs)';

// `workers` is the owner's configured worker names. Routes that exist only for a hosted worker the owner has not configured
// are left out, so an owner with other workers sees no hosted-worker names. Without it every shipped record is listed.
export function callerRoutes(dir = ROUTE_RECORDS_DIR, { workers } = {}) {
  try {
    const dirUrl = dir instanceof URL ? dir : new URL(`file://${String(dir).replace(/\/?$/, '/')}`);
    const records = fs.readdirSync(dirUrl).filter(f => f.endsWith('.json')).sort()
      .map(f => JSON.parse(fs.readFileSync(new URL(f, dirUrl), 'utf8')));
    if (!records.length) return 'unavailable';
    // One malformed record (missing route or qualification) must not hide every other route's
    // qualified/unqualified state: skip it and list the rest. Only a set with no usable record
    // at all reports 'unavailable'.
    const usable = records.filter(r => typeof r?.route?.route_id === 'string' && r.route.route_id
      && typeof r?.qualification?.state === 'string' && r.qualification.state);
    if (!usable.length) return 'unavailable';
    const hidden = workers === undefined ? new Set() : unconfiguredHostedRoutes(workers);
    let facade;
    const staleFacade = r => r.adapter_id === ACP_FACADE_ADAPTER && r.qualification.state === QUALIFIED_STATE
      && r.pins?.catalog_fingerprint !== (facade ??= shippedFacadeFingerprint());
    return usable.filter(r => !hidden.has(r.route.route_id)).map(r => ({
      route_id: r.route.route_id,
      product_surface: r.route.product_surface,
      qualified: r.qualification.state === QUALIFIED_STATE && !staleFacade(r),
      state: r.qualification.state,
      reason: staleFacade(r) ? STALE_FACADE_REASON : r.limits?.[0] ?? null,
      version: r.schema_version ?? null,
      observed_on: r.observed_on ?? null
    }));
  } catch { return 'unavailable'; }
}

export function callerRouteLines(routes) {
  if (routes === 'unavailable') return ['Caller routes: unavailable'];
  return (routes ?? []).map(r => `${terminalSafeLine(r.product_surface)}: ${r.qualified ? 'qualified' : 'unqualified'}${r.reason ? ` — ${terminalSafeLine(r.reason)}` : ''}`);
}
