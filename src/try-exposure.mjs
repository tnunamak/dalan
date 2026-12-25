// The public-route checks for `dalan try --public`. Routes themselves come from Gozar (gozar-routes.mjs); this file holds what Dalan
// owns around them: the OAuth readiness and identity checks run on the public origin.
import { safeDiagnostic } from './diagnostic.mjs';
export { processCommand } from './process-inspection.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Complete lines from chunks that may split anywhere; `end()` hands over a last line that had no newline.
export function lineBuffer(onLine, max = 65_536) {
  let buf = '';
  const push = chunk => {
    buf += chunk;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { onLine(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
    if (buf.length > max) buf = buf.slice(-max);
  };
  push.end = () => { if (buf) onLine(buf); buf = ''; };
  return push;
}

// A trial constraint, not an OAuth rule: RFC 8414 lets an authorization server live on another origin. A trial's bridge serves its own
// authorization server, so the check requires the issuer and every endpoint on the trial's public origin (a bare root issuer counts).
export const TRIAL_ORIGIN_RULE = 'a trial constraint: the bridge serves its own authorization server on the public origin';
export const onOrigin = (origin, value) => value === origin || value.startsWith(`${origin}/`);
// RFC 8414 section 3.1: the well-known segment goes between the host and the issuer's path, and a terminal slash of that path is
// dropped. The metadata's `issuer` is still compared to the issuer exactly as written.
export function authorizationServerMetadataUrl(issuer) {
  let url; try { url = new URL(issuer); } catch { url = null; }
  if (!url || url.search || url.hash || issuer.includes('?') || issuer.includes('#')) throw new Error('the issuer is not a plain address (it has a query or fragment, or is not a URL)');
  return `${url.origin}/.well-known/oauth-authorization-server${url.pathname.replace(/\/$/, '')}`;
}

// ---- readiness ---------------------------------------------------------------------------------------------------------
// The public address answers as this bridge: trusted TLS (the platform's fetch checks it), discovery that names this origin and
// resource, an OAuth challenge on an unauthenticated MCP request, and no owner route. The secret path is known only to this bridge,
// so a matching discovery document also shows that the route reaches it and not another program.
export async function verifyPublicReady({ origin, secret, fetchImpl = fetch, clock = { now: () => performance.now(), sleep }, timeoutMs = 30_000, say = () => {}, signal }) {
  const end = clock.now() + timeoutMs;
  const budget = AbortSignal.timeout(Math.max(0, Math.ceil(timeoutMs)));
  const shared = signal ? AbortSignal.any([signal, budget]) : budget;
  const expired = () => budget.aborted || clock.now() >= end;
  const within = ms => AbortSignal.any([shared, AbortSignal.timeout(ms)]);
  const check = async () => {
    const outcome = await raceSignal(checkPublicIdentity({ origin, secret, fetchImpl, signal: shared, timeoutMs: 30_000, requestTimeoutMs: 10_000, startup: true }), shared);
    signal?.throwIfAborted();
    if (outcome.kind !== 'ready') return outcome.detail ?? 'no answer yet';
    for (const owner of ['/admin', '/connect/pending', '/connect/list']) {
      const requestSignal = within(10_000);
      requestSignal.throwIfAborted();
      const res = await raceSignal(fetchImpl(`${origin}${owner}`, { redirect: 'manual', signal: requestSignal }), requestSignal);
      const status = res.status;
      void res.body?.cancel().catch(() => {});
      if (status === 200) return `${owner} answers on the public address`;
    }
    return outcome.identity;
  };
  let last = 'no answer yet', nextSay = clock.now() + 15_000;
  // Out of time, say what the last completed check found; only a run that never got an answer reports the deadline.
  const overdue = () => ({ ready: false, last: last === 'no answer yet' ? 'public readiness deadline exceeded' : last });
  for (;;) {
    signal?.throwIfAborted();
    if (expired()) return overdue();
    try {
      const observed = await check();
      signal?.throwIfAborted();
      if (observed && typeof observed === 'object' && !expired()) return { ready: true, identity: observed };
      if (typeof observed === 'string') last = observed;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!expired()) last = safeDiagnostic(error.cause?.code ?? error.message, 120);
    }
    if (expired()) return overdue();
    if (clock.now() >= nextSay) { say(`Still waiting for the public address to answer (${last})…`); nextSay += 15_000; }
    try { await raceSignal(clock.sleep(Math.min(2000, Math.max(0, end - clock.now()))), shared); }
    catch (error) { if (signal?.aborted) throw error; if (expired()) return overdue(); throw error; }
  }
}

export const identityMatches = (actual, expected) => actual.resource === expected.resource &&
  JSON.stringify(actual.authorizationServers) === JSON.stringify(expected.authorizationServers) &&
  actual.issuer === expected.issuer &&
  ['issuer', 'authorization_endpoint', 'token_endpoint', 'registration_endpoint'].every(key => actual.authorizationServer[key] === expected.authorizationServer[key]);

// Answers that a relay, or a bridge that is too busy, gives for a while. They do not say that the address belongs to somebody else.
const notNow = status => status >= 500 || status === 408 || status === 429;

async function readIdentityJson(response, signal, label, maxBytes = 65_536) {
  if (response.status >= 300 && response.status < 400) return { kind: 'identity_changed', detail: `${label} redirected` };
  if (response.status !== 200) return { kind: 'unresponsive', mayReturn: notNow(response.status), detail: `${label} returned HTTP ${response.status}` };
  if (!response.body) return { kind: 'unresponsive', detail: `${label} returned no body` };
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) throw signal.reason ?? new Error('identity check timed out');
      const { done, value } = await raceSignal(reader.read(), signal, () => reader.cancel().catch(() => {}));
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        return { kind: 'identity_changed', detail: `${label} returned an oversized identity document` };
      }
      chunks.push(Buffer.from(value));
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return { kind: 'unresponsive', detail: `${label} returned invalid JSON` }; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'identity_changed', detail: `${label} returned a non-object identity document` };
    return { value };
  } finally { try { reader.releaseLock(); } catch { /* A timed-out stream may still be cancelling. */ } }
}

