// Loaded into a test bridge with `node --import`. Records every SQL statement each HTTP request runs, with the
// Store.cachedStatusRead key it ran under (null: outside the status cache), so a test can plan-check what a real request
// does instead of guessing which calls a route makes. A request with the header x-status-spy-cold empties the status cache
// first, so that request pays every cache miss. GET /__status_spy on any listener answers with the log; the bridge never
// sees that request. Statements that run outside any request (timers, drains) are aggregated by SQL and the top frames inside
// src/ that ran them, and GET /__idle_spy answers with that table (add ?reset=1 to empty it after startup). Every statement
// is recorded: prepared statements through all/get/run/iterate, and db.exec text, with the database file it ran on.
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
  // Work the request started but did not await (a statement on a later turn of the event loop) lands in the log first.
  if (req.url === '/__status_spy') { const res = rest[0]; setImmediate(() => setImmediate(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(log)); })); return true; }
  if (req.url.startsWith('/__idle_spy')) {
    const res = rest[0], query = new URL(req.url, 'http://spy').searchParams;
    const wait = { res, reset: query.get('reset') === '1',
      maintenance: Number(query.get('maintenance')), heldWakes: Number(query.get('heldWakes')) };
    if (![wait.maintenance, wait.heldWakes].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1000)) {
      res.writeHead(400); res.end('invalid idle cycle count'); return true;
    }
    if (!idleOn || idleWaiter) {
      res.writeHead(409); res.end('idle spy is disabled or already observing'); return true;
    }
    idleWaiter = wait;
    res.once('close', () => { if (idleWaiter === wait) idleWaiter = null; });
    resolveIdleObservation();
    return true;
  }
  if (req.headers['x-status-spy-cold']) for (const store of stores) store.statusReads?.clear();
  return request.run({ id: ++next, path: new URL(req.url, 'http://spy').pathname }, () => emit.call(this, event, req, ...rest));
};
// The database file each statement belongs to: the bridge also opens side stores (delivery acks, audit checkpoints).
const fileOf = new WeakMap();
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (...args) {
  const statement = prepare.apply(this, args);
  fileOf.set(statement, locationOf(this));
  return statement;
};
// A closed connection has no location; its statements are recorded with no file, which the tests refuse.
const locationOf = db => { try { return db.location?.() ?? null; } catch { return null; } };
const idle = new Map();
const idleOn = Boolean(process.env.STATUS_SPY_IDLE);
let maintenanceCycles = 0, heldWakeCycles = 0, idleWaiter = null, idleReplyScheduled = false;
function resolveIdleObservation() {
  const wait = idleWaiter;
  if (!wait || idleReplyScheduled || maintenanceCycles < wait.maintenance || heldWakeCycles < wait.heldWakes) return;
  // Give the triggering timer callback its remaining statements before taking the snapshot.
  idleReplyScheduled = true;
  setImmediate(() => {
    idleReplyScheduled = false;
    if (idleWaiter !== wait || wait.res.destroyed) { resolveIdleObservation(); return; }
    idleWaiter = null;
    const rows = [...idle.values()];
    if (wait.reset) { idle.clear(); maintenanceCycles = 0; heldWakeCycles = 0; }
    wait.res.writeHead(200, { 'content-type': 'application/json' }); wait.res.end(JSON.stringify(rows));
  });
}
// Up to three frames inside src/, innermost first: "function file:line".
function framesInSrc() {
  const limit = Error.stackTraceLimit; Error.stackTraceLimit = 60;
  const stack = new Error().stack; Error.stackTraceLimit = limit;
  const frames = [];
  for (const line of stack.split('\n').slice(1)) {
    const m = /^\s*at (?:(.*?) \()?(?:file:\/\/)?(\/[^:)]*\/src\/[^:)]+):(\d+):\d+\)?$/.exec(line);
    if (m) frames.push(`${m[1] ?? '(anonymous)'} ${m[2].split('/src/')[1]}:${m[3]}`);
    if (frames.length === 3) break;
  }
  return frames;
}
function record(db, sql, started, cpuStart, rows) {
  const at = request.getStore(), ms = performance.now() - started;
  if (at) {
    const cpu = process.threadCpuUsage(cpuStart);
    log.push({ request: at.id, path: at.path, db, sql, cache: cacheKeys.at(-1) ?? null, ms, cpuMs: (cpu.user + cpu.system) / 1000, rows }); return;
  }
  if (!idleOn) return;
  const frames = framesInSrc(), cache = cacheKeys.at(-1) ?? null, key = `${sql}\u0000${frames.join('|')}\u0000${db}\u0000${cache}`;
  const row = idle.get(key) ?? { sql, frames, db, cache, count: 0, ms: 0, cpuMs: 0 };
  // Wall time grows when the host is busy; this thread's CPU time (user plus system, where read() is counted) does not.
  const cpu = process.threadCpuUsage(cpuStart);
  row.count++; row.ms += ms; row.cpuMs += (cpu.user + cpu.system) / 1000; idle.set(key, row);
  // Count one witnessed read per relevant timer, not distinct SQL or elapsed time. Startup and later windows reset together.
  if (/\bFROM stop_unproved_holds\b/i.test(sql) && frames.some(frame => frame.includes('host-lent-stop-observer.mjs:'))) {
    maintenanceCycles++; resolveIdleObservation();
  }
  if (/^SELECT \* FROM notifications WHERE held_kind IS NOT NULL\b/i.test(sql)
      && frames.some(frame => /\breleaseHeldWakes\b.*\bheld-wake-release\.mjs:/.test(frame))) {
    heldWakeCycles++; resolveIdleObservation();
  }
}
for (const name of ['all', 'get', 'run', 'iterate']) {
  const original = StatementSync.prototype[name];
  StatementSync.prototype[name] = function (...args) {
    const started = performance.now(), cpu = idleOn || request.getStore() ? process.threadCpuUsage() : undefined;
    let rows = name === 'iterate' ? null : 0;
    try {
      const result = original.apply(this, args);
      if (name === 'all') rows = result.length;
      else if (name === 'get') rows = Number(result !== undefined);
      return result;
    } finally { record(fileOf.get(this) ?? null, this.sourceSQL, started, cpu, rows); }
  };
}
// db.exec runs text with no statement object, so the database file is the connection's own.
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  const started = performance.now(), cpu = idleOn || request.getStore() ? process.threadCpuUsage() : undefined;
  try { return exec.call(this, sql); } finally { record(locationOf(this), sql, started, cpu, 0); }
};
// Stores are remembered at construction so a cold request can empty their caches even before the first status read.
const cachedRead = Store.prototype.cachedStatusRead;
const fixedCacheTime = Date.now();
if (cachedRead) Store.prototype.cachedStatusRead = function (key, compute) {
  stores.add(this);
  const ownNow = Object.getOwnPropertyDescriptor(this, 'nowMs');
  // Only the status-cost experiment pins cache time: runner scheduling must not turn a warm probe into a cold one.
  const fixed = process.env.STATUS_SPY_FIXED_CACHE_TIME === '1' && request.getStore()?.path === '/status';
  if (fixed) this.nowMs = () => fixedCacheTime;
  try {
    return cachedRead.call(this, key, at => { cacheKeys.push(key); try { return compute(at); } finally { cacheKeys.pop(); } });
  } finally {
    if (fixed) {
      if (ownNow) Object.defineProperty(this, 'nowMs', ownNow);
      else delete this.nowMs;
    }
  }
};
// The history thread is out of this spy's sight. Unless a test asks for it, the request runs those reads itself, under their
// cache keys, so that their plans are checked too: they are the same statements.
if (!process.env.STATUS_SPY_HISTORY_THREAD) Store.prototype.refreshStatusReads = Store.prototype.refreshForecasts = async () => {};
const status = Store.prototype.status;
Store.prototype.status = function (...args) { stores.add(this); return status.apply(this, args); };
