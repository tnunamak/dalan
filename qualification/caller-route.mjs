// Which route-record caller a job belongs to, decided from what the bridge recorded at admission and nothing the caller
// says. src/requester-route.mjs stamps assignments.requester_route (t3_child | mcp_stdio | cli | work_offer) from a signed
// entry header or an owner token only the entry point can derive; a request body field never names it. This table turns
// that entry route into the caller ids the route records and the successor gate use (REQUESTER_ROUTES in route-records.mjs).
// Anything not listed (unlabelled, unrecorded, work_offer, a legacy NULL row, an unknown string) is unpaired and gets no
// successor. claude-code-terminal is not here on purpose: it reaches the bridge through the same MCP stdio entry as every
// other stdio client, so the entry path cannot tell it apart; it stays unpaired until a separate authenticated proof exists.
const T3_CHILD_BY_WORKER = Object.freeze({'dot': 't3-child-worker-a', 'muse': 't3-child-worker-b'});
export const CALLER_BY_ENTRY_ROUTE = Object.freeze({cli: 'cli', mcp_stdio: 'mcp-stdio'});

export function callerRouteFor(entryRoute, targetWorker) {
  if (typeof entryRoute !== 'string') return null;
  if (entryRoute === 't3_child') return Object.hasOwn(T3_CHILD_BY_WORKER, targetWorker) ? T3_CHILD_BY_WORKER[targetWorker] : null;
  return Object.hasOwn(CALLER_BY_ENTRY_ROUTE, entryRoute) ? CALLER_BY_ENTRY_ROUTE[entryRoute] : null;
}

/** The caller route of one stored job, or null. `jobRoute(requestId)` returns {requester_route, target_worker} or undefined. */
export const callerRouteOfJob = (jobRoute, requestId) => {
  const row = jobRoute(requestId);
  return row ? callerRouteFor(row.requester_route, row.target_worker) : null;
};