function raceSignal(promise, signal, onAbort = () => {}) {
  if (signal.aborted) {
    const failed = Promise.reject(signal.reason ?? new Error('identity check timed out'));
    onAbort();
    return Promise.race([failed, promise]);
  }
  let listener;
  const aborted = new Promise((_, reject) => {
    listener = () => { reject(signal.reason ?? new Error('identity check timed out')); onAbort(); };
    signal.addEventListener('abort', listener, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', listener));
}

// One bounded identity check: one deadline covers TLS, all response bodies and every endpoint.
export async function checkPublicIdentity({ origin, secret, fetchImpl = fetch, signal, timeoutMs = 5000, requestTimeoutMs, startup = false }) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const checkSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const requestSignal = () => requestTimeoutMs === undefined ? checkSignal : AbortSignal.any([checkSignal, AbortSignal.timeout(requestTimeoutMs)]);
  const request = (url, init = {}, requestDeadline = requestSignal()) => {
    requestDeadline.throwIfAborted();
    return raceSignal(fetchImpl(url, { ...init, redirect: 'manual', signal: requestDeadline }), requestDeadline);
  };
  const metadata = async (url, label) => {
    const requestDeadline = requestSignal();
    return readIdentityJson(await request(url, {}, requestDeadline), requestDeadline, label);
  };
  const resource = `${origin}/${secret}/mcp`;
  try {
    const docResult = await metadata(`${origin}/.well-known/oauth-protected-resource/${secret}/mcp`, 'protected-resource metadata');
    if (docResult.kind) return docResult;
    const doc = docResult.value;
    const resourceChanged = detail => ({ kind: 'identity_changed', detail: startup ? detail : 'protected-resource identity changed' });
    const issuerChanged = detail => ({ kind: 'identity_changed', detail: startup ? detail : 'authorization-server identity changed' });
    if (doc.resource !== resource) return resourceChanged('discovery names a different resource');
    if (!Array.isArray(doc.authorization_servers) || !doc.authorization_servers.length)
      return resourceChanged('discovery names no authorization server');
    if (doc.authorization_servers.some(value => typeof value !== 'string' || !onOrigin(origin, value)))
      return resourceChanged('discovery names an authorization server outside this origin (' + TRIAL_ORIGIN_RULE + ')');
    const issuer = doc.authorization_servers[0];
    let asUrl;
    try { asUrl = authorizationServerMetadataUrl(issuer); }
    catch { return issuerChanged('the issuer is not a plain address'); }
    const asResult = await metadata(asUrl, 'authorization-server metadata');
    if (asResult.kind) return asResult;
    const as = asResult.value;
    if (as.issuer !== issuer) return issuerChanged('the discovered issuer does not match');
    for (const key of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) {
      if (typeof as[key] !== 'string' || !onOrigin(origin, as[key]))
        return issuerChanged('authorization-server metadata has an invalid ' + key + ' (' + TRIAL_ORIGIN_RULE + ')');
    }
    const challenge = await request(resource, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    });
    try {
      if (challenge.status >= 300 && challenge.status < 400) return { kind: 'identity_changed', detail: 'MCP endpoint redirected' };
      if (challenge.status !== 401 || !/^Bearer/i.test(challenge.headers.get('www-authenticate') ?? '')) {
        return { kind: 'unresponsive', mayReturn: true /* the address just named this bridge */, detail: startup ? `MCP readiness probe was not an OAuth challenge (HTTP ${challenge.status})` : `MCP identity probe returned HTTP ${challenge.status}` };
      }
    } finally { void challenge.body?.cancel().catch(() => {}); }
    const actual = { resource: doc.resource, authorizationServers: doc.authorization_servers, issuer, authorizationServer: as };
    return { kind: 'ready', identity: actual };
  } catch (error) {
    if (signal?.aborted) return { kind: 'stopped' };
    return { kind: 'unresponsive', mayReturn: true, detail: safeDiagnostic(error?.cause?.code ?? error?.message ?? 'probe failed', 160) };
  }
}

const sleepOrAbort = (ms, signal) => new Promise(resolve => {
  if (signal.aborted) { resolve(); return; }
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done, { once: true });
});

