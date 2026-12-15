// Owner status: which caller routes (requester and worker pairings) are qualified, read from the route records that
// ship in the package. Never reads the live home. An unreadable record set reports 'unavailable', not an error.
import fs from 'node:fs';
import { terminalSafeLine } from './terminal-safe.mjs';
import { unconfiguredHostedRoutes } from '../qualification/route-decision.mjs';

export const ROUTE_RECORDS_DIR = new URL('../qualification/routes/', import.meta.url);
// The one state route-records.mjs treats as qualified (see stateProblems there).
export const QUALIFIED_STATE = 'passed_for_declared_scope';

// `workers` is the owner's configured worker names. Routes that exist only for a hosted worker the owner has not configured
// are left out, so an owner with other workers sees no hosted-worker names. Without it every shipped record is listed.
export function callerRoutes(dir = ROUTE_RECORDS_DIR, { workers } = {}) {
  try {
    const dirUrl = dir instanceof URL ? dir : new URL(`file://${String(dir).replace(/\/?$/, '/')}`);
    const records = fs.readdirSync(dirUrl).filter(f => f.endsWith('.json')).sort()
      .map(f => JSON.parse(fs.readFileSync(new URL(f, dirUrl), 'utf8')));
    if (!records.length) return 'unavailable';
    const hidden = workers === undefined ? new Set() : unconfiguredHostedRoutes(workers);
    return records.filter(r => !hidden.has(r.route.route_id)).map(r => ({
      route_id: r.route.route_id,
      product_surface: r.route.product_surface,
      qualified: r.qualification.state === QUALIFIED_STATE,
      state: r.qualification.state,
      reason: r.limits?.[0] ?? null,
      version: r.schema_version ?? null,
      observed_on: r.observed_on ?? null
    }));
  } catch { return 'unavailable'; }
}

export function callerRouteLines(routes) {
  if (routes === 'unavailable') return ['Caller routes: unavailable'];
  return (routes ?? []).map(r => `${terminalSafeLine(r.product_surface)}: ${r.qualified ? 'qualified' : 'unqualified'}${r.reason ? ` — ${terminalSafeLine(r.reason)}` : ''}`);
}
