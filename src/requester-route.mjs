// Which entry point a job came in through, recorded once at admission (v2 section 3 item 1, section 5 "Route share").
// The bridge decides the route. A request body field never names it. Three proofs, strongest first:
//   1. a signed entry header from the CLI or the MCP stdio server (HMAC with the home secret, bound to the request id);
//   2. an owner token that only the ACP facade can derive for an acp-/dec_ request id (the T3 child route);
//   3. an owner token derived for the continuing-work lane of the submitting subagent (the work-offer route).
// A job with none of these is 'unlabelled'. A row from before this column is NULL and reported as 'unrecorded'.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ownerToken } from './owner-capability.mjs';

export const REQUESTER_ROUTES = Object.freeze(['t3_child', 'mcp_stdio', 'cli', 'work_offer']);
export const ROUTE_UNLABELLED = 'unlabelled';
export const ROUTE_UNRECORDED = 'unrecorded';
export const ENTRY_ROUTE_HEADER = 'x-dalan-entry-route';
// Only entry points that carry no other proof may declare themselves with the header.
const SIGNED_ROUTES = Object.freeze(['cli', 'mcp_stdio']);
// Every id the ACP facade derives a token for: a keyed [dot-decision:<id>] root kept as-is, an anonymous acp- id,
// a dec_ id, or an attempt suffix on any of those (attemptId falls back to acp- past 128 chars). The token itself
// is the proof; this shape only bounds which ids that proof may label.
const ACP_ID = /^[-\w]{8,128}$/;

const sign = (secret, route, requestId) =>
  createHmac('sha256', secret).update('dalan:entry-route:v1\0' + route + '\0' + requestId).digest('hex');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// The client side: the header value for one submit.
export function entryRouteHeader(secret, route, requestId) {
  return secret && SIGNED_ROUTES.includes(route) ? { [ENTRY_ROUTE_HEADER]: `${route}.${sign(secret, route, requestId)}` } : {};
}

// The bridge side. secret is the home secret (null when absent); returns a REQUESTER_ROUTES member or ROUTE_UNLABELLED.
export function resolveRequesterRoute({ headers = {}, body = {}, secret }) {
  const requestId = body.assignment?.request_id, token = body.owner_token;
  if (!secret || typeof requestId !== 'string') return ROUTE_UNLABELLED;
  const header = headers[ENTRY_ROUTE_HEADER];
  if (typeof header === 'string') {
    const [route, mac] = header.split('.');
    if (SIGNED_ROUTES.includes(route) && same(mac, sign(secret, route, requestId))) return route;
  }
  if (ACP_ID.test(requestId) && same(token, ownerToken(secret, requestId))) return 't3_child';
  if (body.continuing_worker_selection === true && typeof body.subagent_id === 'string' && body.subagent_id &&
      same(token, ownerToken(secret, 'ordinary-stdio-work:' + body.subagent_id))) return 'work_offer';
  return ROUTE_UNLABELLED;
}

// Jobs created in the window by requester route x serving worker x delivery adapter. The serving worker is the claim's
// worker; a job nobody claimed yet shows its target worker with served=false. Not stored: derived from claims at read time.
export function routeShareReport(db, since, until) {
  // claims holds one row per job (updated in place on each epoch), so a job joins at most one claim. Only an active claim serves it:
  // a requeued job's abandoned claim leaves it shown under its target worker with served=false.
  const rows = db.prepare(`SELECT COALESCE(a.requester_route,'${ROUTE_UNRECORDED}') requester_route,
      COALESCE(c.worker,a.target_worker) worker, c.worker IS NOT NULL served, COALESCE(a.delivery_adapter,'unknown') delivery_adapter, count(*) n
    FROM assignments a LEFT JOIN claims c ON c.request_id=a.request_id AND c.state='active'
    WHERE a.created_at BETWEEN ? AND ? AND a.target_worker<>'unknown'
    GROUP BY 1,2,3,4 ORDER BY 1,2,3,4`).all(since, until);
  const by = key => { const out = {}; for (const r of rows) out[r[key]] = (out[r[key]] ?? 0) + r.n; return out; };
  const total = rows.reduce((s, r) => s + r.n, 0);
  return {
    total, by_route: by('requester_route'), by_delivery_adapter: by('delivery_adapter'),
    buckets: rows.map(r => ({ requester_route: r.requester_route, worker: r.worker, served: !!r.served, delivery_adapter: r.delivery_adapter, jobs: r.n,
      share: total ? Math.round(r.n / total * 1000) / 1000 : 0 })),
  };
}