// The URL is also the OAuth identity. A replacement ends this trial at once, and so do two checks in a row that somebody else answers.
// Silence, or an answer that says "not now", can also come from this computer: it is very busy, or its network is not back after a sleep.
// When the process that holds the address ends, Gozar ends the route, so silence is not needed to find that out. Silence ends the trial
// only after so many checks in a row: 5 to 20 minutes in which this computer was awake.
const SILENT_CHECKS = 60;
export async function watchPublicIdentity({ origin, secret, identity, fetchImpl = fetch, intervalMs = 10_000, retryMs = 5000, timeoutMs = 15_000, onStatus = () => {} }) {
  const controller = new AbortController();
  let resolveReady, resolveLost;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const lost = new Promise(resolve => { resolveLost = resolve; });
  let stopped = false, failure = null, refused = 0, missed = 0;
  const gone = result => { missed++; if (!result.mayReturn) refused++; return refused >= 2 || missed >= SILENT_CHECKS; };
  const check = async () => checkPublicIdentity({ origin, secret, fetchImpl, signal: controller.signal, timeoutMs });
  const run = (async () => {
    const initial = await check();
    if (initial.kind === 'identity_changed' || (initial.kind === 'ready' && !identityMatches(initial.identity, identity))) {
      resolveLost({ origin, reason: 'identity_changed', detail: initial.detail });
      resolveReady(false);
      return;
    }
    if (initial.kind !== 'ready') {
      failure = initial;
      gone(initial);
      try { onStatus('retrying', initial.detail); } catch { /* A status message cannot keep a dead route alive. */ }
    }
    resolveReady(true);
    for (;;) {
      await sleepOrAbort(failure ? retryMs : intervalMs, controller.signal);
      if (stopped) return;
      const result = await check();
      if (result.kind === 'stopped' || stopped) return;
      if (result.kind === 'identity_changed' || (result.kind === 'ready' && !identityMatches(result.identity, identity))) {
        resolveLost({ origin, reason: 'identity_changed', detail: result.detail });
        return;
      }
      if (result.kind === 'ready') {
        failure = null; refused = 0; missed = 0;
        try { onStatus('ready'); } catch { /* A status message cannot keep a dead route alive. */ }
        continue;
      }
      if (!failure) {
        failure = result;
        try { onStatus('retrying', result.detail); } catch { /* A status message cannot keep a dead route alive. */ }
      }
      if (!gone(result)) continue;
      resolveLost({ origin, reason: 'unresponsive', detail: result.detail ?? failure.detail });
      return;
    }
  })();
  return {
    ready,
    lost,
    async stop() { stopped = true; controller.abort(); await run; },
  };
}
