import http from 'node:http';

// Receive-only limits; a completed request keeps its existing execution/SSE deadlines.
const RECEIVE_OPTIONS = Object.freeze({
  headersTimeout: 10000, requestTimeout: 30000, keepAliveTimeout: 5000,
  connectionsCheckingInterval: 1000, maxHeaderSize: 16 * 1024,
});
export function createReceiveHttpServer(handler, createServer = http.createServer) {
  const server = createServer(RECEIVE_OPTIONS, handler);
  server.maxConnections = 128;
  return server;
}

export function createBuiltinHttpServer(handler, createServer = http.createServer) {
  const server = createReceiveHttpServer((req, res) => {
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
    return handler(req, res);
  }, createServer);
  // T3 waits may take 120 seconds. Leave a minute for dispatch and delivery.
  server.setTimeout(180000, socket => socket.destroy());
  return server;
}


export const HTTP_JSON_MAX_BYTES = 1024 * 1024;
const bodyRefusal = (code,message) => Object.assign(new Error(message),{code});

// Separate budgets for sockets serving the public and private control planes.
// Only receiving a body holds a slot, not a tool call, wait or event stream.
export function createHttpBodyReader({maxBytes=HTTP_JSON_MAX_BYTES,maxActive=32}={}) {
  let active=0;
  return async req => {
    const length=req.headers['content-length'];
    if(length!==undefined && Number(length)>maxBytes)
      throw bodyRefusal('body_too_large','request body is too large');
    if(active>=maxActive)
      throw bodyRefusal('body_receive_busy','too many requests are receiving bodies');
    active++;
    try {
      let buffer=Buffer.alloc(0),size=0;
      // An oversized body receives a final refusal and Connection: close;
      // do not have iterator.return destroy the socket before that response.
      for await(const chunk of req.iterator({destroyOnReturn:false})) {
        const needed=size+chunk.length;
        if(needed>maxBytes) throw bodyRefusal('body_too_large','request body is too large');
        if(needed>buffer.length) {
          const expanded=Buffer.alloc(Math.min(maxBytes,Math.max(needed,4096,buffer.length*2)));
          buffer.copy(expanded,0,0,size);
          buffer=expanded;
        }
        chunk.copy(buffer,size);
        size=needed;
      }
      return buffer.subarray(0,size);
    } finally {active--;}
  };
}

export function bodyReceiveRefusal(error) {
  if(error?.code==='body_too_large')return {status:413,code:'body_too_large',message:'Request body is too large.'};
  if(error?.code==='body_receive_busy')return {status:503,code:'body_receive_busy',message:'The bridge is receiving too many requests. Retry shortly.'};
  return null;
}
