// Loaded into a test bridge with `node --import`. Records every SQL statement each HTTP request runs, with the
// Store.cachedStatusRead key it ran under (null: outside the status cache), so a test can plan-check what a real request
// does instead of guessing which calls a route makes. A request with the header x-status-spy-cold empties the status cache
// first, so that request pays every cache miss. GET /__status_spy on any listener answers with the log; the bridge never
// sees that request.
import { AsyncLocalStorage } from 'node:async_hooks';
import http from 'node:http';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { Store } from '../../src/store.mjs';

const request = new AsyncLocalStorage();
const log = [], stores = new Set(), cacheKeys = [];
let next = 0;

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, ...rest) {
  if (event !== 'request') return emit.call(this, event, req, ...rest);
  if (req.url === '/__status_spy') { rest[0].writeHead(200, { 'content-type': 'application/json' }); rest[0].end(JSON.stringify(log)); return true; }
  if (req.headers['x-status-spy-cold']) for (const store of stores) store.statusReads?.clear();
  return request.run({ id: ++next, path: new URL(req.url, 'http://spy').pathname }, () => emit.call(this, event, req, ...rest));
};
// The database file each statement belongs to: the bridge also opens side stores (delivery acks, audit checkpoints).
const fileOf = new WeakMap();
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (...args) {
  const statement = prepare.apply(this, args);
  fileOf.set(statement, this.location?.() ?? null);
  return statement;
};
for (const name of ['all', 'get', 'run', 'iterate']) {
  const original = StatementSync.prototype[name];
  StatementSync.prototype[name] = function (...args) {
    const at = request.getStore();
    if (!at) return original.apply(this, args);
    const started = performance.now();
    try { return original.apply(this, args); } finally {
      log.push({ request: at.id, path: at.path, db: fileOf.get(this) ?? null, sql: this.sourceSQL, cache: cacheKeys.at(-1) ?? null,
        ms: performance.now() - started });
    }
  };
}
// Stores are remembered at construction so a cold request can empty their caches even before the first status read.
const cachedRead = Store.prototype.cachedStatusRead;
if (cachedRead) Store.prototype.cachedStatusRead = function (key, compute) {
  stores.add(this);
  return cachedRead.call(this, key, at => { cacheKeys.push(key); try { return compute(at); } finally { cacheKeys.pop(); } });
};
const status = Store.prototype.status;
Store.prototype.status = function (...args) { stores.add(this); return status.apply(this, args); };
