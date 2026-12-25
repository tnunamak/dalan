import http from 'node:http';

const MAX_CONNECTIONS = 128;
// Connections whose latest request showed that its sender may be here: it held the secret path, or an accepted token.
const known = new WeakSet();
export const keepConnection = req => { known.add(req.socket); };

// Limits on receiving requests do not limit tool execution or the lifetime of an SSE response.
export function createBuiltinHttpServer(handler) {
  const server = http.createServer({ headersTimeout: 10000, requestTimeout: 30000, keepAliveTimeout: 5000, connectionsCheckingInterval: 1000 }, (req, res) => {
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
      const headers = typeof args[1] === 'string' ? args[2] : args[1];
      let contentType = this.getHeader('content-type');
      const entries = Array.isArray(headers) ? Array.from({ length: headers.length / 2 }, (_, i) => [headers[i * 2], headers[i * 2 + 1]]) : Object.entries(headers ?? {});
      for (const [name, value] of entries) if (name.toLowerCase() === 'content-type') contentType = value;
      const result = writeHead.apply(this, args);
      if (/^text\/event-stream(?:;|$)/i.test(String(contentType ?? ''))) this.setTimeout(0);
      return result;
    };
    known.delete(req.socket); // a proxy can send another client's request on the same connection
    return handler(req, res);
  });
  // A full server makes room for a newcomer: the oldest connection that has not shown the secret goes. Only when every one has
  // shown it, the newcomer goes. Node's own maxConnections always refuses the newcomer, so slow strangers could keep a worker out.
  // No limit per address: behind a tunnel all requests come from one. No shorter deadline: a wait or an SSE stream is open for long.
  const open = new Set(); // oldest first
  server.on('connection', socket => {
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    if (open.size <= MAX_CONNECTIONS) return;
    const leaves = [...open].find(other => !known.has(other));
    open.delete(leaves);
    leaves.destroy();
  });
  // T3 waits may take 120 seconds. Leave a minute for dispatch and delivery.
  server.setTimeout(180000, socket => socket.destroy());
  return server;
}
