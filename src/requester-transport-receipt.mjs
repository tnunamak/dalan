// Classify the request that failed, not the proxy's body. A bootstrap failure is
// evidence an application claim has not been attempted; a sent claim with no
// authoritative result is never declared declined.
export function requesterTransportReceipt({ method, tool, status, contentType, bodyEmpty } = {}) {
  const bootstrap = method === 'initialize' || method === 'server/discover';
  const claim = method === 'tools/call' && tool === 'claim';
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
  const media = typeof contentType === 'string' ? contentType.split(';', 1)[0].trim().toLowerCase() : '';
  const contentClass = httpStatus === null ? 'no_response'
    : bodyEmpty === true ? 'empty'
    : media === 'text/html' || media === 'application/xhtml+xml' ? 'html'
    : media === 'application/json' || /^application\/[a-z0-9.-]+\+json$/u.test(media) ? 'json'
    : media === 'text/event-stream' ? 'event_stream'
    : 'other';
  return {
    method_phase: bootstrap ? 'initialization' : claim ? 'claim' : 'other_rpc',
    http_status: httpStatus,
    content_class: contentClass,
    claim_certainty: bootstrap ? 'not_attempted' : claim ? 'unconfirmed' : 'not_applicable',
    next_action: bootstrap ? 'retry_initialization' : claim ? 'reconcile_same_acquisition' : 'inspect_transport',
  };
}
